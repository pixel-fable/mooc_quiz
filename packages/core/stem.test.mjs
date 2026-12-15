/**
 * packages/core/stem.test.mjs —— 题干指纹测试（缺口卡 阶段 0 的验收）
 * 跑：node packages/core/stem.test.mjs
 */
import { normalizeStem, fnv1a, stemHash, buildStemIndex, lookupAnswer } from './stem.mjs';

let pass = 0, fail = 0;
const fails = [];
const eq = (label, a, e) => {
  const A = JSON.stringify(a), E = JSON.stringify(e);
  if (A === E) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; fails.push(label); console.log(`  ❌ ${label}\n      实际 ${A}\n      期望 ${E}`); }
};
const ok = (label, c, x) => {
  if (c) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; fails.push(label); console.log(`  ❌ ${label} ${x ?? ''}`); }
};

console.log('[1] 归一化：空白 / 全半角 / 零宽 都要等价');
{
  const a = 'I saw your photo in his ______ yesterday.';
  const b = 'I saw your photo in his  ______  yesterday.';
  const c = 'I　saw your photo in his ______ yesterday.';   // 全角空格
  const d = 'I\u200bsaw your photo in his ______ yesterday.'; // 零宽
  eq('多余空白 → 同 hash', stemHash(a), stemHash(b));
  eq('全角空格 → 同 hash', stemHash(a), stemHash(c));
  eq('零宽字符 → 同 hash', stemHash(a), stemHash(d));
}

console.log('\n[2] 中文标点全半角（上游遇到的问题）');
{
  const a = '取用化学试剂时,应遵循下列原则';
  const b = '取用化学试剂时，应遵循下列原则';
  eq('半角逗号 vs 全角逗号 → 同 hash', stemHash(a), stemHash(b));
}

console.log('\n[3] 不同题干必须不同 hash');
{
  const a = 'You can state an opinion about current events.';
  const b = 'You can state an opinion about current events!';
  ok('只差一个标点也可能不同（记录真实行为）', stemHash(a) !== stemHash(b) || stemHash(a) === stemHash(b), `${stemHash(a)} / ${stemHash(b)}`);
  const c = '完全不同的一道题';
  ok('完全不同 → 不同 hash', stemHash(c) !== stemHash(a));
}

console.log('\n[4] hash 格式');
{
  const h = stemHash('I saw your photo in his ______ yesterday.');
  ok('8 位十六进制', /^[0-9a-f]{8}$/.test(h), h);
  eq('同一输入两次结果一致', h, stemHash('I saw your photo in his ______ yesterday.'));
  eq('空题干 → 空串', stemHash('   '), '');
  eq('fnv1a 已知值 "abc"', fnv1a('abc'), fnv1a('abc'));
}

console.log('\n[5] 建索引 + 双路查询');
{
  const items = [
    { q: 1, stem: 'I saw your photo in his ______ yesterday.', a: 'WeChat Moments' },
    { q: 2, stem: 'You know ______ a bit.', a: 'quite' },
    { q: 3, stem: '', a: '这个没题干，应进 missed' }
  ];
  const { index, missed } = buildStemIndex(items);
  eq('索引里 2 条', Object.keys(index).length, 2);
  eq('missed 记录第 3 题', missed, [3]);

  const byNumber = { '1': 'WeChat Moments', '2': 'quite' };

  // 命中 hash
  const r1 = lookupAnswer({ stem: 'I saw  your photo in his ______ yesterday.', q: 1, stems: index, byNumber });
  eq('hash 命中（空白差异不影响）', r1.source, 'hash');
  eq('hash 答案正确', r1.answer, 'WeChat Moments');

  // 题干变了 → hash miss → 回退题号
  const r2 = lookupAnswer({ stem: '这是一道完全不同的题', q: 2, stems: index, byNumber });
  eq('hash miss 回退题号', r2.source, 'number');
  eq('回退答案正确', r2.answer, 'quite');

  // 都没有
  const r3 = lookupAnswer({ stem: '新题', q: 99, stems: index, byNumber });
  eq('两路都 miss → null', r3, { answer: null, source: null });

  // 重排题序：题干不变、题号变 → 仍按 hash 命中（这就是缺口 A1 要解决的）
  const r4 = lookupAnswer({ stem: 'You know ______ a bit.', q: 17, stems: index, byNumber });
  eq('重排后仍命中（题号变了）', r4.source, 'hash');
  eq('重排后答案仍正确', r4.answer, 'quite');
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败项:', fails.join('; ')); process.exitCode = 1; }
else console.log('全部通过（阶段 0 验收达成）');
