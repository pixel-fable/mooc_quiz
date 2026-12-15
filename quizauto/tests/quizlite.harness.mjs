/**
 * tests/quizlite.harness.mjs —— 移植代码的**毫秒级**测试床
 *
 * 为什么需要它：之前每次验证都要走"真浏览器 → CDP → 导航 → 等 9 秒 → 注入 → 读结果"，
 * 一轮 1–3 分钟；今天的 89 次失败里绝大多数是环境问题，却被迫用最慢的路径排查。
 *
 * 这套床子用 happy-dom 造一个假 DOM，把 35-quiz-lite.js 直接加载进 Node，
 * 单独验证它内部的**纯逻辑**（解析、匹配、映射、写入）。
 *
 * 跑：node tests/quizlite.harness.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src', '35-quiz-lite.js');

/* ---------------- 造一个假页面 ---------------- */
function makeWindow(html) {
  const win = new Window({ url: 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457#/learn/content?type=detail&id=1279515655&cid=1322373680' });
  win.document.body.innerHTML = html;
  return win;
}

/* ---------------- 加载移植模块 ---------------- */
function loadModule(win) {
  global.window = win;
  global.document = win.document;
  global.location = win.location;
  global.Event = win.Event;
  global.MutationObserver = win.MutationObserver;
  global.HTMLElement = win.HTMLElement;
  global.HTMLInputElement = win.HTMLInputElement;
  global.HTMLTextAreaElement = win.HTMLTextAreaElement;
  global.getComputedStyle = (el) => win.getComputedStyle(el);
  global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  global.AbortController = win.AbortController || AbortController;
  global.fetch = global.fetch || (() => Promise.reject(new Error("no fetch in harness")));

  // 最小 QA 桩：只提供模块真正用到的 util
  const QA = {
    util: {
      visible: el => !!(el && el.getClientRects && el.getClientRects().length),
      textOf: el => (el && el.textContent) || '',
      normalize: s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(),
      deepMerge: (...o) => Object.assign({}, ...o),
      toArray: x => Array.prototype.slice.call(x || []),
      on: () => () => {},
      wait: ms => new Promise(r => setTimeout(r, ms))
    },
    log: () => {},
    version: 'harness'
  };
  win.QuizAutomation = QA;
  global.QuizAutomation = QA;

  const src = fs.readFileSync(SRC, 'utf8');
  // 用 vm + filename 求值：这样 c8 覆盖率能认出这是哪个文件（new Function 追踪不到）
  const script = new vm.Script(src, { filename: SRC });
  script.runInThisContext();
  return QA.QuizLite;
}

/* ---------------- 断言工具 ---------------- */
let pass = 0, fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push({ label, actual: a, expected: e }); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push({ label, actual: String(extra) }); console.log(`  ❌ ${label}  ${extra ?? ''}`); }
}

/* ---------------- 假页面 HTML ---------------- */
const QUIZ_HTML = `
<div class="u-questionItem m-choiceQuestion" data-i="1">
  <div class="j-richTxt">You can state an opinion about current events.</div>
  <div class="j-choicebox"><ul class="choices">
    <li><input class="u-tbi" type="radio"><label class="u-tbl"><div class="optionPos">A.</div><div class="optionCnt">正确</div></label></li>
    <li><input class="u-tbi" type="radio"><label class="u-tbl"><div class="optionPos">B.</div><div class="optionCnt">错误</div></label></li>
  </ul></div>
</div>
<div class="u-questionItem m-fillblankQuestion" data-i="2">
  <div class="j-richTxt">I saw your photo in his ______ yesterday.</div>
  <textarea class="inputtxt"></textarea>
</div>
`;

const win = makeWindow(QUIZ_HTML);
const QL = loadModule(win);
console.log('模块加载:', QL ? 'OK' : 'FAIL', '| 函数数:', QL ? Object.keys(QL).length : 0);

/* ---------------- 纯逻辑：解析接口答案 ---------------- */
console.log('\n[1] lqParseApiQuestion —— 判断题');
{
  const q = QL.lqParseApiQuestion({
    type: 4,
    options: [{ id: '1', label: '正确' }, { id: '2', label: '错误' }],
    correctOptionIds: ['1']
  });
  ok('解析出对象', !!q, q);
  eq('letters = A', q && q.letters, ['A']);
  eq('labels = 正确', q && q.labels, ['正确']);
  eq('allLabels 两个选项', q && q.allLabels, ['正确', '错误']);
}

console.log('\n[2] lqParseApiQuestion —— 填空题');
{
  const q = QL.lqParseApiQuestion({
    type: 3,
    content: 'I saw your photo in his ______ yesterday.',
    correctOptionList: ['WeChat Moments']
  });
  ok('解析出对象', !!q, q);
  console.log('    实际解析:', JSON.stringify({ answers: q && q.answers, blanks: q && q.blanks, labels: q && q.labels }));
  // 实测：填空题答案落在 blanks，不是 answers（这也解释了 driver 里为什么要 q.answers || q.blanks）
  ok('blanks 含 WeChat Moments', Array.isArray(q && q.blanks) && String(q.blanks[0]).includes('WeChat'), q && q.blanks);
  // 实测：填空题的 answers 是 undefined（不是空数组）
  eq('answers 为 undefined', q && q.answers, undefined);
}

/* ---------------- 纯逻辑：字母/索引映射 ---------------- */
console.log('\n[3] lqLettersToIndexes / lqOptionArray');
{
  eq('A,C → [0,2]', QL.lqLettersToIndexes(['A', 'C'], 4), [0, 2]);
  eq('B → [1]', QL.lqLettersToIndexes(['B'], 4), [1]);
  const arr = QL.lqOptionArray({ options: [{ label: 'x' }, { label: 'y' }] });
  eq('选项数组长度 2', arr.length, 2);
}

/* ---------------- DOM：读页面题块 ---------------- */
console.log('\n[4] lqBlocks / lqOptions —— 真 DOM');
{
  const blocks = QL.lqBlocks(win.document);
  eq('识别出 2 个题块', blocks.length, 2);
  const opts = QL.lqOptions(blocks[0]);
  eq('第 1 题有 2 个选项', opts.length, 2);
}

/* ---------------- DOM：决定选项下标 ---------------- */
console.log('\n[5] lqCorrectIndexes —— 判断题 A 应指向第 0 个');
{
  const blocks = QL.lqBlocks(win.document);
  const q = QL.lqParseApiQuestion({
    type: 4,
    options: [{ id: '1', label: '正确' }, { id: '2', label: '错误' }],
    correctOptionIds: ['1']
  });
  const idx = QL.lqCorrectIndexes(blocks[0], q);
  ok('返回非空下标', idx && idx.length > 0, idx);
  eq('下标 = [0]', idx, [0]);
}

/* ---------------- DOM：填空写入 ---------------- */
console.log('\n[6] lqSetBlank —— 写 textarea');
{
  const ta = win.document.querySelector('textarea');
  QL.lqSetBlank(ta, 'WeChat Moments');
  eq('value 写入成功', ta.value, 'WeChat Moments');
  eq('回读一致', QL.lqFieldValue(ta), 'WeChat Moments');
}

/* ---------------- 字符串工具 ---------------- */
console.log('\n[7] lqStripTags / lqCoverage');
{
  eq('去标签（实测不 trim，前后各留一空格）', QL.lqStripTags('<p>你好</p>'), ' 你好 ');
  const c = QL.lqCoverage('abcdef', 'abcdef');
  ok('完全覆盖 = 1', Math.abs(c - 1) < 0.001, c);
  const c2 = QL.lqCoverage('xyz', 'abcdef');
  ok('完全无关 = 0', c2 === 0, c2);
}

/* ---------------- 汇总 ---------------- */
console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败明细:');
  failures.forEach(f => console.log('  -', f.label, '\n    实际:', f.actual, f.expected ? '\n    期望: ' + f.expected : ''));
  process.exitCode = 1;
} else {
  console.log('全部通过（用时 < 1 秒，无需浏览器）');
}
