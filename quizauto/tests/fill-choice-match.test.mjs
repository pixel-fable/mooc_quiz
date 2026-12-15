/** 真机回归（2026-12-15 U2）：选项文本包含关系导致错点 —— "on sale" 必须先精确命中，不能选 "on sales"。 */
import { Window } from 'happy-dom';
import { createPorts } from '../../packages/site-icourse163/ports.mjs';
let pass = 0, fail = 0;
function ok(label, cond, extra) { if (cond) { pass++; console.log('  ✅ ' + label); } else { fail++; console.log('  ❌ ' + label + ' ' + (extra == null ? '' : extra)); } }
const win = new Window({ url: 'https://example.test' });
win.HTMLElement.prototype.getClientRects = function () { return [{ width: 10, height: 10 }]; };
win.document.body.innerHTML = `<div class="u-questionItem"><div class="j-richTxt">It's ______ today.</div><ul>
<li><label class="u-tbl"><input type="radio" name="q" id="a"><span>A. for sale</span></label></li>
<li><label class="u-tbl"><input type="radio" name="q" id="b"><span>B. in sale</span></label></li>
<li><label class="u-tbl"><input type="radio" name="q" id="c"><span>C. on sales</span></label></li>
<li><label class="u-tbl"><input type="radio" name="q" id="d"><span>D. on sale</span></label></li>
</ul></div>`;
const cdp = { async ev(expr) { return win.eval(expr); } };
const ports = createPorts(cdp, { pace: 0, log: () => {} });
const r = await ports.fill({ unit: 2, type: 'quiz', cid: 'q1' }, { items: [{ i: 0, type: 'choice', text: 'on sale' }] });
ok('fill 返回 ok', r === 'ok', r);
ok('选中的是 D. on sale（不是 C. on sales）', win.document.getElementById('d').checked === true && win.document.getElementById('c').checked === false, JSON.stringify([...win.document.querySelectorAll('input')].map(x => x.checked)));
// 仍保留字母兜底（当文本找不到）
const win2 = new Window({ url: 'https://example.test' });
win2.HTMLElement.prototype.getClientRects = function () { return [{ width: 10, height: 10 }]; };
win2.document.body.innerHTML = `<div class="u-questionItem"><ul><li><label class="u-tbl"><input type="radio" name="q" id="a"><span class="optionPos">A.</span><span>A. x</span></label></li><li><label class="u-tbl"><input type="radio" name="q" id="b"><span class="optionPos">B.</span><span>B. y</span></label></li></ul></div>`;
const ports2 = createPorts({ async ev(expr) { return win2.eval(expr); } }, { pace: 0, log: () => {} });
const r2 = await ports2.fill({ unit: 2, type: 'quiz', cid: 'q1' }, { items: [{ i: 0, type: 'choice', letter: 'B', text: 'y-not-equal' }] });
ok('文本不命中时字母兜底仍选 B', r2 === 'ok' && win2.document.getElementById('b').checked === true, JSON.stringify([r2, win2.document.getElementById('b').checked]));
console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) process.exitCode = 1;
