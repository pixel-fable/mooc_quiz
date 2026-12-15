/** exam.mjs 读题表达式回归：用 2026-12-15 旧考试页真实 item HTML（happy-dom，0 浏览器）验证。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { EXAM_QUESTIONS_EXPR, judgeSubmittedText, examPrecheck } from '../../packages/site-icourse163/exam.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
let pass = 0, fail = 0;
function ok(label, cond, extra) { if (cond) { pass++; console.log('  ✅ ' + label); } else { fail++; console.log('  ❌ ' + label + (extra == null ? '' : ' ' + extra)); } }
const s = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'exam_structured_20261215.json'), 'utf8'));
const win = new Window({ url: 'https://example.test' });
win.HTMLElement.prototype.getClientRects = function () { return [{ width: 10, height: 10 }]; };
win.document.body.innerHTML = s.items.map(it => it.html).join('\n');
const arr = JSON.parse(win.eval(EXAM_QUESTIONS_EXPR));
ok('读到 20 题', arr.length === 20, arr.length);
ok('Q1 是选择题（4 个选项）', arr[0].isChoice === true && arr[0].radios.length === 4, JSON.stringify(arr[0].radios.length));
ok('Q1 选项带字母+文本', arr[0].radios[0].letter === 'A' && arr[0].radios[0].text.length > 1, JSON.stringify(arr[0].radios[0]));
ok('Q11 是填空（textarea）', arr[10].isChoice === false && arr[10].blank && arr[10].blank.tag === 'TEXTAREA', JSON.stringify(arr[10].blank));
ok('空卷预检不通过', (await examPrecheck({ async ev(expr) { return win.eval(expr); } })).ok === false);
ok('提交成功文本识别', judgeSubmittedText('答案已成功提交！请耐心等待成绩公布').submitted === true);
ok('未提交文本不误判', judgeSubmittedText('开始考试 还有机会').submitted === false);
console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) process.exitCode = 1;
