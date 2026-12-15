/**
 * tests/auto-submit.test.mjs —— Phase 3A 自动提交模式（保守范围，0 浏览器离线）
 *
 * 守住任务卡 §4：
 *   1. 默认 manual：单元测验 submit 仍 declined、0 次点击
 *   2. auto + unitQuiz + preSubmitOk=true → 允许决定
 *   3. auto 缺 preSubmitOk / 预检失败 → 拒绝、0 次点击、日志带 ruleId/reason
 *   4. auto + quiz.start 仍拒绝（IL-01 不被模式打开）
 *   5. 模式不能由 task 伪造（task.submitMode 无效）
 *   6. 随堂 machine 行为不变（manual/auto 都可交）
 *   7. unitquiz manual/auto 的行为差异；manual 注入放行 gate 也不点
 *   8. 预检检测空填空 / 未选 radio/checkbox / 无题块（假 DOM happy-dom）
 *   9. 不自动点「开始测验」（read 未开卷 → needsHumanStart，无开始点击）
 *  10. 安全拒绝路径有 ruleId/reason（events/log）
 *  11. CLI/framework 接线：submitMode 只由选项传入 ports；默认 manual；非法值拒绝
 *  12. auto 单元测验至多尝试一次，失败/结果不确定不重试
 *
 * 跑：node tests/auto-submit.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Window } from 'happy-dom';
import { ACTIONS, RULE_IDS, evaluate } from '../../packages/safety/rules.mjs';
import { createSafetyGate } from '../../packages/safety/gate.mjs';
import { createPorts, judgePreSubmit } from '../../packages/site-icourse163/ports.mjs';
import { createUnitQuizPorts } from '../../packages/site-icourse163/unitquiz.mjs';
import { runFramework } from '../../bin/mooc.mjs';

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

/** 假 cdp：只回答提交/预检需要的表达式；记录所有 ev 表达式 */
function submitCdp({ precheck = { blocks: 2, missFill: 0, missPick: 0 }, precheckRaw, submitButton = 'OK', confirm = 'NO_MODAL' } = {}) {
  const exprs = [];
  const cdp = {
    async ev(expr) {
      exprs.push(expr);
      // 提交前回读（PRE_SUBMIT_READBACK）与提交点击/确认层区分开
      if (expr.includes('missFill') && expr.includes('u-questionItem')) {
        return precheckRaw !== undefined ? precheckRaw : JSON.stringify(precheck);
      }
      if (expr.includes('NO_SUBMIT')) return submitButton;
      if (expr.includes('NO_CONFIRM')) return confirm;
      return 1;
    },
    async waitFor() { return { ok: true }; },
    async send() { return {}; },
    async clickText() { return 'OK'; },
    async rows() { return []; },
    async blockInfo() { return []; }
  };
  return { cdp, exprs };
}
const clickCount = exprs => exprs.filter(e => e.includes('NO_SUBMIT')).length;
const startClicks = exprs => exprs.filter(e => /开始测验|开始答题|j-startBtn|j-agreeCt|#agreeCheck/.test(e)).length;
const unitTask = (extra = {}) => ({ unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'u1q', title: 'Unit 1', submit: 'human', ...extra });
const lessonTask = (extra = {}) => ({ unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'l1q', title: 'Lesson 1', submit: 'machine', ...extra });
const logsOf = logs => logs.join(' | ');

console.log('\n[1] 默认 manual：单元测验 submit 仍 declined、0 次点击');
{
  const d = evaluate(ACTIONS.QUIZ_SUBMIT, { unitQuiz: true, task: { submit: 'human' } });
  eq('缺省无 submitMode = manual → 拒绝', d.allow, false);
  eq('缺省无 submitMode → IL-02', d.ruleId, RULE_IDS.IL02);

  const { cdp, exprs } = submitCdp();
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('createPorts 默认 manual：单元测验 declined', await ports.submit(unitTask()), 'declined');
  eq('manual 单元测验 0 次点击', clickCount(exprs), 0);
  eq('manual 单元测验 0 次任何 DOM 查询', exprs.length, 0);

  const { cdp: cdp2, exprs: exprs2 } = submitCdp();
  const uq = createUnitQuizPorts(cdp2, { pace: 0, log: () => {} });
  eq('unitquiz 默认 manual：declined', await uq.submit(unitTask()), 'declined');
  eq('unitquiz manual：0 次任何 DOM 查询', exprs2.length, 0);
}

console.log('\n[2] auto + unitQuiz + preSubmitOk=true → 允许决定（新 ruleId）');
{
  const d = evaluate(ACTIONS.QUIZ_SUBMIT, {
    submitMode: 'auto', unitQuiz: true, preSubmitOk: true, task: { submit: 'human' }
  });
  eq('auto 单元测验预检通过 → 允许', d.allow, true);
  eq('允许用新 ruleId（不是 IL-02）', d.ruleId, RULE_IDS.ALLOW_AUTO_SUBMIT);
  ok('允许决定带 reason', typeof d.reason === 'string' && d.reason.length > 0);
  ok('允许 ruleId 与 IL-02 不同', d.ruleId !== RULE_IDS.IL02);

  let called = 0;
  const gate = createSafetyGate();
  const out = await gate.act(ACTIONS.QUIZ_SUBMIT, {
    submitMode: 'auto', unitQuiz: true, preSubmitOk: true, task: { submit: 'human' }
  }, () => { called++; return 'ok'; });
  eq('gate.act 放行 → 执行体 1 次', called, 1);
  eq('gate.act 返回执行体结果', out, 'ok');

  const { cdp, exprs } = submitCdp();
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
  eq('base auto 提交 → ok', await ports.submit(unitTask()), 'ok');
  eq('base auto 提交点击 1 次', clickCount(exprs), 1);
  const iPre = exprs.findIndex(e => e.includes('missFill') && e.includes('u-questionItem'));
  const iClick = exprs.findIndex(e => e.includes('NO_SUBMIT'));
  ok('预检发生在点击提交之前', iPre >= 0 && iClick > iPre, `${iPre}/${iClick}`);
  ok('日志记录预检通过', logs.some(l => /提交前预检通过/.test(l)), logsOf(logs));
  ok('auto 提交中没有「开始测验」点击', startClicks(exprs) === 0, exprs.find(e => /开始测验/.test(e)));

  // unitquiz auto 走同一 base：同样 ok + 单次点击
  const { cdp: cdp2, exprs: exprs2 } = submitCdp();
  const uq = createUnitQuizPorts(cdp2, { pace: 0, submitMode: 'auto', log: () => {} });
  eq('unitquiz auto 提交 → ok', await uq.submit(unitTask()), 'ok');
  eq('unitquiz auto 提交点击 1 次', clickCount(exprs2), 1);
  ok('unitquiz auto 也不点开始', startClicks(exprs2) === 0);

  // 安全 context 三个字段都带上（用 spy gate 捕获）
  const seen = [];
  const realGate = createSafetyGate();
  const spyGate = {
    async act(action, ctx, fn) { seen.push({ action, ctx }); return realGate.act(action, ctx, fn); },
    guard(action, ctx) { return realGate.guard(action, ctx); }
  };
  const { cdp: cdp3 } = submitCdp();
  const ports3 = createPorts(cdp3, { pace: 0, submitMode: 'auto', safety: spyGate, log: () => {} });
  eq('spy gate：auto 提交 ok', await ports3.submit(unitTask()), 'ok');
  eq('安全 ctx.submitMode=auto', seen[0] && seen[0].ctx.submitMode, 'auto');
  eq('安全 ctx.unitQuiz=true', seen[0] && seen[0].ctx.unitQuiz, true);
  eq('安全 ctx.preSubmitOk=true', seen[0] && seen[0].ctx.preSubmitOk, true);
}

console.log('\n[3] auto 缺预检 / 预检失败 → 拒绝、0 次点击');
{
  const missing = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', unitQuiz: true, task: { submit: 'human' } });
  eq('缺 preSubmitOk → 拒绝', missing.allow, false);
  eq('缺 preSubmitOk → AUTO-03', missing.ruleId, RULE_IDS.AUTO_PRECHECK);
  const failed = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', unitQuiz: true, preSubmitOk: false, task: { submit: 'human' } });
  eq('preSubmitOk=false → 拒绝', failed.allow, false);
  const weirds = [null, 0, 'true', 1, {}];
  for (const v of weirds) {
    const d = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', unitQuiz: true, preSubmitOk: v, task: { submit: 'human' } });
    eq(`preSubmitOk=${JSON.stringify(v)}（非布尔 true）→ 拒绝`, d.allow, false);
  }
  const noTask = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', unitQuiz: true, preSubmitOk: true });
  eq('缺 task → fail-closed', noTask.allow, false);
  const unknownMode = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'sometimes', unitQuiz: true, preSubmitOk: true, task: { submit: 'human' } });
  eq('未知 submitMode → fail-closed', unknownMode.allow, false);
  eq('未知 submitMode → 明确 ruleId', unknownMode.ruleId, RULE_IDS.SUBMIT_MODE_UNKNOWN);

  const bads = [
    ['空填空 missFill=1', { blocks: 2, missFill: 1, missPick: 0 }, /未填 1/],
    ['未选组 missPick=1', { blocks: 2, missFill: 0, missPick: 1 }, /未选 1/],
    ['无题块 blocks=0', { blocks: 0, missFill: 0, missPick: 0 }, /题块 0/]
  ];
  for (const [label, precheck, re] of bads) {
    const { cdp, exprs } = submitCdp({ precheck });
    const logs = [];
    const ports = createPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
    eq(`${label} → declined`, await ports.submit(unitTask()), 'declined');
    eq(`${label} → 0 次提交点击`, clickCount(exprs), 0);
    ok(`${label} → 日志写预检失败`, logs.some(l => /提交前预检未通过/.test(l) && re.test(l)), logsOf(logs));
    ok(`${label} → 日志带 AUTO-03 ruleId`, logs.some(l => /AUTO-03/.test(l)), logsOf(logs));
  }
  {
    const { cdp, exprs } = submitCdp({ precheckRaw: 'not-json' });
    const ports = createPorts(cdp, { pace: 0, submitMode: 'auto', log: () => {} });
    eq('预检回读无法解析 → declined', await ports.submit(unitTask()), 'declined');
    eq('预检回读无法解析 → 0 次点击', clickCount(exprs), 0);
  }
  {
    const { cdp, exprs } = submitCdp({ precheck: { blocks: 1, missFill: 1, missPick: 0 } });
    const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: () => {} });
    eq('unitquiz auto 预检失败 → declined', await uq.submit(unitTask()), 'declined');
    eq('unitquiz auto 预检失败 → 0 次点击', clickCount(exprs), 0);
  }
}

console.log('\n[4] auto + quiz.start 仍拒绝（IL-01 不被模式打开）');
{
  const d = evaluate(ACTIONS.QUIZ_START, { submitMode: 'auto', unitQuiz: false, preSubmitOk: true, task: { submit: 'machine' } });
  eq('auto + quiz.start → 拒绝', d.allow, false);
  eq('auto + quiz.start → IL-01', d.ruleId, RULE_IDS.IL01);

  let called = 0;
  const gate = createSafetyGate();
  const out = await gate.act(ACTIONS.QUIZ_START, { submitMode: 'auto', unitQuiz: true, preSubmitOk: true }, () => { called++; return 'ok'; });
  eq('auto 下 quiz.start 执行体 0 次', called, 0);
  eq('auto 下 quiz.start blocked', out && out.blocked, true);

  // 未开卷时 read 仍把开始权交回人，auto 模式也不例外
  const exprs = [];
  const cdp = {
    async send() { return {}; },
    async ev(expr) { exprs.push(expr); return 1; },
    async waitFor() { return { ok: false }; },
    async blockInfo() { return []; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const logs = [];
  const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
  eq('auto 未开卷：read → needsHumanStart', await uq.read({ unit: 1, kind: 'unit-quiz' }), 'needsHumanStart');
  eq('auto read 没有任何开始点击表达式', startClicks(exprs), 0);
  ok('read 给出等人工开始的日志', logs.some(l => /等人工点/.test(l)), logsOf(logs));
}

console.log('\n[5] 模式不能由 task 伪造（task.submitMode 无效）');
{
  const forged = evaluate(ACTIONS.QUIZ_SUBMIT, {
    unitQuiz: true, task: { submit: 'human', submitMode: 'auto' }
  });
  eq('task.submitMode=auto 但 ctx 未给模式 → 拒绝', forged.allow, false);
  eq('task.submitMode 伪造 → IL-02', forged.ruleId, RULE_IDS.IL02);

  const manual = evaluate(ACTIONS.QUIZ_SUBMIT, {
    submitMode: 'manual', unitQuiz: true, preSubmitOk: true, task: { submit: 'human', submitMode: 'auto' }
  });
  eq('ctx manual + task.submitMode=auto → 拒绝', manual.allow, false);

  const taskPre = evaluate(ACTIONS.QUIZ_SUBMIT, {
    submitMode: 'manual', unitQuiz: true, task: { submit: 'human', preSubmitOk: true }
  });
  eq('task.preSubmitOk=true 不能顶替可信 ctx → 拒绝', taskPre.allow, false);

  const auto = evaluate(ACTIONS.QUIZ_SUBMIT, {
    submitMode: 'auto', unitQuiz: true, preSubmitOk: true, task: { submit: 'human', submitMode: 'manual' }
  });
  eq('ctx auto 时 task.submitMode=manual 不否决（模式只认 ctx）', auto.allow, true);

  const { cdp, exprs } = submitCdp();
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('ports manual + 伪造 task.submitMode → declined', await ports.submit(unitTask({ submitMode: 'auto' })), 'declined');
  eq('伪造 task.submitMode → 0 次 DOM', exprs.length, 0);

  const { cdp: cdp2, exprs: exprs2 } = submitCdp();
  const uq = createUnitQuizPorts(cdp2, { pace: 0, log: () => {} });
  eq('unitquiz manual + 伪造 task.submitMode → declined', await uq.submit(unitTask({ submitMode: 'auto' })), 'declined');
  eq('unitquiz 伪造 task.submitMode → 0 次 DOM', exprs2.length, 0);
}

console.log('\n[6] 随堂 task.submit=machine 行为不变（manual/auto 都可交）');
{
  const manual = evaluate(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'machine' } });
  eq('manual 随堂 machine → 允许', manual.allow, true);
  eq('manual 随堂 ruleId 不变', manual.ruleId, RULE_IDS.ALLOW_MACHINE_SUBMIT);
  const auto = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', task: { submit: 'machine' } });
  eq('auto 随堂 machine → 允许', auto.allow, true);
  eq('auto 随堂 ruleId 不变', auto.ruleId, RULE_IDS.ALLOW_MACHINE_SUBMIT);
  const autoHuman = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', task: { submit: 'human' } });
  eq('auto 非单元 human → 仍拒绝', autoHuman.allow, false);

  for (const mode of ['manual', 'auto']) {
    const { cdp, exprs } = submitCdp();
    const ports = createPorts(cdp, { pace: 0, submitMode: mode, log: () => {} });
    eq(`${mode} 随堂机器提交 → ok`, await ports.submit(lessonTask()), 'ok');
    eq(`${mode} 随堂提交点击 1 次`, clickCount(exprs), 1);
    ok(`${mode} 随堂不做单元测验预检`, !exprs.some(e => e.includes('missFill') && e.includes('u-questionItem')));
  }
}

console.log('\n[7] unitquiz manual/auto 的行为差异；manual 注入放行 gate 也不点');
{
  const allowAll = {
    guard: () => ({ allow: true, ruleId: 'FAKE-ALLOW', reason: '测试放行', severity: 'info' }),
    async act(action, ctx, fn) { return fn({ allow: true, ruleId: 'FAKE-ALLOW', reason: '测试放行', severity: 'info' }); }
  };
  const { cdp, exprs } = submitCdp();
  const uqManual = createUnitQuizPorts(cdp, { pace: 0, safety: allowAll, log: () => {} });
  eq('manual + 放行 gate：unitquiz 仍 declined', await uqManual.submit(unitTask()), 'declined');
  eq('manual + 放行 gate：0 次 DOM', exprs.length, 0);

  const { cdp: cdp2, exprs: exprs2 } = submitCdp({ precheck: { blocks: 1, missFill: 1, missPick: 0 } });
  const uqFail = createUnitQuizPorts(cdp2, { pace: 0, submitMode: 'auto', safety: allowAll, log: () => {} });
  eq('auto + 放行 gate 但预检失败：仍 declined', await uqFail.submit(unitTask()), 'declined');
  eq('auto + 放行 gate 但预检失败：0 次点击', clickCount(exprs2), 0);
  ok('auto + 放行 gate 但预检失败：只做了回读、没点提交', exprs2.some(e => e.includes('missFill')));

  const { cdp: cdp3, exprs: exprs3 } = submitCdp();
  const uqAuto = createUnitQuizPorts(cdp3, { pace: 0, submitMode: 'auto', safety: allowAll, log: () => {} });
  eq('auto + 放行 gate + 预检通过：ok', await uqAuto.submit(unitTask()), 'ok');
  eq('auto + 预检通过：点击 1 次', clickCount(exprs3), 1);

  // 非法模式直接拒绝构造（不静默降级）
  let e1 = null, e2 = null;
  try { createPorts(submitCdp().cdp, { submitMode: 'on' }); } catch (e) { e1 = e; }
  try { createUnitQuizPorts(submitCdp().cdp, { submitMode: 'on' }); } catch (e) { e2 = e; }
  ok('createPorts 非法 submitMode → 抛错', !!e1 && /manual\|auto/.test(e1.message), e1 && e1.message);
  ok('createUnitQuizPorts 非法 submitMode → 抛错', !!e2 && /manual\|auto/.test(e2.message), e2 && e2.message);
}

console.log('\n[8] 预检检测空填空 / 未选组（happy-dom 真 DOM 表达式）');
{
  // 纯函数判定（默认拒绝）
  eq('judgePreSubmit：全通过 → ok', judgePreSubmit({ blocks: 2, missFill: 0, missPick: 0 }).ok, true);
  eq('judgePreSubmit：空填空 → 不通过', judgePreSubmit({ blocks: 2, missFill: 1, missPick: 0 }).ok, false);
  eq('judgePreSubmit：未选组 → 不通过', judgePreSubmit({ blocks: 2, missFill: 0, missPick: 1 }).ok, false);
  eq('judgePreSubmit：无题块 → 不通过', judgePreSubmit({ blocks: 0, missFill: 0, missPick: 0 }).ok, false);
  eq('judgePreSubmit：null → 不通过', judgePreSubmit(null).ok, false);
  eq('judgePreSubmit：缺字段 → 不通过', judgePreSubmit({ blocks: 2 }).ok, false);

  function newDom() {
    const win = new Window({ url: 'https://example.test' });
    win.HTMLElement.prototype.getClientRects = function () { return [{ width: 1, height: 1 }]; };
    return win;
  }
  function mount(html) {
    const win = newDom();
    win.document.body.innerHTML = html;
    const counts = { submit: 0, start: 0 };
    const submitEl = win.document.getElementById('submit');
    if (submitEl) submitEl.addEventListener('click', () => { counts.submit++; });
    const startEl = win.document.getElementById('start');
    if (startEl) startEl.addEventListener('click', () => { counts.start++; });
    const cdp = { async ev(expr) { return win.eval(expr); } };
    return { win, cdp, counts };
  }
  const submitSpan = '<span id="submit">提交</span>';
  const startSpan = '<span id="start">开始测验</span>';

  // 空 textarea
  {
    const { cdp, counts } = mount(`<div class="u-questionItem"><textarea></textarea>${submitSpan}</div>${startSpan}`);
    const logs = [];
    const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
    eq('假 DOM：空填空 → declined', await uq.submit(unitTask()), 'declined');
    eq('假 DOM：空填空 → 不点提交', counts.submit, 0);
    eq('假 DOM：空填空 → 不点开始', counts.start, 0);
    ok('假 DOM：空填空日志 未填 1', logs.some(l => /未填 1/.test(l)), logsOf(logs));
    ok('假 DOM：空填空日志 ruleId=AUTO-03', logs.some(l => /AUTO-03/.test(l)), logsOf(logs));
  }
  // 未选 radio
  {
    const { cdp, counts } = mount(`<div class="u-questionItem"><input type="radio" name="q1">${submitSpan}</div>${startSpan}`);
    const logs = [];
    const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
    eq('假 DOM：未选 radio → declined', await uq.submit(unitTask()), 'declined');
    eq('假 DOM：未选 radio → 不点提交', counts.submit, 0);
    ok('假 DOM：未选 radio 日志 未选 1', logs.some(l => /未选 1/.test(l)), logsOf(logs));
  }
  // 未选 checkbox
  {
    const { cdp, counts } = mount(`<div class="u-questionItem"><input type="checkbox" name="q1">${submitSpan}</div>${startSpan}`);
    const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: () => {} });
    eq('假 DOM：未选 checkbox → declined', await uq.submit(unitTask()), 'declined');
    eq('假 DOM：未选 checkbox → 不点提交', counts.submit, 0);
  }
  // 无题块（页面未开始）
  {
    const { cdp, counts } = mount(`${submitSpan}${startSpan}`);
    const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: () => {} });
    eq('假 DOM：无题块 → declined', await uq.submit(unitTask()), 'declined');
    eq('假 DOM：无题块 → 不点提交、不点开始', counts.submit + counts.start, 0);
  }
  // 填写+选择都完成 → 点击提交 1 次
  {
    const { win, cdp, counts } = mount(
      `<div class="u-questionItem"><textarea id="t"></textarea><input type="radio" name="q1">${submitSpan}</div>${startSpan}`
    );
    win.document.getElementById('t').value = 'hello';
    win.document.querySelector('input[type=radio]').checked = true;
    const logs = [];
    const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
    eq('假 DOM：填好选好 → ok', await uq.submit(unitTask()), 'ok');
    eq('假 DOM：填好选好 → 点击提交 1 次', counts.submit, 1);
    eq('假 DOM：全程不点开始', counts.start, 0);
    ok('假 DOM：日志记录预检通过', logs.some(l => /提交前预检通过/.test(l)), logsOf(logs));
  }
}

console.log('\n[9] 不自动点「开始测验」：read 已开卷也不点');
{
  const exprs = [];
  const blocks = [{ i: 0, hasBlank: true, radios: 0, checks: 0, icons: [], stems: 'q1' }];
  const cdp = {
    async send() { return {}; },
    async ev(expr) { exprs.push(expr); return 1; },
    async waitFor() { return { ok: false }; },
    async blockInfo() { return blocks; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: () => {} });
  const r = await uq.read({ unit: 1, kind: 'unit-quiz' });
  eq('auto 已开卷：read → ok + 题块', (r && r.event) + '/' + (r && r.question && r.question.blocks.length), 'ok/1');
  eq('auto 已开卷也不点开始', startClicks(exprs), 0);
}

console.log('\n[10] 安全拒绝路径有 ruleId/reason（events/log）');
{
  const events = [];
  const gate = createSafetyGate({ log: e => events.push(e) });
  const { cdp, exprs } = submitCdp({ precheck: { blocks: 1, missFill: 1, missPick: 0 } });
  const logs = [];
  const ports = createPorts(cdp, {
    pace: 0, submitMode: 'auto', safety: gate,
    log: (...a) => logs.push(a.join(' '))
  });
  eq('预检失败：declined', await ports.submit(unitTask()), 'declined');
  eq('预检失败：0 次提交点击', clickCount(exprs), 0);
  eq('gate 写 1 条 safety.blocked 事件', events.length, 1);
  eq('事件类型 safety.blocked', events[0] && events[0].type, 'safety.blocked');
  eq('事件带 ruleId=AUTO-03', events[0] && events[0].ruleId, RULE_IDS.AUTO_PRECHECK);
  ok('事件带 reason', !!(events[0] && typeof events[0].reason === 'string' && events[0].reason.length));
  ok('日志保留 ruleId', logs.some(l => /AUTO-03/.test(l)), logsOf(logs));
  ok('日志保留拒绝原因', logs.some(l => /预检未通过/.test(l)), logsOf(logs));

  // manual 拒绝也带 ruleId/reason（原有 IL-02 不被吞掉）
  const events2 = [];
  const gate2 = createSafetyGate({ log: e => events2.push(e) });
  const { cdp: cdp2, exprs: exprs2 } = submitCdp();
  const ports2 = createPorts(cdp2, { pace: 0, safety: gate2, log: () => {} });
  eq('manual 单元测验 declined', await ports2.submit(unitTask()), 'declined');
  eq('manual 0 次 DOM', exprs2.length, 0);
  eq('manual 拒绝事件 ruleId=IL-02', events2[0] && events2[0].ruleId, RULE_IDS.IL02);
  ok('manual 拒绝事件带 reason', !!(events2[0] && events2[0].reason));
  // 纯规则结果本身也带 ruleId/reason
  const d = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', unitQuiz: true, task: { submit: 'human' } });
  ok('evaluate 拒绝带 ruleId', typeof d.ruleId === 'string' && d.ruleId.length > 0);
  ok('evaluate 拒绝带 reason', typeof d.reason === 'string' && d.reason.length > 0);
}

console.log('\n[11] CLI/framework 接线：模式只由选项传入 ports；默认 manual；非法值拒绝');
{
  const temps = [];
  const tempDir = prefix => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; };
  const course = {
    name: '测试课程（离线）',
    config: { baseUrl: 'http://127.0.0.1:1/not-used', courseKey: 'TEST', policy: { submitUnitQuiz: 'human', pace: 0, maxPerRun: 99 } }
  };
  const unit = unitTask();
  const lesson = lessonTask();
  const seen = [];
  const fakePorts = {
    locate: () => 'found',
    read: () => 'needsHumanStart',
    answer: () => 'ok', fill: () => 'ok', submit: () => 'declined', verify: () => 'ok'
  };
  function makeDeps(tasks, kind) {
    return {
      connect: async () => ({ close() {} }),
      discover: async () => tasks,
      discoverUnitQuizzes: async () => tasks,
      createPorts: (cdp, opts) => { seen.push({ port: 'ports', ...opts }); return fakePorts; },
      createUnitQuizPorts: (cdp, opts) => { seen.push({ port: 'unitquiz', ...opts }); return fakePorts; },
      createJournal: () => ({ runId: 'test', runDir: kind, start() {}, event() {}, finish() {}, isFinished() { return true; } }),
      createObserver: () => ({ onEvent() {}, ok() { return true; }, render() { return ''; } }),
      createController: () => { throw new Error('测试不启用 Controller'); }
    };
  }
  const rootA = tempDir('auto-submit-wire-');
  const reportA = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootA, 'state.json'), submitMode: 'auto', course,
    deps: makeDeps([unit], path.join(rootA, 'runs'))
  });
  eq('auto 运行 report.submitMode=auto', reportA.submitMode, 'auto');
  eq('unit-quiz ports 收到 submitMode=auto', seen[0] && seen[0].submitMode, 'auto');

  const rootB = tempDir('auto-submit-default-');
  const seenB = [];
  const reportB = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootB, 'state.json'), course,
    deps: {
      ...makeDeps([unitTask({ submitMode: 'auto' })], path.join(rootB, 'runs')),
      createUnitQuizPorts: (cdp, opts) => { seenB.push({ ...opts }); return fakePorts; }
    }
  });
  eq('默认运行 report.submitMode=manual', reportB.submitMode, 'manual');
  eq('默认运行 ports 收到 manual（task.submitMode 不覆盖）', seenB[0] && seenB[0].submitMode, 'manual');

  const rootC = tempDir('auto-submit-lesson-');
  await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'lesson-quiz',
    stateFile: path.join(rootC, 'state.json'), submitMode: 'auto', course,
    deps: makeDeps([lesson], path.join(rootC, 'runs'))
  });
  eq('lesson-quiz ports 也收到 submitMode=auto', seen.length >= 2 && seen[seen.length - 1].port, 'ports');
  eq('lesson-quiz ports submitMode=auto', seen[seen.length - 1].submitMode, 'auto');

  // runFramework 非法模式在连接浏览器前就拒绝
  let err = null;
  try {
    await runFramework({ units: [1], dry: false, task: 'unit-quiz', submitMode: 'bogus', course, deps: {} });
  } catch (e) { err = e; }
  ok('runFramework 非法 submitMode → 抛错', !!err && /manual\|auto/.test(err.message), err && err.message);

  // CLI 非法值：非 0 退出，且不进入 run / 不连浏览器
  const cliBad = spawnSync(process.execPath, ['bin/mooc.mjs', 'run', '--submit-mode=bogus', '--dry', '--units=1'], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000
  });
  ok('CLI 非法 --submit-mode 非 0 退出', cliBad.status !== 0 && cliBad.status !== null, `status=${cliBad.status}`);
  const cliOut = (cliBad.stdout || '') + (cliBad.stderr || '');
  ok('CLI 非法值说明只接受 manual|auto', /manual\|auto/.test(cliOut), cliOut.slice(0, 200));

  const cliNoValue = spawnSync(process.execPath, ['bin/mooc.mjs', 'run', '--submit-mode', '--dry', '--units=1'], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000
  });
  ok('CLI --submit-mode 缺值非 0 退出', cliNoValue.status !== 0 && cliNoValue.status !== null, `status=${cliNoValue.status}`);
  ok('CLI 缺值有明确提示', /--submit-mode=manual/.test((cliNoValue.stdout || '') + (cliNoValue.stderr || '')));

  for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}

console.log('\n[12] auto 单元测验至多尝试一次：失败/成功后都不自动重试');
{
  // 预检失败后同一端口再次 submit：不重新回读、不再点击
  const { cdp, exprs } = submitCdp({ precheck: { blocks: 1, missFill: 1, missPick: 0 } });
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
  eq('第一次预检失败 → declined', await ports.submit(unitTask()), 'declined');
  const evalsAfterFirst = exprs.length;
  eq('第二次 submit → declined（不重试）', await ports.submit(unitTask()), 'declined');
  eq('第二次没有新的 DOM 查询', exprs.length, evalsAfterFirst);
  eq('第二次仍 0 次点击', clickCount(exprs), 0);
  ok('日志说明已尝试过、不重试', logs.some(l => /不重试/.test(l)), logsOf(logs));

  // 成功后再次 submit：不再点第二次
  const { cdp: cdp2, exprs: exprs2 } = submitCdp();
  const ports2 = createPorts(cdp2, { pace: 0, submitMode: 'auto', log: () => {} });
  eq('第一次提交 → ok', await ports2.submit(unitTask()), 'ok');
  eq('成功后点击次数=1', clickCount(exprs2), 1);
  eq('同一端口再次 submit → declined', await ports2.submit(unitTask()), 'declined');
  eq('成功后不再点第二次', clickCount(exprs2), 1);
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器，默认 manual / 显式 auto 保守范围）');
}
