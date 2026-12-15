/**
 * tests/review-helper.test.mjs —— MIT 互评/自评页内助手（headless）离线 DOM 测试
 *
 * 源：jiyeguang25/mooc-peer-review-helper v3.5.0（MIT）；移植说明见
 * packages/site-icourse163/review-helper.js 与 NOTICE.md。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.resolve(__dirname, '../../packages/site-icourse163/review-helper.js');
const SRC = fs.readFileSync(HELPER, 'utf8');

let pass = 0, fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}${extra == null ? '' : '  ' + extra}`); }
}
function page(html) {
  const win = new Window({ url: 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1#/learn/content' });
  win.document.body.innerHTML = html;
  win.eval(SRC);
  return win;
}

console.log('\n[1] 移植声明与 API');
{
  ok('源文件保留 MIT 来源署名', /jiyeguang25\/mooc-peer-review-helper/.test(SRC) && /MIT/.test(SRC));
  const win = page('<div>继续进行互评</div>');
  const h = win.__moocReviewHelper;
  eq('version', h.version, '3.5.0-headless');
  for (const k of ['detectPage', 'onListPage', 'isReviewFinished', 'selectMaxScore', 'fillComments', 'findSubmitBtn', 'runReview']) {
    eq(`导出 ${k}`, typeof h[k], 'function');
  }
}

console.log('\n[2] 列表页 / 批阅页识别');
{
  const list = page('<div>继续进行互评</div>');
  const d1 = list.__moocReviewHelper.detectPage();
  eq('列表页 list', d1.list, true);
  eq('列表页 eval', d1.eval, false);

  const evalPage = page('<div class="j-answer">学生答案</div><input type="radio" name="s" value="100">');
  const d2 = evalPage.__moocReviewHelper.detectPage();
  eq('批阅页 eval', d2.eval, true);
  eq('批阅页不是列表', d2.list, false);
  eq('j-answer 存在时 onListPage=false', evalPage.__moocReviewHelper.onListPage(), false);

  const done = page('<div>批阅完成，暂无待批</div>');
  eq('完成文案', done.__moocReviewHelper.isReviewFinished(), true);
}

console.log('\n[3] 动态选每组最高分（不写死组数）');
{
  const win = page(`
    <div><input type="radio" name="a" value="80"><input type="radio" name="a" value="100"></div>
    <div><input type="radio" name="b" value="10"><input type="radio" name="b" value="20"></div>
    <div><input type="radio" name="c" value="0" disabled><input type="radio" name="c" value="5"></div>
  `);
  const h = win.__moocReviewHelper;
  eq('选 3 组', h.selectMaxScore(), 3);
  const vals = [...win.document.querySelectorAll("input[type=radio]:checked")].map(r => r.value);
  eq('每组取最高且跳过 disabled', vals, ['100', '20', '5']);
}

console.log('\n[4] 评语填充与提交按钮识别');
{
  const win = page(`
    <textarea class="j-textarea inputtxt"></textarea>
    <div contenteditable="true"></div>
    <a class="j-submitbtn">提交</a>
  `);
  const h = win.__moocReviewHelper;
  eq('填充 2 处', h.fillComments('优秀，完成度很高。'), 2);
  eq('textarea 值', win.document.querySelector('textarea').value, '优秀，完成度很高。');
  eq('contenteditable 文本', win.document.querySelector('[contenteditable]').textContent, '优秀，完成度很高。');
  ok('找到 j-submitbtn', !!h.findSubmitBtn());
}

console.log(`\n===== 互评助手：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败断言:', failures.join('; ')); process.exitCode = 1; }
