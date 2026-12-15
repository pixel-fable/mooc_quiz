/**
 * tests/fixtures/run-cases.mjs —— 表驱动用例执行器
 *
 * 加用例只改 cases.json，不改代码。
 * 跑：node tests/fixtures/run-cases.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve } from '../../packages/core/resolve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CASES = path.join(__dirname, 'cases.json');

const cases = JSON.parse(fs.readFileSync(CASES, 'utf8').replace(/^\uFEFF/, ''));
let pass = 0, fail = 0;
const fails = [];

for (const c of cases) {
  const r = resolve({ type: c.type, answer: c.answer, options: c.options || [] });
  const want = c.expect || {};

  const problems = [];
  if (want.finish !== undefined && !!r.finish !== !!want.finish) problems.push(`finish: 实际 ${r.finish} 期望 ${want.finish}`);
  if (want.index !== undefined && r.index !== want.index) problems.push(`index: 实际 ${r.index} 期望 ${want.index}`);
  if (want.indices !== undefined && JSON.stringify(r.indices) !== JSON.stringify(want.indices)) {
    problems.push(`indices: 实际 ${JSON.stringify(r.indices)} 期望 ${JSON.stringify(want.indices)}`);
  }
  if (want.value !== undefined && r.value !== want.value) problems.push(`value: 实际 "${r.value}" 期望 "${want.value}"`);

  if (problems.length === 0) { pass++; console.log(`  ✅ ${c.name}`); }
  else { fail++; fails.push(c.name); console.log(`  ❌ ${c.name}\n      ${problems.join('\n      ')}`); }
}

console.log(`\n===== 用例：${pass} 通过 / ${fail} 失败（共 ${cases.length} 条）=====`);
if (fail) { console.log('失败用例:', fails.join('; ')); process.exitCode = 1; }
else console.log('全部通过（表驱动，加用例只改 cases.json）');
