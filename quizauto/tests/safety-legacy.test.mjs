/**
 * tests/safety-legacy.test.mjs —— Phase 0A2/0A3 旧入口安全硬隔离回归（0 浏览器 / 0 网络）
 *
 * 守住 ADR-0002 / ADR-0007 §8（IL-01 不自动开始 / IL-02 不自动提交）：
 *   1. run_all.mjs 不再自动点「开始测验/开始答题」
 *   2. tools/fill_unit.mjs 不再自动勾协议 / 点 .j-startBtn
 *   3. auto_quiz.mjs 的 --submit 在启动浏览器/导航前被拒绝
 *   4. tools/fill_by_stem.mjs / tools/fill_u1.mjs 不再自动开始，题块不在时提示并退出
 *   5. make_snippet.mjs 的 submit 只供人工手动调用，--auto 只自动 run() 填写
 *   6. 全局扫描：除明确允许的例外外，根目录 + tools/ 的 active .mjs 自动开始/提交入口为 0
 *
 * 跑：node tests/safety-legacy.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

let pass = 0, fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}  ${extra == null ? '' : extra}`); }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const runAll = read('run_all.mjs');
const fillUnit = read('tools/fill_unit.mjs');
const autoQuiz = read('auto_quiz.mjs');
const fillByStem = read('tools/fill_by_stem.mjs');
const fillU1 = read('tools/fill_u1.mjs');
const makeSnippet = read('make_snippet.mjs');

/** 去掉纯注释行，只留可能的代码/提示行（带行号） */
function codeLines(src) {
  return src.split(/\r?\n/).map((text, i) => ({ text, line: i + 1 }))
    .filter(({ text }) => {
      const t = text.trim();
      if (!t) return false;
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return false;
      return true;
    });
}

/** 全局扫描规则（在代码/提示行里寻找自动开始或自动提交的痕迹） */
const DANGER_RULES = [
  { kind: '开始', re: /j-startBtn|#agreeCheck|j-agreeCt|开始测验|开始答题/ },
  { kind: '提交', re: /j-submitBtn|clickSubmit\s*\(|提交答案|提交试卷|交卷/ },
];

/**
 * 明确允许的例外（根目录 + tools/ 的 active .mjs）。
 * 除这些文件外，扫描结果必须为 0 处。
 */
const ALLOWED_EXCEPTIONS = new Map([
  ['run_all.mjs', '0A2 已硬隔离（[1] 断言：无自动开始/提交点击）'],
  ['auto_quiz.mjs', '0A2 已硬隔离（[3] 断言：--submit 入口拒绝，提交路径经 SafetyGate）'],
  ['tools/fill_unit.mjs', '0A2 已硬隔离（[2] 断言：无自动开始）'],
  ['run_lesson_quizzes.mjs', '随堂测验驱动：可重做，允许机器提交（ADR-0002）'],
  ['tools/mock_mooc.mjs', 'mock 夹具：不是真实入口'],
  ['make_snippet.mjs', '手动 DevTools 片段：submit() 只供人工调用，--auto 只 run()（[5] 断言）'],
]);

function scanSource(name, text) {
  const out = [];
  for (const { text: line, line: lineNo } of codeLines(text)) {
    for (const rule of DANGER_RULES) {
      if (rule.re.test(line)) out.push({ file: name, line: lineNo, kind: rule.kind, text: line.trim() });
    }
  }
  return out;
}

console.log('\n[1] run_all.mjs：不再自动点「开始测验/开始答题」');
{
  const clicky = codeLines(runAll).filter(({ text }) =>
    /开始测验|开始答题/.test(text) && /querySelector|\.filter\(|\.test\(|realClick|\.click\(/.test(text));
  eq('旧自动开始点击路径 0 行', clicky.length, 0);
  ok('已移除「开始答题」令牌', !runAll.includes('开始答题'));
  ok('保留 stopBeforeSubmit: true（不点提交）', runAll.includes('stopBeforeSubmit: true'));
  ok('不再引用 j-submitBtn', !runAll.includes('j-submitBtn'));
  ok('题块不在时提示需人工先开始', /需人工先开始[\s\S]{0,80}开始测验/.test(runAll));
  ok('题块不在时直接返回（无循环点击）', /if \(!n\) \{[\s\S]{0,160}return row;/.test(runAll));
}

console.log('\n[2] tools/fill_unit.mjs：不再自动勾协议 / 点开始');
{
  ok('不再引用 #agreeCheck', !fillUnit.includes('#agreeCheck'));
  ok('不再引用 .j-startBtn', !fillUnit.includes('.j-startBtn'));
  ok('不再引用 j-agreeCt', !fillUnit.includes('j-agreeCt'));
  const clicky = codeLines(fillUnit).filter(({ text }) =>
    /agreeCheck|j-startBtn|j-agreeCt|开始测验/.test(text) && /querySelector|\.click\(|realClick|\.test\(/.test(text));
  eq('自动开始/勾协议代码 0 行', clicky.length, 0);
  ok('题块不在时提示需人工先开始并退出', /需人工先开始[\s\S]{0,120}process\.exit\(1\)/.test(fillUnit));
  ok('保留填写（Input.insertText）', fillUnit.includes('Input.insertText'));
  ok('保留回读（.u-questionItem 读取）', fillUnit.includes('.u-questionItem'));
  ok('保留截图（Page.captureScreenshot）', fillUnit.includes('Page.captureScreenshot'));
}

console.log('\n[3] auto_quiz.mjs：--submit 启动前拒绝');
{
  ok('提示文案含「已禁用」', autoQuiz.includes('单元测验不自动提交，已禁用'));
  const rejectIdx = autoQuiz.indexOf('if (OPT.submit)');
  const selftestIdx = autoQuiz.indexOf("if (process.argv.includes('--selftest'))");
  const mainCallIdx = autoQuiz.indexOf('main().catch(');
  ok('存在入口级 if (OPT.submit) 拒绝', rejectIdx > 0);
  ok('拒绝在 selftest/main 之前', rejectIdx > 0 && selftestIdx > rejectIdx && mainCallIdx > rejectIdx);
  ok('提交路径经过 SafetyGate', /createSafetyGate\([\s\S]{0,400}ACTIONS\.QUIZ_SUBMIT[\s\S]{0,200}unitQuiz:\s*true/.test(autoQuiz));
  ok('非提交参数 --learn 保留', autoQuiz.includes("a === '--learn'"));
  ok('非提交参数 --only 保留', autoQuiz.includes("'--only':"));
  ok('非提交参数 --mock 保留', autoQuiz.includes("'--mock':"));
  ok('非提交参数 --login 保留', autoQuiz.includes("a === '--login'"));

  // 安全子进程：--port=1 + --selftest 只是兜底，即便拒绝回归也不会碰真浏览器；
  // 当前实现会在入口直接 exit(2)，根本到不了 selftest/main。
  const r = spawnSync(process.execPath, ['auto_quiz.mjs', '--submit', '--selftest', '--port=1'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  ok('--submit 子进程非 0 退出', r.status !== 0 && r.status !== null, `status=${r.status}`);
  ok('--submit 输出已禁用提示', out.includes('单元测验不自动提交，已禁用'), out.slice(0, 160));
  ok('--submit 未进入 selftest', !out.includes('自检：CDP 链路'));
}

console.log('\n[4] tools/fill_by_stem.mjs / tools/fill_u1.mjs：不再自动开始');
{
  for (const [name, src] of [['fill_by_stem', fillByStem], ['fill_u1', fillU1]]) {
    ok(`${name}：不再引用 #agreeCheck`, !src.includes('#agreeCheck'));
    ok(`${name}：不再引用 .j-startBtn`, !src.includes('.j-startBtn'));
    ok(`${name}：不再引用 j-agreeCt`, !src.includes('j-agreeCt'));
    const clicky = codeLines(src).filter(({ text }) =>
      /agreeCheck|j-startBtn|j-agreeCt|开始测验|开始答题/.test(text) && /querySelector|\.click\(|realClick|\.test\(/.test(text));
    eq(`${name}：自动开始/勾协议代码 0 行`, clicky.length, 0);
    ok(`${name}：题块不在时提示需人工先开始、关闭 WS 并退出`,
      /需人工先开始[\s\S]{0,240}ws\.close\(\)[\s\S]{0,80}process\.exit\(1\)/.test(src));
  }
  ok('fill_by_stem：保留按题干填写（stem + norm）', fillByStem.includes('b.stem') && fillByStem.includes('norm('));
  ok('fill_by_stem：保留回读（.u-questionItem 读取）', fillByStem.includes('.u-questionItem'));
  ok('fill_by_stem：保留截图（Page.captureScreenshot）', fillByStem.includes('Page.captureScreenshot'));
  ok('fill_u1：保留逐题填写（radio 点击）', fillU1.includes('input[type=radio]'));
  ok('fill_u1：保留回读（.u-questionItem 读取）', fillU1.includes('.u-questionItem'));
  ok('fill_u1：保留截图（Page.captureScreenshot）', fillU1.includes('Page.captureScreenshot'));
}

console.log('\n[5] make_snippet.mjs：submit 只供人工手动调用，--auto 只 run()');
{
  ok('源码标注：只供人工在 DevTools 手动调用', makeSnippet.includes('只供人工'));
  ok('源码标注：自动化流程禁止调用 submit()', makeSnippet.includes('禁止调用'));
  ok('源码标注：--auto 只自动执行 run()', makeSnippet.includes('只自动执行 run()'));

  // 真实生成一份 --auto 片段（只读 answer_bank.json，不碰浏览器/网络）
  const gen = spawnSync(process.execPath, ['make_snippet.mjs', '1', '--auto'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20000,
  });
  const snippet = gen.stdout || '';
  ok('--auto 生成成功', gen.status === 0 && snippet.length > 0, `status=${gen.status}`);
  ok('生成片段含手动标注（只供人工 / 手动调用）', snippet.includes('只供人工') && snippet.includes('手动调用'));
  ok('生成片段含禁止自动化调用 submit 的提示', snippet.includes('自动化流程禁止调用'));
  ok('--auto 末尾只注入 run() 填写', /\n\s*run\(\);\s*\n/.test(snippet));
  ok('--auto 不含自动 submit() 调用语句', !/__QUIZ\.submit\s*\(\s*\)\s*;/.test(snippet));
  ok('生成器 auto 分支只执行 run()（源码）', makeSnippet.includes("${auto ? 'run();' : ''}"));

  const sf = scanSource('make_snippet.mjs', makeSnippet);
  ok('make_snippet 无「开始」类 token', sf.every((f) => f.kind !== '开始'));
  const lines = makeSnippet.split(/\r?\n/);
  const submitAt = lines.findIndex((l) => /^\s*submit\(\)\s*\{/.test(l));
  const scoreAt = lines.findIndex((l) => /^\s*score\(\)\s*\{/.test(l));
  ok('make_snippet 的提交 token 只在人工 submit() 函数内',
    submitAt > 0 && scoreAt > submitAt && sf.every((f) => f.line >= submitAt + 1 && f.line < scoreAt + 1));
}

console.log('\n[6] 入口都保留明确提示');
{
  ok('run_all：需人工先开始', runAll.includes('需人工先开始'));
  ok('fill_unit：需人工先开始', fillUnit.includes('需人工先开始'));
  ok('fill_by_stem：需人工先开始', fillByStem.includes('需人工先开始'));
  ok('fill_u1：需人工先开始', fillU1.includes('需人工先开始'));
  ok('auto_quiz：单元测验不自动提交，已禁用', autoQuiz.includes('单元测验不自动提交，已禁用'));
}

console.log('\n[7] 全局扫描：根目录 + tools/ active .mjs（只读，不修改）');
const targetFiles = [];
for (const name of fs.readdirSync(ROOT).filter((n) => n.endsWith('.mjs'))) targetFiles.push(name);
const toolsDir = path.join(ROOT, 'tools');
if (fs.existsSync(toolsDir)) {
  for (const name of fs.readdirSync(toolsDir).filter((n) => n.endsWith('.mjs'))) {
    targetFiles.push('tools/' + name);
  }
}
const scanned = [];
const findings = [];
for (const rel of targetFiles) {
  if (ALLOWED_EXCEPTIONS.has(rel)) continue;
  scanned.push(rel);
  findings.push(...scanSource(rel, read(rel)));
}

console.log(
  '  扫描器自检：开始=' +
  scanSource('synthetic.mjs', 'const b = document.querySelector(".j-startBtn");').length +
  ' 提交=' + scanSource('synthetic.mjs', 'const b = document.querySelector("a.j-submitBtn, .j-submitBtn");').length +
  ' 提示=' + scanSource('synthetic.mjs', "console.log('需人工开始，脚本不点');").length
);
ok('扫描器能识别自动开始（合成样本）',
  scanSource('synthetic.mjs', 'const b = document.querySelector(".j-startBtn");').length > 0);
ok('扫描器能识别自动提交（合成样本）',
  scanSource('synthetic.mjs', 'const b = document.querySelector("a.j-submitBtn, .j-submitBtn");').length > 0);
ok('扫描器不把普通提示当点击（合成样本）',
  scanSource('synthetic.mjs', "console.log('需人工开始，脚本不点');").length === 0);
ok('扫描到 active 脚本', scanned.length > 0);
ok('fill_by_stem / fill_u1 在扫描范围内（不属于允许例外）',
  scanned.includes('tools/fill_by_stem.mjs') && scanned.includes('tools/fill_u1.mjs'));
ok('允许例外清单含随堂驱动 / mock 夹具 / 手动 DevTools 片段',
  ALLOWED_EXCEPTIONS.has('run_lesson_quizzes.mjs') &&
  ALLOWED_EXCEPTIONS.has('tools/mock_mooc.mjs') &&
  ALLOWED_EXCEPTIONS.has('make_snippet.mjs'));
ok('剩余报告不含允许的例外入口', findings.every((f) => !ALLOWED_EXCEPTIONS.has(f.file)));
eq('自动开始入口（允许例外之外）为 0', findings.filter((f) => f.kind === '开始').length, 0);
eq('自动提交入口（允许例外之外）为 0', findings.filter((f) => f.kind === '提交').length, 0);

for (const f of findings) {
  console.log(`  ⚠ ${f.file}:${f.line} [${f.kind}] ${f.text.replace(/\s+/g, ' ').slice(0, 120)}`);
}
console.log(`  扫描 ${scanned.length} 个 active 脚本，发现 ${findings.length} 处（只读，未修改）`);
console.log(`  允许例外 ${ALLOWED_EXCEPTIONS.size} 个：${[...ALLOWED_EXCEPTIONS.keys()].join(', ')}`);

console.log('\n' + '='.repeat(72));
console.log(`===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log('  - ' + f);
}
console.log(fail ? '存在失败' : '全部通过（Phase 0A2/0A3 旧入口硬隔离，0 浏览器）');
process.exitCode = fail ? 1 : 0;
