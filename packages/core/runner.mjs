/**
 * packages/core/runner.mjs —— 把三层接起来（无浏览器也能跑）
 *
 *   Reconcile（做哪个） → FSM（走到哪） → Middleware（怎么安全地做）
 *
 * 端口（ports）是唯一 IO 边界：换平台 = 换 site 包 + 换端口实现，
 * 这套循环一行不改。测试里喂一个假端口就能 0.1 秒跑完全流程。
 */

import { start, transition, isTerminal } from './flow.mjs';
import { compose, pace, retry, events } from './middleware.mjs';
import { reconcile, markDone, taskKey } from './reconcile.mjs';
import { collectHostActual, summarizeActual, emptyActualWithUnknown } from './actual-host.mjs';
import { UNKNOWN_REASONS } from './actual.mjs';
import { loadState, saveState } from './state.mjs';
import { filterQuota } from './quota.mjs';

/** 视频/文档走 media 流程，其余走 quiz 流程 */
export function flowOf(task) {
  return task && (task.type === 'video' || task.type === 'doc') ? 'media' : 'quiz';
}

/**
 * 解析可信运行期提交模式（Phase 1B2b）。
 * 接受：
 *   - 字符串 'manual' | 'auto'（CLI / 测试的静态可信值）；
 *   - 运行期模式源（{ get() } 或函数）——必须来自 CLI 初值 + HMI 命令队列；
 *   - 仅当 submitMode 未给出时，才退回 policy.modeSource。
 * 非法值/读取异常一律按 manual（fail-closed，绝不悄悄进 auto）。
 * 绝不读 task.submitMode / task.autoSubmit。
 */
export function resolveSubmitMode(policy = {}) {
  const source = policy && typeof policy === 'object' ? policy.submitMode : undefined;
  const readSource = value => {
    try {
      const mode = typeof value === 'function'
        ? value()
        : (value && typeof value.get === 'function' ? value.get() : null);
      return mode === 'auto' || mode === 'manual' ? mode : 'manual';
    } catch (_) {
      return 'manual';
    }
  };
  if (source === 'auto' || source === 'manual') return source;
  if (source !== undefined && source !== null) {
    // 非法字符串/非模式对象：fail-closed，不再看其他来源
    if (typeof source === 'object' || typeof source === 'function') return readSource(source);
    return 'manual';
  }
  const fallback = policy && typeof policy === 'object' ? policy.modeSource : undefined;
  if (fallback === 'auto' || fallback === 'manual') return fallback;
  if (fallback !== undefined && fallback !== null
    && (typeof fallback === 'object' || typeof fallback === 'function')) {
    return readSource(fallback);
  }
  return 'manual';
}

/**
 * 这一步该不该等人工点头
 * 优先级：任务自带 submit > policy.submitUnitQuiz
 * （随堂测验可重做 → machine；单元测验只剩 2 次 → human）
 *
 * Phase 3B / 1B2b：仅当可信运行期模式解析为 'auto' 且任务是单元测验
 * （task.kind === 'unit-quiz'）时，提交成功后不再停 awaiting-human，让 FSM 继续
 * verify → done。模式只认 policy，绝不读 task.submitMode / task.autoSubmit；
 * manual 与所有其他任务保持原判断（task.submit 也不改）。
 */
export function needsHumanSubmit(task, policy = {}) {
  if (resolveSubmitMode(policy) === 'auto' && task && task.kind === 'unit-quiz') return false;
  const v = task && task.submit != null ? task.submit : policy.submitUnitQuiz;
  return v === 'human';
}

/** 端口返回值归一化：字符串 = 事件名；对象 = { event, ...payload } */
function outcome(r) {
  if (typeof r === 'string') return { event: r };
  if (r && typeof r === 'object' && r.event) return r;
  return { event: 'ok' };
}

/**
 * 一道工序对应一次端口调用 —— 这就是《设计总纲》§3.2 的 IO 表落到代码
 * 端口没实现时默认 'ok'，方便先跑通形状再补实现
 */
function stepBody(ctx, ports) {
  const { task, step } = ctx;
  const p = ports || {};
  switch (step) {
    case 'locate': return p.locate ? p.locate(task) : 'found';
    case 'ready': return p.read ? p.read(task) : 'ok';
    case 'answer': return p.answer ? p.answer(task, ctx.question) : 'ok';
    case 'fill': return p.fill ? p.fill(task, ctx.answer, ctx.question) : 'ok';
    case 'submit': return p.submit ? p.submit(task) : 'ok';
    case 'verify': return p.verify ? p.verify(task) : 'ok';
    case 'play': return p.play ? p.play(task) : 'ok';
    default: throw new Error(`工序 "${step}" 没有执行体（flow=${ctx.flow}）`);
  }
}

/**
 * 跑完一个任务：状态机走到终态为止
 * @returns {{task:object, key:string, state:string, history:Array, error?:Error}}
 */
export async function driveTask({ task, ports, policy = {}, use, onEvent }) {
  const flow = flowOf(task);
  let m = start(flow);
  const ctx = { task, taskKey: taskKey(task), step: m.step, flow, policy, error: null };
  const emit = onEvent || (() => {});
  const run = use || ((c, terminal) => terminal(c));

  emit({ type: 'task.start', task: taskKey(task), flow, unit: task.unit, kind: task.type });

  while (!isTerminal(m)) {
    ctx.step = m.step;
    try {
      const out = await run(ctx, c => Promise.resolve(stepBody(c, ports)));
      const o = outcome(out);
      if (o.question !== undefined) ctx.question = o.question;
      if (o.answer !== undefined) ctx.answer = o.answer;
      if (o.value !== undefined) ctx.value = o.value;
      m = transition(m, o.event, { humanSubmit: needsHumanSubmit(task, policy) });
    } catch (err) {
      ctx.error = err;
      m = {
        flow,
        step: 'failed',
        history: [...m.history, { from: m.step, event: 'error', to: 'failed', message: String((err && err.message) || err) }]
      };
    }
  }

  // Phase 0B：verify 端口产生的 ctx.value（媒体证据）随 task.end 带出；
  // 没有 value 的业务不编造字段。不改 FSM、不改事件名。
  const endEvent = { type: 'task.end', task: taskKey(task), state: m.step };
  if (ctx.value !== undefined) endEvent.value = ctx.value;
  emit(endEvent);
  const result = { task, key: taskKey(task), state: m.step, history: m.history, error: ctx.error };
  if (ctx.value !== undefined) result.value = ctx.value;
  return result;
}

/**
 * 一轮：对账 → 逐任务跑 → 回写状态（可选每步落盘 = 断点）
 * @param {{
 *   tasks:Array, state?:object, policy?:object, ports?:object, onEvent?:Function, use?:Function, stateFile?:string,
 *   actual?:any, actualSources?:Map|object, evidence?:Array|object, fileHost?:object,
 *   actualEvidencePath?:string, actualTimeoutMs?:number, actualNow?:any
 * }} p
 *   stateFile：给了就每跑完一个任务原子写一次，断了能续（14 功能里的 checkpoint）
 *
 * actual 系列入参（opt-in，默认完全不启用）：
 *   - 都不传：对账继续用本地 state.done，行为与旧版完全一致；
 *   - actual：已采集好的平台实际态（collectActual 结果 / Set / 数组 / 映射），直接喂 reconcile；
 *   - actualSources / evidence / fileHost：先 collectHostActual（证据记录优先，
 *     其余任务用显式 actualSources；没给 actualSources 时用 ports.verify），再 reconcile({ actual })；
 *   - actual 与 actualSources/evidence/fileHost 同时给时，以 actual 为准；
 *   - 平台 unknown 的任务不会被跳过（进 pending 执行），本地 state.done 不再冒充平台完成；
 *   - report 会增加 actual 摘要（done 键 / unknown 及原因 / evidence 条数）。
 */
export async function runPipeline({
  tasks = [],
  state = {},
  policy = {},
  ports,
  onEvent,
  use,
  stateFile,
  actual,
  actualSources,
  evidence,
  fileHost,
  actualEvidencePath,
  actualTimeoutMs,
  actualNow
} = {}) {
  const sink = onEvent || (() => {});
  const base = stateFile ? loadState(stateFile) : state;
  // 配额先过一遍：次数用完的任务不进执行队列，但要留下 blocked（不许静默丢）
  const quota = filterQuota(tasks, base, policy);

  // actual 接宿主：显式提供才启用；缺省仍用本地 state.done（旧行为不变）
  const actualRequested = actual !== undefined || actualSources !== undefined
    || evidence !== undefined || fileHost !== undefined;
  let actualInput;
  let actualMode = 'provided';
  if (actualRequested) {
    if (actual !== undefined) {
      // null 也算“显式给了平台实际态”：按空 actual 处理，不回流到本地 state.done
      actualInput = actual === null ? { done: new Set(), unknown: [], evidence: [] } : actual;
      actualMode = 'provided';
    } else {
      actualMode = 'collected';
      try {
        actualInput = await collectHostActual({
          tasks: quota.allowed,
          ports,
          sources: actualSources,
          evidence,
          fileHost,
          evidencePath: actualEvidencePath,
          timeoutMs: actualTimeoutMs,
          now: actualNow
        });
      } catch (err) {
        // 采集本身异常 = 一个都没确认；全部任务留在 pending，不标 done
        actualInput = emptyActualWithUnknown(
          UNKNOWN_REASONS.EXCEPTION,
          String((err && err.message) || err),
          quota.allowed
        );
      }
    }
  }

  const rec = reconcile({
    tasks: quota.allowed,
    state: base,
    policy,
    ...(actualRequested ? { actual: actualInput } : {})
  });

  // 洋葱：重试（最外）→ 事件 → 限流 → 执行体
  // 重试放最外，每次尝试都能单独看到 step.start/step.error
  const mws = [];
  if (policy.retries > 0) mws.push(retry(policy.retries));
  mws.push(events(sink), pace(policy.pace || 0, policy.sleep));
  const chain = compose(mws);
  const useChain = (ctx, terminal) => chain(ctx, terminal);

  let nextState = base;
  const results = [];
  for (const task of rec.pending) {
    const r = await driveTask({ task, ports, policy, onEvent: sink, use: use || useChain });
    results.push(r);
    if (r.state === 'done' || r.state === 'awaiting-human') {
      nextState = markDone(nextState, task, { state: r.state });
      if (stateFile) saveState(nextState, stateFile);   // 断点：跑完一个存一个
    }
  }

  const count = s => results.filter(r => r.state === s).length;
  const report = {
    ok: count('failed') === 0,
    total: rec.pending.length,
    done: count('done'),
    awaitingHuman: count('awaiting-human'),
    paused: count('paused'),
    failed: count('failed'),
    skippedDone: rec.skippedDone,
    blockedByQuota: quota.blocked.map(b => b.key),
    results,
    state: nextState
  };
  if (actualRequested) {
    report.actual = summarizeActual(actualInput, { mode: actualMode });
  }
  return report;
}
