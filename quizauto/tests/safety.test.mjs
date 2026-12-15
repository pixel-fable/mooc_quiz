/**
 * tests/safety.test.mjs —— Phase 0A 安全联锁内核（0 浏览器，毫秒级）
 *
 * 守住 ADR-0002 / ADR-0007 的红线：
 *   IL-01 单元测验「开始测验」永远拒绝
 *   IL-02 单元测验永远不自动提交；随堂测验（submit='machine'）仍可机器提交
 *   未知动作 fail-closed；SafetyGate.act 拒绝时绝不调用执行体
 *   ports.submit / unitquiz.submit 接线后，拒绝路径不触发任何 DOM 表达式
 *
 * 跑：node tests/safety.test.mjs
 */
import { ACTIONS, RULE_IDS, evaluate } from '../../packages/safety/rules.mjs';
import { createSafetyGate } from '../../packages/safety/gate.mjs';
import * as safety from '../../packages/safety/index.mjs';
import { createPorts } from '../../packages/site-icourse163/ports.mjs';
import { createUnitQuizPorts } from '../../packages/site-icourse163/unitquiz.mjs';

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

console.log('\n[1] 规则表：IL-01 开始测验永远拒绝');
{
  eq('动作名 quiz.start', ACTIONS.QUIZ_START, 'quiz.start');
  const d = evaluate(ACTIONS.QUIZ_START);
  eq('QUIZ_START allow=false', d.allow, false);
  eq('QUIZ_START ruleId=IL-01', d.ruleId, RULE_IDS.IL01);
  ok('QUIZ_START 给出 reason', typeof d.reason === 'string' && d.reason.length > 0, d.reason);
  eq('QUIZ_START severity=critical', d.severity, 'critical');
  // 即使调用方塞了"看起来能放行"的上下文，也必须拒绝
  const d2 = evaluate(ACTIONS.QUIZ_START, { task: { submit: 'machine' }, permit: true, unitQuiz: false });
  eq('QUIZ_START 不受 ctx 影响（永不开始）', d2.allow, false);
  eq('QUIZ_START ctx 再花也还是 IL-01', d2.ruleId, RULE_IDS.IL01);
}

console.log('\n[2] 规则表：IL-02 单元测验提交拒绝 / 随堂 machine 允许');
{
  const unit = evaluate(ACTIONS.QUIZ_SUBMIT, { unitQuiz: true });
  eq('unitQuiz=true → 拒绝', unit.allow, false);
  eq('unitQuiz=true → IL-02', unit.ruleId, RULE_IDS.IL02);

  const human = evaluate(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'human' } });
  eq('task.submit=human → 拒绝', human.allow, false);
  eq('task.submit=human → IL-02', human.ruleId, RULE_IDS.IL02);

  const both = evaluate(ACTIONS.QUIZ_SUBMIT, { unitQuiz: true, task: { submit: 'machine' } });
  eq('unitQuiz=true 压过 machine → 拒绝', both.allow, false);

  const machine = evaluate(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'machine' } });
  eq('随堂 task.submit=machine → 允许', machine.allow, true);
  ok('允许也给出 ruleId/reason', typeof machine.ruleId === 'string' && machine.ruleId.length > 0 && typeof machine.reason === 'string');

  // 缺省不猜：没有 submit='machine' 声明就不放行（fail-closed）
  eq('缺 task → 拒绝', evaluate(ACTIONS.QUIZ_SUBMIT).allow, false);
  eq('task.submit 缺失 → 拒绝', evaluate(ACTIONS.QUIZ_SUBMIT, { task: {} }).allow, false);
  eq('task.submit 未知值 → 拒绝', evaluate(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'auto' } }).allow, false);
}

console.log('\n[3] 未知 action fail-closed');
{
  const d = evaluate('quiz.delete', {});
  eq('未知 action → 拒绝', d.allow, false);
  eq('未知 action → ruleId 明确', d.ruleId, RULE_IDS.UNKNOWN_ACTION);
  ok('未知 action → 有 reason', typeof d.reason === 'string' && d.reason.length > 0);
  eq('未知 action → severity=critical', d.severity, 'critical');
  eq('空 action → 拒绝', evaluate('').allow, false);
  eq('undefined action → 拒绝', evaluate(undefined).allow, false);
}

console.log('\n[4] SafetyGate.act：拒绝时 fn 绝不调用');
{
  let called = 0;
  const gate = createSafetyGate();
  const blocked = await gate.act(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'human' } }, () => { called++; return 'SHOULD_NOT_RUN'; });
  eq('拒绝 → fn 调用次数 0', called, 0);
  eq('拒绝 → blocked=true', blocked.blocked, true);
  eq('拒绝 → allow=false', blocked.allow, false);
  eq('拒绝 → ruleId=IL-02', blocked.ruleId, RULE_IDS.IL02);
  ok('拒绝结果带 reason', typeof blocked.reason === 'string' && blocked.reason.length > 0);
  eq('拒绝结果带 action', blocked.action, ACTIONS.QUIZ_SUBMIT);
}
{
  let called = 0;
  const gate = createSafetyGate();
  const out = await gate.act(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'machine' } }, () => { called++; return 'ok'; });
  eq('允许 → fn 调用 1 次', called, 1);
  eq('允许 → 返回 fn 的结果', out, 'ok');
}
{
  // 单元测验 submit：拒绝且不执行
  let called = 0;
  const gate = createSafetyGate();
  const out = await gate.act(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'machine' }, unitQuiz: true }, () => { called++; return 'ok'; });
  eq('unitQuiz=true → fn 0 次', called, 0);
  eq('unitQuiz=true → blocked', out.blocked, true);
}
{
  // 未知 action：拒绝且不执行
  let called = 0;
  const gate = createSafetyGate();
  const out = await gate.act('quiz.submitAll', {}, () => { called++; return 'ok'; });
  eq('未知 action → fn 0 次', called, 0);
  eq('未知 action → blocked', out.blocked, true);
}
{
  // guard 与 act 同源；act 拒绝写一条 safety.blocked（Phase 0B 的事件流可接这里）
  const events = [];
  const gate = createSafetyGate({ log: e => events.push(e) });
  const d = gate.guard(ACTIONS.QUIZ_START, {});
  eq('guard 返回拒绝决定', d.allow, false);
  eq('guard 拒绝 → IL-01', d.ruleId, RULE_IDS.IL01);
  await gate.act(ACTIONS.QUIZ_START, {}, () => {});
  eq('拒绝写 1 条 log', events.length, 1);
  eq('log 类型 safety.blocked', events[0] && events[0].type, 'safety.blocked');
  eq('log 带 ruleId', events[0] && events[0].ruleId, RULE_IDS.IL01);
  ok('log 带时间戳', !!(events[0] && events[0].at));
}
{
  // 规则抛错 / 返回非法值 → 一律拒绝（安全层不能被坏规则打开）
  const boom = createSafetyGate({ rules: () => { throw new Error('规则坏了'); } });
  const b = boom.guard(ACTIONS.QUIZ_SUBMIT, {});
  eq('规则抛错 → 拒绝', b.allow, false);
  eq('规则抛错 → ruleId=SAFETY-RULE-ERROR', b.ruleId, 'SAFETY-RULE-ERROR');
  const odd = createSafetyGate({ rules: () => ({ allow: 'yes' }) });
  eq('规则返回非 true → 拒绝', odd.guard(ACTIONS.QUIZ_SUBMIT, {}).allow, false);
  const nullRules = createSafetyGate({ rules: () => null });
  eq('规则返回 null → 拒绝', nullRules.guard(ACTIONS.QUIZ_SUBMIT, {}).allow, false);
}

console.log('\n[5] index.mjs 导出齐全（业务只从这里 import）');
{
  for (const name of ['ACTIONS', 'RULE_IDS', 'evaluate', 'createSafetyGate']) {
    ok(`导出 ${name}`, typeof safety[name] !== 'undefined', typeof safety[name]);
  }
  eq('index 的 ACTIONS.QUIZ_SUBMIT', safety.ACTIONS.QUIZ_SUBMIT, 'quiz.submit');
}

console.log('\n[6] ports.submit 接线：fake gate 拒绝 → 0 次 DOM/点击');
{
  const exprs = [];
  const cdp = {
    async ev(expr) { exprs.push(expr); return 'OK'; },
    async waitFor() { return { ok: true }; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  // 手工假 gate：只返回 blocked，不调用 fn（模拟"联锁拒绝"）
  const fakeGate = {
    guard: () => ({ allow: false, ruleId: 'FAKE-DENY', reason: 'fake gate 拒绝', severity: 'critical' }),
    async act(action, ctx, fn) {
      return { blocked: true, allow: false, action, ruleId: 'FAKE-DENY', reason: 'fake gate 拒绝', severity: 'critical' };
    }
  };
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')), safety: fakeGate });
  const r = await ports.submit({ unit: 1, type: 'quiz', cid: 'q1', submit: 'machine' });
  eq('fake gate 拒绝 → declined', r, 'declined');
  eq('fake gate 拒绝 → 0 次 cdp.ev（没有任何点击/执行）', exprs.length, 0);
  ok('日志点名联锁拒绝', logs.some(l => /安全联锁拒绝/.test(l) && /FAKE-DENY/.test(l)), logs.join(' | '));
}
{
  // 真 gate + human：拒绝且 0 次 DOM
  const exprs = [];
  const cdp = { async ev(expr) { exprs.push(expr); return 'OK'; } };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('真 gate 单元测验 → declined', await ports.submit({ unit: 1, type: 'quiz', cid: 'q1', submit: 'human' }), 'declined');
  eq('真 gate 单元测验 → 0 次 evaluate', exprs.length, 0);
}
{
  // 缺 task.submit 的提交也不许点（默认拒绝）
  const exprs = [];
  const cdp = { async ev(expr) { exprs.push(expr); return 'OK'; } };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('缺 submit 声明 → declined', await ports.submit({ unit: 1, type: 'quiz', cid: 'q1' }), 'declined');
  eq('缺 submit 声明 → 0 次 evaluate', exprs.length, 0);
}
{
  // 单元测验任务即使被错配成 submit='machine'，kind='unit-quiz' 也不许点
  const exprs = [];
  const cdp = { async ev(expr) { exprs.push(expr); return 'OK'; } };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('kind=unit-quiz 错配 machine → declined', await ports.submit({ unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'q1', submit: 'machine' }), 'declined');
  eq('kind=unit-quiz 错配 machine → 0 次 evaluate', exprs.length, 0);
}

console.log('\n[7] unitquiz.submit 接线：仍返回 declined，且 0 次 DOM');
{
  const exprs = [];
  const cdp = {
    async ev(expr) { exprs.push(expr); return 1; },
    async send() { return {}; },
    async waitFor() { return { ok: false }; },
    async blockInfo() { return []; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const logs = [];
  const ports = createUnitQuizPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')) });
  eq('unitquiz submit → declined', await ports.submit({ unit: 1, type: 'quiz', kind: 'unit-quiz', submit: 'human' }), 'declined');
  eq('unitquiz submit 不直接点提交（0 次 evaluate）', exprs.length, 0);
  ok('日志点名 IL-02', logs.some(l => /IL-02/.test(l)), logs.join(' | '));
}
{
  // 即使注入"放行"的假 gate，unitquiz 端口自身仍绝不点提交
  const exprs = [];
  const cdp = { async ev(expr) { exprs.push(expr); return 1; } };
  const allowAll = {
    guard: () => ({ allow: true, ruleId: 'FAKE-ALLOW', reason: '测试放行', severity: 'info' }),
    async act(action, ctx, fn) { return fn({ allow: true, ruleId: 'FAKE-ALLOW', reason: '测试放行', severity: 'info' }); }
  };
  const ports = createUnitQuizPorts(cdp, { pace: 0, log: () => {}, safety: allowAll });
  eq('放行 gate 下 unitquiz 仍 declined', await ports.submit({ unit: 1, type: 'quiz', submit: 'human' }), 'declined');
  eq('放行 gate 下仍 0 次 evaluate', exprs.length, 0);
}
{
  // 假 gate 拒绝 unitquiz：同样 declined + 0 次 DOM
  const exprs = [];
  const cdp = { async ev(expr) { exprs.push(expr); return 1; } };
  const fakeGate = {
    guard: () => ({ allow: false, ruleId: 'FAKE-DENY', reason: 'fake gate 拒绝', severity: 'critical' }),
    async act(action, ctx, fn) {
      return { blocked: true, allow: false, action, ruleId: 'FAKE-DENY', reason: 'fake gate 拒绝', severity: 'critical' };
    }
  };
  const ports = createUnitQuizPorts(cdp, { pace: 0, log: () => {}, safety: fakeGate });
  eq('fake gate 拒绝 unitquiz → declined', await ports.submit({ unit: 1, type: 'quiz', submit: 'human' }), 'declined');
  eq('fake gate 拒绝 unitquiz → 0 次 evaluate', exprs.length, 0);
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器，SafetyGate 不可绕过）');
}
