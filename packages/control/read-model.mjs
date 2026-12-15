/**
 * packages/control/read-model.mjs —— 运行账本的只读投影（给 HMI / 工具用）
 *
 * 纪律（Phase 0B 任务卡 §3.2）：
 *   1. 所有读取都容忍：目录不存在、文件缺失、坏行、半截写入；
 *   2. 最新 run 按 run.json.startedAt 选，缺失/坏了退回目录 mtime；
 *   3. 事件/证据只返回最近 N 条，防止 HMI 被大日志拖死；
 *   4. 无 run 时返回明确的空结果，绝不抛异常；
 *   5. 只读：本文件不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_RUNS_DIR, RUN_FILE, EVENTS_FILE, EVIDENCE_FILE } from './journal.mjs';
import {
  CONTROL_FILE_NAME,
  DEFAULT_COMMANDS_LIMIT,
  listCommands
} from './commands.mjs';
import { DEFAULT_ALARM_FILE } from './alarms.mjs';
import { DEFAULT_PERMIT_FILE } from './permits.mjs';
import { actualFromEvidence } from '../core/actual.mjs';

export { DEFAULT_RUNS_DIR };
export { DEFAULT_ALARM_FILE, DEFAULT_PERMIT_FILE };
export const DEFAULT_EVENTS_LIMIT = 500;
export const DEFAULT_EVIDENCE_LIMIT = 200;
export const DEFAULT_RUNS_LIMIT = 50;
export const DEFAULT_ALARMS_LIMIT = 200;
export const DEFAULT_PERMITS_LIMIT = 200;
export { DEFAULT_COMMANDS_LIMIT };

/**
 * 平台实际态只读投影（给 HMI / 工具用）：把运行证据记录映射为可复核完成摘要。
 * 只认可复核证据（视频读数 / 文件路径+size 或 hash / 测验 missFill/missPick/blocks）；
 * learned、state.done、空记录、坏记录一律不进 done。不写文件、不抛。
 *
 * @param {Array<object>|object} [records] evidence.jsonl 读出的记录
 * @returns {{ok:boolean, done:string[], doneCount:number, unknown:Array, unknownCount:number, evidenceCount:number, records:number}}
 */
export function projectActualEvidence(records = []) {
  const list = Array.isArray(records)
    ? records
    : (records && typeof records === 'object' ? [records] : []);
  let actual;
  try {
    actual = actualFromEvidence(list);
  } catch (_) {
    actual = { done: new Set(), unknown: [], evidence: [] };
  }
  const done = [...actual.done].map(String).sort();
  return {
    ok: true,
    done,
    doneCount: done.length,
    unknown: actual.unknown,
    unknownCount: actual.unknown.length,
    evidenceCount: actual.evidence.length,
    records: list.length
  };
}

function messageOf(err) {
  return String((err && err.message) || err);
}

function existsFile(file) {
  try { return fs.statSync(file).isFile(); } catch (_) { return false; }
}

/**
 * 读 JSON 文件；不存在/坏/半截都返回 null（不抛）
 * @param {string} file
 */
export function readJsonFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch (_) {
    return null;
  }
}

/**
 * 读 JSONL；坏行/空行跳过，不抛。
 * @param {string} file
 * @param {{limit?: number}} [opts]  limit 只返回最后 N 条（<=0 表示不限）
 * @returns {{items:any[], total:number, badLines:number, truncated:boolean, missing:boolean}}
 */
export function readJsonl(file, { limit = DEFAULT_EVENTS_LIMIT } = {}) {
  const out = { items: [], total: 0, badLines: 0, truncated: false, missing: false };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (_) {
    out.missing = true;
    return out;
  }
  const all = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const v = JSON.parse(text);
      if (v && typeof v === 'object') all.push(v);
      else out.badLines++;
    } catch (_) {
      out.badLines++;
    }
  }
  out.total = all.length;
  const n = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_EVENTS_LIMIT;
  const items = n > 0 && all.length > n ? all.slice(all.length - n) : all;
  out.items = items;
  out.truncated = items.length < all.length;
  return out;
}

/**
 * 读控制面列表文件（alarms.json / permits.json）：容忍缺失、坏 JSON、坏项。
 * 文件形状兼容裸数组与 { [key]: [...] }。不抛异常。
 * @param {string} file
 * @param {string} key
 */
function readControlListFile(file, key) {
  let resolved;
  try { resolved = path.resolve(String(file)); } catch (_) { resolved = String(file); }
  const out = { ok: true, missing: false, bad: 0, error: null, file: resolved, items: [] };
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e && e.code === 'ENOENT') { out.missing = true; return out; }
    out.ok = false;
    out.error = messageOf(e);
    return out;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    out.ok = false;
    out.error = messageOf(e);
    return out;
  }
  let list;
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed[key])) list = parsed[key];
  else { out.ok = false; out.error = 'unexpected-shape'; return out; }
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !item.id) { out.bad++; continue; }
    out.items.push({ ...item });
  }
  return out;
}

function toMsSafe(now) {
  try {
    const v = typeof now === 'function' ? now() : now;
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const ms = Date.parse(String(v));
    return Number.isFinite(ms) ? ms : Date.now();
  } catch (_) {
    return Date.now();
  }
}

/**
 * Alarm 只读投影（给 HMI / 工具用）。坏文件/缺失/坏项都不抛。
 * active = 尚未 reset 的报警（含已 ack 未 reset 的）。
 * @param {{file?: string, limit?: number}} [opts]
 */
export function projectAlarms({ file = DEFAULT_ALARM_FILE, limit = DEFAULT_ALARMS_LIMIT } = {}) {
  const read = readControlListFile(file, 'alarms');
  const items = read.items;
  const active = items.filter(a => !a.resetAt);
  const counts = { total: items.length, active: active.length, acked: 0, unackedCritical: 0 };
  for (const a of items) {
    if (a.ackAt) counts.acked++;
    if (a.severity === 'critical' && !a.ackAt && !a.resetAt) counts.unackedCritical++;
  }
  const n = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_ALARMS_LIMIT;
  const recent = n > 0 && items.length > n ? items.slice(items.length - n) : items;
  return {
    ok: read.ok,
    missing: read.missing,
    file: read.file,
    error: read.error,
    bad: read.bad,
    total: items.length,
    active,
    items: recent,
    truncated: recent.length < items.length,
    counts
  };
}

/**
 * Permit 只读投影（给 HMI / 工具用）。active 需未撤销、未使用、未过期。
 * @param {{file?: string, now?: (Date|number|string|(() => any)), limit?: number}} [opts]
 */
export function projectPermits({ file = DEFAULT_PERMIT_FILE, now = () => new Date(), limit = DEFAULT_PERMITS_LIMIT } = {}) {
  const read = readControlListFile(file, 'permits');
  const items = read.items;
  const ms = toMsSafe(now);
  const active = [];
  const counts = { total: items.length, active: 0, used: 0, revoked: 0, expired: 0 };
  for (const p of items) {
    if (p.usedAt) counts.used++;
    if (p.revokedAt) counts.revoked++;
    const exp = Date.parse(String(p.expiresAt));
    const isActive = !p.revokedAt && !p.usedAt && Number.isFinite(exp) && exp > ms;
    if (isActive) {
      counts.active++;
      active.push(p);
    } else if (!p.usedAt && !p.revokedAt) {
      counts.expired++;
    }
  }
  const n = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_PERMITS_LIMIT;
  const recent = n > 0 && items.length > n ? items.slice(items.length - n) : items;
  return {
    ok: read.ok,
    missing: read.missing,
    file: read.file,
    error: read.error,
    bad: read.bad,
    total: items.length,
    active,
    items: recent,
    truncated: recent.length < items.length,
    counts,
    asOf: new Date(ms).toISOString()
  };
}

/**
 * 从事件流推导计数/最近 step（只读、无副作用）；给 run.json 缺失时兜底。
 * @param {any[]} [events]
 */
export function summarizeEvents(events = []) {
  /** @type {Map<string,string>} */
  const tasks = new Map();
  let latestStep = null;
  let lastEvent = null;
  for (const e of events || []) {
    if (!e || typeof e !== 'object') continue;
    lastEvent = e;
    if (e.type === 'task.start' && e.task != null) {
      tasks.set(String(e.task), 'running');
    } else if (e.type === 'task.end' && e.task != null) {
      tasks.set(String(e.task), String(e.state || 'failed'));
    } else if (e.type === 'step.start' || e.type === 'step.ok' || e.type === 'step.error') {
      latestStep = {
        type: e.type,
        step: e.step == null ? '' : String(e.step),
        task: e.task == null ? '' : String(e.task),
        at: e.at || null,
        ...(e.ms !== undefined ? { ms: e.ms } : {}),
        ...(e.message !== undefined ? { message: e.message } : {})
      };
    }
  }
  const counts = { total: tasks.size, done: 0, failed: 0, awaitingHuman: 0, paused: 0, running: 0 };
  for (const state of tasks.values()) {
    if (state === 'done') counts.done++;
    else if (state === 'failed') counts.failed++;
    else if (state === 'awaiting-human') counts.awaitingHuman++;
    else if (state === 'paused') counts.paused++;
    else counts.running++;
  }
  return { counts, latestStep, lastEvent };
}

/** 目录里是否至少有一个账本文件（run.json / events / evidence） */
function hasRunFiles(dir) {
  return existsFile(path.join(dir, RUN_FILE))
    || existsFile(path.join(dir, EVENTS_FILE))
    || existsFile(path.join(dir, EVIDENCE_FILE));
}

/**
 * 找出候选 run 目录。兼容两种 --run-dir：
 *   - 运行根目录（里面是 r-... 子目录）
 *   - 单个 run 目录（顶层直接有 run.json / events.jsonl）
 * @param {string} runsDir
 * @returns {Array<{dir:string, name:string}>}
 */
function findRunDirs(runsDir) {
  const root = path.resolve(String(runsDir));
  let st;
  try { st = fs.statSync(root); } catch (_) { return []; }
  if (!st.isDirectory()) return [];
  if (hasRunFiles(root)) return [{ dir: root, name: path.basename(root) }];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return []; }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (hasRunFiles(dir)) dirs.push({ dir, name: entry.name });
  }
  return dirs;
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * 显式 run 列表（按 startedAt / 目录 mtime 降序）。
 * @param {{runsDir?: string, limit?: number}} [opts]
 * @returns {{ok:boolean, runs:Array<object>, total:number, runsDir:string|null, error?:string}}
 */
export function listRuns({ runsDir = DEFAULT_RUNS_DIR, limit = DEFAULT_RUNS_LIMIT } = {}) {
  let root;
  try {
    root = path.resolve(String(runsDir));
  } catch (e) {
    return { ok: false, runs: [], total: 0, runsDir: null, error: messageOf(e) };
  }
  let dirs;
  try {
    dirs = findRunDirs(root);
  } catch (e) {
    return { ok: false, runs: [], total: 0, runsDir: root, error: messageOf(e) };
  }

  const rows = [];
  for (const { dir, name } of dirs) {
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(dir).mtimeMs || 0; } catch (_) {}
    const run = readJsonFile(path.join(dir, RUN_FILE));
    const runId = String((run && run.runId) || name);
    const startedAt = run && typeof run.startedAt === 'string' ? run.startedAt : null;
    const startedMs = startedAt ? Date.parse(startedAt) : NaN;
    const sortMs = Number.isFinite(startedMs) ? startedMs : mtimeMs;
    rows.push({
      runId,
      status: run && typeof run.status === 'string' ? run.status : 'unknown',
      startedAt,
      endedAt: run && typeof run.endedAt === 'string' ? run.endedAt : null,
      ok: run && typeof run.ok === 'boolean' ? run.ok : null,
      total: run ? numOrNull(run.total) : null,
      done: run ? numOrNull(run.done) : null,
      failed: run ? numOrNull(run.failed) : null,
      awaitingHuman: run ? numOrNull(run.awaitingHuman) : null,
      paused: run ? numOrNull(run.paused) : null,
      engine: run && typeof run.engine === 'string' ? run.engine : null,
      task: run && typeof run.task === 'string' ? run.task : null,
      dir,
      mtimeMs,
      hasRunJson: !!run,
      sortMs
    });
  }

  rows.sort((a, b) => {
    if (b.sortMs !== a.sortMs) return b.sortMs - a.sortMs;
    return String(b.runId).localeCompare(String(a.runId));
  });

  const n = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_RUNS_LIMIT;
  const runs = n > 0 && rows.length > n ? rows.slice(0, n) : rows;
  // sortMs 只用于排序，不暴露到 API
  return {
    ok: true,
    runs: runs.map(r => { const { sortMs, ...rest } = r; return rest; }),
    total: rows.length,
    runsDir: root
  };
}

/**
 * 读最新 run 的 run.json + 最近 events + evidence（全部只读）。
 *
 * @param {{
 *   runsDir?: string, eventsLimit?: number, evidenceLimit?: number, commandsLimit?: number,
 *   alarmFile?: string, permitFile?: string, alarmsLimit?: number, permitsLimit?: number
 * }} [opts]
 * @returns {{
 *   ok:boolean, empty:boolean, run:object|null, runId:string|null, dir?:string,
 *   events:Array<object>, evidence:Array<object>, eventsTotal:number, evidenceTotal:number,
 *   eventsTruncated?:boolean, evidenceTruncated?:boolean,
 *   badEventLines?:number, badEvidenceLines?:number, runsDir?:string,
 *   latestStep?:object|null, lastEvent?:object|null, counts?:object, error?:string,
 *   isControllerRun:boolean, commands:Array<object>, commandsTotal:number,
 *   commandsBad:number, commandsTruncated?:boolean,
 *   commandState:{paused:boolean, estop:boolean, mode:string|null},
 *   mode:{initial:string, current:string, pending:string|null},
 *   alarms:object, permits:object
 * }}
 */
export function readLatestRun({
  runsDir = DEFAULT_RUNS_DIR,
  eventsLimit = DEFAULT_EVENTS_LIMIT,
  evidenceLimit = DEFAULT_EVIDENCE_LIMIT,
  commandsLimit = DEFAULT_COMMANDS_LIMIT,
  alarmFile = DEFAULT_ALARM_FILE,
  permitFile = DEFAULT_PERMIT_FILE,
  alarmsLimit = DEFAULT_ALARMS_LIMIT,
  permitsLimit = DEFAULT_PERMITS_LIMIT
} = {}) {
  // 控制面投影独立于 run：缺失/坏文件/无 run 都返回明确空结构，不抛。
  let alarms;
  try {
    alarms = projectAlarms({ file: alarmFile, limit: alarmsLimit });
  } catch (e) {
    alarms = {
      ok: false, missing: false, file: String(alarmFile), error: messageOf(e), bad: 0,
      total: 0, active: [], items: [], truncated: false,
      counts: { total: 0, active: 0, acked: 0, unackedCritical: 0 }
    };
  }
  let permits;
  try {
    permits = projectPermits({ file: permitFile, limit: permitsLimit });
  } catch (e) {
    permits = {
      ok: false, missing: false, file: String(permitFile), error: messageOf(e), bad: 0,
      total: 0, active: [], items: [], truncated: false,
      counts: { total: 0, active: 0, used: 0, revoked: 0, expired: 0 },
      asOf: new Date().toISOString()
    };
  }

  const empty = (extra = {}) => ({
    ok: true,
    empty: true,
    run: null,
    runId: null,
    events: [],
    evidence: [],
    eventsTotal: 0,
    evidenceTotal: 0,
    badEventLines: 0,
    badEvidenceLines: 0,
    latestStep: null,
    lastEvent: null,
    counts: { total: 0, done: 0, failed: 0, awaitingHuman: 0, paused: 0, running: 0 },
    isControllerRun: false,
    commands: [],
    commandsTotal: 0,
    commandsBad: 0,
    commandState: { paused: false, estop: false, mode: null },
    mode: { initial: 'manual', current: 'manual', pending: null },
    alarms,
    permits,
    ...extra
  });

  let list;
  try {
    list = listRuns({ runsDir, limit: 1 });
  } catch (e) {
    return empty({ ok: false, error: messageOf(e), runsDir: String(runsDir) });
  }
  if (!list.ok) return empty({ ok: false, error: list.error, runsDir: list.runsDir });
  if (!list.runs.length) return empty({ runsDir: list.runsDir });

  const latest = list.runs[0];
  const runParsed = readJsonFile(path.join(latest.dir, RUN_FILE));
  const run = runParsed || { runId: latest.runId, status: 'unknown', startedAt: null };
  if (!run.runId) run.runId = latest.runId;

  const ev = readJsonl(path.join(latest.dir, EVENTS_FILE), { limit: eventsLimit });
  const evid = readJsonl(path.join(latest.dir, EVIDENCE_FILE), { limit: evidenceLimit });
  const derived = summarizeEvents(ev.items);
  const control = readJsonFile(path.join(latest.dir, CONTROL_FILE_NAME));
  const cmd = listCommands({ runDir: latest.dir, limit: commandsLimit });
  // 运行期模式投影（只读）：初始 = run.json 的 CLI submitMode（缺失/非法按 manual），
  // 当前 = 最后一个已生效 mode 命令（没有则初始），pending = 最后一个未结算 mode 命令。
  const initialMode = run.submitMode === 'auto' || run.submitMode === 'manual' ? run.submitMode : 'manual';
  const appliedMode = cmd.state && (cmd.state.mode === 'auto' || cmd.state.mode === 'manual')
    ? cmd.state.mode
    : null;
  const currentMode = appliedMode || initialMode;
  const pendingMode = cmd.pendingMode === 'auto' || cmd.pendingMode === 'manual' ? cmd.pendingMode : null;

  return {
    ok: true,
    empty: false,
    run,
    runId: String(run.runId),
    dir: latest.dir,
    runsDir: list.runsDir,
    events: ev.items,
    evidence: evid.items,
    eventsTotal: ev.total,
    evidenceTotal: evid.total,
    eventsTruncated: ev.truncated,
    evidenceTruncated: evid.truncated,
    badEventLines: ev.badLines,
    badEvidenceLines: evid.badLines,
    latestStep: derived.latestStep,
    lastEvent: derived.lastEvent,
    counts: derived.counts,
    isControllerRun: !!control,
    commands: cmd.items,
    commandsTotal: cmd.total,
    commandsBad: cmd.bad,
    commandsTruncated: cmd.truncated,
    commandState: cmd.state,
    mode: { initial: initialMode, current: currentMode, pending: pendingMode },
    alarms,
    permits
  };
}
