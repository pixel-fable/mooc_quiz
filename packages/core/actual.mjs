/**
 * packages/core/actual.mjs —— 平台实际态适配器（只读、纯、可注入）
 *
 * 目的：把「平台/文件的可复核回读」变成 `reconcile({ actual })` 能吃的完成集。
 * 本文件不依赖浏览器、不读写文件、不发网络请求，只做四件事：
 *   1. 调用宿主注入的 read/verify 函数（每个任务一个）；
 *   2. 或从已有证据记录里映射完成；
 *   3. 只把能复核到完成证据的任务放进 done；
 *   4. 其余（抛错/超时/空回读/字段不完整/明确未完成）一律进 unknown，不猜 done。
 *
 * 输入（二选一或组合）：
 *   - tasks: 任务列表（与 reconcile 相同：{ unit, type, cid } 或 taskKey 字符串）；
 *   - sources: Map 或普通对象，taskKey → 函数或 { read?, verify? }；
 *             entry 直接给函数时按 verify（可信终局判定）处理；
 *   - read / verify: 兜底函数，签名 (task, taskKey) => 回读值或 Promise；
 *             同一任务优先用 sources 里的 verify，其次 sources 里的 read，
 *             再其次兜底 verify，最后兜底 read；
 *   - evidence: 证据记录数组（见下，也接受单条记录）；
 *   - timeoutMs: 单任务回读超时（默认 10000ms；<=0 或非有限数表示不设超时）；
 *   - now: 注入时钟，仅用于给输出证据补 `at`。
 *
 * 回读函数契约：
 *   verify（可信终局判定）可返回：
 *     - 'ok' / 'done' / 'completed' / 'complete'；
 *     - { event:'ok' }、{ ok:true }、{ done:true }、{ verified:true }；
 *     - 或带可复核字段的对象（见「可复核完成字段」），其内层 value 的
 *       ok/event/done/verified 也算 verify 判定。
 *   read（状态快照）只认可复核字段，必须至少满足下面一类，只有 { done:true }
 *   或 { ok:true } 不算（read 不做终局判定）：
 *     - 视频：{ ended:true, duration>0, ct>=duration-1 }（ct 也可用 currentTime）；
 *     - 文件：{ file|path|rawRef } 且 (size>0 或 hash/sha256 非空)；
 *     - 测验：{ missFill:0, missPick:0 }（给了 blocks 时必须 >0）。
 *   任一来源的结果里出现 ok:false / done:false / verified:false / success:false /
 *   event 非 'ok' / state(或 status) 非完成态 → 直接 unknown；
 *   带可复核字段却与 verify 的 ok 判定矛盾时也不认（fail-closed）。
 *
 * 证据记录契约（只认 platform / verify / file 三种 kind）：
 *   - taskKey 或 task 必须是非空字符串；
 *   - kind 只能出现 verify|platform|file；kind=verify 时 state 必须为 'done'；
 *     只要 state 出现就必须是 'done'；
 *   - 完成字段可以放在记录顶层，也可以放在 value / detail / readback /
 *     observation / evidence / result / facts 里；
 *   - 字段判据同上（视频读数 / 文件路径+大小或哈希 / 测验未填未选）；
 *   - 只保留路径、哈希、大小、时长、读数等可复核元数据，丢弃其它字段。
 *
 * 输出（reconcile({ actual }) 的可选入参格式）：
 *   {
 *     done: Set<string>,                          // 完成 taskKey
 *     unknown: Array<{taskKey, reason, detail?}>, // 未确认的任务及原因
 *     evidence: Array<object>                     // 被采信的证据（可复核元数据）
 *   }
 *   reconcile.actualDoneSet 会读取 done（Set）；unknown / evidence 仅供宿主、
 *   HMI 与审计使用。
 */

import { taskKey } from './reconcile.mjs';

/** 单任务回读默认超时（毫秒） */
export const DEFAULT_TIMEOUT_MS = 10000;

/** unknown 的固定原因（宿主/HMI 可据此分类，不要在别处另造词） */
export const UNKNOWN_REASONS = Object.freeze({
  NO_SOURCE: 'no-source',
  NO_READBACK: 'no-readback',
  TIMEOUT: 'timeout',
  EXCEPTION: 'exception',
  NOT_DONE: 'not-done',
  STATE_NOT_DONE: 'state-not-done',
  NO_VERIFIABLE_EVIDENCE: 'no-verifiable-evidence',
  VERDICT_CONTRADICTS: 'verdict-contradicts-readback',
  INVALID_RECORD: 'invalid-record',
  MISSING_TASK_KEY: 'missing-task-key',
  UNSUPPORTED_KIND: 'unsupported-kind'
});

/** 证据记录允许的 kind（其余 kind 不参与完成判定） */
export const EVIDENCE_KINDS = Object.freeze(['verify', 'platform', 'file']);

const DONE_STATES = new Set(['done', 'ok', 'completed', 'complete', 'success', 'verified']);
const DONE_STRINGS = new Set(['ok', 'done', 'completed', 'complete']);

/** 证据输出里保留的可复核元数据字段（不含 taskKey/kind/source 等已单独设置的字段） */
const META_FIELDS = [
  'summary', 'rawRef', 'hash', 'sha256', 'file', 'path', 'size', 'bytes',
  'mime', 'contentType', 'via', 'duration', 'ct', 'currentTime', 'ended',
  'paused', 'hasVideo', 'missFill', 'missPick', 'blocks'
];

/** 内层 value 保留字段（含 kind/source/evidence，便于复核） */
const VALUE_FIELDS = [
  'kind', 'source', 'evidence', 'ok', 'summary', 'rawRef', 'hash', 'sha256',
  'file', 'path', 'size', 'bytes', 'mime', 'contentType', 'via', 'duration',
  'ct', 'currentTime', 'ended', 'paused', 'hasVideo', 'missFill', 'missPick',
  'blocks'
];

/** 证据记录身份字段（原样保留） */
const IDENTITY_FIELDS = ['id', 'runId', 'seq', 'eventSeq', 'attemptId'];

function isPlainObject(value) {
  return !!value && typeof value === 'object'
    && !Array.isArray(value)
    && !(value instanceof Set)
    && !(value instanceof Map);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function firstString(...values) {
  for (const value of values) {
    const s = nonEmptyString(value);
    if (s) return s;
  }
  return '';
}

function errorText(err) {
  const msg = (err && err.message) || (typeof err === 'string' ? err : '') || String(err || '');
  return String(msg).slice(0, 300);
}

function toIso(value) {
  let v = value;
  if (typeof v === 'function') {
    try { v = v(); } catch (_) { v = new Date(); }
  }
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? new Date().toISOString() : v.toISOString();
  }
  if (typeof v === 'number' || typeof v === 'string') {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function isEmptyResult(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
}

/**
 * 收集可能承载完成读数的对象：结果本身 + 内层字段。
 * 只读纯数据，不碰任何业务/账号/弱完成标记。
 */
function candidateFacts(value) {
  const out = [];
  const seen = new Set();
  const add = v => {
    if (isPlainObject(v) && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  };
  add(value);
  if (isPlainObject(value)) {
    for (const key of ['value', 'detail', 'readback', 'observation', 'evidence', 'result', 'facts']) {
      add(value[key]);
    }
    if (isPlainObject(value.value)) {
      for (const key of ['detail', 'readback', 'observation', 'facts', 'result']) {
        add(value.value[key]);
      }
    }
  }
  return out;
}

/** 单对象是否能证明完成；返回命中项或 null */
function readbackMatchOne(f) {
  if (!isPlainObject(f)) return null;

  // 视频：ended 且 ct >= duration - 1（与既有 verify 口径一致）
  const duration = Number(f.duration);
  const ct = Number(f.ct != null ? f.ct : f.currentTime);
  if (f.ended === true
    && Number.isFinite(duration) && duration > 0
    && Number.isFinite(ct) && ct >= duration - 1) {
    return { check: 'player-ended' };
  }

  // 文件：必须有路径，且 size>0 或哈希非空
  const file = firstString(f.file, f.path, f.rawRef);
  if (file) {
    const hasSize = f.size != null || f.bytes != null;
    const size = Number(f.size != null ? f.size : f.bytes);
    const hash = firstString(f.hash, f.sha256);
    if ((hasSize && Number.isFinite(size) && size > 0) || hash) {
      return { check: 'file-artifact' };
    }
  }

  // 测验：未填=0 且未选=0；给了 blocks 时必须 >0（页面确实有题）
  if (f.missFill != null && f.missPick != null) {
    const missFill = Number(f.missFill);
    const missPick = Number(f.missPick);
    if (Number.isFinite(missFill) && Number.isFinite(missPick)
      && missFill === 0 && missPick === 0) {
      if (f.blocks == null) return { check: 'quiz-readback' };
      const blocks = Number(f.blocks);
      if (Number.isFinite(blocks) && blocks > 0) return { check: 'quiz-readback' };
    }
  }

  return null;
}

function matchReadback(facts) {
  for (const f of facts) {
    const hit = readbackMatchOne(f);
    if (hit) return hit;
  }
  return null;
}

/** 是否带了任何「可复核读数」字段（用了做矛盾判定） */
function hasReadbackFields(facts) {
  const keys = ['ended', 'duration', 'ct', 'currentTime', 'file', 'path', 'rawRef',
    'size', 'bytes', 'hash', 'sha256', 'missFill', 'missPick'];
  return facts.some(f => keys.some(k => f[k] !== undefined));
}

/** 明确未完成/矛盾信号；空串表示没发现问题 */
function explicitNotDone(facts) {
  for (const f of facts) {
    if (f.ok === false || f.done === false || f.verified === false || f.success === false) {
      return UNKNOWN_REASONS.NOT_DONE;
    }
    if (typeof f.event === 'string' && f.event.trim() && f.event.trim().toLowerCase() !== 'ok') {
      return UNKNOWN_REASONS.NOT_DONE;
    }
    if (typeof f.state === 'string' && f.state.trim()
      && !DONE_STATES.has(f.state.trim().toLowerCase())) {
      return UNKNOWN_REASONS.STATE_NOT_DONE;
    }
    if (typeof f.status === 'string' && f.status.trim()
      && !DONE_STATES.has(f.status.trim().toLowerCase())) {
      return UNKNOWN_REASONS.STATE_NOT_DONE;
    }
  }
  return '';
}

function pickFields(source, keys) {
  const out = {};
  if (!isPlainObject(source)) return out;
  for (const key of keys) {
    const v = source[key];
    if (v === undefined) continue;
    if (typeof v === 'function' || typeof v === 'symbol') continue;
    out[key] = v;
  }
  return out;
}

function mergeMeta(out, source) {
  if (!isPlainObject(source)) return out;
  for (const key of META_FIELDS) {
    if (out[key] === undefined && source[key] !== undefined
      && typeof source[key] !== 'function' && typeof source[key] !== 'symbol') {
      out[key] = source[key];
    }
  }
  return out;
}

function pickValue(source) {
  const out = pickFields(source, VALUE_FIELDS);
  return Object.keys(out).length ? out : undefined;
}

/** 注入函数返回值的 verify 判定（顶层优先，其次内层 value） */
function verifyVerdict(value) {
  if (typeof value === 'string') {
    return DONE_STRINGS.has(value.trim().toLowerCase()) ? 'verify-verdict' : '';
  }
  if (typeof value === 'boolean') return value ? 'verify-verdict' : '';
  if (!isPlainObject(value)) return '';
  if (value.event === 'ok' || value.ok === true || value.done === true || value.verified === true) {
    return 'verify-verdict';
  }
  if (isPlainObject(value.value)) {
    const v = value.value;
    if (v.event === 'ok' || v.ok === true || v.done === true || v.verified === true) {
      return 'verify-verdict';
    }
  }
  return '';
}

/**
 * 判定一个注入函数的返回值。
 * @param {any} raw
 * @param {'read'|'verify'} mode
 * @returns {{done:boolean, hit?:{check:string}, reason?:string}}
 */
function classifyFunctionResult(raw, mode) {
  if (isEmptyResult(raw)) return { done: false, reason: UNKNOWN_REASONS.NO_READBACK };

  if (typeof raw === 'string') {
    if (mode === 'verify' && DONE_STRINGS.has(raw.trim().toLowerCase())) {
      return { done: true, hit: { check: 'verify-verdict' } };
    }
    return { done: false, reason: UNKNOWN_REASONS.NOT_DONE };
  }

  if (typeof raw === 'boolean') {
    if (mode === 'verify') {
      return raw
        ? { done: true, hit: { check: 'verify-verdict' } }
        : { done: false, reason: UNKNOWN_REASONS.NOT_DONE };
    }
    return { done: false, reason: UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE };
  }

  if (!isPlainObject(raw)) {
    return { done: false, reason: UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE };
  }

  const facts = candidateFacts(raw);
  const negative = explicitNotDone(facts);
  if (negative) return { done: false, reason: negative };

  const hit = matchReadback(facts);
  if (hit) return { done: true, hit };

  const hasFields = hasReadbackFields(facts);
  if (mode === 'verify') {
    const verdict = verifyVerdict(raw);
    if (verdict && !hasFields) return { done: true, hit: { check: verdict } };
    if (verdict && hasFields) {
      return { done: false, reason: UNKNOWN_REASONS.VERDICT_CONTRADICTS };
    }
  }
  return { done: false, reason: UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE };
}

/**
 * 判定一条证据记录（纯函数，不抛错）。
 * @param {any} record
 * @param {{now?: (() => Date|number|string)|Date|number|string}} [opts]
 * @returns {{done:boolean, taskKey:string, reason:string, checks?:string[], evidence?:object}}
 */
export function classifyEvidence(record, { now = () => new Date() } = {}) {
  if (!isPlainObject(record)) {
    return { done: false, taskKey: '', reason: UNKNOWN_REASONS.INVALID_RECORD };
  }
  const key = firstString(record.taskKey, record.task);
  if (!key) {
    return { done: false, taskKey: '', reason: UNKNOWN_REASONS.MISSING_TASK_KEY };
  }

  const kind = nonEmptyString(record.kind).toLowerCase();
  if (kind && !EVIDENCE_KINDS.includes(kind)) {
    return { done: false, taskKey: key, reason: UNKNOWN_REASONS.UNSUPPORTED_KIND };
  }
  if (record.state !== undefined && record.state !== 'done') {
    return { done: false, taskKey: key, reason: UNKNOWN_REASONS.STATE_NOT_DONE };
  }
  if (kind === 'verify' && record.state !== 'done') {
    return { done: false, taskKey: key, reason: UNKNOWN_REASONS.STATE_NOT_DONE };
  }

  const facts = candidateFacts(record);
  const negative = explicitNotDone(facts);
  if (negative) return { done: false, taskKey: key, reason: negative };

  const hit = matchReadback(facts);
  if (!hit) {
    return { done: false, taskKey: key, reason: UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE };
  }

  return {
    done: true,
    taskKey: key,
    reason: '',
    checks: [hit.check],
    evidence: evidenceFromRecord(record, key, hit, toIso(now))
  };
}

/** 把注入函数的成功结果整理成一条可审计证据 */
function evidenceFromResult(key, mode, raw, hit, at) {
  const out = {
    taskKey: key,
    task: key,
    kind: mode === 'verify' ? 'verify' : 'platform',
    source: mode === 'verify' ? 'verify' : 'read',
    at,
    ok: true,
    checks: [hit.check]
  };
  if (isPlainObject(raw)) {
    for (const field of IDENTITY_FIELDS) {
      if (raw[field] !== undefined) out[field] = raw[field];
    }
    mergeMeta(out, raw);
    if (isPlainObject(raw.value)) {
      const v = pickValue(raw.value);
      if (v) out.value = v;
    }
  }
  const facts = candidateFacts(raw);
  for (const f of facts) mergeMeta(out, f);
  if (!out.value) {
    for (const f of facts) {
      const v = pickValue(f);
      if (v) { out.value = v; break; }
    }
  }
  return out;
}

/** 把证据记录整理成一条只保留可复核元数据的证据 */
function evidenceFromRecord(record, key, hit, at) {
  const out = {
    taskKey: key,
    task: typeof record.task === 'string' && record.task ? record.task : key,
    kind: typeof record.kind === 'string' && record.kind ? record.kind : 'platform',
    at: record.at !== undefined ? record.at : at,
    ok: true,
    verdict: 'done',
    checks: [hit.check]
  };
  if (record.source !== undefined) out.source = record.source;
  if (record.state !== undefined) out.state = record.state;
  for (const field of IDENTITY_FIELDS) {
    if (record[field] !== undefined) out[field] = record[field];
  }
  mergeMeta(out, record);
  if (isPlainObject(record.value)) {
    const v = pickValue(record.value);
    if (v) out.value = v;
  }
  const facts = candidateFacts(record);
  for (const f of facts.slice(1)) mergeMeta(out, f);
  if (!out.value) {
    for (const f of facts) {
      const v = pickValue(f);
      if (v) { out.value = v; break; }
    }
  }
  return out;
}

/**
 * 扫描证据记录列表。内部用：保留被拒原因供 collectActual 使用。
 * @returns {{done:Set<string>, unknown:Array, evidence:Array, rejected:Map<string,string>}}
 */
function scanEvidence(records, now) {
  const list = Array.isArray(records)
    ? records
    : (isPlainObject(records) ? [records] : []);
  const done = new Set();
  const evidence = [];
  const rejected = new Map();
  const anonymous = [];

  for (const record of list) {
    let verdict;
    try {
      verdict = classifyEvidence(record, { now });
    } catch (err) {
      const key = isPlainObject(record) ? firstString(record.taskKey, record.task) : '';
      verdict = {
        done: false,
        taskKey: key,
        reason: UNKNOWN_REASONS.EXCEPTION,
        detail: errorText(err)
      };
    }
    if (verdict.done) {
      done.add(verdict.taskKey);
      evidence.push(verdict.evidence);
      continue;
    }
    const key = verdict.taskKey || '';
    if (key) {
      if (!rejected.has(key)) rejected.set(key, verdict.reason);
    } else if (!anonymous.some(u => u.reason === verdict.reason)) {
      anonymous.push({
        taskKey: '',
        reason: verdict.reason,
        ...(verdict.detail ? { detail: verdict.detail } : {})
      });
    }
  }

  const unknown = [];
  for (const [key, reason] of rejected) {
    if (!done.has(key)) unknown.push({ taskKey: key, reason });
  }
  for (const item of anonymous) unknown.push(item);
  return { done, unknown, evidence, rejected };
}

/**
 * 只从证据记录映射完成集（同步、纯函数）。
 *
 * @param {Array<object>|object} records journal evidence() 形状或设计 §8 形状
 * @param {{now?: (() => Date|number|string)|Date|number|string}} [opts]
 * @returns {{done:Set<string>, unknown:Array<{taskKey:string, reason:string, detail?:string}>, evidence:Array<object>}}
 */
export function actualFromEvidence(records, { now = () => new Date() } = {}) {
  const scan = scanEvidence(records, now);
  return { done: scan.done, unknown: scan.unknown, evidence: scan.evidence };
}

/** 归一化 sources：Map/对象 → Map<taskKey, {read?, verify?}> */
function normalizeSources(sources) {
  const map = new Map();
  const add = (key, entry) => {
    if (!key) return;
    if (typeof entry === 'function') {
      map.set(key, { verify: entry });
      return;
    }
    if (!isPlainObject(entry)) return;
    const cur = map.get(key) || {};
    if (typeof entry.verify === 'function') cur.verify = entry.verify;
    if (typeof entry.read === 'function') cur.read = entry.read;
    if (cur.verify || cur.read) map.set(key, cur);
  };
  if (sources instanceof Map) {
    for (const [key, value] of sources) add(String(key), value);
  } else if (isPlainObject(sources)) {
    for (const key of Object.keys(sources)) add(key, sources[key]);
  }
  return map;
}

/** 带超时的调用：同步异常、异步拒绝、超时都会转成 reject 交给上层分类 */
function withTimeout(factory, ms) {
  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      fn(value);
    };
    if (Number.isFinite(ms) && ms > 0) {
      timer = setTimeout(() => {
        const err = /** @type {Error & {code?: string}} */ (new Error('actual readback timeout'));
        err.code = 'ACTUAL_TIMEOUT';
        finish(reject, err);
      }, ms);
    }
    Promise.resolve().then(factory).then(
      value => finish(resolve, value),
      err => finish(reject, err)
    );
  });
}

/** 归一化任务键：允许任务对象或已算好的 taskKey 字符串 */
function normalizeTaskList(tasks) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(tasks) ? tasks : [];
  for (const item of list) {
    let key = '';
    let task = item;
    if (typeof item === 'string') {
      key = item.trim();
    } else if (isPlainObject(item)) {
      key = taskKey(item);
      task = item;
    }
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, task });
  }
  return out;
}

/**
 * 采集平台实际态：优先证据记录，其次按任务注入的 read/verify 函数。
 *
 * 每个任务最多调用一个函数（verify 优先于 read）；已由证据确认的不再调用。
 * 任何失败只影响该任务进入 unknown，不会让整个采集抛错。
 *
 * @param {{
 *   tasks?: Array<object|string>,
 *   sources?: Map<string, Function|{read?:Function, verify?:Function}>|object,
 *   read?: (task:any, taskKey:string) => any,
 *   verify?: (task:any, taskKey:string) => any,
 *   evidence?: Array<object>|object,
 *   timeoutMs?: number,
 *   now?: (() => Date|number|string)|Date|number|string
 * }} [opts]
 * @returns {Promise<{done:Set<string>, unknown:Array, evidence:Array<object>}>}
 */
export async function collectActual({
  tasks = [],
  sources,
  read,
  verify,
  evidence = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => new Date()
} = {}) {
  const scan = scanEvidence(evidence, now);
  const done = new Set(scan.done);
  const evidenceOut = scan.evidence.slice();
  const unknown = [];
  const taskList = normalizeTaskList(tasks);

  // 只给证据、没给任务：被拒记录也如实列入 unknown
  if (!taskList.length) {
    for (const item of scan.unknown) unknown.push(item);
    return { done, unknown, evidence: evidenceOut };
  }

  const sourceMap = normalizeSources(sources);
  const at = toIso(now);

  for (const { key, task } of taskList) {
    if (done.has(key)) continue;

    const entry = sourceMap.get(key) || {};
    /** @type {'read'|'verify'} */
    let mode = 'read';
    let fn = null;
    if (typeof entry.verify === 'function') { mode = 'verify'; fn = entry.verify; }
    else if (typeof entry.read === 'function') { mode = 'read'; fn = entry.read; }
    else if (typeof verify === 'function') { mode = 'verify'; fn = verify; }
    else if (typeof read === 'function') { mode = 'read'; fn = read; }

    if (!fn) {
      unknown.push({
        taskKey: key,
        reason: scan.rejected.get(key) || UNKNOWN_REASONS.NO_SOURCE
      });
      continue;
    }

    let raw;
    try {
      raw = await withTimeout(() => fn(task, key), timeoutMs);
    } catch (err) {
      if (err && err.code === 'ACTUAL_TIMEOUT') {
        unknown.push({ taskKey: key, reason: UNKNOWN_REASONS.TIMEOUT });
      } else {
        unknown.push({ taskKey: key, reason: UNKNOWN_REASONS.EXCEPTION, detail: errorText(err) });
      }
      continue;
    }

    let judged;
    try {
      judged = classifyFunctionResult(raw, mode);
    } catch (err) {
      judged = { done: false, reason: UNKNOWN_REASONS.EXCEPTION, detail: errorText(err) };
    }

    if (judged.done) {
      done.add(key);
      evidenceOut.push(evidenceFromResult(key, mode, raw, judged.hit, at));
    } else {
      unknown.push({
        taskKey: key,
        reason: judged.reason,
        ...(judged.detail ? { detail: judged.detail } : {})
      });
    }
  }

  return { done, unknown, evidence: evidenceOut };
}
