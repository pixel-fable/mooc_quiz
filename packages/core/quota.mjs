/**
 * packages/core/quota.mjs —— 配额（14 功能里的 quota）
 *
 * 为什么需要：单元测验每单元只有 2 次机会，交了不退。跑一轮之前必须先算"还能不能做"，
 * 而不是做到"开始测验"那一步才发现次数已经用完。
 *
 * 约定：
 *   - 限度来自 policy.limits（可覆盖），默认 unit-quiz:2、其余不限
 *   - 已用次数来自 state.used = { 'u1:unit-quiz': 1 }
 *   - 超限的任务不丢弃，进 blocked 列表（报表里必须看得到，不许静默跳过）
 */

export const DEFAULT_LIMITS = {
  'unit-quiz': 2,
  quiz: 2,
  'lesson-quiz': Infinity,
  video: Infinity,
  doc: Infinity,
  review: Infinity,
  discuss: Infinity
};

/** 任务口径：unit-quiz / lesson-quiz / video / doc / review / discuss */
export function kindOf(task) {
  if (!task) return 'unknown';
  return task.kind || task.type || 'unknown';
}

/** 某任务在某个单元还剩几次 */
export function remaining(task, state = {}, policy = {}) {
  const limits = Object.assign({}, DEFAULT_LIMITS, policy.limits || {});
  const cap = limits[kindOf(task)];
  if (cap == null || cap === Infinity) return Infinity;
  const key = `u${task.unit}:${kindOf(task)}`;
  const used = (state.used && state.used[key]) || 0;
  return Math.max(0, cap - used);
}

/**
 * 过滤：能做的 / 被配额挡住的
 * @returns {{allowed:Array, blocked:Array<{task:object, key:string, used:number, cap:number}>}}
 */
export function filterQuota(tasks = [], state = {}, policy = {}) {
  const limits = Object.assign({}, DEFAULT_LIMITS, policy.limits || {});
  const allowed = [];
  const blocked = [];
  const seen = {};
  for (const t of tasks) {
    const kind = kindOf(t);
    const cap = limits[kind];
    const key = `u${t.unit}:${kind}`;
    const usedAlready = ((state.used && state.used[key]) || 0) + (seen[key] || 0);
    if (cap != null && cap !== Infinity && usedAlready >= cap) {
      blocked.push({ task: t, key, used: usedAlready, cap });
      continue;
    }
    seen[key] = (seen[key] || 0) + 1;
    allowed.push(t);
  }
  return { allowed, blocked };
}

/** 记账：一次任务跑完（尤其单元测验）把已用次数 +1（纯函数） */
export function consume(state = {}, task) {
  const key = `u${task.unit}:${kindOf(task)}`;
  const used = Object.assign({}, state.used);
  used[key] = (used[key] || 0) + 1;
  return Object.assign({}, state, { used });
}
