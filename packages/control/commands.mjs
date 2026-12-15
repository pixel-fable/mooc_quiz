/**
 * packages/control/commands.mjs —— HMI 命令队列（Phase 1B2a）
 *
 * 定位（ADR-0010）：
 *   - HMI 只写"命令意图"文件（运行目录下 commands/<id>.json，原子写）；
 *   - HMI 绝不改 control.json / state.json / 浏览器；
 *   - Worker 在安全检查点 consume()：把 pending 命令标记为 applied / rejected，
 *     并把结果写回同一个命令文件（审计可见）；
 *   - 重复 consume 幂等：已结算的命令不重放动作，只按顺序推导当前控制态。
 *
 * 控制语义：
 *   pause       — 暂停后续 claim / step；
 *   resume      — 解除 pause；
 *   estop       — 锁定急停（本次 run 内永久 latch）；EST 之后 resume / pause / mode-* 一律
 *                 rejected，不自动恢复，需要新 run 或人工处理；
 *   mode-manual — 切到 manual 提交模式（只在下一个任务 claim 前生效）；
 *   mode-auto   — 切到 auto 提交模式（只在下一个任务 claim 前生效）。
 *
 * 提交模式（ADR-0011 / Phase 1B2b）：
 *   - 初始模式来自 CLI（默认 manual），不在本模块持久化；
 *   - mode 命令和 pause/resume/estop 走同一 token 队列；
 *   - step 安全点可只结算 pause/estop（applyModes:false），把 mode 命令留到任务边界；
 *   - 运行期模式源由 Worker 在任务边界设置，ports / FSM 只读这个可信源。
 *
 * 文件形状：
 *   { id, type, runId, createdAt, requestedBy, status, result }
 *   status: 'pending' | 'applied' | 'rejected'
 *   result: null | { status, ok, reason, at }
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRunId } from './journal.mjs';

export const COMMANDS_DIR = 'commands';
export const CONTROL_FILE_NAME = 'control.json';
export const COMMAND_TYPES = Object.freeze(['pause', 'resume', 'estop', 'mode-manual', 'mode-auto']);
export const SUBMIT_MODES = Object.freeze(['manual', 'auto']);
export const DEFAULT_COMMANDS_LIMIT = 100;
export const MAX_COMMAND_BYTES = 4096;

const RUN_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const COMMAND_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const STATUSES = new Set(['pending', 'applied', 'rejected']);

function messageOf(err) {
  return String((err && err.message) || err);
}

function failure(code, error, status = 400, extra = {}) {
  return { ok: false, code, error, reason: error, status, ...extra };
}

function toDate(value) {
  try {
    const v = typeof value === 'function' ? value() : value;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? new Date() : d;
  } catch (_) {
    return new Date();
  }
}

function toIso(value) {
  try {
    const v = typeof value === 'function' ? value() : value;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  } catch (_) {
    return new Date().toISOString();
  }
}

function readJsonFileSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (_) {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* 清理失败不覆盖原错误 */ }
    return { ok: false, error: messageOf(e) };
  }
}

export function isCommandType(type) {
  return typeof type === 'string' && COMMAND_TYPES.includes(type);
}

export function isSubmitMode(mode) {
  return mode === 'manual' || mode === 'auto';
}

/** 命令类型 → 目标提交模式；非 mode 命令返回 null。 */
export function commandModeOf(type) {
  if (type === 'mode-manual') return 'manual';
  if (type === 'mode-auto') return 'auto';
  return null;
}

/**
 * 可信运行期提交模式源（Phase 1B2b）。
 * 只有 Worker 在任务边界调用 set()；ports / FSM 只调用 get()。
 * 初始值来自 CLI（默认 manual）；不持久化到课程配置。
 */
export function createSubmitModeSource(initial = 'manual') {
  if (!isSubmitMode(initial)) {
    throw new TypeError(`submitMode 只接受 manual|auto（收到 ${JSON.stringify(initial)}）`);
  }
  let current = initial;
  return {
    get() { return current; },
    set(next) {
      if (!isSubmitMode(next)) {
        throw new TypeError(`submitMode 只接受 manual|auto（收到 ${JSON.stringify(next)}）`);
      }
      const previous = current;
      current = next;
      return { changed: previous !== current, previous, mode: current };
    }
  };
}

export function isSafeRunId(runId) {
  return typeof runId === 'string' && RUN_ID_RE.test(runId);
}

/** 运行目录下的命令目录。runDir 必须是已经解析好的运行目录。 */
export function commandsDirOf(runDir) {
  if (typeof runDir !== 'string' || !runDir.trim()) return '';
  return path.join(path.resolve(runDir), COMMANDS_DIR);
}

/** 读 control.json：只有匹配 controller run 的目录才返回对象，否则 null（只读）。 */
export function readControllerState(runDir) {
  if (typeof runDir !== 'string' || !runDir.trim()) return null;
  const control = readJsonFileSafe(path.join(path.resolve(runDir), CONTROL_FILE_NAME));
  return control && typeof control.runId === 'string' && control.runId ? control : null;
}

/** 命令 id === runId 形状，但前缀 c-；文件系统安全。 */
export function createCommandId(when = new Date(), rand = Math.random) {
  const base = createRunId(when instanceof Date ? when : new Date(when), rand);
  return base.replace(/^r-/, 'c-');
}

function compareCommands(a, b) {
  const ca = String((a && a.createdAt) || '');
  const cb = String((b && b.createdAt) || '');
  if (ca !== cb) return ca < cb ? -1 : 1;
  const ia = String((a && a.id) || '');
  const ib = String((b && b.id) || '');
  return ia < ib ? -1 : (ia > ib ? 1 : 0);
}

/**
 * 写一条命令意图（HMI 唯一入口；原子写；不碰 control.json/state.json）。
 *
 * @param {{
 *   runDir: string,
 *   runId: string,
 *   type: string,
 *   now?: () => (Date|number|string),
 *   id?: string,
 *   requestedBy?: string,
 *   requireController?: boolean
 * }} options
 * @returns {{ok:boolean, command?:object, file?:string, dir?:string, code?:string, error?:string, reason?:string, status?:number}}
 */
export function writeCommand({
  runDir,
  runId,
  type,
  now = () => new Date(),
  id,
  requestedBy = 'hmi',
  requireController = true
} = /** @type {any} */ ({})) {
  if (typeof runDir !== 'string' || !runDir.trim()) {
    return failure('invalid-run-dir', '缺少运行目录', 400);
  }
  if (!isCommandType(type)) {
    return failure('invalid-command-type', `只接受 ${COMMAND_TYPES.join('/')}`, 400, { allowed: [...COMMAND_TYPES] });
  }
  const safeRunId = typeof runId === 'string' ? runId.trim() : '';
  if (!isSafeRunId(safeRunId)) {
    return failure('invalid-run-id', 'runId 必须是文件系统安全字符串（仅 A-Za-z0-9._-）', 400);
  }

  const dir = path.resolve(runDir);
  if (requireController) {
    const control = readControllerState(dir);
    if (!control) {
      return failure('not-controller-run', '该 run 不是 controller run（缺少 control.json）', 409);
    }
    if (control.runId !== safeRunId) {
      return failure('run-id-mismatch', 'runId 与 control.json 不一致', 409);
    }
  }

  const cmdDir = path.join(dir, COMMANDS_DIR);
  const at = toDate(now);
  let commandId = '';
  if (id !== undefined && id !== null) {
    commandId = String(id);
    if (!COMMAND_ID_RE.test(commandId)) {
      return failure('invalid-command-id', '命令 id 必须是文件系统安全字符串', 400);
    }
  } else {
    for (let i = 0; i < 16; i++) {
      const candidate = createCommandId(at, Math.random);
      if (!fs.existsSync(path.join(cmdDir, `${candidate}.json`))) {
        commandId = candidate;
        break;
      }
    }
    if (!commandId) return failure('command-id-collision', '无法生成唯一命令 id', 500);
  }

  const target = path.join(cmdDir, `${commandId}.json`);
  if (fs.existsSync(target)) {
    return failure('command-id-exists', '命令 id 已存在', 409);
  }

  const command = {
    id: commandId,
    type,
    runId: safeRunId,
    createdAt: at.toISOString(),
    requestedBy: String(requestedBy == null ? 'hmi' : requestedBy).slice(0, 64),
    status: 'pending',
    result: null
  };
  const written = writeJsonAtomic(target, command);
  if (!written.ok) {
    return failure('command-write-failed', written.error || '写入命令失败', 500);
  }
  return { ok: true, command, file: target, dir: cmdDir };
}

/** 只读解析一条命令文件；形状不合法返回 null（坏文件跳过并计数）。 */
function normalizeCommand(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!COMMAND_ID_RE.test(id)) return null;
  const type = typeof raw.type === 'string' ? raw.type : '';
  const status = typeof raw.status === 'string' && STATUSES.has(raw.status) ? raw.status : 'pending';
  const result = raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result) ? raw.result : null;
  return {
    id,
    type,
    runId: typeof raw.runId === 'string' ? raw.runId : null,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    requestedBy: typeof raw.requestedBy === 'string' ? raw.requestedBy : null,
    status,
    result
  };
}

/**
 * 按命令顺序推导控制态：estop 永久 latch；estop 之后 pause/resume/mode 不再生效。
 * mode 是最后一个已生效 mode 命令的目标模式；没有已生效 mode 命令时为 null
 * （HMI/read-model 用 run.json 的初始 submitMode 补 current）。
 */
export function deriveCommandState(items = []) {
  const sorted = (Array.isArray(items) ? items : []).slice().sort(compareCommands);
  let paused = false;
  let estop = false;
  let mode = null;
  for (const item of sorted) {
    if (!item || item.status !== 'applied') continue;
    if (item.type === 'estop') { estop = true; continue; }
    if (estop) continue;
    const targetMode = commandModeOf(item.type);
    if (targetMode) { mode = targetMode; continue; }
    if (item.type === 'pause') paused = true;
    else if (item.type === 'resume') paused = false;
  }
  return { paused, estop, mode };
}

/** 最后一个仍 pending 的 mode 命令目标（HMI 显示"待生效"）；没有则 null。 */
export function derivePendingMode(items = []) {
  const sorted = (Array.isArray(items) ? items : []).slice().sort(compareCommands);
  let pendingMode = null;
  for (const item of sorted) {
    if (!item || item.status !== 'pending') continue;
    const targetMode = commandModeOf(item.type);
    if (targetMode) pendingMode = targetMode;
  }
  return pendingMode;
}

/**
 * 只读列命令（HMI/read-model 用）。坏文件跳过不抛；默认只返回最近 limit 条。
 */
export function listCommands({ runDir, limit = DEFAULT_COMMANDS_LIMIT } = /** @type {any} */ ({})) {
  const dir = commandsDirOf(runDir);
  const base = {
    ok: true,
    dir,
    items: [],
    total: 0,
    bad: 0,
    missing: false,
    truncated: false,
    state: { paused: false, estop: false, mode: null },
    pendingMode: null
  };
  if (!dir) return { ...base, ok: false, error: 'invalid-run-dir' };

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ...base, missing: true };
    return { ...base, ok: false, error: messageOf(e) };
  }

  const all = [];
  let bad = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const normalized = normalizeCommand(readJsonFileSafe(path.join(dir, entry.name)));
    if (!normalized) { bad += 1; continue; }
    all.push(normalized);
  }
  all.sort(compareCommands);
  const n = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_COMMANDS_LIMIT;
  const items = n > 0 && all.length > n ? all.slice(all.length - n) : all;
  return {
    ...base,
    items,
    total: all.length,
    bad,
    missing: false,
    truncated: items.length < all.length,
    state: deriveCommandState(all),
    pendingMode: derivePendingMode(all)
  };
}

/**
 * 创建命令消费器（Worker 持有；在安全点调用 consume()）。
 * 只读写 commands/ 下的命令文件，不碰 control.json / state.json / 浏览器。
 *
 * @param {{
 *   runDir: string,
 *   runId: string,
 *   now?: () => (Date|number|string),
 *   onEvent?: (event: object) => void,
 *   pollMs?: number
 * }} options
 */
export function createCommandQueue({ runDir, runId, now = () => new Date(), onEvent, pollMs = 150 } = /** @type {any} */ ({})) {
  if (typeof runDir !== 'string' || !runDir.trim()) throw new TypeError('createCommandQueue: 需要 runDir');
  if (!isSafeRunId(typeof runId === 'string' ? runId.trim() : '')) {
    throw new TypeError('createCommandQueue: runId 必须是文件系统安全字符串');
  }
  const id = runId.trim();
  const dir = commandsDirOf(runDir);
  const emit = typeof onEvent === 'function' ? onEvent : null;

  /**
   * 在安全点消费：只结算 pending 命令，已结算命令仅按顺序重放控制态。
   * @returns {Promise<{ok:boolean, dir:string, state:{paused:boolean, estop:boolean}, results:Array<object>, processed:number, bad:number, at:string, error?:string}>}
   */
  async function consume(options = {}) {
    // 任务边界默认结算 mode 命令；step 安全点传 applyModes:false，把 mode 留到下一个 claim 前。
    const applyModes = !(options && options.applyModes === false);
    const at = toIso(now);
    const out = {
      ok: true,
      dir,
      state: { paused: false, estop: false, mode: null },
      results: [],
      processed: 0,
      bad: 0,
      at
    };

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (e && e.code === 'ENOENT') return out;
      return { ...out, ok: false, error: messageOf(e) };
    }

    const entriesSorted = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = path.join(dir, entry.name);
      const raw = readJsonFileSafe(file);
      const normalized = normalizeCommand(raw);
      if (!normalized) { out.bad += 1; continue; }
      entriesSorted.push({ file, raw, normalized });
    }
    entriesSorted.sort((a, b) => compareCommands(a.normalized, b.normalized));
    // 本批次里是否还有待应用的 estop：step 安全点不结算 mode，但 estop 一旦在本批
    // 锁存，所有 pending mode 都必须拒绝（否则它们会永远 pending 在急停之后）。
    const hasPendingEstop = entriesSorted.some(
      ({ normalized }) => normalized.status === 'pending' && normalized.type === 'estop'
    );

    let paused = false;
    let estop = false;
    let mode = null;
    let writeError = null;

    for (const { file, raw, normalized } of entriesSorted) {
      if (normalized.status === 'applied') {
        if (normalized.type === 'estop') estop = true;
        else if (!estop) {
          const targetMode = commandModeOf(normalized.type);
          if (targetMode) mode = targetMode;
          else if (normalized.type === 'pause') paused = true;
          else if (normalized.type === 'resume') paused = false;
        }
        continue;
      }
      if (normalized.status === 'rejected') continue;

      const targetMode = commandModeOf(normalized.type);
      // 非任务边界：mode 是"下一任务才生效"的意图，不能在这里结算；
      // 但 estop 已锁存时必须立即拒绝（不留下永远 pending 的 mode 命令）。
      if (!applyModes && targetMode && !estop && !hasPendingEstop) continue;

      out.processed += 1;
      let nextStatus;
      let reason = null;
      if (!isCommandType(normalized.type)) {
        nextStatus = 'rejected';
        reason = 'unknown-command-type';
      } else if (normalized.type === 'estop') {
        nextStatus = 'applied';
        estop = true;
      } else if (estop) {
        // 急停已锁存：pause / resume / mode-* 一律拒绝，绝不悄悄恢复
        nextStatus = 'rejected';
        reason = 'estop-latched';
      } else if (targetMode && !applyModes && hasPendingEstop) {
        // 非任务边界遇到同批的 estop：mode 不生效，直接按急停锁存拒绝
        nextStatus = 'rejected';
        reason = 'estop-latched';
      } else if (targetMode) {
        nextStatus = 'applied';
        mode = targetMode;
      } else if (normalized.type === 'pause') {
        nextStatus = 'applied';
        paused = true;
      } else if (normalized.type === 'resume') {
        nextStatus = 'applied';
        paused = false;
      } else {
        nextStatus = 'rejected';
        reason = 'unknown-command-type';
      }

      const result = {
        status: nextStatus,
        ok: nextStatus === 'applied',
        reason,
        at
      };
      if (targetMode) result.mode = targetMode;
      const updated = {
        ...raw,
        id: normalized.id,
        type: normalized.type,
        runId: normalized.runId || id,
        createdAt: raw.createdAt || at,
        requestedBy: normalized.requestedBy || raw.requestedBy || 'hmi',
        status: nextStatus,
        result
      };
      const written = writeJsonAtomic(file, updated);
      if (!written.ok) writeError = written.error || '写入命令结果失败';

      out.results.push({ id: normalized.id, type: normalized.type, status: nextStatus, reason, at });
      if (emit) {
        try {
          emit({
            type: 'command.result',
            commandId: normalized.id,
            commandType: normalized.type,
            status: nextStatus,
            reason: reason || null,
            commandState: { paused, estop, mode },
            at
          });
        } catch (_) { /* 审计回调失败不影响控制 */ }
      }
    }

    out.state = { paused, estop, mode };
    if (writeError) {
      out.ok = false;
      out.error = writeError;
    }
    return out;
  }

  /** 只读当前控制态（不结算 pending）。 */
  function snapshot() {
    const listed = listCommands({ runDir, limit: 0 });
    const anyListed = /** @type {any} */ (listed);
    return {
      dir,
      state: anyListed.state,
      pendingMode: anyListed.pendingMode,
      total: anyListed.total,
      bad: anyListed.bad,
      ok: anyListed.ok,
      ...(anyListed.error ? { error: anyListed.error } : {})
    };
  }

  return {
    dir,
    runDir: path.resolve(runDir),
    runId: id,
    pollMs,
    consume,
    snapshot
  };
}

export default {
  COMMANDS_DIR,
  CONTROL_FILE_NAME,
  COMMAND_TYPES,
  SUBMIT_MODES,
  DEFAULT_COMMANDS_LIMIT,
  MAX_COMMAND_BYTES,
  isCommandType,
  isSubmitMode,
  commandModeOf,
  createSubmitModeSource,
  isSafeRunId,
  commandsDirOf,
  readControllerState,
  createCommandId,
  writeCommand,
  deriveCommandState,
  derivePendingMode,
  listCommands,
  createCommandQueue
};
