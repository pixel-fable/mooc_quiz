/**
 * packages/control/journal.mjs —— Event/Evidence 运行账本（追加日志 + 原子摘要）
 *
 * 为什么单独一层：
 *   - 事件是"已发生事实"，只能追加，不能覆盖历史（设计 §5.4）；
 *   - 证据来自 verify 端口产生的 value，和事件分开落盘，便于复核；
 *   - run.json 是摘要/投影，原子写（临时文件 + rename），中途崩不坏。
 *
 * 纪律（Phase 0B 任务卡 §3.1）：
 *   1. 写日志失败绝不能改变主控制结果：所有 I/O 都 catch 后告警，不抛出；
 *   2. 不记录密码/token/答案全文；敏感字段统一脱敏，长字符串截断；
 *   3. runId 文件系统安全；事件每行带 runId/seq/at/type；
 *   4. 没有 verify value 的业务不编造证据。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 默认运行根目录：<仓库>/artifacts/runs（相对当前工作目录，和 state.json 同约定） */
export const DEFAULT_RUNS_DIR = path.resolve('artifacts', 'runs');
export const RUN_FILE = 'run.json';
export const EVENTS_FILE = 'events.jsonl';
export const EVIDENCE_FILE = 'evidence.jsonl';
export const MAX_STRING_LENGTH = 1000;

/** 敏感字段名（事件/证据里遇到就脱敏） */
const SENSITIVE_KEY = /(?:pass(?:word|wd)?|pwd|token|secret|cookie|authorization|api[_-]?key|credential|session|answer)/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function messageOf(err) {
  return String((err && err.message) || err);
}

function warnSafe(warn, message) {
  try {
    if (typeof warn === 'function') warn(message);
  } catch (_) { /* 告警失败也不能影响主流程 */ }
}

function toSafeDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? new Date() : value;
  if (typeof value === 'number' || typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 运行 ID：r-YYYYMMDD-HHmmss-xxxx（只含字母数字和短横线，文件系统安全）
 * @param {Date|number|string} [when]
 * @param {() => number} [rand]
 */
export function createRunId(when = new Date(), rand = Math.random) {
  const d = toSafeDate(when);
  const ts = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`
    + `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  let r = 0;
  try { r = Number(rand()); } catch (_) { r = Math.random(); }
  if (!Number.isFinite(r)) r = 0;
  r = Math.min(0.999999, Math.max(0, r));
  const suffix = Math.floor(r * 0x10000).toString(16).padStart(4, '0');
  return `r-${ts}-${suffix}`;
}

function safeRunId(id) {
  const s = String(id == null ? '' : id).trim();
  // 只接受文件系统安全的形状；不接受就生成新的
  return /^[A-Za-z0-9._-]{1,120}$/.test(s) ? s : '';
}

/**
 * 脱敏 + 截断：事件/证据只保留必要字段，绝不落密码/token/答案全文。
 * 对数组限长、对象限深、循环引用保护；不修改入参。
 * @param {any} value
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 */
export function sanitizeForJournal(value, depth = 0, seen = new WeakSet()) {
  if (value == null) return value;
  const t = typeof value;
  if (t === 'string') {
    return value.length > MAX_STRING_LENGTH
      ? `${value.slice(0, MAX_STRING_LENGTH)}…[+${value.length - MAX_STRING_LENGTH}]`
      : value;
  }
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (t === 'boolean') return value;
  if (t === 'bigint') return String(value);
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
  if (depth >= 6) return '[depth-limit]';
  if (t === 'object') {
    if (value instanceof Date) return toSafeDate(value).toISOString();
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const out = value.slice(0, 50).map(v => sanitizeForJournal(v, depth + 1, seen));
        if (value.length > 50) out.push(`[+${value.length - 50} more]`);
        return out;
      }
      const out = {};
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) continue;
        if (SENSITIVE_KEY.test(key)) { out[key] = '[redacted]'; continue; }
        const v = sanitizeForJournal(value[key], depth + 1, seen);
        if (v !== undefined) out[key] = v;
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

/**
 * 创建运行账本。
 *
 * 用法：
 *   const j = createJournal({ meta: { engine: 'framework' } });
 *   j.start();
 *   j.event({ type: 'task.start', ... });
 *   j.finish({ ok: true, total: 1, done: 1, failed: 0 });
 *
 * 所有方法都保证不抛异常；写入失败只向 warn 回调告警。
 *
 * @param {{
 *   runId?: string,
 *   runsDir?: string,
 *   runDir?: string,
 *   meta?: object,
 *   now?: () => Date|number|string,
 *   warn?: (message: string) => void
 * }} [opts]
 */
export function createJournal({
  runId,
  runsDir = DEFAULT_RUNS_DIR,
  runDir,
  meta = {},
  now = () => new Date(),
  warn = message => { try { console.warn(message); } catch (_) {} }
} = {}) {
  let id = safeRunId(runId);
  if (!id && runDir) id = safeRunId(path.basename(String(runDir)));
  if (!id) id = createRunId();
  const dir = runDir ? path.resolve(String(runDir)) : path.join(path.resolve(String(runsDir)), id);

  const safeMeta = sanitizeForJournal(meta && typeof meta === 'object' ? meta : {}) || {};
  let metaFields = { ...safeMeta };

  let seq = 0;
  let evidenceSeq = 0;
  let started = false;
  let finished = false;
  let startedAt = null;
  let endedAt = null;
  let updatedAt = null;
  let status = 'running';
  let lastStep = null;
  let finalFields = {};
  let dirReady = false;

  /** @type {Map<string, string>} */
  const taskStates = new Map();

  function nowIso() {
    try {
      return toSafeDate(typeof now === 'function' ? now() : new Date()).toISOString();
    } catch (_) {
      return new Date().toISOString();
    }
  }

  function ensureDir() {
    if (!dirReady) {
      fs.mkdirSync(dir, { recursive: true });
      dirReady = true;
    }
  }

  function file(name) {
    return path.join(dir, name);
  }

  function appendJsonl(name, obj) {
    try {
      ensureDir();
      fs.appendFileSync(file(name), JSON.stringify(obj) + '\n', 'utf8');
      return true;
    } catch (e) {
      warnSafe(warn, `journal 写入 ${name} 失败（不影响主流程）：${messageOf(e)}`);
      return false;
    }
  }

  function counters() {
    const out = { total: taskStates.size, done: 0, failed: 0, awaitingHuman: 0, paused: 0, running: 0 };
    for (const state of taskStates.values()) {
      if (state === 'done') out.done++;
      else if (state === 'failed') out.failed++;
      else if (state === 'awaiting-human') out.awaitingHuman++;
      else if (state === 'paused') out.paused++;
      else out.running++;
    }
    return out;
  }

  function buildRunBody() {
    return {
      ...metaFields,
      runId: id,
      status,
      startedAt: startedAt || updatedAt || nowIso(),
      updatedAt: updatedAt || startedAt || null,
      ...(endedAt ? { endedAt } : {}),
      ...counters(),
      ...(lastStep ? { lastStep } : {}),
      ...finalFields
    };
  }

  function writeRun() {
    try {
      ensureDir();
      const body = buildRunBody();
      const target = file(RUN_FILE);
      const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
      const text = JSON.stringify(body, null, 2) + '\n';
      fs.writeFileSync(tmp, text, 'utf8');
      try {
        fs.renameSync(tmp, target);
      } catch (_) {
        try { fs.copyFileSync(tmp, target); } finally { try { fs.unlinkSync(tmp); } catch (__) {} }
      }
      return body;
    } catch (e) {
      warnSafe(warn, `journal 写入 ${RUN_FILE} 失败（不影响主流程）：${messageOf(e)}`);
      return null;
    }
  }

  function start(extraMeta) {
    try {
      if (started) return buildRunBody();
      started = true;
      startedAt = nowIso();
      updatedAt = startedAt;
      if (extraMeta && typeof extraMeta === 'object') {
        const safeExtra = sanitizeForJournal(extraMeta) || {};
        metaFields = { ...metaFields, ...safeExtra };
      }
      return writeRun();
    } catch (e) {
      warnSafe(warn, `journal 启动失败（不影响主流程）：${messageOf(e)}`);
      return null;
    }
  }

  /**
   * 追加一条证据。一般由 verfiy 产生的 value 自动写入；也可显式调用。
   * @param {object} record
   */
  function evidence(record) {
    try {
      if (!started) start();
      if (!record || typeof record !== 'object') return null;
      evidenceSeq += 1;
      const safe = sanitizeForJournal(record) || {};
      const idFallback = `ev-${id}-${String(evidenceSeq).padStart(4, '0')}`;
      const item = {
        ...safe,
        id: typeof safe.id === 'string' && safe.id ? safe.id : idFallback,
        runId: id,
        at: nowIso(),
        seq: evidenceSeq
      };
      appendJsonl(EVIDENCE_FILE, item);
      return item;
    } catch (e) {
      warnSafe(warn, `journal 证据写入失败（不影响主流程）：${messageOf(e)}`);
      return null;
    }
  }

  /**
   * 追加一条事件。每行形状：{runId, seq, at, type, ...原始事件}
   * @param {object} rawEvent
   */
  function event(rawEvent) {
    try {
      if (!started) start();
      if (!rawEvent || typeof rawEvent !== 'object') return null;
      const safe = sanitizeForJournal(rawEvent) || {};
      const type = typeof safe.type === 'string' && safe.type ? safe.type : 'unknown';
      const rest = {};
      for (const key of Object.keys(safe)) {
        if (key === 'runId' || key === 'seq' || key === 'at' || key === 'type') continue;
        rest[key] = safe[key];
      }
      seq += 1;
      const at = nowIso();
      const line = { runId: id, seq, at, type, ...rest };
      appendJsonl(EVENTS_FILE, line);
      updatedAt = at;

      if (type === 'task.start' && rest.task != null) {
        taskStates.set(String(rest.task), 'running');
        if (!finished) writeRun();
      } else if (type === 'task.end' && rest.task != null) {
        taskStates.set(String(rest.task), String(rest.state || 'failed'));
        // 证据只来自 verify 产生的 value；没有 value 不编造
        if (rest.value !== undefined) {
          evidence({
            task: rest.task,
            state: rest.state,
            kind: 'verify',
            source: 'verify',
            value: rest.value,
            eventSeq: seq
          });
        }
        if (!finished) writeRun();
      } else if (type === 'step.start' || type === 'step.ok' || type === 'step.error') {
        lastStep = {
          step: rest.step == null ? '' : String(rest.step),
          task: rest.task == null ? '' : String(rest.task),
          type,
          at,
          ...(rest.ms !== undefined ? { ms: rest.ms } : {}),
          ...(rest.message !== undefined ? { message: rest.message } : {})
        };
      }
      return line;
    } catch (e) {
      warnSafe(warn, `journal 事件写入失败（不影响主流程）：${messageOf(e)}`);
      return null;
    }
  }

  /**
   * 写入运行结束摘要（幂等；第一次生效）。
   * @param {object} summary  runPipeline 的 report 或 { ok:false, error }
   */
  function finish(summary = {}) {
    try {
      if (!started) start();
      if (finished) return buildRunBody();
      const s = summary && typeof summary === 'object' ? (sanitizeForJournal(summary) || {}) : {};
      const err = s.error != null ? String(s.error) : null;
      const ok = err ? false : (typeof s.ok === 'boolean' ? s.ok : true);
      status = err ? 'error' : (ok ? 'done' : 'failed');
      const final = { ok };
      const KEYS = [
        'total', 'done', 'failed', 'awaitingHuman', 'paused', 'running',
        'skippedDone', 'blockedByQuota', 'discovered', 'refused',
        'engine', 'task', 'dry', 'attempted', 'units'
      ];
      for (const key of KEYS) {
        if (s[key] !== undefined) final[key] = s[key];
      }
      if (err) final.error = err;
      // 报告没给的计数用事件流兜底（例如提前失败只有 task.start）
      const c = counters();
      for (const key of ['total', 'done', 'failed', 'awaitingHuman', 'paused']) {
        if (final[key] === undefined) final[key] = c[key];
      }
      endedAt = nowIso();
      updatedAt = endedAt;
      finalFields = final;
      finished = true;
      return writeRun();
    } catch (e) {
      warnSafe(warn, `journal 结束摘要写入失败（不影响主流程）：${messageOf(e)}`);
      return null;
    }
  }

  function getRun() {
    try { return buildRunBody(); } catch (_) { return null; }
  }

  return {
    runId: id,
    runDir: dir,
    eventsFile: file(EVENTS_FILE),
    evidenceFile: file(EVIDENCE_FILE),
    runFile: file(RUN_FILE),
    start,
    event,
    evidence,
    finish,
    getRun,
    isStarted: () => started,
    isFinished: () => finished,
    /** 当前已写入事件序号（只读） */
    get seq() { return seq; },
    get evidenceSeq() { return evidenceSeq; },
    get status() { return status; }
  };
}
