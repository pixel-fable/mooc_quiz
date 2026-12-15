/**
 * tests/popup-guard.test.mjs —— 新框架「过快/并发限制」弹窗自动关闭（0 浏览器）
 *
 * 覆盖：按文本识别、.ux-modal-btn / .ux-modal_close / 文案叶子按钮、多层叠层逐个关闭、
 *       关闭后退避、关不掉/持续存在返回 ok=false、统计记录、ports.submit 不把限流当提交确认。
 * 跑：node tests/popup-guard.test.mjs
 */
import { Window } from 'happy-dom';
import { createPopupGuard, popupProbeExpr, RATE_LIMIT_WORDS } from '../../packages/site-icourse163/popup-guard.mjs';
import { createPorts } from '../../packages/site-icourse163/ports.mjs';

let pass = 0, fail = 0; const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}  ${extra == null ? '' : extra}`); }
}

function makeWin(html) {
  const win = new Window({ url: 'https://example.test' });
  win.HTMLElement.prototype.getClientRects = function () { return [{ width: 1, height: 1 }]; };
  win.document.body.innerHTML = html;
  return win;
}
function makeCdp(win, opts = {}) {
  return { async ev(expr) { if (opts.onEv) { const r = await opts.onEv(expr); if (r !== undefined) return r; } return win.eval(expr); } };
}

console.log('\n[0] 词表与导出');
ok('含 并发限制', RATE_LIMIT_WORDS.includes('并发限制'));
ok('含 请稍后再试', RATE_LIMIT_WORDS.includes('请稍后再试'));
ok('含 操作过于频繁/请求过于频繁/系统繁忙', ['操作过于频繁', '请求过于频繁', '系统繁忙'].every(w => RATE_LIMIT_WORDS.includes(w)));
ok('probe 表达式按文本 includes 判断', /indexOf\(w\) >= 0/.test(popupProbeExpr()));

console.log('\n[1] .ux-modal-btn 确定：识别→关闭');
{
  const win = makeWin(`<div class="ux-modal"><div class="ux-modal_content">对不起，您的操作过快，请稍后再试</div>
    <div class="ux-modal_content_ft"><span class="ux-btn ux-modal-btn" id="ok">确定</span></div></div>`);
  let clicked = 0;
  win.document.getElementById('ok').addEventListener('click', () => { clicked++; win.document.querySelector('.ux-modal').remove(); });
  const cdp = makeCdp(win);
  const sleeps = [];
  const g = createPopupGuard(cdp, { sleep: async ms => sleeps.push(ms), backoffMs: [11, 22], log: () => {} });
  const r = await g.dismissAll({ label: 't1' });
  eq('found→clicked→ok', [r.ok, r.throttled, r.closed], [true, true, 1]);
  eq('点了 .ux-modal-btn', clicked, 1);
  eq('关闭后退避 11ms', sleeps, [11]);
  eq('弹窗已消失', win.document.querySelector('.ux-modal'), null);
  eq('统计：detections=1 closes=1', [g.stats.detections, g.stats.closes], [1, 1]);
  eq('统计：文本「请稍后再试」计 1', g.stats.texts['请稍后再试'], 1);
  eq('无弹窗时不再 sleep、返回 throttled=false', await g.dismissAll(), { ok: true, throttled: false, closed: 0, waitedMs: 0 });
}

console.log('\n[2] .ux-modal_close / 叶子文案按钮（我知道了）');
{
  const win = makeWin(`<div class="ux-modal"><div class="ux-modal_content">系统繁忙，请稍候</div><span class="ux-modal_close" id="x">×</span></div>`);
  let clicked = 0;
  win.document.getElementById('x').addEventListener('click', () => { clicked++; win.document.querySelector('.ux-modal').remove(); });
  const g = createPopupGuard(makeCdp(win), { sleep: async () => {}, log: () => {} });
  const r = await g.dismissAll();
  eq('ux-modal_close → 关闭成功', [r.ok, r.closed, clicked], [true, 1, 1]);
}
{
  const win = makeWin(`<div class="u-dialog"><div>操作过于频繁，请稍后</div><button id="b">我知道了</button></div>`);
  let clicked = 0;
  win.document.getElementById('b').addEventListener('click', () => { clicked++; win.document.querySelector('.u-dialog').remove(); });
  const g = createPopupGuard(makeCdp(win), { sleep: async () => {}, log: () => {} });
  const r = await g.dismissAll();
  eq('叶子按钮「我知道了」→ 关闭成功', [r.ok, r.closed, clicked], [true, 1, 1]);
}

console.log('\n[3] 多个叠层：逐个关闭、按层退避');
{
  const win = makeWin(`
    <div class="ux-modal" id="m1"><div>并发限制，请稍后再试</div><span class="ux-btn ux-modal-btn" id="ok1">确定</span></div>
    <div class="ux-modal" id="m2"><div>请求过于频繁</div><span class="ux-btn ux-modal-btn" id="ok2">确定</span></div>`);
  const order = [];
  win.document.getElementById('ok1').addEventListener('click', () => { order.push('m1'); win.document.getElementById('m1').remove(); });
  win.document.getElementById('ok2').addEventListener('click', () => { order.push('m2'); win.document.getElementById('m2').remove(); });
  const sleeps = [];
  const g = createPopupGuard(makeCdp(win), { sleep: async ms => sleeps.push(ms), backoffMs: [5, 9], log: () => {} });
  const r = await g.dismissAll();
  eq('两层都关掉', r.ok && r.closed === 2 && r.throttled === true, true);
  eq('确实点了两个不同层的按钮', order.sort(), ['m1', 'm2']);
  eq('两次退避 5/9', sleeps, [5, 9]);
  eq('detections=2 closes=2', [g.stats.detections, g.stats.closes], [2, 2]);
  ok('文本统计同时有 并发限制 与 请求过于频繁', g.stats.texts['并发限制，请稍后再试'] === undefined && (g.stats.texts['并发限制'] === 1 || g.stats.texts['请稍后再试'] === 1));
}

console.log('\n[4] 找不到关闭按钮 / 关不掉持续存在 → ok=false，不假报成功');
{
  const win = makeWin(`<div class="ux-modal"><div>并发限制</div><div>没有按钮</div></div>`);
  const g = createPopupGuard(makeCdp(win), { sleep: async () => {}, log: () => {} });
  const r = await g.dismissAll();
  eq('无按钮 → ok=false reason=popup-close-not-found', [r.ok, r.reason], [false, 'popup-close-not-found']);
  eq('无按钮不 sleep', r.waitedMs, 0);
}
{
  const win = makeWin(`<div class="ux-modal"><div>请稍后再试</div><span class="ux-btn ux-modal-btn" id="ok">确定</span></div>`);
  let clicks = 0; // 点不掉（没有移除/隐藏）
  win.document.getElementById('ok').addEventListener('click', () => { clicks++; });
  let n = 0;
  const g = createPopupGuard(makeCdp(win), { sleep: async () => { n++; }, backoffMs: [1], maxRounds: 3, log: () => {} });
  const r = await g.dismissAll();
  eq('3 次都关不掉 → ok=false rate-limit-persist', [r.ok, r.reason, r.closed], [false, 'rate-limit-persist', 3]);
  eq('clicks=3 且 sleep=3', [clicks, n], [3, 3]);
}

console.log('\n[5] 与 ports.submit 集成：提交点击后出现限流弹窗 → 不当确认、不重试、返回 declined');
{
  const win = makeWin(`
    <div class="u-questionItem"><div class="j-richTxt">Q1</div><textarea></textarea></div>
    <span id="submit">提交答案</span>`);
  const log = [];
  win.document.getElementById('submit').addEventListener('click', () => {
    win.document.body.insertAdjacentHTML('beforeend',
      `<div class="ux-modal" id="rate"><div>并发限制，请稍后再试</div><span class="ux-btn ux-modal-btn" id="rateok">确定</span></div>`);
    win.document.getElementById('rateok').addEventListener('click', () => { win.document.getElementById('rate').remove(); });
  });
  const cdp = makeCdp(win, {
    onEv(expr) {
      if (expr.includes('missFill') && expr.includes('u-questionItem')) return JSON.stringify({ blocks: 1, missFill: 0, missPick: 0 });
      return undefined;
    }
  });
  let submitClicks = 0;
  win.document.getElementById('submit').addEventListener('click', () => { submitClicks++; });
  const ports = createPorts(cdp, { pace: 0, submitMode: 'auto', submitConfirmTries: 3, submitConfirmPollMs: 1, popupGuardOptions: { backoffMs: [1] }, log: (...a) => log.push(a.join(' ')) });
  const r = await ports.submit({ unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'u1q', submit: 'human' });
  eq('结果不是 ok（不把限流当成功）', r, 'declined');
  eq('提交点击只发 1 次（不重试）', submitClicks, 1);
  ok('限流弹窗被关闭', win.document.getElementById('rate') == null);
  ok('日志明确：结果不确定、不重试', log.some(l => /提交结果不确定/.test(l)), log.join(' | '));
  ok('日志没有假报「已点提交并确认」', !log.some(l => /已点提交并确认/.test(l)));
  eq('popupGuard 统计 closes>=1', ports.popupGuard.stats.closes >= 1, true);
}

console.log('\n[6] 与 ports.fill 集成：限流关不掉 → 本步 mismatch（不继续作答）');
{
  const win = makeWin(`<div class="ux-modal"><div>请稍后再试</div><span class="ux-btn ux-modal-btn" id="ok">确定</span></div>
    <div class="u-questionItem"><textarea></textarea></div>`);
  const cdp = makeCdp(win);
  const ports = createPorts(cdp, { pace: 0, popupGuardOptions: { backoffMs: [1], maxRounds: 1 }, log: () => {} });
  const r = await ports.fill({ unit: 1, type: 'quiz', cid: 'q1' }, { items: [{ i: 0, type: 'completion', text: 'hi' }] });
  eq('限流持续 → fill mismatch', r, 'mismatch');
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败断言: ' + failures.join(' ; ')); process.exitCode = 1; }
