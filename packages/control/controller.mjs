/**
 * packages/control/controller.mjs —— 单写者任务控制器（Phase 1A）
 *
 * 职责：任务账本、任务租约、心跳、过期回收、重启恢复。
 * 不做：不接 bin、不接 HMI、不执行任务、不写 journal 文件。
 *
 * 关键纪律（任务卡 Phase 1A §3）：
 *   1. 单写者：只有本 Controller 写 control.json；Worker 只通过本 API 改状态。
 *   2. 只有拿到租约的 owner 才能心跳/完成/失败/暂停/释放；非 owner 一律拒绝且不改状态。
 *   3. 所有状态写入原子（临时文件 + rename）；写失败返回明确错误，内存不变（不半写）。
 *   4. 租约过期由 expireLeases() 统一回收；不可逆任务绝不自动回队。
 *   5. 重启从 control.json 恢复；坏文件不崩、不静默丢：先备份原文件，再恢复为空/可用条目，
 *      并通过 recovery 属性、warn 回调与 state.corrupt 事件报告。
 *   6. 事件只带任务必要字段（不含任务 payload），可选 onEvent，形状可被 journal 记录。
 *
 * 用法：
 *   const c = createController({ runId: 'r-...', dir, leaseTtlMs, now, onEvent });
 *   await c.enqueue(tasks);
 *   const task = await c.claim('worker-1');            // 成功 → 任务副本；无任务 → null
 *   await c.heartbeat(task.taskKey, 'worker-1');
 *   await c.complete(task.taskKey, 'worker-1', { state: 'done' });
 *   await c.release(task.taskKey, 'worker-1', 'shutdown');
 *   await c.expireLeases();
 *   c.snapshot();
 *
 * 状态写入失败时的返回值：
 *   - claim 返回 { ok:false, reason:'state-write-failed', error, code }
 *   - 其他写方法返回 { ok:false, reason:'state-write-failed', error, code }
 *   内存状态与磁盘保持一致（不会出现内存已改、文件没写）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { taskKey as coreTaskKey, DEFAULT_PRIORITY } from '../core/reconcile.mjs';
import {
  TASK_STATUS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_LEASE_TTL_MS,
  canClaim,
  isActiveStatus,
  isKnownStatus,
  isLeaseExpired,
  isTerminalStatus,
  leaseExpiry,
  expiryOutcome
} from './lease.mjs';
import { ACTIONS, createSafetyGate } from '../safety/index.mjs';

export const CONTROL_FILE = 'control.json';
export const STATE_VERSION = 1;

const RUN_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const INTERNAL_TASK_FIELDS = new Set([
  'taskKey', 'status', 'owner', 'leaseExpiresAt', 'heartbeatAt', 'attempts',
  'irreversible', 'maxAttempts', 'reason', 'createdAt', 'updatedAt'
]);
const COMPLETE_TARGETS = new Set([
  TASK_STATUS.DONE,
  TASK_STATUS.FAILED,
  TASK_STATUS.PAUSED,
  TASK_STATUS.AWAITING_HUMAN,
  TASK_STATUS.BLOCKED
]);
const MAX_TASK_KEY_LENGTH = 300;
const MAX_REASON_LENGTH = 200;

function messageOf(err) {
  return String((err && err.message) || err);
}

function warnSafe(warn, message) {
  try {
    if (typeof warn === 'function') warn(message);
  } catch (_) { /* 告警失败不能影响控制 */ }
}

function copyJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function copyTask(task) {
  return task == null ? null : copyJson(task);
}

function truncateText(value, max = MAX_REASON_LENGTH) {
  const s = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 从字符串 / Error / 对象里取一段可读原因；只留文本，不保留 payload */
function reasonText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return truncateText(value);
  if (value instanceof Error) return truncateText(value.message || String(value));
  if (typeof value === 'object') {
    for (const key of ['reason', 'message', 'error', 'detail']) {
      if (typeof value[key] === 'string' && value[key]) return truncateText(value[key]);
    }
    return '';
  }
  return truncateText(String(value));
}

function safeTaskKey(key) {
  if (typeof key !== 'string') return false;
  if (!key || key.length > MAX_TASK_KEY_LENGTH) return false;
  if (FORBIDDEN_KEYS.has(key)) return false;
  if (/[\u0000-\u001f\u007f]/.test(key)) return false;
  return true;
}

function isoOrNull(value) {
  if (value == null || value === '') return null;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** 文件系统安全的 runId（默认缺省时生成，形状与 journal 的 r-YYYYMMDD-HHmmss-xxxx 一致） */
function generateRunId(nowMs) {
  const d = new Date(nowMs);
  const pad = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
    + `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let r = Math.random();
  if (!Number.isFinite(r)) r = 0;
  r = Math.min(0.999999, Math.max(0, r));
  return `r-${ts}-${Math.floor(r * 0x10000).toString(16).padStart(4, '0')}`;
}

/**
 * @param {{
 *   runId?: string,
 *   dir?: string,
 *   leaseTtlMs?: number,
 *   now?: () => (Date|number|string),
 *   onEvent?: (event: object) => void,
 *   warn?: (message: string) => void
 * }} [options]
 */
export function createController(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { dir, leaseTtlMs = DEFAULT_LEASE_TTL_MS, now, onEvent, safety, safetyGate, gate } = opts;
  const warn = typeof opts.warn === 'function'
    ? opts.warn
    : message => { try { console.warn(message); } catch (_) {} };
  const sink = typeof onEvent === 'function' ? onEvent : null;
  // IL-08：状态写入的唯一出口先过 SafetyGate(STATE_WRITE)；默认真实规则，测试可注入假 gate。
  const safetyGateImpl = safety || safetyGate || gate || createSafetyGate();

  if (!Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw new TypeError('createController: leaseTtlMs 必须是正数');
  }

  const clock = (() => {
    const source = typeof now === 'function'
      ? now
      : () => (now === undefined ? new Date() : now);
    return () => {
      let v;
      try { v = source(); } catch (_) { v = new Date(); }
      const d = v instanceof Date ? v : new Date(v);
      const ms = d.getTime();
      return Number.isFinite(ms) ? ms : Date.now();
    };
  })();

  let id;
  if (opts.runId === undefined || opts.runId === null || opts.runId === '') {
    id = generateRunId(clock());
  } else {
    const s = String(opts.runId).trim();
    if (!RUN_ID_RE.test(s)) {
      throw new Error(`createController: runId 必须是文件系统安全（仅 A-Za-z0-9._-，1~120 字符），收到 ${JSON.stringify(opts.runId)}`);
    }
    id = s;
  }

  const resolvedDir = dir !== undefined && dir !== null && String(dir) !== ''
    ? path.resolve(String(dir))
    : path.join(path.resolve('artifacts', 'runs'), id);
  const stateFile = path.join(resolvedDir, CONTROL_FILE);

  /** @type {Map<string, object>} */
  let tasks = new Map();
  let lastUpdatedAt = null;
  let lastError = null;
  let lastRecovery = null;

  function emitRaw(event) {
    if (!sink) return null;
    try {
      sink(event);
      return event;
    } catch (e) {
      warnSafe(warn, `controller 事件回调失败（状态已保存，不影响控制）：${messageOf(e)}`);
      return null;
    }
  }

  /** 任务事件只带必要字段；绝不把任务 payload / result 追加字段带出去 */
  function emitTask(type, task, extra = {}) {
    if (!sink || !task) return null;
    const event = {
      type,
      at: task.updatedAt,
      runId: id,
      taskKey: task.taskKey,
      status: task.status,
      owner: task.owner,
      attempts: task.attempts,
      irreversible: task.irreversible
    };
    if (extra.reason) event.reason = truncateText(extra.reason);
    if (extra.leaseExpiresAt) event.leaseExpiresAt = extra.leaseExpiresAt;
    if (extra.previousOwner) event.previousOwner = extra.previousOwner;
    return emitRaw(event);
  }

  function emitSystem(type, fields = {}) {
    // 系统事件（如 state.corrupt）没有单任务，不套用 emitTask 的字段
    const event = { type, at: fields.at || new Date(clock()).toISOString(), runId: id };
    for (const key of Object.keys(fields)) {
      if (key === 'type' || key === 'at') continue;
      event[key] = fields[key];
    }
    return emitRaw(event);
  }

  /**
   * 落盘前先过 IL-08 的 STATE_WRITE；拒绝时绝不写文件。
   * leaseHeld 默认 true：Controller 自身的单写者操作（enqueue/claim/expire/recovery）不持有 worker 租约，
   * 但它们已经是 owner 校验后的可信写；worker 写路径在调用 commit 前已校验 owner/未过期。
   */
  function persist(nextMap, atMs, write = {}) {
    const leaseHeld = write && write.leaseHeld !== undefined ? write.leaseHeld === true : true;
    const decision = safetyGateImpl.guard(ACTIONS.STATE_WRITE, {
      leaseHeld,
      ...(write && write.reason ? { reason: write.reason } : {})
    });
    if (!decision.allow) {
      return {
        ok: false,
        code: 'STATE_WRITE_DENIED',
        reason: 'state-write-denied',
        ruleId: decision.ruleId,
        error: decision.reason
      };
    }
    const tmp = `${stateFile}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
    try {
      const body = {
        version: STATE_VERSION,
        runId: id,
        updatedAt: new Date(atMs).toISOString(),
        tasks: Object.fromEntries(nextMap)
      };
      const text = JSON.stringify(body, null, 2) + '\n';
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, stateFile);
      return { ok: true, updatedAt: body.updatedAt };
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) { /* 清理失败也不覆盖原错误 */ }
      return { ok: false, code: 'STATE_WRITE_FAILED', error: messageOf(e) };
    }
  }

  /** 先写盘、后提交内存：写失败时内存保持原样，调用方拿到明确错误 */
  function commit(nextMap, atMs, write = {}) {
    const res = persist(nextMap, atMs, write);
    if (!res.ok) {
      lastError = res.error;
      return res;
    }
    tasks = nextMap;
    lastUpdatedAt = res.updatedAt;
    lastError = null;
    return res;
  }

  function rejectDecision(reason, task) {
    const out = { ok: false, reason };
    if (task) out.task = copyTask(task);
    return out;
  }

  function keyOf(value) {
    if (typeof value === 'string') return value.trim();
    if (value && typeof value === 'object' && typeof value.taskKey === 'string') return value.taskKey.trim();
    return '';
  }

  function priorityOf(task) {
    if (task && Number.isFinite(task.priority)) return task.priority;
    if (task && Object.prototype.hasOwnProperty.call(DEFAULT_PRIORITY, task.type)) {
      return DEFAULT_PRIORITY[task.type];
    }
    return 99;
  }

  /** 队列顺序：沿用 core.reconcile 的约定（unit → 类型优先级 → cid），最后用 taskKey 稳定 */
  function compareQueuedTasks(a, b) {
    const ua = Number(a.unit);
    const ub = Number(b.unit);
    const uaOk = Number.isFinite(ua);
    const ubOk = Number.isFinite(ub);
    if (uaOk && ubOk && ua !== ub) return ua - ub;
    if (uaOk !== ubOk) return uaOk ? -1 : 1;
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    const ca = String(a.cid == null ? '' : a.cid);
    const cb = String(b.cid == null ? '' : b.cid);
    const c = ca.localeCompare(cb);
    if (c !== 0) return c;
    return String(a.taskKey).localeCompare(String(b.taskKey));
  }

  function buildNewTask(raw, atIso) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'invalid-task' };
    }
    const providedKey = typeof raw.taskKey === 'string' ? raw.taskKey.trim() : '';
    const type = typeof raw.type === 'string' ? raw.type.trim() : '';
    let key = providedKey;
    if (!key) {
      if (!type) return { ok: false, reason: 'missing-task-key' };
      key = coreTaskKey(raw);
    }
    if (!key || !safeTaskKey(key)) return { ok: false, reason: 'invalid-task-key' };

    const maxAttempts = raw.maxAttempts == null ? DEFAULT_MAX_ATTEMPTS : raw.maxAttempts;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      return { ok: false, reason: 'invalid-max-attempts' };
    }

    const base = {};
    for (const [k, v] of Object.entries(raw)) {
      if (FORBIDDEN_KEYS.has(k) || INTERNAL_TASK_FIELDS.has(k)) continue;
      base[k] = v;
    }
    return {
      ok: true,
      task: {
        ...base,
        taskKey: key,
        unit: raw.unit == null ? null : raw.unit,
        type,
        cid: raw.cid == null ? null : raw.cid,
        status: TASK_STATUS.QUEUED,
        owner: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        attempts: 0,
        irreversible: Boolean(raw.irreversible),
        maxAttempts,
        reason: null,
        createdAt: atIso,
        updatedAt: atIso
      }
    };
  }

  /** 加载时归一化一条任务；非法返回 null（调用方会记入 dropped 并备份） */
  function normalizeLoadedTask(raw, expectedKey, fallbackAt) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const providedKey = raw.taskKey == null ? null : String(raw.taskKey).trim();
    const expected = expectedKey == null ? null : String(expectedKey).trim();
    if (providedKey && expected && providedKey !== expected) return null;
    const key = expected || providedKey;
    if (!key || !safeTaskKey(key)) return null;

    if (!isKnownStatus(raw.status)) return null;
    const attempts = raw.attempts == null ? 0 : raw.attempts;
    if (!Number.isInteger(attempts) || attempts < 0) return null;
    const maxAttempts = raw.maxAttempts == null ? DEFAULT_MAX_ATTEMPTS : raw.maxAttempts;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) return null;

    const base = {};
    for (const [k, v] of Object.entries(raw)) {
      if (FORBIDDEN_KEYS.has(k) || INTERNAL_TASK_FIELDS.has(k)) continue;
      base[k] = v;
    }
    return {
      ...base,
      taskKey: key,
      unit: raw.unit == null ? null : raw.unit,
      type: typeof raw.type === 'string' ? raw.type : '',
      cid: raw.cid == null ? null : raw.cid,
      status: raw.status,
      owner: typeof raw.owner === 'string' && raw.owner ? raw.owner : null,
      leaseExpiresAt: isoOrNull(raw.leaseExpiresAt),
      heartbeatAt: isoOrNull(raw.heartbeatAt),
      attempts,
      irreversible: Boolean(raw.irreversible),
      maxAttempts,
      reason: typeof raw.reason === 'string' && raw.reason ? truncateText(raw.reason) : null,
      createdAt: isoOrNull(raw.createdAt),
      updatedAt: isoOrNull(raw.updatedAt) || fallbackAt
    };
  }

  function backupCorruptFile(raw, atMs) {
    const stamp = new Date(atMs).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const backup = `${stateFile}.corrupt-${stamp}-${Math.random().toString(16).slice(2, 8)}`;
    try {
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.writeFileSync(backup, raw, 'utf8');
      return backup;
    } catch (e) {
      lastError = messageOf(e);
      return null;
    }
  }

  /**
   * 坏文件处理：先把原始内容备份到 .corrupt-*，再尽量保留可用条目并写回干净状态。
   * 绝不静默丢任务：备份路径 / 丢弃的 taskKey 都写进 recovery + state.corrupt 事件。
   */
  function recoverFromCorruption({ message, code, tasksMap, dropped, kept, raw, atMs, partial }) {
    const backupPath = backupCorruptFile(raw, atMs);
    const rec = {
      ok: false,
      code,
      partial: Boolean(partial),
      message,
      backupPath,
      droppedTaskKeys: dropped.slice(0, 100),
      keptTaskCount: kept,
      cleaned: false,
      cleanError: null,
      at: new Date(atMs).toISOString()
    };
    tasks = tasksMap;
    if (backupPath) {
      const res = persist(tasksMap, atMs, { leaseHeld: true, reason: 'controller.recovery' });
      if (res.ok) {
        lastUpdatedAt = res.updatedAt;
        rec.cleaned = true;
      } else {
        rec.cleanError = res.error;
        lastError = res.error;
      }
    } else {
      rec.cleanError = '备份失败，未覆盖原坏文件';
    }
    lastRecovery = rec;
  }

  function loadStateFile() {
    let raw;
    try {
      raw = fs.readFileSync(stateFile, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return;   // 首次运行：空状态
      lastRecovery = {
        ok: false,
        code: 'read-failed',
        partial: false,
        message: `读取状态文件失败：${messageOf(e)}`,
        backupPath: null,
        droppedTaskKeys: [],
        keptTaskCount: 0,
        cleaned: false,
        cleanError: null,
        at: new Date(clock()).toISOString()
      };
      lastError = messageOf(e);
      return;
    }

    const atMs = clock();
    const atIso = new Date(atMs).toISOString();
    let parsed;
    let parseError = null;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (e) {
      parseError = e;
    }

    const tasksField = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed.tasks
      : undefined;
    const isMap = tasksField && typeof tasksField === 'object' && !Array.isArray(tasksField);
    const isArr = Array.isArray(tasksField);
    if (parseError || (!isMap && !isArr)) {
      const reason = parseError
        ? `JSON 解析失败：${messageOf(parseError)}`
        : '状态文件结构非法（缺少 tasks 对象或数组）';
      recoverFromCorruption({
        message: reason, code: 'corrupt-state', tasksMap: new Map(), dropped: [],
        kept: 0, raw, atMs, partial: false
      });
      return;
    }

    const fileUpdatedAt = isoOrNull(parsed.updatedAt);
    lastUpdatedAt = fileUpdatedAt;
    const next = new Map();
    const dropped = [];
    const entries = isArr
      ? tasksField.map((value, index) => [index, value])
      : Object.entries(tasksField);

    for (const [entryKey, value] of entries) {
      const expectedKey = isArr
        ? (value && typeof value === 'object' && value.taskKey != null ? value.taskKey : null)
        : entryKey;
      const task = normalizeLoadedTask(value, expectedKey, fileUpdatedAt || atIso);
      if (!task) {
        dropped.push(String(entryKey));
        continue;
      }
      if (next.has(task.taskKey)) {
        dropped.push(task.taskKey);
        continue;
      }
      next.set(task.taskKey, task);
    }

    if (dropped.length) {
      recoverFromCorruption({
        message: `状态文件有 ${dropped.length} 条任务条目非法（其余 ${next.size} 条已保留）`,
        code: 'partial-corrupt-state',
        tasksMap: next, dropped, kept: next.size, raw, atMs, partial: true
      });
    } else {
      tasks = next;
    }
  }

  loadStateFile();

  if (lastRecovery) {
    const backupNote = lastRecovery.backupPath
      ? `已备份到 ${lastRecovery.backupPath}`
      : '备份失败';
    warnSafe(
      warn,
      `controller: 状态文件异常（${lastRecovery.code}）：${lastRecovery.message}；${backupNote}；`
      + `保留任务 ${lastRecovery.keptTaskCount} 个，丢弃条目 ${lastRecovery.droppedTaskKeys.length} 个`
    );
    emitSystem('state.corrupt', {
      at: lastRecovery.at,
      code: lastRecovery.code,
      reason: lastRecovery.message,
      backupPath: lastRecovery.backupPath,
      droppedTaskKeys: lastRecovery.droppedTaskKeys.slice(0, 100),
      keptTaskCount: lastRecovery.keptTaskCount,
      cleaned: lastRecovery.cleaned
    });
  }

  /**
   * 入队：同 taskKey 不重复入队（已存在即 no-op，不重置终态/attempts）。
   * 返回 { ok, added, duplicates, rejected, tasks }；写盘失败时 added 为空且内存不变。
   * tasks 可传单个对象或数组。
   */
  async function enqueue(input) {
    const list = Array.isArray(input)
      ? input
      : (input === undefined || input === null ? [] : [input]);
    if (!list.length) return { ok: true, added: [], duplicates: [], rejected: [], tasks: [] };

    const atMs = clock();
    const atIso = new Date(atMs).toISOString();
    const next = new Map(tasks);
    const added = [];
    const duplicates = [];
    const rejected = [];
    const addedTasks = [];

    list.forEach((raw, index) => {
      const built = buildNewTask(raw, atIso);
      if (!built.ok) {
        rejected.push({ index, reason: built.reason });
        return;
      }
      const task = built.task;
      if (next.has(task.taskKey)) {
        duplicates.push(task.taskKey);
        return;
      }
      next.set(task.taskKey, task);
      added.push(task.taskKey);
      addedTasks.push(task);
    });

    if (!added.length) {
      return { ok: rejected.length === 0, added, duplicates, rejected, tasks: [] };
    }

    const res = commit(next, atMs, { leaseHeld: true, reason: 'controller.enqueue' });
    if (!res.ok) {
      return {
        ok: false, added: [], duplicates, rejected, tasks: [],
        reason: 'state-write-failed', error: res.error, code: res.code
      };
    }

    for (const task of addedTasks) emitTask('task.enqueued', task);
    return {
      ok: rejected.length === 0,
      added,
      duplicates,
      rejected,
      tasks: addedTasks.map(copyTask)
    };
  }

  /**
   * 领任务：只取 queued 且还有重试预算的，按 core 的 unit/priority/cid 顺序。
   * 成功返回任务副本（status=leased, attempts+1, owner/leaseExpiresAt 已设置）；
   * 无任务/workerId 非法返回 null；写盘失败返回 { ok:false, reason:'state-write-failed', ... }。
   */
  async function claim(workerId) {
    if (typeof workerId !== 'string' || !workerId.trim()) return null;
    const candidates = [];
    for (const task of tasks.values()) {
      if (canClaim(task)) candidates.push(task);
    }
    if (!candidates.length) return null;
    candidates.sort(compareQueuedTasks);
    const chosen = candidates[0];
    const atMs = clock();
    const atIso = new Date(atMs).toISOString();
    let leaseExpiresAt;
    try {
      leaseExpiresAt = leaseExpiry(atMs, leaseTtlMs);
    } catch (e) {
      return { ok: false, reason: 'invalid-lease-ttl', error: messageOf(e), task: null };
    }
    const updated = {
      ...chosen,
      status: TASK_STATUS.LEASED,
      owner: workerId,
      leaseExpiresAt,
      heartbeatAt: atIso,
      attempts: chosen.attempts + 1,
      reason: null,
      updatedAt: atIso
    };
    const next = new Map(tasks);
    next.set(chosen.taskKey, updated);
    const res = commit(next, atMs, { leaseHeld: true, reason: 'worker.claim' });
    if (!res.ok) {
      return {
        ok: false, reason: 'state-write-failed', error: res.error, code: res.code, task: null
      };
    }
    emitTask('task.leased', updated, { leaseExpiresAt });
    return copyTask(updated);
  }

  /**
   * leased → running（可选；给 Worker 标记"开始执行"）。
   * 只有 owner 能调；过期/非 owner 拒绝。重复调用幂等。
   */
  async function start(taskKey, workerId) {
    const task = tasks.get(keyOf(taskKey));
    if (!task) return rejectDecision('not-found');
    if (task.owner !== workerId) return rejectDecision('not-owner', task);
    if (task.status === TASK_STATUS.RUNNING) {
      return { ok: true, changed: false, idempotent: true, task: copyTask(task) };
    }
    if (task.status !== TASK_STATUS.LEASED) return rejectDecision('illegal-transition', task);

    const atMs = clock();
    if (isLeaseExpired(task, atMs)) return rejectDecision('lease-expired', task);
    let leaseExpiresAt;
    try {
      leaseExpiresAt = leaseExpiry(atMs, leaseTtlMs);
    } catch (e) {
      return { ok: false, reason: 'invalid-lease-ttl', error: messageOf(e), task: copyTask(task) };
    }
    const atIso = new Date(atMs).toISOString();
    const updated = {
      ...task,
      status: TASK_STATUS.RUNNING,
      leaseExpiresAt,
      heartbeatAt: atIso,
      updatedAt: atIso
    };
    const next = new Map(tasks);
    next.set(task.taskKey, updated);
    const res = commit(next, atMs, { leaseHeld: true, reason: 'worker.start' });
    if (!res.ok) {
      return {
        ok: false, reason: 'state-write-failed', error: res.error, code: res.code, task: copyTask(task)
      };
    }
    emitTask('task.started', updated, { leaseExpiresAt });
    return { ok: true, changed: true, task: copyTask(updated) };
  }

  /** 心跳续租：只有 owner、活跃态、未过期才允许；其余明确拒绝且不改状态 */
  async function heartbeat(taskKey, workerId) {
    const task = tasks.get(keyOf(taskKey));
    if (!task) return rejectDecision('not-found');
    if (!isActiveStatus(task.status)) {
      return rejectDecision(isTerminalStatus(task.status) ? 'terminal' : 'not-active', task);
    }
    if (task.owner !== workerId) return rejectDecision('not-owner', task);

    const atMs = clock();
    if (isLeaseExpired(task, atMs)) return rejectDecision('lease-expired', task);
    let leaseExpiresAt;
    try {
      leaseExpiresAt = leaseExpiry(atMs, leaseTtlMs);
    } catch (e) {
      return { ok: false, reason: 'invalid-lease-ttl', error: messageOf(e), task: copyTask(task) };
    }
    const atIso = new Date(atMs).toISOString();
    const updated = {
      ...task,
      leaseExpiresAt,
      heartbeatAt: atIso,
      updatedAt: atIso
    };
    const next = new Map(tasks);
    next.set(task.taskKey, updated);
    const res = commit(next, atMs, { leaseHeld: true, reason: 'worker.heartbeat' });
    if (!res.ok) {
      return {
        ok: false, reason: 'state-write-failed', error: res.error, code: res.code, task: copyTask(task)
      };
    }
    emitTask('task.heartbeat', updated, { leaseExpiresAt });
    return { ok: true, changed: true, task: copyTask(updated), leaseExpiresAt };
  }

  function eventForTarget(target) {
    switch (target) {
      case TASK_STATUS.DONE: return 'task.completed';
      case TASK_STATUS.FAILED: return 'task.failed';
      case TASK_STATUS.PAUSED: return 'task.paused';
      case TASK_STATUS.AWAITING_HUMAN: return 'task.awaiting-human';
      case TASK_STATUS.BLOCKED: return 'task.blocked';
      default: return 'task.updated';
    }
  }

  /** 只有 owner、活跃态、未过期才能迁到目标态；已处于目标态则幂等 no-op */
  function transitionOwned(task, workerId, target, reasonValue) {
    if (task.owner !== workerId) return rejectDecision('not-owner', task);
    if (task.status === target) {
      return { ok: true, changed: false, idempotent: true, task: copyTask(task) };
    }
    if (!isActiveStatus(task.status)) return rejectDecision('illegal-transition', task);

    const atMs = clock();
    if (isLeaseExpired(task, atMs)) return rejectDecision('lease-expired', task);
    const cleanReason = reasonText(reasonValue);
    const atIso = new Date(atMs).toISOString();
    const updated = {
      ...task,
      status: target,
      leaseExpiresAt: null,
      heartbeatAt: null,
      reason: cleanReason || null,
      updatedAt: atIso
    };
    const next = new Map(tasks);
    next.set(task.taskKey, updated);
    const res = commit(next, atMs, { leaseHeld: true, reason: `worker.${target}` });
    if (!res.ok) {
      return {
        ok: false, reason: 'state-write-failed', error: res.error, code: res.code, task: copyTask(task)
      };
    }
    emitTask(eventForTarget(target), updated, { reason: cleanReason });
    return { ok: true, changed: true, task: copyTask(updated) };
  }

  /** complete 可带 result.state（done/awaiting-human/...）；缺省 done。只认同 owner 的写。 */
  async function complete(taskKey, workerId, result = {}) {
    const task = tasks.get(keyOf(taskKey));
    if (!task) return rejectDecision('not-found');

    let target = TASK_STATUS.DONE;
    let reasonValue;
    if (typeof result === 'string') {
      target = result;
    } else if (result && typeof result === 'object') {
      if (result.state !== undefined) target = result.state;
      else if (result.status !== undefined) target = result.status;
      if (result.reason !== undefined) reasonValue = result.reason;
      else if (result.message !== undefined) reasonValue = result.message;
      else if (result.error !== undefined) reasonValue = result.error;
    }
    if (!COMPLETE_TARGETS.has(target)) return rejectDecision('invalid-target-state', task);
    return transitionOwned(task, workerId, target, reasonValue);
  }

  async function fail(taskKey, workerId, reason) {
    const task = tasks.get(keyOf(taskKey));
    if (!task) return rejectDecision('not-found');
    return transitionOwned(task, workerId, TASK_STATUS.FAILED, reason);
  }

  async function pause(taskKey, workerId, reason) {
    const task = tasks.get(keyOf(taskKey));
    if (!task) return rejectDecision('not-found');
    return transitionOwned(task, workerId, TASK_STATUS.PAUSED, reason);
  }

  /**
   * Worker 主动释放租约：只有 owner、活跃态、未过期能调。
   *   不可逆 → awaiting-human（不自动回队）
   *   可重试且 attempts < maxAttempts → queued
   *   尝试次数用尽 → failed
   */
  async function release(taskKey, workerId, reason) {
    const task = tasks.get(keyOf(taskKey));
    if (!task) return rejectDecision('not-found');
    if (task.owner !== workerId) return rejectDecision('not-owner', task);
    if (!isActiveStatus(task.status)) return rejectDecision('illegal-transition', task);

    const atMs = clock();
    if (isLeaseExpired(task, atMs)) return rejectDecision('lease-expired', task);

    let outcome;
    if (task.irreversible) {
      outcome = { status: TASK_STATUS.AWAITING_HUMAN, reason: 'released:irreversible' };
    } else if (task.attempts < task.maxAttempts) {
      outcome = { status: TASK_STATUS.QUEUED, reason: 'released:requeued' };
    } else {
      outcome = { status: TASK_STATUS.FAILED, reason: 'released:max-attempts' };
    }
    const cleanReason = reasonText(reason);
    const atIso = new Date(atMs).toISOString();
    const updated = {
      ...task,
      status: outcome.status,
      owner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      reason: cleanReason || outcome.reason,
      updatedAt: atIso
    };
    const next = new Map(tasks);
    next.set(task.taskKey, updated);
    const res = commit(next, atMs, { leaseHeld: true, reason: 'worker.release' });
    if (!res.ok) {
      return {
        ok: false, reason: 'state-write-failed', error: res.error, code: res.code, task: copyTask(task)
      };
    }
    emitTask('task.released', updated, {
      reason: cleanReason || outcome.reason,
      previousOwner: workerId
    });
    return { ok: true, changed: true, status: outcome.status, task: copyTask(updated) };
  }

  /**
   * 回收过期租约（一次写盘）。
   * 可重试未超限 → queued；超限 → failed；不可逆 → awaiting-human。
   * 终态/未过期/非活跃态不动。
   */
  async function expireLeases() {
    const atMs = clock();
    const atIso = new Date(atMs).toISOString();
    const next = new Map(tasks);
    const expired = [];
    for (const task of tasks.values()) {
      if (!isActiveStatus(task.status)) continue;
      if (!isLeaseExpired(task, atMs)) continue;
      const outcome = expiryOutcome(task);
      const updated = {
        ...task,
        status: outcome.status,
        owner: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        reason: outcome.reason,
        updatedAt: atIso
      };
      next.set(task.taskKey, updated);
      expired.push({ task: updated, previousOwner: task.owner, reason: outcome.reason });
    }
    if (!expired.length) {
      return { ok: true, changed: false, count: 0, expired: [] };
    }
    const res = commit(next, atMs, { leaseHeld: true, reason: 'controller.expireLeases' });
    if (!res.ok) {
      return {
        ok: false, changed: false, count: 0, expired: [],
        reason: 'state-write-failed', error: res.error, code: res.code
      };
    }
    for (const item of expired) {
      emitTask('lease.expired', item.task, {
        reason: item.reason,
        previousOwner: item.previousOwner
      });
    }
    return {
      ok: true,
      changed: true,
      count: expired.length,
      expired: expired.map(item => copyTask(item.task))
    };
  }

  function countStatuses(map) {
    const counts = {
      total: 0,
      queued: 0,
      leased: 0,
      running: 0,
      paused: 0,
      awaitingHuman: 0,
      done: 0,
      failed: 0,
      blocked: 0
    };
    for (const task of map.values()) {
      counts.total += 1;
      switch (task.status) {
        case TASK_STATUS.QUEUED: counts.queued += 1; break;
        case TASK_STATUS.LEASED: counts.leased += 1; break;
        case TASK_STATUS.RUNNING: counts.running += 1; break;
        case TASK_STATUS.PAUSED: counts.paused += 1; break;
        case TASK_STATUS.AWAITING_HUMAN: counts.awaitingHuman += 1; break;
        case TASK_STATUS.DONE: counts.done += 1; break;
        case TASK_STATUS.FAILED: counts.failed += 1; break;
        case TASK_STATUS.BLOCKED: counts.blocked += 1; break;
        default: break;
      }
    }
    return counts;
  }

  /** 状态副本：不可变引用；修改返回对象不影响控制器 */
  function snapshot() {
    return {
      version: STATE_VERSION,
      runId: id,
      updatedAt: lastUpdatedAt,
      counts: countStatuses(tasks),
      tasks: [...tasks.values()].map(copyTask),
      recovery: lastRecovery ? copyJson(lastRecovery) : null
    };
  }

  return {
    runId: id,
    dir: resolvedDir,
    stateFile,
    leaseTtlMs,
    enqueue,
    claim,
    start,
    heartbeat,
    complete,
    fail,
    pause,
    release,
    expireLeases,
    snapshot,
    get recovery() { return lastRecovery ? copyJson(lastRecovery) : null; },
    get lastError() { return lastError; }
  };
}

export default createController;
