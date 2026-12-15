/**
 * tests/permit-gate.test.mjs —— Phase 3D 子任务 B：unit-quiz 自动提交的 opt-in Permit 门（0 浏览器离线）
 *
 * 守住：
 *   1. 默认（不传 permitStore / requirePermit）行为完全不变；只传 permitStore 也不隐式要求
 *   2. requirePermit=true + auto 单元测验：缺 permit → 拒绝（0 DOM / 0 点击 / 明确 ruleId+reason）
 *   3. 有效 permit → 放行且只提交一次，permit 被一次性消费；第二次拒绝且不再点击
 *   4. 过期 / 已用 / 动作不符 / 任务不符 → 拒绝，0 点击
 *   5. 预检失败不消费 permit；点击结果不确定不重试
 *   6. IL-01（开始测验）即使带 permit / requirePermit 也永远拒绝，且不消费 permit
 *   7. manual 路径不变：requirePermit 也不改人工提交语义、不消费 permit
 *   8. 规则层对 Permit 证据的复核：缺失/action 不符/taskKey 不符/已用/过期均拒绝
 *   9. requirePermit 非 boolean → 构造时抛错（不静默降级）
 *
 * 跑（cwd=quizauto）：node tests/permit-gate.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACTIONS, RULE_IDS, evaluate } from '../../packages/safety/rules.mjs';
import { createSafetyGate } from '../../packages/safety/gate.mjs';
import { createPermitStore } from '../../packages/control/permits.mjs';
import { createUnitQuizPorts, unitQuizPermitTaskKey } from '../../packages/site-icourse163/unitquiz.mjs';
import { createPorts } from '../../packages/site-icourse163/ports.mjs';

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

const temps = [];
function tempDir(prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; }
function cleanupAll() { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } }

/** 可控时钟 + 临时许可文件 */
function makeStore(name) {
  const dir = tempDir(`permit-gate-${name}-`);
  const clock = { t: Date.parse('2026-12-15T00:00:00Z') };
  const events = [];
  const store = createPermitStore({
    file: path.join(dir, 'permits.json'),
    now: () => new Date(clock.t),
    onEvent: e => events.push(e)
  });
  return { store, clock, events };
}

/** 假 cdp：只回答提交/预检需要的表达式；记录所有 ev 表达式 */
function submitCdp({ precheck = { blocks: 2, missFill: 0, missPick: 0 }, submitButton = 'OK', confirm = 'NO_MODAL' } = {}) {
  const exprs = [];
  const cdp = {
    async ev(expr) {
      exprs.push(expr);
      if (expr.includes('missFill') && expr.includes('u-questionItem')) return JSON.stringify(precheck);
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
const precheckCount = exprs => exprs.filter(e => e.includes('missFill') && e.includes('u-questionItem')).length;
const unitTask = (extra = {}) => ({ unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'u1q', title: 'Unit 1', submit: 'human', ...extra });
const lessonTask = (extra = {}) => ({ unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'l1q', title: 'Lesson 1', submit: 'machine', ...extra });
const logsOf = logs => logs.join(' | ');

/** 观测型 SafetyGate：记录每次 act 的动作与 ctx，决定仍交给真实规则 */
function spySafety(seen, events) {
  const inner = createSafetyGate({ log: e => { if (events) events.push(e); } });
  return {
    guard(action, ctx) { return inner.guard(action, ctx); },
    async act(action, ctx, fn) { seen.push({ action, ctx }); return inner.act(action, ctx, fn); }
  };
}

const PERMIT_ACTION = ACTIONS.QUIZ_SUBMIT;
const taskKeyOf = () => unitQuizPermitTaskKey(unitTask());
/** 跨年 TTL：测试用假 store 时钟，但 SafetyGate 的过期复核用真实时钟，不能只留 5 分钟 */
const LONG_TTL = 365 * 24 * 60 * 60 * 1000;
const goodPermit = (extra = {}) => ({
  id: 'p-test-1',
  action: ACTIONS.QUIZ_SUBMIT,
  taskKey: 'u1:quiz:u1q',
  grantedBy: 'human',
  expiresAt: '2099-12-31T23:59:59Z',
  usedAt: null,
  revokedAt: null,
  uses: 0,
  maxUses: 1,
  ...extra
});
const baseSafetyCtx = () => ({
  submitMode: 'auto',
  unitQuiz: true,
  preSubmitOk: true,
  task: { submit: 'human' }
});

console.log('\n[1] 默认行为不变：不传 permit 参数 / 只传 permitStore 都不要求 Permit');
{
  const { cdp, exprs } = submitCdp();
  const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: () => {} });
  eq('默认 auto 单元测验：ok', await uq.submit(unitTask()), 'ok');
  eq('默认 auto 单元测验：点击 1 次', clickCount(exprs), 1);

  const { store, events } = makeStore('default');
  const { cdp: cdp2, exprs: exprs2 } = submitCdp();
  const uq2 = createUnitQuizPorts(cdp2, { pace: 0, submitMode: 'auto', permitStore: store, log: () => {} });
  eq('只传 permitStore（未 requirePermit）：仍按原路径放行', await uq2.submit(unitTask()), 'ok');
  eq('只传 permitStore：点击 1 次', clickCount(exprs2), 1);
  eq('只传 permitStore：不检查/不消费 permit', store.list().length, 0);
  eq('只传 permitStore：无 permit 事件', events.length, 0);

  const d = evaluate(PERMIT_ACTION, baseSafetyCtx());
  eq('规则默认：auto+预检通过仍允许', d.allow, true);
  eq('规则默认：ruleId 仍是 ALLOW-AUTO-SUBMIT', d.ruleId, RULE_IDS.ALLOW_AUTO_SUBMIT);
}

console.log('\n[2] requirePermit=true：缺 permit 拒绝，0 DOM / 0 点击，带明确 ruleId/reason');
{
  const { store } = makeStore('missing');
  const events = [];
  const { cdp, exprs } = submitCdp();
  const logs = [];
  const uq = createUnitQuizPorts(cdp, {
    pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
    safety: createSafetyGate({ log: e => events.push(e) }),
    log: (...a) => logs.push(a.join(' '))
  });
  eq('缺 permit：submit → declined', await uq.submit(unitTask()), 'declined');
  eq('缺 permit：0 次 DOM 查询（预检都没读）', exprs.length, 0);
  eq('缺 permit：0 次提交点击', clickCount(exprs), 0);
  eq('缺 permit：1 条 safety.blocked 事件', events.length, 1);
  eq('缺 permit：事件类型 safety.blocked', events[0] && events[0].type, 'safety.blocked');
  eq('缺 permit：事件 ruleId=AUTO-PERMIT-01', events[0] && events[0].ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  ok('缺 permit：事件带 reason', !!(events[0] && events[0].reason && events[0].reason.length));
  ok('缺 permit：日志带 AUTO-PERMIT-01', logs.some(l => l.includes(RULE_IDS.AUTO_PERMIT_REQUIRED)), logsOf(logs));
  ok('缺 permit：日志带 Permit 原因', logs.some(l => /缺少有效 Permit/.test(l)), logsOf(logs));
  eq('缺 permit：未消费任何 permit', store.list().length, 0);

  const d = evaluate(PERMIT_ACTION, { ...baseSafetyCtx(), requirePermit: true });
  eq('规则：requirePermit 缺证据 → 拒绝', d.allow, false);
  eq('规则：缺证据 ruleId=AUTO-PERMIT-01', d.ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);

  // 缺 permitStore 也必须 fail-closed（不因配置缺失静默放行）
  const events3 = [];
  const { cdp: cdp3, exprs: exprs3 } = submitCdp();
  const uq3 = createUnitQuizPorts(cdp3, {
    pace: 0, submitMode: 'auto', requirePermit: true,
    safety: createSafetyGate({ log: e => events3.push(e) }),
    log: () => {}
  });
  eq('requirePermit 但缺 permitStore：declined', await uq3.submit(unitTask()), 'declined');
  eq('requirePermit 但缺 permitStore：0 DOM', exprs3.length, 0);
  eq('requirePermit 但缺 permitStore：AUTO-PERMIT-01', events3[0] && events3[0].ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  ok('requirePermit 但缺 permitStore：reason 标明 store 缺失', events3[0] && /permit-store-missing/.test(events3[0].reason), events3[0] && events3[0].reason);
}

console.log('\n[3] 有效 permit：放行一次且只提交一次，permit 一次性消费');
{
  const { store, clock, events } = makeStore('valid');
  const taskKey = taskKeyOf();
  const granted = store.grant({ action: PERMIT_ACTION, taskKey, ttlMs: LONG_TTL });
  eq('grant 成功', granted.ok, true);
  const { cdp, exprs } = submitCdp();
  const seen = [];
  const logs = [];
  const uq = createUnitQuizPorts(cdp, {
    pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
    safety: spySafety(seen, events),
    log: (...a) => logs.push(a.join(' '))
  });
  eq('有效 permit：submit → ok', await uq.submit(unitTask()), 'ok');
  eq('有效 permit：点击提交 1 次', clickCount(exprs), 1);
  eq('有效 permit：预检仍在点击前', precheckCount(exprs), 1);
  ok('有效 permit：Permit 已消费（usedAt 有值）', !!store.list()[0].usedAt, JSON.stringify(store.list()[0]));
  eq('有效 permit：uses=1', store.list()[0].uses, 1);
  eq('有效 permit：check 变为 already-used', store.check({ action: PERMIT_ACTION, taskKey }).reason, 'already-used');
  ok('有效 permit：store 发出 permit.used 事件', events.some(e => e.type === 'permit.used'));
  ok('有效 permit：日志记录已消费', logs.some(l => /Permit 已核验并一次性消费/.test(l)), logsOf(logs));

  // 放行的安全 ctx 带齐 opt-in Permit 字段
  const submitCall = seen.find(x => x.action === ACTIONS.QUIZ_SUBMIT && x.ctx && x.ctx.permitOk === true);
  ok('安全 ctx 出现一次 permitOk=true 的提交', !!submitCall);
  eq('安全 ctx.requirePermit=true', submitCall && submitCall.ctx.requirePermit, true);
  eq('安全 ctx.permitOk=true', submitCall && submitCall.ctx.permitOk, true);
  eq('安全 ctx.permitTaskKey=任务键', submitCall && submitCall.ctx.permitTaskKey, taskKey);
  eq('安全 ctx.permit.id=已授权 permit', submitCall && submitCall.ctx.permit && submitCall.ctx.permit.id, granted.permit.id);
  eq('安全 ctx.submitMode=auto', submitCall && submitCall.ctx.submitMode, 'auto');
  eq('安全 ctx.unitQuiz=true', submitCall && submitCall.ctx.unitQuiz, true);
  eq('安全 ctx.preSubmitOk=true', submitCall && submitCall.ctx.preSubmitOk, true);

  // 同一端口再次 submit：拒绝且不再点击、不再消费
  const exprsAfterFirst = exprs.length;
  eq('第二次 submit → declined（permit 已用）', await uq.submit(unitTask()), 'declined');
  eq('第二次不再提交点击（仍 1 次）', clickCount(exprs), 1);
  eq('第二次不新增 DOM 查询', exprs.length, exprsAfterFirst);
  eq('第二次不再消费（uses 仍 1）', store.list()[0].uses, 1);
  eq('时钟未推进（未误过期）', clock.t, Date.parse('2026-12-15T00:00:00Z'));
}

console.log('\n[4] 过期 / 已用 / 动作不符 / 任务不符 → 拒绝，0 点击');
{
  // 过期
  {
    const { store, clock } = makeStore('expired');
    store.grant({ action: PERMIT_ACTION, taskKey: taskKeyOf(), ttlMs: 1000 });
    clock.t += 2000;
    const { cdp, exprs } = submitCdp();
    const logs = [];
    const blockedEvents = [];
    const uq = createUnitQuizPorts(cdp, {
      pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
      safety: createSafetyGate({ log: e => blockedEvents.push(e) }),
      log: (...a) => logs.push(a.join(' '))
    });
    eq('过期 permit：declined', await uq.submit(unitTask()), 'declined');
    eq('过期 permit：0 DOM', exprs.length, 0);
    eq('过期 permit：0 点击', clickCount(exprs), 0);
    eq('过期 permit：AUTO-PERMIT-01', blockedEvents[0] && blockedEvents[0].ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
    ok('过期 permit：reason 带 expired', blockedEvents[0] && /expired/.test(blockedEvents[0].reason), blockedEvents[0] && blockedEvents[0].reason);
    eq('过期 permit：仍未被消费', store.list()[0].uses, 0);
  }
  // 已用（外部先消费）
  {
    const { store } = makeStore('used');
    const key = taskKeyOf();
    store.grant({ action: PERMIT_ACTION, taskKey: key, ttlMs: LONG_TTL });
    eq('外部消费成功', store.consume({ action: PERMIT_ACTION, taskKey: key }).ok, true);
    const { cdp, exprs } = submitCdp();
    const blockedEvents = [];
    const uq = createUnitQuizPorts(cdp, {
      pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
      safety: createSafetyGate({ log: e => blockedEvents.push(e) }),
      log: () => {}
    });
    eq('已用 permit：declined', await uq.submit(unitTask()), 'declined');
    eq('已用 permit：0 DOM', exprs.length, 0);
    eq('已用 permit：AUTO-PERMIT-01', blockedEvents[0] && blockedEvents[0].ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
    ok('已用 permit：reason 带 already-used', blockedEvents[0] && /already-used/.test(blockedEvents[0].reason), blockedEvents[0] && blockedEvents[0].reason);
  }
  // 动作不符（只发了 quiz.start 的许可）
  {
    const { store } = makeStore('action');
    store.grant({ action: ACTIONS.QUIZ_START, taskKey: taskKeyOf() });
    const { cdp, exprs } = submitCdp();
    const blockedEvents = [];
    const uq = createUnitQuizPorts(cdp, {
      pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
      safety: createSafetyGate({ log: e => blockedEvents.push(e) }),
      log: () => {}
    });
    eq('动作不符：declined', await uq.submit(unitTask()), 'declined');
    eq('动作不符：0 DOM', exprs.length, 0);
    eq('动作不符：AUTO-PERMIT-01', blockedEvents[0] && blockedEvents[0].ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
    ok('动作不符：reason 带 action-mismatch', blockedEvents[0] && /action-mismatch/.test(blockedEvents[0].reason), blockedEvents[0] && blockedEvents[0].reason);
  }
  // 任务不符（许可发给 Unit 2）
  {
    const { store } = makeStore('task');
    store.grant({ action: PERMIT_ACTION, taskKey: 'u2:quiz:u2q' });
    const { cdp, exprs } = submitCdp();
    const blockedEvents = [];
    const uq = createUnitQuizPorts(cdp, {
      pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
      safety: createSafetyGate({ log: e => blockedEvents.push(e) }),
      log: () => {}
    });
    eq('任务不符：declined', await uq.submit(unitTask()), 'declined');
    eq('任务不符：0 DOM', exprs.length, 0);
    eq('任务不符：AUTO-PERMIT-01', blockedEvents[0] && blockedEvents[0].ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
    ok('任务不符：reason 带 task-mismatch', blockedEvents[0] && /task-mismatch/.test(blockedEvents[0].reason), blockedEvents[0] && blockedEvents[0].reason);
  }
}

console.log('\n[5] 预检失败不消费 permit；点击结果不确定不重试');
{
  // 预检失败：规则/端口拒绝，但不该消费许可，也不点击
  {
    const { store } = makeStore('precheck-fail');
    const key = taskKeyOf();
    store.grant({ action: PERMIT_ACTION, taskKey: key, ttlMs: LONG_TTL });
    const events = [];
    const { cdp, exprs } = submitCdp({ precheck: { blocks: 1, missFill: 1, missPick: 0 } });
    const uq = createUnitQuizPorts(cdp, {
      pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
      safety: createSafetyGate({ log: e => events.push(e) }),
      log: () => {}
    });
    eq('预检失败：declined', await uq.submit(unitTask()), 'declined');
    eq('预检失败：0 次提交点击', clickCount(exprs), 0);
    eq('预检失败：只读了 1 次预检', precheckCount(exprs), 1);
    eq('预检失败：拒绝 ruleId=AUTO-03', events[0] && events[0].ruleId, RULE_IDS.AUTO_PRECHECK);
    eq('预检失败：permit 未被消费', store.list()[0].uses, 0);
    eq('预检失败：permit 仍可用', store.check({ action: PERMIT_ACTION, taskKey: key }).ok, true);
    // 同一端口再次 submit：base 已标记尝试过，不重试、不读取预检、不点击
    const exprsAfter = exprs.length;
    eq('预检失败后第二次 submit → declined', await uq.submit(unitTask()), 'declined');
    eq('预检失败后第二次：不新增 DOM', exprs.length, exprsAfter);
    eq('预检失败后第二次：0 次提交点击', clickCount(exprs), 0);
  }
  // 点击后结果不确定（找不到提交按钮）：不自动重试
  {
    const { store } = makeStore('uncertain');
    store.grant({ action: PERMIT_ACTION, taskKey: taskKeyOf(), ttlMs: LONG_TTL });
    const events = [];
    const { cdp, exprs } = submitCdp({ submitButton: 'NO_SUBMIT' });
    const uq = createUnitQuizPorts(cdp, {
      pace: 0, submitMode: 'auto', requirePermit: true, permitStore: store,
      safety: createSafetyGate({ log: e => events.push(e) }),
      log: () => {}
    });
    eq('提交结果不确定：declined', await uq.submit(unitTask()), 'declined');
    eq('提交结果不确定：尝试点击 1 次', clickCount(exprs), 1);
    eq('提交结果不确定：permit 已消费', store.list()[0].uses, 1);
    const exprsAfter = exprs.length;
    eq('结果不确定后第二次 submit → declined（不重试）', await uq.submit(unitTask()), 'declined');
    eq('结果不确定后第二次：不新增 DOM', exprs.length, exprsAfter);
    eq('结果不确定后第二次：不再点击', clickCount(exprs), 1);
  }
}

console.log('\n[6] IL-01 永远拒绝：带 permit / requirePermit 也不放行「开始测验」、不消费 permit');
{
  const d1 = evaluate(ACTIONS.QUIZ_START, {
    submitMode: 'auto', unitQuiz: true, preSubmitOk: true, requirePermit: true,
    permitOk: true, permit: goodPermit(), permitTaskKey: 'u1:quiz:u1q',
    nowMs: Date.parse('2026-12-15T00:30:00Z'), task: { submit: 'human' }
  });
  eq('IL-01 + 有效 permit：拒绝', d1.allow, false);
  eq('IL-01 + 有效 permit：ruleId=IL-01', d1.ruleId, RULE_IDS.IL01);

  const { store } = makeStore('il01');
  const key = taskKeyOf();
  store.grant({ action: ACTIONS.QUIZ_START, taskKey: key });
  let called = 0;
  const gate = createSafetyGate();
  const out = await gate.act(ACTIONS.QUIZ_START, {
    submitMode: 'auto', unitQuiz: true, requirePermit: true, permitOk: true,
    permit: goodPermit({ action: ACTIONS.QUIZ_START }), permitTaskKey: key
  }, () => { called++; return 'ok'; });
  eq('IL-01 gate：执行体 0 次', called, 0);
  eq('IL-01 gate：blocked', out && out.blocked, true);
  eq('IL-01 gate：ruleId=IL-01', out && out.ruleId, RULE_IDS.IL01);
  eq('IL-01 尝试后 permit 仍未被消费', store.check({ action: ACTIONS.QUIZ_START, taskKey: key }).ok, true);
}

console.log('\n[7] manual 路径不变：requirePermit 不改人工语义、不消费 permit');
{
  const { store } = makeStore('manual');
  const key = taskKeyOf();
  store.grant({ action: PERMIT_ACTION, taskKey: key, ttlMs: LONG_TTL });
  const { cdp, exprs } = submitCdp();
  const logs = [];
  const uq = createUnitQuizPorts(cdp, {
    pace: 0, submitMode: 'manual', requirePermit: true, permitStore: store,
    log: (...a) => logs.push(a.join(' '))
  });
  eq('manual + requirePermit：unitquiz declined', await uq.submit(unitTask()), 'declined');
  eq('manual + requirePermit：0 DOM', exprs.length, 0);
  eq('manual + requirePermit：0 点击', clickCount(exprs), 0);
  eq('manual + requirePermit：permit 未被消费', store.list()[0].uses, 0);
  eq('manual + requirePermit：permit 仍可用', store.check({ action: PERMIT_ACTION, taskKey: key }).ok, true);
  ok('manual：日志仍是 awaiting-human', logs.some(l => /awaiting-human/.test(l)), logsOf(logs));

  // 随堂机器提交仍走 ports.mjs，本任务未改那条路径 / 未加 Permit 要求
  const { cdp: cdp2, exprs: exprs2 } = submitCdp();
  const ports2 = createPorts(cdp2, {
    pace: 0, submitMode: 'auto', permitStore: store, requirePermit: true,
    log: () => {}
  });
  eq('ports.mjs 随堂 machine 不受影响：ok', await ports2.submit(lessonTask()), 'ok');
  eq('lesson machine：点击 1 次', clickCount(exprs2), 1);
  eq('lesson machine：permit 仍未被消费', store.list()[0].uses, 0);
}

console.log('\n[8] 规则层复核 Permit 证据：action / taskKey / 已用 / 过期');
{
  const nowMs = Date.parse('2026-12-15T00:30:00Z');
  const validCtx = () => ({
    ...baseSafetyCtx(),
    requirePermit: true,
    permitOk: true,
    permit: goodPermit(),
    permitTaskKey: 'u1:quiz:u1q',
    nowMs
  });
  const allowed = evaluate(ACTIONS.QUIZ_SUBMIT, validCtx());
  eq('规则：完整有效证据 → 允许', allowed.allow, true);
  eq('规则：允许 ruleId=ALLOW-AUTO-SUBMIT-PERMIT', allowed.ruleId, RULE_IDS.ALLOW_AUTO_SUBMIT_PERMIT);
  ok('规则：允许 reason 说明 Permit', /Permit/.test(String(allowed.reason)));

  eq('规则：permitOk=false → 拒绝', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permitOk: false }).ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  eq('规则：缺 permit 对象 → 拒绝', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permit: null }).ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  eq('规则：action 不符 → AUTO-PERMIT-02', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permit: goodPermit({ action: ACTIONS.QUIZ_START }) }).ruleId, RULE_IDS.AUTO_PERMIT_MISMATCH);
  eq('规则：taskKey 不符 → AUTO-PERMIT-02', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permit: goodPermit({ taskKey: 'u2:quiz:u2q' }) }).ruleId, RULE_IDS.AUTO_PERMIT_MISMATCH);
  eq('规则：缺 permitTaskKey → AUTO-PERMIT-02', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permitTaskKey: '' }).ruleId, RULE_IDS.AUTO_PERMIT_MISMATCH);
  eq('规则：已用 → AUTO-PERMIT-01', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permit: goodPermit({ usedAt: '2026-12-15T00:10:00Z' }) }).ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  eq('规则：已撤销 → AUTO-PERMIT-01', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permit: goodPermit({ revokedAt: '2026-12-15T00:10:00Z' }) }).ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  eq('规则：过期 → AUTO-PERMIT-01', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permit: goodPermit({ expiresAt: '2026-12-15T00:20:00Z' }) }).ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  eq('规则：次数用尽 → AUTO-PERMIT-01', evaluate(ACTIONS.QUIZ_SUBMIT, { ...validCtx(), permit: goodPermit({ uses: 1, maxUses: 1 }) }).ruleId, RULE_IDS.AUTO_PERMIT_REQUIRED);
  eq('规则：requirePermit=false 时旧行为不变', evaluate(ACTIONS.QUIZ_SUBMIT, { ...baseSafetyCtx(), permitOk: false }).ruleId, RULE_IDS.ALLOW_AUTO_SUBMIT);
}

console.log('\n[9] 参数守卫：requirePermit 非 boolean 构造即抛错');
{
  let err = null;
  try { createUnitQuizPorts(submitCdp().cdp, { pace: 0, requirePermit: 'yes' }); } catch (e) { err = e; }
  ok('requirePermit="yes" → 抛错', !!err && /boolean/.test(err.message), err && err.message);
  let err2 = null;
  try { createUnitQuizPorts(submitCdp().cdp, { pace: 0, requirePermit: 1 }); } catch (e) { err2 = e; }
  ok('requirePermit=1 → 抛错', !!err2 && /boolean/.test(err2.message), err2 && err2.message);
  eq('taskKey 默认值稳定', unitQuizPermitTaskKey(unitTask()), 'u1:quiz:u1q');
  eq('taskKey 无 cid 时退回 unit', unitQuizPermitTaskKey({ unit: 3, kind: 'unit-quiz' }), 'u3:quiz:unit');
}

cleanupAll();

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器；默认不变 / opt-in Permit 一次性放行）');
}
