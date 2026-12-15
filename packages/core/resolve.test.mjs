/**
 * packages/core/resolve.test.mjs —— 题型解析的单元测试（0 依赖，毫秒级）
 * 跑：node packages/core/resolve.test.mjs
 */
import { resolve, resolveSingle, resolveMultiple, resolveCompletion, normalizeOption, letterToIndex, RESOLVERS } from './resolve.mjs';

let pass = 0, fail = 0;
const fails = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; fails.push(label); console.log(`  ❌ ${label}\n      实际 ${a}\n      期望 ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; fails.push(label); console.log(`  ❌ ${label} ${extra ?? ''}`); }
}

console.log('[1] 工具函数');
eq('normalizeOption 去前导字母', normalizeOption('A. 正确'), '正确');
eq('normalizeOption 去空白', normalizeOption(' 正 确 '), '正确');
eq('letterToIndex A', letterToIndex('A'), 0);
eq('letterToIndex Z', letterToIndex('Z'), 25);
eq('letterToIndex 非法', letterToIndex('1'), -1);

console.log('\n[2] 判断 / 单选');
eq('A → 下标0', resolveSingle('A', ['正确', '错误']), { finish: true, index: 0 });
eq('B → 下标1', resolveSingle('B', ['正确', '错误']), { finish: true, index: 1 });
eq('文本"错误" → 下标1', resolveSingle('错误', ['正确', '错误']), { finish: true, index: 1 });
eq('字母越界 → 失败', resolveSingle('E', ['甲', '乙']).finish, false);
eq('空答案 → 失败', resolveSingle('', ['甲']).finish, false);
eq('无选项 → 失败', resolveSingle('A', []).finish, false);

console.log('\n[3] 多选');
eq('AC → [0,2]', resolveMultiple('AC', ['甲', '乙', '丙', '丁']), { finish: true, indices: [0, 2] });
eq('A,C → [0,2]', resolveMultiple('A,C', ['甲', '乙', '丙']), { finish: true, indices: [0, 2] });
eq('文本数组', resolveMultiple(['丙', '甲'], ['甲', '乙', '丙']), { finish: true, indices: [0, 2] });
eq('全不匹配 → 失败', resolveMultiple('XY', ['甲', '乙']).finish, false);

console.log('\n[4] 填空');
eq('文本写入', resolveCompletion(' WeChat Moments '), { finish: true, value: 'WeChat Moments' });
eq('空 → 失败', resolveCompletion('   ').finish, false);

console.log('\n[5] 统一入口 + 未知题型必须响亮失败');
eq('judgement 分发', resolve({ type: 'judgement', answer: 'A', options: ['正确', '错误'] }).index, 0);
eq('completion 分发', resolve({ type: 'completion', answer: 'quite' }).value, 'quite');
const unk = resolve({ type: 'sort', answer: 'BADC', options: ['甲', '乙'] });
eq('未知题型 finish=false', unk.finish, false);
ok('未知题型给原因', /未知题型/.test(unk.reason || ''), unk.reason);
eq('注册表含 4 种', Object.keys(RESOLVERS).sort(), ['completion', 'judgement', 'multiple', 'single']);

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败项:', fails.join('; ')); process.exitCode = 1; }
else console.log('全部通过（毫秒级，无需浏览器）');
