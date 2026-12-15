/**
 * packages/control/worker.mjs —— Controller 驱动的单 worker 循环（Phase 1B1）
 *
 * 职责（任务卡 Phase 1B1）：
 *   1. 把"待执行任务"按现有 state 跳过 / quota / reconcile 语义准备好；
 *   2. enqueue 到 Controller，再以单 worker 身份 claim → 执行 → complete/fail/awaiting-human；
 *   3. 长任务执行期间定时 heartbeat 续租，避免视频等长任务租约过期；
 *   4. 无任务可领时安全退出；控制器异常/过期回收不无限重试。
 *
 * 纪律：
 *   - 这里不直接碰浏览器、不直接碰 SafetyGate；执行仍走注入的 runTask（bin 里复用
 *     driveTask + 现有端口 + 中间件 + 端口内的 SafetyGate）；
 *   - 只通过 Controller API 改任务状态；
 *   - 不可逆任务（submit='human' / kind='unit-quiz'）enqueue 时带 irreversible: true，
 *     租约过期/释放由 Controller 转 awaiting-human，不自动回队。
 */
import { driveTask, needsHumanSubmit } from '../core/runner.mjs';
import { compose, pace, retry, events } from '../core/middleware.mjs';
import { reconcile } from '../core/reconcile.mjs';
import { filterQuota } from '../core/quota.mjs';
import { loadState } from '../core/state.mjs';
import { canClaim } from './lease.mjs';
import { ACTIONS, createSafetyGate } from '../safety/index.mjs';

export const DEFAULT_WORKER_ID = 'worker-1';
export const DEFAULT_COMMAND_POLL_MS = 150;

const RESULT_STATES = new Set(['done', 'awaiting-human', 'paused', 'failed', 'blocked']);
const DEFAULT_MAX_ITERATIONS = 10000;

function messageOf(err) {
  return String((err && err.message) || err);
}

function warnSafe(warn, message) {
  try {
    if (typeof warn === 'function') warn(message);
  } catch (_) { /* 告警失败不影响控制 */ }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function commandError(code, message) {
  const err = new Error(message);
  err.name = 'CommandGateError';
  err.code = code;
  return err;
}

/**
 * 命令安全检查点（HMI 命令队列，ADR-0010）：
 *   - estop 立即返回（锁存，不可自动恢复）；
 *   - pause 轮询等待，直到 resume / estop（不硬杀正在执行的 step）；
 *   - 命令通道读取失败 fail-closed（返回 ok:false，不继续动作）。
 *
 * @param {{commandQueue?: any, pollMs?: number, waitTimeoutMs?: number, applyModes?: boolean}} [opts]
 * @returns {Promise<{ok:boolean, skipped?:boolean, estop?:boolean, timeout?:boolean, state?:{paused:boolean, estop:boolean, mode:string|null}, error?:string}>}
 */
export async function commandCheckpoint({
  commandQueue,
  pollMs = DEFAULT_COMMAND_POLL_MS,
  waitTimeoutMs = 0,
  applyModes = true
} = {}) {
  if (!commandQueue || typeof commandQueue.consume !== 'function') {
    return { ok: true, skipped: true, state: { paused: false, estop: false, mode: null } };
  }
  const poll = Number.isFinite(Number(pollMs)) && Number(pollMs) > 0
    ? Math.max(1, Math.trunc(Number(pollMs)))
    : DEFAULT_COMMAND_POLL_MS;
  const timeout = Number.isFinite(Number(waitTimeoutMs)) && Number(waitTimeoutMs) > 0
    ? Math.trunc(Number(waitTimeoutMs))
    : 0;
  const startedAt = Date.now();
  for (;;) {
    let res;
    try {
      res = await commandQueue.consume({ applyModes });
    } catch (e) {
      return { ok: false, error: `command-consume-failed: ${messageOf(e)}` };
    }
    if (!res || res.ok === false) {
      return { ok: false, error: `command-consume-failed: ${(res && res.error) || 'unknown'}` };
    }
    const state = res.state && typeof res.state === 'object'
      ? {
          paused: Boolean(res.state.paused),
          estop: Boolean(res.state.estop),
          mode: res.state.mode === 'auto' ? 'auto' : (res.state.mode === 'manual' ? 'manual' : null)
        }
      : { paused: false, estop: false, mode: null };
    if (state.estop) return { ok: true, state, estop: true };
    if (!state.paused) return { ok: true, state };
    if (timeout > 0 && Date.now() - startedAt >= timeout) {
      return { ok: false, timeout: true, state, error: 'pause-wait-timeout' };
    }
    await delay(poll);
  }
}

/**
 * 单个 step 前的命令门（放进中间件链；正在执行的 step 不会被硬杀）。
 * estop → 抛 ESTOP（当前任务按 paused 结算，见 runControlledTasks）。
 */
export function createCommandGate({ commandQueue, pollMs = DEFAULT_COMMAND_POLL_MS, waitTimeoutMs = 0 } = {}) {
  if (!commandQueue || typeof commandQueue.consume !== 'function') return null;
  return async function commandGate(ctx, next) {
    // step 安全点只消费 pause/resume/estop；mode 命令留到下一个任务边界。
    const cp = await commandCheckpoint({ commandQueue, pollMs, waitTimeoutMs, applyModes: false });
    if (!cp.ok) {
      throw commandError(cp.timeout ? 'PAUSE_TIMEOUT' : 'COMMAND_CHANNEL_ERROR', cp.error || 'command-checkpoint-failed');
    }
    if (cp.estop) throw commandError('ESTOP', 'estop-latched');
    return next();
  };
}

/** 安全模式开关：只有 --controller + framework + 非 dry 才启用；legacy 永不接 Controller */
export function controllerModeEnabled({ enabled = false, engine = 'framework', dry = false } = {}) {
  return Boolean(enabled) && !dry && engine !== 'legacy';
}

/**
 * 任务是否不可逆：submit='human' 或 kind='unit-quiz'（以及已显式标记 irreversible）。
 * 顺带尊重 policy.submitUnitQuiz：needsHumanSubmit 会把它当人交，同样不可自动重试。
 */
export function isIrreversibleTask(task, policy = {}) {
  if (!task || typeof task !== 'object') return false;
  if (task.irreversible === true) return true;
  if (task.submit === 'human' || task.kind === 'unit-quiz') return true;
  return needsHumanSubmit(task, policy);
}

/**
 * 按 runPipeline 的既有语义准备任务：
 *   - stateFile 给了就从文件读 state（否则用传入 state）；
 *   - filterQuota 先挡配额（不静默丢，返回 blockedByQuota）；
 *   - reconcile 跳过 state.done 并排序；
 *   - 只给 pending 打 irreversible 标记，再交给 Controller enqueue。
 *
 * @param {any} [opts.actual] 可选平台实际态（collectActual 结果/Set/数组/映射）；
 *   显式提供时以它为准（不再用本地 state.done），与 runPipeline 的 actual 语义一致。
 * @returns {{pending:Array, skippedDone:number, blockedByQuota:string[], state:object}}
 */
export function prepareControllerTasks({ tasks = [], state = {}, stateFile, policy = {}, actual } = {}) {
  const base = stateFile ? loadState(stateFile) : (state && typeof state === 'object' ? state : {});
  const quota = filterQuota(tasks, base, policy);
  const rec = reconcile({
    tasks: quota.allowed,
    state: base,
    policy,
    ...(actual !== undefined ? { actual } : {})
  });
  const pending = rec.pending.map(task => ({
    ...task,
    irreversible: isIrreversibleTask(task, policy)
  }));
  return {
    pending,
    skippedDone: rec.skippedDone,
    blockedByQuota: quota.blocked.map(b => b.key),
    state: base
  };
}

/**
 * 用现有端口/FSM/中间件包出 runTask：
 *   driveTask({ task, ports, policy, onEvent, use: 工程链 })
 * 链路与 runPipeline 完全一致：retry（最外）→ events → pace → 端口。
 *
 * @returns {(task:object)=>Promise<object>}
 */
export function createControlledTaskRunner({
  ports,
  policy = {},
  onEvent,
  use,
  commandQueue,
  commandPollMs = DEFAULT_COMMAND_POLL_MS,
  commandWaitTimeoutMs = 0
} = /** @type {any} */ ({})) {
  const sink = typeof onEvent === 'function' ? onEvent : () => {};
  const mws = [];
  if (policy.retries > 0) mws.push(retry(policy.retries));
  const gate = createCommandGate({
    commandQueue,
    pollMs: commandPollMs,
    waitTimeoutMs: commandWaitTimeoutMs
  });
  if (gate) mws.push(gate);
  mws.push(events(sink), pace(policy.pace || 0, policy.sleep));
  const chain = compose(mws);
  const runChain = use || ((ctx, terminal) => chain(ctx, terminal));
  return async function runTask(task) {
    return driveTask({ task, ports, policy, onEvent: sink, use: runChain });
  };
}

/** 可信运行期模式源只读快照；非法/异常返回 null（fail-closed：不切 auto）。 */
function readModeSource(source) {
  if (!source) return null;
  try {
    let value = null;
    if (typeof source.get === 'function') value = source.get();
    else if (typeof source === 'function') value = source();
    return value === 'manual' || value === 'auto' ? value : null;
  } catch (_) {
    return null;
  }
}

/**
 * 任务边界把已结算的 mode 命令写进可信运行期模式源。
 * 只由 Worker 调用；ports / FSM 只读 get()。
 * @returns {{previous:string|null, mode:string}|null} 真正发生变化时返回；否则 null
 */
function applyModeSource(source, mode) {
  if (!source || (mode !== 'manual' && mode !== 'auto')) return null;
  const previous = readModeSource(source);
  if (previous === mode) return null;
  try {
    if (typeof source.set !== 'function') return null;
    source.set(mode);
    return { previous, mode };
  } catch (_) {
    return null;
  }
}

/**
 * 控制器里是否还有可 claim 的任务。
 * 没有后续任务时不结算 mode 命令（保持 pending），避免凭空改变"当前模式"。
 * 控制器没有 snapshot 时保守地当作可能有（保持旧行为）。
 */
function hasClaimableTask(controller) {
  if (!controller || typeof controller.snapshot !== 'function') return true;
  try {
    const snap = controller.snapshot();
    if (!snap || !Array.isArray(snap.tasks)) return true;
    return snap.tasks.some(canClaim);
  } catch (_) {
    return false;
  }
}

function resultStateOf(runResult) {
  if (typeof runResult === 'string') return RESULT_STATES.has(runResult) ? runResult : 'failed';
  if (!runResult || typeof runResult !== 'object') return 'failed';
  let state = runResult.state != null ? runResult.state : runResult.status;
  if (state == null && typeof runResult.ok === 'boolean') state = runResult.ok ? 'done' : 'failed';
  return RESULT_STATES.has(state) ? state : 'failed';
}

function resultReasonOf(runResult) {
  if (!runResult || typeof runResult !== 'object') return '';
  if (typeof runResult.reason === 'string') return runResult.reason;
  if (runResult.error != null) return messageOf(runResult.error);
  if (typeof runResult.message === 'string') return runResult.message;
  return '';
}

function heartbeatFailureText(res) {
  if (!res || typeof res !== 'object') return 'heartbeat-failed';
  if (typeof res.reason === 'string' && res.reason) return res.reason;
  if (typeof res.error === 'string' && res.error) return res.error;
  return 'heartbeat-failed';
}

/**
 * Controller 驱动的单 worker 循环。
 *
 * 注：只做"一次流程"：enqueue（可选）→ 反复 claim/执行/结算 → 无任务退出。
 * 失败任务由 Controller 标 failed/awaiting-human，不在本函数内无限重试
 * （可重试动作的重试由中间件 retry 与 Controller maxAttempts 负责）。
 *
 * @param {{
 *   controller: object,
 *   runTask: (task:object)=>Promise<any>,
 *   tasks?: Array<object>|object,
 *   workerId?: string,
 *   heartbeatIntervalMs?: number,
 *   onTaskSettled?: (task:object, settlement:object)=>any,
 *   log?: Function,
 *   warn?: Function,
 *   maxIterations?: number,
 *   initialExpire?: boolean,
 *   commandQueue?: object,
 *   commandPollMs?: number,
 *   commandWaitTimeoutMs?: number,
 *   modeSource?: { get: ()=>('manual'|'auto'), set: (mode:string)=>any }
 * }} options
 * @returns {Promise<{
 *   ok:boolean, workerId:string, runId:string|null,
 *   enqueued:object|null, total:number, done:number, awaitingHuman:number,
 *   paused:number, failed:number, blocked:number, unsettled:number,
 *   results:Array, heartbeats:number, expired:number, errors:Array,
 *   counts:object|null, stopReason:string|null
 * }>}
 */
export async function runControlledTasks({
  controller,
  runTask,
  tasks,
  workerId = DEFAULT_WORKER_ID,
  heartbeatIntervalMs,
  onTaskSettled,
  log = () => {},
  warn = message => { try { console.warn(message); } catch (_) {} },
  maxIterations = DEFAULT_MAX_ITERATIONS,
  initialExpire = true,
  commandQueue,
  commandPollMs = DEFAULT_COMMAND_POLL_MS,
  commandWaitTimeoutMs = 0,
  modeSource,
  safety,
  safetyGate,
  gate
} = {}) {
  if (!controller || typeof controller.claim !== 'function') {
    throw new TypeError('runControlledTasks: 需要 controller（含 claim）');
  }
  if (typeof runTask !== 'function') {
    throw new TypeError('runControlledTasks: 需要 runTask(task)');
  }
  if (typeof workerId !== 'string' || !workerId.trim()) {
    throw new TypeError('runControlledTasks: workerId 不能为空');
  }
  const ttl = Number(controller.leaseTtlMs);
  let hbMs = heartbeatIntervalMs;
  if (hbMs === undefined) {
    hbMs = Number.isFinite(ttl) && ttl > 0 ? Math.max(10, Math.floor(ttl / 3)) : 10000;
  }
  if (!Number.isFinite(hbMs) || hbMs <= 0) {
    throw new TypeError('runControlledTasks: heartbeatIntervalMs 必须是正数');
  }
  if (!Number.isFinite(maxIterations) || maxIterations < 1) {
    throw new TypeError('runControlledTasks: maxIterations 必须是正数');
  }
  // IL-08：Worker 结算写状态前显式过 SafetyGate(STATE_WRITE)；默认真实规则，测试可注入假 gate。
  const safetyGateImpl = safety || safetyGate || gate || createSafetyGate({
    log: ev => { if (ev && ev.type === 'safety.blocked') warnSafe(warn, `worker 安全联锁拒绝（${ev.ruleId}）：${ev.reason}`); }
  });

  const summary = {
    ok: true,
    workerId,
    runId: controller.runId || null,
    enqueued: null,
    total: 0,
    done: 0,
    awaitingHuman: 0,
    paused: 0,
    failed: 0,
    blocked: 0,
    unsettled: 0,
    results: [],
    heartbeats: 0,
    expired: 0,
    errors: [],
    counts: null,
    stopReason: null
  };

  function recordError(stage, value) {
    const message = typeof value === 'string' ? value : messageOf(value);
    summary.errors.push({ stage, message });
    summary.ok = false;
    warnSafe(warn, `controller worker（${stage}）：${message}`);
  }

  async function sweep(stage) {
    if (typeof controller.expireLeases !== 'function') return null;
    try {
      const res = await controller.expireLeases();
      if (res && res.ok === false) {
        recordError(`${stage}:expireLeases`, res.reason || res.error || 'expireLeases 失败');
        return res;
      }
      const count = Number(res && res.count);
      if (Number.isFinite(count) && count > 0) summary.expired += count;
      return res;
    } catch (e) {
      recordError(`${stage}:expireLeases`, e);
      return null;
    }
  }

  // 可选：先把准备好的一批任务入队（写盘失败不炸，交给后面统一报告）
  if (tasks !== undefined && tasks !== null) {
    try {
      const res = await controller.enqueue(tasks);
      const added = Array.isArray(res && res.added) ? res.added.length : 0;
      const duplicates = Array.isArray(res && res.duplicates) ? res.duplicates.length : 0;
      const rejected = Array.isArray(res && res.rejected) ? res.rejected : [];
      summary.enqueued = {
        ok: !(res && res.ok === false),
        added,
        duplicates,
        rejected: rejected.length
      };
      if (res && res.ok === false) {
        recordError('enqueue', res.reason || res.error || '入队被拒绝');
      }
      if (rejected.length) {
        recordError('enqueue', `入队拒绝 ${rejected.length} 条（${rejected.map(r => r.reason).filter(Boolean).join(', ')}）`);
      }
    } catch (e) {
      summary.enqueued = { ok: false, added: 0, duplicates: 0, rejected: 0 };
      recordError('enqueue', e);
    }
  }

  if (initialExpire) await sweep('initial');

  function startHeartbeat(taskKey) {
    const state = {
      count: 0,
      leaseLostReason: null,
      stopped: false,
      chain: Promise.resolve(),
      timer: null
    };
    async function beat() {
      if (state.stopped || typeof controller.heartbeat !== 'function') return;
      let res;
      try {
        res = await controller.heartbeat(taskKey, workerId);
      } catch (e) {
        if (!state.leaseLostReason) state.leaseLostReason = `heartbeat-error:${messageOf(e)}`;
        return;
      }
      if (res && res.ok === true) {
        state.count += 1;
        summary.heartbeats += 1;
        return;
      }
      if (!state.leaseLostReason) state.leaseLostReason = heartbeatFailureText(res);
    }
    if (typeof controller.heartbeat === 'function') {
      state.timer = setInterval(() => {
        if (state.stopped) return;
        state.chain = state.chain.then(beat).catch(e => {
          if (!state.leaseLostReason) state.leaseLostReason = `heartbeat-error:${messageOf(e)}`;
        });
      }, hbMs);
      if (state.timer && typeof state.timer.unref === 'function') state.timer.unref();
    }
    return {
      async stop() {
        state.stopped = true;
        if (state.timer) clearInterval(state.timer);
        try { await state.chain; } catch (_) { /* 已记录 */ }
        return { count: state.count, leaseLostReason: state.leaseLostReason };
      }
    };
  }

  function countFinal(status) {
    switch (status) {
      case 'done': summary.done += 1; break;
      case 'awaiting-human': summary.awaitingHuman += 1; break;
      case 'paused': summary.paused += 1; break;
      case 'failed': summary.failed += 1; break;
      case 'blocked': summary.blocked += 1; break;
      default: break;
    }
  }

  async function processTask(task) {
    const taskKey = typeof task.taskKey === 'string' ? task.taskKey : '';
    if (!taskKey) {
      recordError('claim', 'claim 返回的任务缺少 taskKey');
      summary.total += 1;
      summary.unsettled += 1;
      return;
    }
    summary.total += 1;
    log(`  ▸ controller claim ${taskKey}`);

    if (typeof controller.start === 'function') {
      let started;
      try {
        started = await controller.start(taskKey, workerId);
      } catch (e) {
        recordError('start', e);
        summary.unsettled += 1;
        summary.results.push({ taskKey, state: 'unsettled', reason: 'start-exception' });
        await sweep('start-error');
        return;
      }
      if (started && started.ok === false) {
        recordError('start', started.reason || started.error || 'start-rejected');
        summary.unsettled += 1;
        summary.results.push({
          taskKey, state: 'unsettled', reason: started.reason || started.error || 'start-rejected'
        });
        await sweep('start-rejected');
        return;
      }
    }

    const hb = startHeartbeat(taskKey);
    let runResult = null;
    let runError = null;
    try {
      runResult = await runTask(task);
    } catch (e) {
      runError = e;
    }
    const hbInfo = await hb.stop();
    if (hbInfo.leaseLostReason) recordError('heartbeat', hbInfo.leaseLostReason);

    // E-Stop 在 step 边界触发时：当前任务暂停结算（不失败、不自动回队），
    // 已发生/已提交的不可逆动作不再二次执行。
    const estopAborted = Boolean(
      (runError && runError.code === 'ESTOP')
      || (runResult && typeof runResult === 'object' && runResult.error && runResult.error.code === 'ESTOP')
    );
    const target = runError ? 'failed' : (estopAborted ? 'paused' : resultStateOf(runResult));
    const reason = runError
      ? messageOf(runError)
      : (estopAborted ? (resultReasonOf(runResult) || 'estop') : resultReasonOf(runResult));

    // IL-08：没有租约（心跳失败/过期）就不写状态，也不调用 complete/fail。
    const leaseHeld = !hbInfo.leaseLostReason;
    const writeDecision = safetyGateImpl.guard(ACTIONS.STATE_WRITE, {
      leaseHeld,
      taskKey,
      workerId,
      ...(hbInfo.leaseLostReason ? { reason: hbInfo.leaseLostReason } : {})
    });
    if (!writeDecision.allow) {
      recordError('state-write', `${writeDecision.ruleId}: ${writeDecision.reason}`);
      summary.unsettled += 1;
      summary.results.push({
        taskKey, state: 'unsettled', targetState: target, reason,
        ruleId: writeDecision.ruleId,
        ...(hbInfo.count ? { heartbeats: hbInfo.count } : {})
      });
      await sweep('state-write-denied');
      return;
    }

    let res;
    try {
      if (target === 'failed') {
        res = await controller.fail(taskKey, workerId, reason || 'task-failed');
      } else {
        res = await controller.complete(taskKey, workerId, {
          state: target,
          ...(reason ? { reason } : {})
        });
      }
    } catch (e) {
      recordError(target === 'failed' ? 'fail' : 'complete', e);
      res = { ok: false, reason: 'settle-exception', error: messageOf(e) };
    }

    if (!res || res.ok !== true) {
      recordError(
        target === 'failed' ? 'fail' : 'complete',
        (res && (res.reason || res.error)) || 'settle-rejected'
      );
      summary.unsettled += 1;
      summary.results.push({
        taskKey, state: 'unsettled', targetState: target, reason,
        ...(hbInfo.count ? { heartbeats: hbInfo.count } : {})
      });
      await sweep('settle-failed');
      return;
    }

    const finalStatus = res.task && res.task.status ? res.task.status : target;
    countFinal(finalStatus);
    summary.results.push({
      taskKey,
      state: finalStatus,
      targetState: target,
      reason,
      ...(runResult && runResult.history ? { history: runResult.history } : {}),
      ...(hbInfo.count ? { heartbeats: hbInfo.count } : {})
    });
    if (typeof onTaskSettled === 'function') {
      try {
        await onTaskSettled(task, {
          state: finalStatus,
          targetState: target,
          result: runResult,
          controllerResult: res,
          heartbeats: hbInfo.count
        });
      } catch (e) {
        recordError('state', e);
      }
    }
  }

  let iterations = 0;
  for (; iterations < maxIterations; iterations++) {
    // 安全检查点：pause 在这里等待 resume；estop 后不再 claim 新任务。
    // mode 命令只在"确实有下一个可 claim 任务"时于 claim 前结算；否则保持 pending。
    const cp = await commandCheckpoint({
      commandQueue,
      pollMs: commandPollMs,
      waitTimeoutMs: commandWaitTimeoutMs,
      applyModes: hasClaimableTask(controller)
    });
    if (!cp.ok) {
      recordError('commands', cp.error || 'command-checkpoint-failed');
      summary.stopReason = cp.timeout ? 'pause-timeout' : 'command-error';
      break;
    }
    if (cp.estop) {
      summary.stopReason = 'estop';
      break;
    }
    if (cp.state) {
      const modeChange = applyModeSource(modeSource, cp.state.mode);
      if (modeChange) log(`  ▸ 提交模式：${modeChange.previous || '?'} → ${modeChange.mode}（任务边界生效）`);
    }

    let task;
    try {
      task = await controller.claim(workerId);
    } catch (e) {
      recordError('claim', e);
      break;
    }
    if (task && typeof task === 'object' && task.ok === false) {
      recordError('claim', task.reason || task.error || 'claim-rejected');
      break;
    }
    if (!task) {
      // 无任务可领：做一次过期回收；若回收出可领任务再继续，否则安全退出。
      const res = await sweep('idle');
      if (res && Number(res.count) > 0 && iterations + 1 < maxIterations) continue;
      break;
    }
    await processTask(task);
  }
  if (iterations >= maxIterations) {
    // 只有真的把循环预算跑满才报（例如任务永远领不完），避免正常收尾被误报。
    recordError('loop', `达到 maxIterations=${maxIterations}，停止继续领取`);
  }

  await sweep('final');
  if (typeof controller.snapshot === 'function') {
    try {
      const snap = controller.snapshot();
      summary.counts = snap && snap.counts ? snap.counts : null;
    } catch (_) {
      summary.counts = null;
    }
  }
  summary.ok = summary.failed === 0
    && summary.unsettled === 0
    && summary.errors.length === 0;
  return summary;
}
