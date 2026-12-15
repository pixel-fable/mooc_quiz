/**
 * packages/core/reconcile.mjs —— 对账（小时级）：还剩哪些任务没做
 *
 * 对应《设计总纲》§5 第一层。输入是"期望态 vs 实际态"，输出是"下一件事"。
 * 纪律：纯函数，不看 DOM、不存文件；状态由调用方喂进来。
 */

/** 任务优先级：测验先于视频先于文档（可被 policy.priority 覆盖） */
export const DEFAULT_PRIORITY = { quiz: 0, review: 1, discuss: 2, video: 3, doc: 4 };

/** 任务唯一键：同一单元同一类型同一 cid 视为同一件事 */
export function taskKey(t) {
  if (!t) return '';
  return `u${t.unit}:${t.type}${t.cid ? `:${t.cid}` : ''}`;
}

/**
 * 把调用方给的“平台实际态”归一化成已完成的 taskKey 集合。
 * 支持：Set / 字符串数组 / {done: {key:...}} / {done: Set|Array}。
 * 返回值 null 表示“未提供 actual”，调用方退回本地 state.done。
 */
export function actualDoneSet(actual) {
  if (actual === null || actual === undefined) return null;
  const out = new Set();
  const add = v => {
    if (v && typeof v === 'object' && v.done !== undefined) v = v.done;
    if (v instanceof Set) { for (const k of v) out.add(String(k)); return; }
    if (Array.isArray(v)) { for (const k of v) out.add(String(k)); return; }
    if (v && typeof v === 'object') {
      for (const [k, yes] of Object.entries(v)) if (yes) out.add(String(k));
    }
  };
  add(actual);
  return out;
}

/**
 * @param {{tasks?:Array, state?:{done?:Record<string,boolean>}, policy?:{priority?:object, maxPerRun?:number}, actual?:any}} p
 *   actual：平台实际态（已完成 taskKey 的集合/数组/映射）。给了就以它为准；
 *   不给仍用本地 state.done（保持旧行为）。不给不猜、不伪造。
 * @returns {{next:object|null, pending:Array, done:Array, skippedDone:number}}
 */
export function reconcile({ tasks = [], state = {}, policy = {}, actual } = {}) {
  const doneMap = (state && state.done) || {};
  const actualDone = actualDoneSet(actual);
  const order = Object.assign({}, DEFAULT_PRIORITY, policy.priority || {});

  const done = [];
  const pending = [];
  for (const t of tasks) {
    if (!t || !t.type) continue;
    const key = taskKey(t);
    const already = actualDone ? actualDone.has(key) : !!doneMap[key];
    if (already) done.push(t);
    else pending.push(t);
  }

  const rank = t => (order[t.type] == null ? 99 : order[t.type]);
  pending.sort((a, b) => {
    if (a.unit !== b.unit) return Number(a.unit) - Number(b.unit);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return String(a.cid || '').localeCompare(String(b.cid || ''));
  });

  const max = policy.maxPerRun > 0 ? Math.min(policy.maxPerRun, pending.length) : pending.length;
  const slice = pending.slice(0, max);

  return {
    next: slice[0] || null,
    pending: slice,
    done,
    skippedDone: done.length
  };
}

/** 把一次任务结果写进状态（纯函数，返回新状态） */
export function markDone(state = {}, task, extra = {}) {
  const key = taskKey(task);
  const prev = state.done || {};
  return Object.assign({}, state, {
    done: Object.assign({}, prev, { [key]: Object.assign({ at: new Date().toISOString() }, extra) })
  });
}
