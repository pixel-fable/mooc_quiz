/**
 * packages/core/quota.test.mjs —— 配额（离线，毫秒级）
 */
import { remaining, filterQuota, consume, DEFAULT_LIMITS, kindOf } from './quota.mjs';

let pass = 0, fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ❌ ' + n + (e === undefined ? '' : ' → ' + JSON.stringify(e))); } };
const eq = (n, g, w) => ok(n, JSON.stringify(g) === JSON.stringify(w), { g, w });

console.log('\n[1] 默认限度');
{
  eq('单元测验 2 次', DEFAULT_LIMITS['unit-quiz'], 2);
  eq('视频不限', DEFAULT_LIMITS.video, Infinity);
  eq('kind 取 task.kind', kindOf({ kind: 'unit-quiz', type: 'quiz' }), 'unit-quiz');
  eq('没有 kind 用 type', kindOf({ type: 'video' }), 'video');
}

console.log('\n[2] remaining：按单元累计');
{
  const t = { unit: 1, kind: 'unit-quiz' };
  eq('没用过 → 2', remaining(t, {}), 2);
  eq('用过 1 次 → 1', remaining(t, { used: { 'u1:unit-quiz': 1 } }), 1);
  eq('用满 → 0', remaining(t, { used: { 'u1:unit-quiz': 2 } }), 0);
  eq('别的单元不串', remaining({ unit: 2, kind: 'unit-quiz' }, { used: { 'u1:unit-quiz': 2 } }), 2);
  eq('视频不限', remaining({ unit: 1, type: 'video' }, {}), Infinity);
}

console.log('\n[3] filterQuota：超限进 blocked，不静默丢');
{
  const tasks = [
    { unit: 1, kind: 'unit-quiz', cid: 'q1' },
    { unit: 1, kind: 'unit-quiz', cid: 'q2' },
    { unit: 1, kind: 'unit-quiz', cid: 'q3' },
    { unit: 1, type: 'video', cid: 'v1' }
  ];
  const r = filterQuota(tasks, { used: { 'u1:unit-quiz': 1 } }, {});
  eq('只剩 1 次 → allowed 1 个测验', r.allowed.filter(t => t.kind === 'unit-quiz').length, 1);
  eq('被挡 2 个', r.blocked.length, 2);
  eq('视频不受限', r.allowed.filter(t => t.type === 'video').length, 1);
}

console.log('\n[4] 同一轮里也要累计（防止一次跑两个）');
{
  const tasks = [
    { unit: 2, kind: 'unit-quiz', cid: 'a' },
    { unit: 2, kind: 'unit-quiz', cid: 'b' },
    { unit: 2, kind: 'unit-quiz', cid: 'c' }
  ];
  const r = filterQuota(tasks, {}, {});
  eq('全新单元只放行 2 个', r.allowed.length, 2);
  eq('第 3 个被挡', r.blocked.length, 1);
}

console.log('\n[5] policy.limits 可覆盖');
{
  const r = filterQuota([{ unit: 3, kind: 'unit-quiz' }, { unit: 3, kind: 'unit-quiz' }], {}, { limits: { 'unit-quiz': 1 } });
  eq('限 1 次 → 只放行 1 个', r.allowed.length, 1);
}

console.log('\n[6] consume：记账 + 不改入参');
{
  const s0 = { used: {} };
  const s1 = consume(s0, { unit: 4, kind: 'unit-quiz' });
  eq('记上 1 次', s1.used['u4:unit-quiz'], 1);
  eq('原状态不变', s0.used['u4:unit-quiz'], undefined);
  const s2 = consume(s1, { unit: 4, kind: 'unit-quiz' });
  eq('累加到 2', s2.used['u4:unit-quiz'], 2);
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
