/**
 * packages/core/actual-host.mjs —— 把宿主（ports.verify / file host）接到 actual 适配器
 *
 * 只做三件事（全部只读，不写平台、不写文件、不点页面）：
 *   1. ports.verify → collectActual 的 sources/verify（每个任务一个）；
 *   2. file host 上的证据记录（evidence.jsonl / JSON）→ collectActual 的 evidence，
 *      等价于 actualFromEvidence；
 *   3. file host 上的可复核产物（stat 出 isFile 且 size>0 的文件）→ 一个 read source。
 *
 * 纪律：
 *   - 只认可复核证据：视频读数（ended + duration + ct）、文件（路径 + size/hash）、
 *     测验（missFill/missPick/blocks）；判定规则完全复用 actual.mjs，本文件不另造词；
 *   - learned / state.done / 空结果 / 抛错一律不认完成（交给 collectActual 归 unknown）；
 *   - 读不了的文件（缺失/坏 JSON/坏行/路径越界）只降级为“没有证据”，绝不抛出。
 */

import { taskKey, actualDoneSet } from './reconcile.mjs';
import { collectActual, actualFromEvidence, UNKNOWN_REASONS } from './actual.mjs';

/** file host 上默认证据文件（journal 的 EVIDENCE_FILE 同名） */
export const DEFAULT_EVIDENCE_PATH = 'evidence.jsonl';

function isPlainObject(value) {
  return !!value && typeof value === 'object'
    && !Array.isArray(value)
    && !(value instanceof Set)
    && !(value instanceof Map);
}

function keyOfTask(task) {
  if (typeof task === 'string') return task.trim();
  if (!isPlainObject(task)) return '';
  try { return taskKey(task); } catch (_) { return ''; }
}

/**
 * 把 ports.verify 包装成 collectActual 的 sources。
 * 端口不存在/不是函数时返回空 Map（调用方得到 no-source，而不是抛错）。
 *
 * @param {{verify?: Function}} ports
 * @param {Array<object|string>} tasks
 * @returns {Map<string,{verify:Function}>}
 */
export function actualSourcesFromPorts(ports, tasks = []) {
  const out = new Map();
  const verify = ports && typeof ports.verify === 'function' ? ports.verify : null;
  if (!verify) return out;
  const list = Array.isArray(tasks) ? tasks : [];
  for (const task of list) {
    const key = keyOfTask(task);
    if (!key || out.has(key)) continue;
    out.set(key, {
      // 原样转发端口回读；端口抛错 / 超时由 collectActual 归类为 unknown
      verify: (t) => verify.call(ports, t)
    });
  }
  return out;
}

/**
 * 解析证据文本（JSONL 为主；也接受整份 JSON 数组 / {evidence:[]} / {records:[]} / 单条对象）。
 * 坏行跳过并计数；不抛。
 *
 * @param {string} text
 * @returns {{records:Array<object>, badLines:number}}
 */
export function parseEvidenceText(text) {
  const out = { records: [], badLines: 0 };
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  if (!raw.trim()) return out;

  // 整份 JSON（数组 / 包装对象 / 单条记录）优先
  try {
    const whole = JSON.parse(raw);
    if (Array.isArray(whole)) {
      out.records = whole.filter(v => v && typeof v === 'object');
      if (out.records.length < whole.length) out.badLines += whole.length - out.records.length;
      return out;
    }
    if (isPlainObject(whole)) {
      if (Array.isArray(whole.evidence)) { out.records = whole.evidence; return out; }
      if (Array.isArray(whole.records)) { out.records = whole.records; return out; }
      out.records = [whole];
      return out;
    }
  } catch (_) { /* 不是整份 JSON → 按 JSONL 逐行读 */ }

  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object' && !Array.isArray(v)) out.records.push(v);
      else out.badLines++;
    } catch (_) {
      out.badLines++;
    }
  }
  return out;
}

/**
 * 从 file host 读证据记录（只用只读能力：exists / readText / stat）。
 * 缺失/越界/不可读一律返回空记录 + 原因，不抛。
 *
 * @param {object} fileHost createFileHost 形状 { exists?, readText, stat? }
 * @param {{path?: string}} [opts]
 * @returns {{ok:boolean, missing:boolean, path:string, records:Array<object>, badLines:number, error?:string}}
 */
export function readHostEvidence(fileHost, { path = DEFAULT_EVIDENCE_PATH } = {}) {
  const rel = String(path == null ? DEFAULT_EVIDENCE_PATH : path);
  const out = { ok: false, missing: false, path: rel, records: [], badLines: 0 };
  if (!fileHost || typeof fileHost.readText !== 'function') {
    out.error = 'invalid-host';
    return out;
  }
  let text;
  try {
    if (typeof fileHost.exists === 'function' && !fileHost.exists(rel)) {
      out.ok = true;
      out.missing = true;
      return out;
    }
    text = fileHost.readText(rel);
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT') {
      out.ok = true;
      out.missing = true;
      return out;
    }
    out.error = String((err && err.message) || err).slice(0, 300);
    return out;
  }
  const parsed = parseEvidenceText(text);
  out.ok = true;
  out.records = parsed.records;
  out.badLines = parsed.badLines;
  return out;
}

/**
 * file host 上的可复核产物：stat 出来 isFile 且 size>0 才返回读数，否则 null。
 * 路径越界/不存在/目录/0 字节都不认（只读，不写）。
 *
 * @param {object} fileHost
 * @param {string} relPath
 * @returns {{file:string, size:number}|null}
 */
export function fileHostArtifact(fileHost, relPath) {
  const rel = typeof relPath === 'string' ? relPath.trim() : '';
  if (!fileHost || typeof fileHost.stat !== 'function' || !rel) return null;
  let st;
  try { st = fileHost.stat(rel); } catch (_) { return null; }
  if (!st || st.isFile === false) return null;
  const size = Number(st.size);
  if (!Number.isFinite(size) || size <= 0) return null;
  return { file: rel, size };
}

/**
 * 把 file host 上的一个产物包装成 collectActual 的 source（read 模式）。
 * 返回 {} 时实际态为 unknown（no-verifiable-evidence），不会猜完成。
 *
 * @param {object} fileHost
 * @param {string} relPath
 * @returns {{read:Function}}
 */
export function hostArtifactSource(fileHost, relPath) {
  return {
    read: () => {
      const art = fileHostArtifact(fileHost, relPath);
      return art || {};
    }
  };
}

/** 把 sources（Map/普通对象）复制成 Map，便于与端口回读合并 */
function toSourceMap(sources) {
  const map = new Map();
  if (sources instanceof Map) {
    for (const [key, value] of sources) {
      const k = String(key == null ? '' : key);
      if (k) map.set(k, value);
    }
  } else if (isPlainObject(sources)) {
    for (const key of Object.keys(sources)) map.set(key, sources[key]);
  }
  return map;
}

function toRecordList(records) {
  if (records === undefined || records === null) return [];
  if (Array.isArray(records)) return records.slice();
  return [records];
}

/**
 * 组合宿主回读并采集 actual：
 *   evidence 记录（入参 + file host）优先；其余任务用显式 sources；
 *   没给 sources 时才自动用 ports.verify 补齐；
 *   最终全部交给 collectActual（异常/空读/矛盾 → unknown，绝不猜完成）。
 *
 * @param {{
 *   tasks?: Array<object|string>,
 *   ports?: {verify?:Function},
 *   sources?: Map<string,Function|{read?:Function, verify?:Function}>|object,
 *   evidence?: Array<object>|object,
 *   fileHost?: object,
 *   evidencePath?: string,
 *   read?: Function,
 *   verify?: Function,
 *   timeoutMs?: number,
 *   now?: any,
 *   includePortVerify?: boolean
 * }} [opts]
 * @returns {Promise<{done:Set<string>, unknown:Array, evidence:Array<object>, hostEvidence?:object}>}
 */
export async function collectHostActual({
  tasks = [],
  ports,
  sources,
  evidence,
  fileHost,
  evidencePath = DEFAULT_EVIDENCE_PATH,
  read,
  verify,
  timeoutMs,
  now,
  includePortVerify = true
} = {}) {
  const sourceMap = toSourceMap(sources);
  // 显式 sources 是权威来源；没给 sources 时才用 ports.verify 自动补齐
  if (includePortVerify && sourceMap.size === 0) {
    for (const [key, entry] of actualSourcesFromPorts(ports, tasks)) {
      sourceMap.set(key, entry);
    }
  }

  const records = toRecordList(evidence);
  let hostEvidence;
  if (fileHost) {
    hostEvidence = readHostEvidence(fileHost, { path: evidencePath });
    for (const record of hostEvidence.records) records.push(record);
  }

  const actual = await collectActual({
    tasks,
    sources: sourceMap.size ? sourceMap : undefined,
    read,
    verify,
    evidence: records,
    timeoutMs,
    now
  });

  if (hostEvidence) {
    actual.hostEvidence = {
      ok: hostEvidence.ok,
      missing: hostEvidence.missing,
      path: hostEvidence.path,
      records: hostEvidence.records.length,
      badLines: hostEvidence.badLines,
      ...(hostEvidence.error ? { error: hostEvidence.error } : {})
    };
  }
  return actual;
}

/**
 * 给 report / CLI / HMI 用的 actual 摘要（只读、不抛）。
 * done 键来自 reconcile.actualDoneSet 同一口径；unknown 保留 reason/detail。
 *
 * @param {any} actual collectActual 结果或 reconcile 可接受的 actual
 * @param {{mode?: 'collected'|'provided'}} [opts]
 */
export function summarizeActual(actual, { mode = 'collected' } = {}) {
  let doneSet = null;
  try { doneSet = actualDoneSet(actual); } catch (_) { doneSet = null; }
  const done = doneSet ? [...doneSet].map(String).sort() : [];
  const rawUnknown = actual && Array.isArray(actual.unknown) ? actual.unknown : [];
  const unknown = [];
  for (const item of rawUnknown) {
    if (!isPlainObject(item)) continue;
    const entry = {
      taskKey: String(item.taskKey == null ? '' : item.taskKey),
      reason: String(item.reason == null ? '' : item.reason)
    };
    if (item.detail !== undefined) entry.detail = String(item.detail).slice(0, 300);
    unknown.push(entry);
  }
  const unknownReasons = {};
  for (const item of unknown) {
    unknownReasons[item.reason] = (unknownReasons[item.reason] || 0) + 1;
  }
  const evidenceCount = actual && Array.isArray(actual.evidence) ? actual.evidence.length : 0;
  return {
    mode,
    done,
    doneCount: done.length,
    unknown,
    unknownCount: unknown.length,
    unknownReasons,
    evidenceCount
  };
}

/** 便于宿主在异常兜底时构造一个“全部 unknown”的 actual（不猜完成） */
export function emptyActualWithUnknown(reason, detail, tasks = []) {
  const unknown = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const taskKeyValue = keyOfTask(task);
    if (!taskKeyValue) continue;
    unknown.push({ taskKey: taskKeyValue, reason, ...(detail ? { detail: String(detail).slice(0, 300) } : {}) });
  }
  return { done: new Set(), unknown, evidence: [] };
}

export { actualFromEvidence, UNKNOWN_REASONS };
export default {
  DEFAULT_EVIDENCE_PATH,
  actualSourcesFromPorts,
  parseEvidenceText,
  readHostEvidence,
  fileHostArtifact,
  hostArtifactSource,
  collectHostActual,
  summarizeActual,
  emptyActualWithUnknown,
  actualFromEvidence,
  UNKNOWN_REASONS
};
