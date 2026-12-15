/**
 * packages/core/stemstore.test.mjs —— 新跑边存的安全规则（离线，毫秒级）
 * 跑：node packages/core/stemstore.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeStems, recordStems, readBank, lookupStemIn } from './stemstore.mjs';
import { stemHash } from './stem.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
};
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stemstore-'));
const file = path.join(dir, 'bank.json');
const seed = () => ({ _meta: { note: 'test' }, units: {} });
fs.writeFileSync(file, JSON.stringify(seed()), 'utf8');

console.log('\n[1] 只收接口答案，不收自己填的');
{
  const bank = seed();
  const r = mergeStems(bank, [
    { stem: 'I am in Sales,', answer: 'B', unit: 1, q: 1, source: 'api' },
    { stem: 'She is in Accounts,', answer: 'B', unit: 1, q: 2, source: 'filled' },
    { stem: '', answer: 'B', unit: 1, q: 3, source: 'api' },
    { stem: 'No answer here', answer: '', unit: 1, q: 4, source: 'api' }
  ]);
  eq('只加 1 条', r.added, 1);
  eq('跳过 3 条', r.skipped, 3);
  eq('库里只有 1 个指纹', r.total, 1);

  const r2 = mergeStems(bank, [{ stem: 'x', answer: 'A', source: 'filled' }], { allowUnverified: true });
  eq('allowUnverified 后能收', r2.added, 1);
}

console.log('\n[2] 重复不加、冲突不覆盖');
{
  const bank = seed();
  mergeStems(bank, [{ stem: 'Same stem here', answer: 'C', unit: 2, q: 5, source: 'api' }]);
  const dup = mergeStems(bank, [{ stem: ' Same   stem here ', answer: 'C', source: 'api' }]);
  eq('归一化后算重复', dup.dup, 1);
  eq('没有新增', dup.added, 0);

  const bad = mergeStems(bank, [{ stem: 'Same stem here', answer: 'D', unit: 2, q: 5, source: 'api' }]);
  eq('答案不一致 → 冲突', bad.conflicted, 1);
  eq('旧答案不被覆盖', bank._meta.stems[stemHash('Same stem here')], 'C');
  eq('冲突进台账', bank._meta.stem_conflicts.length, 1);
}

console.log('\n[3] 落盘：原子写、可重读、不留临时文件');
{
  const r = recordStems(file, [
    { stem: 'Fill in the blank ____', answer: 'Beijing', unit: 3, q: 7, source: 'api' },
    { stem: 'Judge this one', answer: 'T', unit: 3, q: 8, source: 'api' }
  ]);
  eq('写入 2 条', r.added, 2);
  ok('written=true', r.written === true);

  const back = readBank(file);
  eq('库里能查到', back._meta.stems[stemHash('Fill in the blank ____')], 'Beijing');
  eq('明细记了单元/题号', back._meta.stem_meta[stemHash('Judge this one')].unit, 3);

  const leftovers = fs.readdirSync(dir).filter(n => n.includes('.tmp-'));
  eq('没有残留临时文件', leftovers.length, 0);

  const dry = recordStems(file, [{ stem: 'Only dry', answer: 'A', source: 'api' }], { dry: true });
  eq('dry 也统计', dry.added, 1);
  ok('dry 不落盘', lookupStemIn(file, 'Only dry') === null);

  const again = recordStems(file, [{ stem: 'Only dry', answer: 'A', source: 'api' }]);
  eq('真正写入', again.added, 1);
  ok('能按题干查回来', lookupStemIn(file, 'Only dry').answer === 'A');
}

console.log('\n[4] 空白/标点差异算同一个题干');
{
  const bank = seed();
  mergeStems(bank, [{ stem: 'ＡＢＣ　test', answer: 'A', source: 'api' }]);
  const r = mergeStems(bank, [{ stem: 'abc test', answer: 'A', source: 'api' }]);
  eq('全角/空格/大小写归一后重复', r.dup, 1);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
