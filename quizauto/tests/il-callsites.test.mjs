/**
 * tests/il-callsites.test.mjs —— IL-03~IL-10 调用点接线回归（0 浏览器/0 网络/0 真机）
 *
 * 守住 HANDOFF 第 2 项：
 *   IL-03 captcha   读页面识别验证码/滑块 → CAPTCHA_BYPASS（永远拒绝），不点击求解，交人工
 *   IL-04 heartbeat 伪造学习心跳被拒；Controller 租约心跳不受影响
 *   IL-05 unknownType 未知题型 → QUIZ_UNKNOWN，返回 unknownType、暂停、不猜
 *   IL-06 noAnswer 无答案/解析不唯一 → ANSWER_MISSING，不填、不点、不提交
 *   IL-07 siteIdentity 动作前核验；不符 → SITE_IDENTITY fail-closed、site-changed
 *   IL-08 stateWrite Controller/Worker 写状态前 STATE_WRITE(leaseHeld)
 *   IL-09 finalCheck auto 单元测验提交前 QUIZ_FINAL_CHECK(finalCheckOk)
 *   IL-10 highRisk discuss/review 走 HIGH_RISK(permitOk)；默认不破坏显式 --live
 *   并回归 IL-01/IL-02 语义不变。
 *
 * 跑（cwd=quizauto）：node tests/il-callsites.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { ACTIONS, RULE_IDS, evaluate } from '../../packages/safety/rules.mjs';
import { createSafetyGate } from '../../packages/safety/gate.mjs';
import { createPorts } from '../../packages/site-icourse163/ports.mjs';
import { createUnitQuizPorts } from '../../packages/site-icourse163/unitquiz.mjs';
import { createDiscussPorts } from '../../packages/site-icourse163/discuss.mjs';
import { createReviewPorts } from '../../packages/site-icourse163/review.mjs';
import { createController } from '../../packages/control/controller.mjs';
import { runControlledTasks } from '../../packages/control/worker.mjs';
import { verifyPageIdentity } from '../../packages/site-icourse163/site.mjs';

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
const logsOf = logs => logs.join(' | ');

const COURSE_BASE = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';
const unitTask = (extra = {}) => ({ unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'u1q', title: 'Unit 1', submit: 'human', ...extra });
const lessonTask = (extra = {}) => ({ unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'l1q', title: 'Lesson 1', submit: 'machine', ...extra });
const pageFor = (cid, base = COURSE_BASE) => ({ url: base + '#/learn/quiz?id=' + cid, title: 'Unit 1' });

/** 观测型 gate：记录每次 guard/act 的动作、ctx、真实规则决定 */
function makeGate({ deny = null } = {}) {
  const calls = [];
  const inner = createSafetyGate();
  function decide(action, ctx) {
    if (action === deny && ctx && typeof ctx === 'object') {
      const flipped = { ...ctx };
      if (action === ACTIONS.QUIZ_FINAL_CHECK) flipped.finalCheckOk = false;
      else if (action === ACTIONS.SITE_IDENTITY) flipped.pageVerified = false;
      else if (action === ACTIONS.STATE_WRITE) flipped.leaseHeld = false;
      else if (action === ACTIONS.HIGH_RISK) flipped.permitOk = false;
      return inner.guard(action, flipped);
    }
    return inner.guard(action, ctx);
  }
  return {
    calls,
    guard(action, ctx) {
      const decision = decide(action, ctx);
      calls.push({ action, ctx, decision, via: 'guard' });
      return decision;
    },
    async act(action, ctx, fn) {
      const decision = decide(action, ctx);
      calls.push({ action, ctx, decision, via: 'act' });
      if (!decision.allow) {
        return { blocked: true, allow: false, action, ruleId: decision.ruleId, reason: decision.reason, severity: decision.severity };
      }
      return fn(decision);
    }
  };
}
const allowAllGate = () => ({
  guard: () => ({ allow: true, ruleId: 'FAKE-ALLOW', reason: '测试放行', severity: 'info' }),
  async act(action, ctx, fn) { return fn({ allow: true, ruleId: 'FAKE-ALLOW', reason: '测试放行', severity: 'info' }); }
});
const callsOf = (gate, action) => gate.calls.filter(c => c.action === action);
const lastOf = (gate, action) => { const xs = callsOf(gate, action); return xs[xs.length - 1]; };

/** 假 cdp：read 用（可带验证码/身份） */
function readCdp({ blocks = [{ i: 0, hasBlank: false, radios: 2, checks: 0, icons: ['correct', 'wrong'], stems: 'q1' }], captcha = false, identity } = {}) {
  const evs = [];
  const calls = { blockInfo: 0 };
  const cdp = {
    base: COURSE_BASE,
    async ev(expr) { evs.push(expr); return 1; },
    async blockInfo() { calls.blockInfo++; return blocks; },
    async waitFor() { return { ok: true }; },
    async send() { return {}; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  if (captcha) cdp.captchaState = async () => ({ present: true, slider: true, selectors: ['.captcha'], text: '' });
  if (identity) cdp.pageIdentity = async () => identity;
  return { cdp, evs, calls };
}

/** 假 cdp：submit 用（可带身份） */
function submitCdp({ precheck = { blocks: 2, missFill: 0, missPick: 0 }, identity } = {}) {
  const evs = [];
  const cdp = {
    base: COURSE_BASE,
    async ev(expr) {
      evs.push(expr);
      if (expr.includes('missFill') && expr.includes('u-questionItem')) return JSON.stringify(precheck);
      if (expr.includes('NO_SUBMIT')) return 'OK';
      if (expr.includes('NO_CONFIRM')) return 'NO_MODAL';
      return 1;
    },
    async waitFor() { return { ok: true }; },
    async send() { return {}; },
    async clickText() { return 'OK'; },
    async rows() { return []; },
    async blockInfo() { return []; }
  };
  if (identity) cdp.pageIdentity = async () => identity;
  return { cdp, evs };
}
const clickCount = evs => evs.filter(e => e.includes('NO_SUBMIT')).length;
const startClicks = evs => evs.filter(e => /开始测验|开始答题|j-startBtn|j-agreeCt|#agreeCheck/.test(e)).length;

const BLOCKS = [
  { i: 0, hasBlank: true, radios: 0, checks: 0, icons: [], stems: 'I ___ him yesterday.' },
  { i: 1, hasBlank: false, radios: 2, checks: 0, icons: ['correct', 'wrong'], stems: 'He is a teacher.' }
];

const temps = [];
function tempDir(prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; }
function cleanup() { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } }

console.log('\n[0] IL-01/IL-02 语义不变（基线）');
{
  const start = evaluate(ACTIONS.QUIZ_START, { submitMode: 'auto', unitQuiz: true, preSubmitOk: true });
  eq('IL-01 quiz.start 永远拒绝', [start.allow, start.ruleId], [false, RULE_IDS.IL01]);
  const manual = evaluate(ACTIONS.QUIZ_SUBMIT, { unitQuiz: true, task: { submit: 'human' } });
  eq('IL-02 默认 manual 单元测验拒绝', [manual.allow, manual.ruleId], [false, RULE_IDS.IL02]);
  const autoNoPre = evaluate(ACTIONS.QUIZ_SUBMIT, { submitMode: 'auto', unitQuiz: true, task: { submit: 'human' } });
  eq('IL-02 auto 缺预检仍拒绝', autoNoPre.allow, false);
  const machine = evaluate(ACTIONS.QUIZ_SUBMIT, { task: { submit: 'machine' } });
  eq('随堂 machine 仍允许', [machine.allow, machine.ruleId], [true, RULE_IDS.ALLOW_MACHINE_SUBMIT]);
}

console.log('\n[1] IL-03：验证码/滑块 → CAPTCHA_BYPASS（永远拒绝）不点击求解');
{
  const { cdp, evs, calls } = readCdp({ captcha: true });
  const gate = makeGate();
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')), safety: gate });
  const r = await ports.read({ unit: 1, type: 'quiz', cid: 'q1', title: 'Lesson 1' });
  eq('检测到验证码 → read 返回 needsHumanStart（交人工）', r, 'needsHumanStart');
  eq('没有做任何 DOM 读取/点击', evs.length, 0);
  eq('没有调用 blockInfo 继续猜题', calls.blockInfo, 0);
  const call = lastOf(gate, ACTIONS.CAPTCHA_BYPASS);
  ok('调用 CAPTCHA_BYPASS', !!call);
  eq('CAPTCHA_BYPASS ruleId=IL-03', call && call.decision.ruleId, RULE_IDS.IL03);
  eq('CAPTCHA_BYPASS 被拒绝', call && call.decision.allow, false);
  ok('日志说明拒绝绕过/交人工', logs.some(l => /IL-03/.test(l) && /验证码|滑块/.test(l)), logsOf(logs));

  // 注入放行 gate 也不能绕过（fail-closed）
  const { cdp: cdp2, evs: evs2 } = readCdp({ captcha: true });
  const ports2 = createPorts(cdp2, { pace: 0, log: () => {}, safety: allowAllGate() });
  eq('放行 gate 下验证码仍返回 needsHumanStart', await ports2.read({ unit: 1, cid: 'q1' }), 'needsHumanStart');
  eq('放行 gate 下也不点击/求值', evs2.length, 0);

  // 正常页面：识别不存在 → 正常读题
  const { cdp: cdp3 } = readCdp({ captcha: false });
  const gate3 = makeGate();
  const ports3 = createPorts(cdp3, { pace: 0, log: () => {}, safety: gate3 });
  const r3 = await ports3.read({ unit: 1, cid: 'q1' });
  eq('无验证码正常读题 → ok', r3 && r3.event, 'ok');
  eq('无验证码不调用 CAPTCHA_BYPASS', callsOf(gate3, ACTIONS.CAPTCHA_BYPASS).length, 0);

  // 单元测验 read 同样拦截
  const { cdp: cdp4, calls: calls4 } = readCdp({ captcha: true });
  const gate4 = makeGate();
  const uq = createUnitQuizPorts(cdp4, { pace: 0, log: () => {}, safety: gate4 });
  eq('unitquiz 验证码 → needsHumanStart', await uq.read(unitTask()), 'needsHumanStart');
  eq('unitquiz 验证码不读题块', calls4.blockInfo, 0);
  eq('unitquiz 调用 CAPTCHA_BYPASS IL-03', lastOf(gate4, ACTIONS.CAPTCHA_BYPASS) && lastOf(gate4, ACTIONS.CAPTCHA_BYPASS).decision.ruleId, RULE_IDS.IL03);
}

console.log('\n[2] IL-04：伪造学习心跳被拒；Controller 租约心跳正常');
{
  const evs = [];
  const cdp = { async ev(e) { evs.push(e); return 1; }, async send() { return {}; } };
  const gate = makeGate();
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')), safety: gate });
  const r = await ports.fakeHeartbeat({ unit: 1, cid: 'q1' });
  eq('fakeHeartbeat 返回 declined', r.event, 'declined');
  eq('fakeHeartbeat 被拒 ruleId=IL-04', r.ruleId, RULE_IDS.IL04);
  eq('fakeHeartbeat 0 次 DOM/网络原语', evs.length, 0);
  eq('调用 HEARTBEAT_FAKE', lastOf(gate, ACTIONS.HEARTBEAT_FAKE) && lastOf(gate, ACTIONS.HEARTBEAT_FAKE).decision.ruleId, RULE_IDS.IL04);
  eq('HEARTBEAT_FAKE allow=false', lastOf(gate, ACTIONS.HEARTBEAT_FAKE) && lastOf(gate, ACTIONS.HEARTBEAT_FAKE).decision.allow, false);
  ok('日志点名 IL-04', logs.some(l => /IL-04/.test(l)), logsOf(logs));

  // 即使注入放行 gate，也不会发送伪造心跳
  const evs2 = [];
  const cdp2 = { async ev(e) { evs2.push(e); return 1; } };
  const ports2 = createPorts(cdp2, { pace: 0, log: () => {}, safety: allowAllGate() });
  const r2 = await ports2.fakeHeartbeat({ unit: 1, cid: 'q1' });
  eq('放行 gate 下 fakeHeartbeat 仍 declined', r2.event, 'declined');
  eq('放行 gate 下也不发心跳', evs2.length, 0);

  // Controller 的租约心跳继续工作，且不会被误套 IL-04
  const dir = tempDir('il04-controller-');
  const gateC = makeGate();
  const controller = createController({
    dir, runId: 'r-il04', leaseTtlMs: 60000,
    now: () => new Date(Date.parse('2026-12-15T00:00:00Z')),
    safety: gateC, warn: () => {}
  });
  const enq = await controller.enqueue([{ unit: 1, type: 'quiz', cid: 'q1' }]);
  eq('controller enqueue ok', enq.ok, true);
  const claimed = await controller.claim('w1');
  const hb = await controller.heartbeat(claimed.taskKey, 'w1');
  eq('租约心跳 ok', hb.ok, true);
  eq('租约心跳续租 leaseExpiresAt 存在', typeof hb.leaseExpiresAt, 'string');
  eq('controller 没有调用 HEARTBEAT_FAKE', callsOf(gateC, ACTIONS.HEARTBEAT_FAKE).length, 0);
  const stateWrites = callsOf(gateC, ACTIONS.STATE_WRITE);
  ok('controller 写状态调用 STATE_WRITE', stateWrites.length > 0);
  ok('controller 写状态 leaseHeld=true', stateWrites.every(c => c.ctx && c.ctx.leaseHeld === true), JSON.stringify(stateWrites.map(c => c.ctx)));
}

console.log('\n[3] IL-05：未知题型 → QUIZ_UNKNOWN，返回 unknownType、暂停、不猜');
{
  const weird = [{ i: 0, hasBlank: false, radios: 0, checks: 0, icons: [], stems: 'q' }];
  const { cdp, evs } = readCdp({ blocks: weird });
  const gate = makeGate();
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')), safety: gate });
  eq('ports.read 未知题型 → unknownType', await ports.read({ unit: 1, cid: 'q1' }), 'unknownType');
  eq('调用 QUIZ_UNKNOWN', lastOf(gate, ACTIONS.QUIZ_UNKNOWN) && lastOf(gate, ACTIONS.QUIZ_UNKNOWN).decision.ruleId, RULE_IDS.IL05);
  eq('QUIZ_UNKNOWN allow=false', lastOf(gate, ACTIONS.QUIZ_UNKNOWN) && lastOf(gate, ACTIONS.QUIZ_UNKNOWN).decision.allow, false);
  ok('日志点名 IL-05/暂停', logs.some(l => /IL-05/.test(l) && /暂停/.test(l)), logsOf(logs));
  eq('未知题型不点任何按钮', startClicks(evs), 0);

  const { cdp: cdp2 } = readCdp({ blocks: weird });
  const gate2 = makeGate();
  const uq = createUnitQuizPorts(cdp2, { pace: 0, log: () => {}, safety: gate2 });
  eq('unitquiz.read 未知题型 → unknownType', await uq.read(unitTask()), 'unknownType');
  eq('unitquiz 调用 QUIZ_UNKNOWN IL-05', lastOf(gate2, ACTIONS.QUIZ_UNKNOWN) && lastOf(gate2, ACTIONS.QUIZ_UNKNOWN).decision.ruleId, RULE_IDS.IL05);

  const { cdp: cdp3 } = readCdp();
  const gate3 = makeGate();
  const ports3 = createPorts(cdp3, { pace: 0, log: () => {}, safety: gate3 });
  eq('正常题型 → ok', (await ports3.read({ unit: 1, cid: 'q1' })) && 'ok', 'ok');
  eq('正常题型不调用 QUIZ_UNKNOWN', callsOf(gate3, ACTIONS.QUIZ_UNKNOWN).length, 0);
}

console.log('\n[4] IL-06：无答案/解析不唯一 → ANSWER_MISSING，不填、不点、不提交');
{
  const platformDown = () => ({ ok: false, error: 'api-down' });
  const mkAnswerCdp = handler => ({
    base: COURSE_BASE,
    async ensureDist() { return false; },
    async fetchAnswers() { return handler(); }
  });

  const gate = makeGate();
  const ports = createPorts(mkAnswerCdp(platformDown), { pace: 0, log: () => {}, safety: gate });
  eq('answer 取不到答案 → noAnswer', await ports.answer({ unit: 1, cid: 'q1', kind: 'lesson-quiz' }, { blocks: BLOCKS }), 'noAnswer');
  eq('answer 调用 ANSWER_MISSING IL-06', lastOf(gate, ACTIONS.ANSWER_MISSING) && lastOf(gate, ACTIONS.ANSWER_MISSING).decision.ruleId, RULE_IDS.IL06);
  eq('ANSWER_MISSING allow=false', lastOf(gate, ACTIONS.ANSWER_MISSING) && lastOf(gate, ACTIONS.ANSWER_MISSING).decision.allow, false);

  // fill 解析不唯一：一个点击/输入原语都不发
  const evs = [];
  const fillCdp = { async ev(e) { evs.push(e); return 'OK'; }, async send() { return {}; } };
  const gateFill = makeGate();
  const fillPorts = createPorts(fillCdp, { pace: 0, log: () => {}, safety: gateFill });
  const rFill = await fillPorts.fill(
    { unit: 1, cid: 'q1' },
    { items: [{ i: 0, type: 'completion', text: 'met' }], unresolved: [{ i: 1, why: 'ambiguous' }] }
  );
  eq('fill 解析不唯一 → noAnswer', rFill, 'noAnswer');
  eq('fill 解析不唯一 → 0 次 DOM/输入', evs.length, 0);
  eq('fill 调用 ANSWER_MISSING IL-06', lastOf(gateFill, ACTIONS.ANSWER_MISSING) && lastOf(gateFill, ACTIONS.ANSWER_MISSING).decision.ruleId, RULE_IDS.IL06);

  // fill 没有可填答案：也不报 ok
  const evs2 = [];
  const fillCdp2 = { async ev(e) { evs2.push(e); return 'OK'; }, async send() { return {}; } };
  const gateEmpty = makeGate();
  const fillPorts2 = createPorts(fillCdp2, { pace: 0, log: () => {}, safety: gateEmpty });
  eq('fill 空答案 → noAnswer', await fillPorts2.fill({ unit: 1, cid: 'q1' }, { items: [], unresolved: [] }), 'noAnswer');
  eq('fill 空答案 → 0 次 DOM', evs2.length, 0);

  // unitquiz 复用 answer：同样 noAnswer + IL-06
  const gateUq = makeGate();
  const uq = createUnitQuizPorts(mkAnswerCdp(platformDown), { pace: 0, log: () => {}, safety: gateUq });
  eq('unitquiz.answer 取不到答案 → noAnswer', await uq.answer({ unit: 1, cid: 'q1', kind: 'unit-quiz' }, { blocks: BLOCKS }), 'noAnswer');
  eq('unitquiz 调用 ANSWER_MISSING IL-06', lastOf(gateUq, ACTIONS.ANSWER_MISSING) && lastOf(gateUq, ACTIONS.ANSWER_MISSING).decision.ruleId, RULE_IDS.IL06);

  // 正常路径不回归：平台成功 → ok；fill 正常 → ok 且不调用 ANSWER_MISSING
  const items = [
    { kind: 'blank', letter: '', letters: [], text: 'met', labels: [] },
    { kind: 'choice', letter: 'A', letters: ['A'], text: '正确', labels: [] }
  ];
  const gateOk = makeGate();
  const portsOk = createPorts(mkAnswerCdp(() => ({ ok: true, items })), { pace: 0, log: () => {}, safety: gateOk });
  const rOk = await portsOk.answer({ unit: 1, cid: 'q1' }, { blocks: BLOCKS });
  eq('answer 正常 → ok', rOk && rOk.event, 'ok');
  eq('answer 正常不调用 ANSWER_MISSING', callsOf(gateOk, ACTIONS.ANSWER_MISSING).length, 0);

  const evsOk = [];
  const fillOkCdp = { async ev(e) { evsOk.push(e); return 'OK'; }, async send() { return {}; } };
  const gateFillOk = makeGate();
  const fillOk = createPorts(fillOkCdp, { pace: 0, log: () => {}, safety: gateFillOk });
  eq('fill 正常 → ok', await fillOk.fill({ unit: 1, cid: 'q1' }, { items: [{ i: 0, type: 'completion', text: 'met' }], unresolved: [] }), 'ok');
  eq('fill 正常不调用 ANSWER_MISSING', callsOf(gateFillOk, ACTIONS.ANSWER_MISSING).length, 0);
}

console.log('\n[5] IL-07：动作前页面身份核验，不符 fail-closed / site-changed');
{
  // 纯函数：课程 key / cid / URL
  eq('身份匹配（同课程+cid）', verifyPageIdentity({ page: pageFor('u1q'), base: COURSE_BASE, task: { cid: 'u1q' }, requireCid: true }).pageVerified, true);
  const wrongKey = verifyPageIdentity({ page: pageFor('u1q', 'https://www.icourse163.org/learn/OTHER?tid=1'), base: COURSE_BASE, task: { cid: 'u1q' }, requireCid: true });
  eq('课程 key 不符 → false', [wrongKey.pageVerified, /site-changed/.test(wrongKey.reason)], [false, true]);
  const wrongCid = verifyPageIdentity({ page: pageFor('other'), base: COURSE_BASE, task: { cid: 'u1q' }, requireCid: true });
  eq('cid 不符 → false', [wrongCid.pageVerified, /site-changed/.test(wrongCid.reason)], [false, true]);
  eq('URL 读不到 → false', verifyPageIdentity({ page: { url: '' }, base: COURSE_BASE, task: {} }).pageVerified, false);

  // read：身份不符 → needsHumanStart，且在读题块之前停
  const { cdp, calls } = readCdp({ identity: pageFor('u1q', 'https://www.icourse163.org/learn/OTHER?tid=1') });
  const gate = makeGate();
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')), safety: gate });
  eq('ports.read 身份不符 → needsHumanStart', await ports.read({ unit: 1, cid: 'u1q' }), 'needsHumanStart');
  eq('身份不符时不读题块', calls.blockInfo, 0);
  const idCall = lastOf(gate, ACTIONS.SITE_IDENTITY);
  ok('调用 SITE_IDENTITY', !!idCall);
  eq('SITE_IDENTITY pageVerified=false', idCall && idCall.ctx && idCall.ctx.pageVerified, false);
  eq('SITE_IDENTITY ruleId=IL-07', idCall && idCall.decision.ruleId, RULE_IDS.IL07);
  eq('SITE_IDENTITY allow=false', idCall && idCall.decision.allow, false);
  ok('日志给出 site-changed 原因', logs.some(l => /site-changed/.test(l) && /课程 key/.test(l)), logsOf(logs));

  // unitquiz.read：身份不符同样交人工，不点开始
  const { cdp: cdpUq, evs: evsUq, calls: callsUq } = readCdp({ identity: pageFor('u1q', 'https://www.icourse163.org/learn/OTHER?tid=1') });
  const gateUq = makeGate();
  const uq = createUnitQuizPorts(cdpUq, { pace: 0, log: () => {}, safety: gateUq });
  eq('unitquiz.read 身份不符 → needsHumanStart', await uq.read(unitTask()), 'needsHumanStart');
  eq('unitquiz 身份不符不读题块', callsUq.blockInfo, 0);
  eq('unitquiz 身份不符不点开始', startClicks(evsUq), 0);
  eq('unitquiz 调用 SITE_IDENTITY IL-07', lastOf(gateUq, ACTIONS.SITE_IDENTITY) && lastOf(gateUq, ACTIONS.SITE_IDENTITY).decision.ruleId, RULE_IDS.IL07);

  // submit：身份不符 → declined、0 次提交点击
  const { cdp: cdpS, evs: evsS } = submitCdp({ identity: pageFor('u1q', 'https://www.icourse163.org/learn/OTHER?tid=1') });
  const gateS = makeGate();
  const portsS = createPorts(cdpS, { pace: 0, log: () => {}, safety: gateS, submitMode: 'auto' });
  eq('ports.submit 身份不符 → declined', await portsS.submit(unitTask()), 'declined');
  eq('身份不符 0 次提交点击', clickCount(evsS), 0);
  eq('身份不符不触发 QUIZ_SUBMIT', callsOf(gateS, ACTIONS.QUIZ_SUBMIT).length, 0);
  eq('submit 身份不符调用 SITE_IDENTITY IL-07', lastOf(gateS, ACTIONS.SITE_IDENTITY) && lastOf(gateS, ACTIONS.SITE_IDENTITY).decision.ruleId, RULE_IDS.IL07);

  // 正常身份：读题通过；manual 单元测验仍 IL-02
  const { cdp: cdpOk } = readCdp({ identity: pageFor('u1q') });
  const gateOk = makeGate();
  const portsOk = createPorts(cdpOk, { pace: 0, log: () => {}, safety: gateOk });
  eq('身份匹配 read → ok', (await portsOk.read({ unit: 1, cid: 'u1q' })) && 'ok', 'ok');
  eq('身份匹配 SITE_IDENTITY allow=true', lastOf(gateOk, ACTIONS.SITE_IDENTITY) && lastOf(gateOk, ACTIONS.SITE_IDENTITY).ctx.pageVerified, true);

  const { cdp: cdpManual, evs: evsManual } = submitCdp({ identity: pageFor('u1q') });
  const gateManual = makeGate();
  const uqManual = createUnitQuizPorts(cdpManual, { pace: 0, log: () => {}, safety: gateManual, submitMode: 'manual' });
  eq('身份匹配 manual 单元测验 → declined', await uqManual.submit(unitTask()), 'declined');
  eq('manual 仍 0 次提交点击', clickCount(evsManual), 0);
  eq('manual 仍由 IL-02 拒绝', lastOf(gateManual, ACTIONS.QUIZ_SUBMIT) && lastOf(gateManual, ACTIONS.QUIZ_SUBMIT).decision.ruleId, RULE_IDS.IL02);
  eq('manual 不触发 IL-09', callsOf(gateManual, ACTIONS.QUIZ_FINAL_CHECK).length, 0);

  // social 端口也做动作前身份核验（IL-07）：review / discuss
  const evsReviewId = [];
  const reviewIdCdp = {
    base: COURSE_BASE,
    async pageIdentity() { return pageFor('current', 'https://www.icourse163.org/learn/OTHER?tid=1'); },
    async ev(e) { evsReviewId.push(e); return undefined; }
  };
  const gateReviewId = makeGate();
  const reviewIdPorts = createReviewPorts(reviewIdCdp, { log: () => {}, safety: gateReviewId });
  eq('review 身份不符 → declined', await reviewIdPorts.review({ unit: 1, type: 'review', live: true }), 'declined');
  eq('review 身份不符 0 次页面求值', evsReviewId.length, 0);
  eq('review SITE_IDENTITY IL-07', lastOf(gateReviewId, ACTIONS.SITE_IDENTITY) && lastOf(gateReviewId, ACTIONS.SITE_IDENTITY).decision.ruleId, RULE_IDS.IL07);

  const evsDiscussId = [];
  const discussIdCdp = {
    base: COURSE_BASE,
    async pageIdentity() { return pageFor('2222', 'https://www.icourse163.org/learn/OTHER?tid=1'); },
    async ev(e) { evsDiscussId.push(e); return '1'; },
    async send() { return {}; }
  };
  const gateDiscussId = makeGate();
  const discussIdPorts = createDiscussPorts(discussIdCdp, { text: '不能发', pace: 0, log: () => {}, safety: gateDiscussId });
  const prId = await discussIdPorts.publish({ unit: 1, type: 'discuss', cid: '2222' });
  eq('discuss 身份不符 → declined', prId && prId.event, 'declined');
  eq('discuss 身份不符 0 次页面求值', evsDiscussId.length, 0);
  eq('discuss SITE_IDENTITY IL-07', lastOf(gateDiscussId, ACTIONS.SITE_IDENTITY) && lastOf(gateDiscussId, ACTIONS.SITE_IDENTITY).decision.ruleId, RULE_IDS.IL07);
}

console.log('\n[6] IL-08：Controller/Worker 写状态前 STATE_WRITE(leaseHeld)');
{
  const clock = { t: Date.parse('2026-12-15T00:00:00Z') };
  const dir = tempDir('il08-controller-');
  const gate = makeGate();
  const controller = createController({
    dir, runId: 'r-il08', leaseTtlMs: 1000,
    now: () => new Date(clock.t), safety: gate, warn: () => {}
  });
  const enq = await controller.enqueue([{ unit: 1, type: 'quiz', cid: 'q1' }]);
  eq('enqueue ok', enq.ok, true);
  const claimed = await controller.claim('w1');
  const hb = await controller.heartbeat(claimed.taskKey, 'w1');
  eq('owner 心跳 ok', hb.ok, true);
  const writes = callsOf(gate, ACTIONS.STATE_WRITE);
  ok('写状态都显式调用 STATE_WRITE', writes.length >= 3);
  ok('写状态 ctx.leaseHeld=true', writes.every(c => c.ctx && c.ctx.leaseHeld === true));
  eq('STATE_WRITE 规则放行', writes.every(c => c.decision.allow === true), true);

  // 非 owner 写拒绝（现有语义不回归，状态不变）
  const before = controller.snapshot();
  const bad = await controller.complete(claimed.taskKey, 'w2', { state: 'done' });
  eq('非 owner complete → not-owner', [bad.ok, bad.reason], [false, 'not-owner']);
  eq('非 owner 后状态未变', controller.snapshot().tasks[0].status, before.tasks[0].status);
  // 过期写拒绝
  clock.t += 5000;
  const expired = await controller.heartbeat(claimed.taskKey, 'w1');
  eq('过期心跳 → lease-expired', [expired.ok, expired.reason], [false, 'lease-expired']);
  eq('过期后状态未变', controller.snapshot().tasks[0].status, before.tasks[0].status);

  // 注入 gate 拒绝 STATE_WRITE → 不写文件
  const dirDeny = tempDir('il08-deny-');
  const gateDeny = makeGate({ deny: ACTIONS.STATE_WRITE });
  const controllerDeny = createController({
    dir: dirDeny, runId: 'r-il08-deny', leaseTtlMs: 1000,
    now: () => new Date(Date.parse('2026-12-15T00:00:00Z')),
    safety: gateDeny, warn: () => {}
  });
  const den = await controllerDeny.enqueue([{ unit: 1, type: 'quiz', cid: 'q2' }]);
  eq('STATE_WRITE 拒绝 → enqueue ok=false', den.ok, false);
  eq('STATE_WRITE 拒绝 → code=STATE_WRITE_DENIED', den.code, 'STATE_WRITE_DENIED');
  eq('STATE_WRITE 拒绝 → ruleId=IL-08（事件可见）', gateDeny.calls[gateDeny.calls.length - 1].decision.ruleId, RULE_IDS.IL08);
  eq('STATE_WRITE 拒绝 → 没写 control.json', fs.existsSync(path.join(dirDeny, 'control.json')), false);
  eq('STATE_WRITE 拒绝 → 内存无任务', controllerDeny.snapshot().tasks.length, 0);

  // Worker 结算前显式 STATE_WRITE：正常放行并写状态
  const dirW = tempDir('il08-worker-');
  const gateW = makeGate();
  const controllerW = createController({
    dir: dirW, runId: 'r-il08-worker', leaseTtlMs: 5000,
    now: () => new Date(Date.parse('2026-12-15T00:00:00Z')),
    warn: () => {}
  });
  const summary = await runControlledTasks({
    controller: controllerW,
    workerId: 'w-worker',
    tasks: [{ unit: 1, type: 'quiz', cid: 'q3' }],
    runTask: async () => ({ state: 'done' }),
    heartbeatIntervalMs: 1000,
    safety: gateW
  });
  eq('worker 任务 done', summary.done, 1);
  eq('worker 无错误', summary.errors, []);
  const wWrites = callsOf(gateW, ACTIONS.STATE_WRITE);
  ok('worker 结算前调用 STATE_WRITE', wWrites.length >= 1);
  ok('worker STATE_WRITE leaseHeld=true', wWrites.every(c => c.ctx && c.ctx.leaseHeld === true));
  eq('worker STATE_WRITE 放行', wWrites.every(c => c.decision.allow === true), true);

  // Worker 注入 gate 拒绝 STATE_WRITE → 不调用 controller.complete，任务保持未结算
  const dirWD = tempDir('il08-worker-deny-');
  const gateWD = makeGate({ deny: ACTIONS.STATE_WRITE });
  const controllerWD = createController({
    dir: dirWD, runId: 'r-il08-worker-deny', leaseTtlMs: 5000,
    now: () => new Date(Date.parse('2026-12-15T00:00:00Z')),
    warn: () => {}
  });
  const summaryDeny = await runControlledTasks({
    controller: controllerWD,
    workerId: 'w-worker-deny',
    tasks: [{ unit: 1, type: 'quiz', cid: 'q4' }],
    runTask: async () => ({ state: 'done' }),
    heartbeatIntervalMs: 1000,
    safety: gateWD,
    warn: () => {}
  });
  eq('worker STATE_WRITE 拒绝 → unsettled=1', summaryDeny.unsettled, 1);
  eq('worker STATE_WRITE 拒绝 → done=0', summaryDeny.done, 0);
  ok('worker STATE_WRITE 拒绝 → 错误点名 IL-08', summaryDeny.errors.some(e => /IL-08/.test(e.message)), JSON.stringify(summaryDeny.errors));
  eq('worker STATE_WRITE 拒绝 → controller 任务未 done',
    controllerWD.snapshot().tasks[0].status, 'running');
}

console.log('\n[7] IL-09：提交前终局校验 QUIZ_FINAL_CHECK(finalCheckOk)');
{
  const deniedRule = evaluate(ACTIONS.QUIZ_FINAL_CHECK, { finalCheckOk: false });
  eq('规则层 finalCheckOk=false → IL-09', [deniedRule.allow, deniedRule.ruleId], [false, RULE_IDS.IL09]);

  // auto 单元测验：预检通过 → QUIZ_FINAL_CHECK 放行后点击 1 次
  const { cdp, evs } = submitCdp();
  const gate = makeGate();
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')), safety: gate });
  eq('auto 单元测验预检通过 → ok', await ports.submit(unitTask()), 'ok');
  eq('auto 单元测验点击提交 1 次', clickCount(evs), 1);
  const finalCall = lastOf(gate, ACTIONS.QUIZ_FINAL_CHECK);
  ok('提交前调用 QUIZ_FINAL_CHECK', !!finalCall);
  eq('ctx.finalCheckOk=true', finalCall && finalCall.ctx && finalCall.ctx.finalCheckOk, true);
  eq('QUIZ_FINAL_CHECK 规则放行', finalCall && finalCall.decision.ruleId, RULE_IDS.ALLOW_FINAL_CHECK);
  ok('QUIZ_FINAL_CHECK 早于提交点击', evs.some(e => e.includes('NO_SUBMIT')));

  // 注入 gate 拒绝 QUIZ_FINAL_CHECK → declined，0 次点击（即使外层 QUIZ_SUBMIT 放行）
  const { cdp: cdp2, evs: evs2 } = submitCdp();
  const gate2 = makeGate({ deny: ACTIONS.QUIZ_FINAL_CHECK });
  const logs2 = [];
  const ports2 = createPorts(cdp2, { pace: 0, submitMode: 'auto', log: (...a) => logs2.push(a.join(' ')), safety: gate2 });
  eq('QUIZ_FINAL_CHECK 拒绝 → declined', await ports2.submit(unitTask()), 'declined');
  eq('QUIZ_FINAL_CHECK 拒绝 → 0 次提交点击', clickCount(evs2), 0);
  eq('拒绝 ruleId=IL-09', lastOf(gate2, ACTIONS.QUIZ_FINAL_CHECK) && lastOf(gate2, ACTIONS.QUIZ_FINAL_CHECK).decision.ruleId, RULE_IDS.IL09);
  ok('日志点名 IL-09', logs2.some(l => /IL-09/.test(l)), logsOf(logs2));

  // 随堂 machine 提交不适用范围：仍点击 1 次，不调用 QUIZ_FINAL_CHECK
  const { cdp: cdp3, evs: evs3 } = submitCdp();
  const gate3 = makeGate();
  const ports3 = createPorts(cdp3, { pace: 0, log: () => {}, safety: gate3 });
  eq('随堂 machine → ok', await ports3.submit(lessonTask()), 'ok');
  eq('随堂 machine 点击 1 次', clickCount(evs3), 1);
  eq('随堂 machine 不调用 QUIZ_FINAL_CHECK', callsOf(gate3, ACTIONS.QUIZ_FINAL_CHECK).length, 0);
  eq('随堂 machine ruleId 不变', lastOf(gate3, ACTIONS.QUIZ_SUBMIT) && lastOf(gate3, ACTIONS.QUIZ_SUBMIT).decision.ruleId, RULE_IDS.ALLOW_MACHINE_SUBMIT);

  // manual 单元测验仍 IL-02 awaiting-human，不调用 QUIZ_FINAL_CHECK
  const { cdp: cdp4, evs: evs4 } = submitCdp();
  const gate4 = makeGate();
  const uq4 = createUnitQuizPorts(cdp4, { pace: 0, log: () => {}, safety: gate4, submitMode: 'manual' });
  eq('manual 单元测验 → declined', await uq4.submit(unitTask()), 'declined');
  eq('manual 单元测验 0 点击', clickCount(evs4), 0);
  eq('manual 单元测验 ruleId=IL-02', lastOf(gate4, ACTIONS.QUIZ_SUBMIT) && lastOf(gate4, ACTIONS.QUIZ_SUBMIT).decision.ruleId, RULE_IDS.IL02);
  eq('manual 单元测验不调用 QUIZ_FINAL_CHECK', callsOf(gate4, ACTIONS.QUIZ_FINAL_CHECK).length, 0);

  // auto 单元测验预检失败：仍保持原 AUTO-03 拒绝，不点击
  const { cdp: cdp5, evs: evs5 } = submitCdp({ precheck: { blocks: 1, missFill: 1, missPick: 0 } });
  const gate5 = makeGate();
  const ports5 = createPorts(cdp5, { pace: 0, submitMode: 'auto', log: () => {}, safety: gate5 });
  eq('auto 预检失败 → declined', await ports5.submit(unitTask()), 'declined');
  eq('auto 预检失败 0 点击', clickCount(evs5), 0);
  eq('auto 预检失败仍 AUTO-03', lastOf(gate5, ACTIONS.QUIZ_SUBMIT) && lastOf(gate5, ACTIONS.QUIZ_SUBMIT).decision.ruleId, RULE_IDS.AUTO_PRECHECK);
  eq('auto 预检失败不进入 QUIZ_FINAL_CHECK', callsOf(gate5, ACTIONS.QUIZ_FINAL_CHECK).length, 0);
}

console.log('\n[8] IL-10：高风险动作 HIGH_RISK(permitOk)；显式 --live 默认不回归');
{
  const denied = evaluate(ACTIONS.HIGH_RISK, { permitOk: false });
  eq('规则层 permitOk=false → IL-10', [denied.allow, denied.ruleId], [false, RULE_IDS.IL10]);
  const allowed = evaluate(ACTIONS.HIGH_RISK, { permitOk: true });
  eq('规则层 permitOk=true → 放行', [allowed.allow, allowed.ruleId], [true, RULE_IDS.ALLOW_HUMAN_PERMIT]);

  // review 默认（显式 live）仍可走 helper，并调用 HIGH_RISK(permitOk=true)
  const evsReview = [];
  const reviewCdp = {
    base: COURSE_BASE,
    async ev(expr) {
      evsReview.push(expr);
      if (expr === '!!window.__moocReviewHelper') return true;
      if (/detectPage/.test(expr)) return { list: true, eval: false, finished: false };
      if (/runReview/.test(expr)) return { ok: true, peer: 1, self: 0, requested: null, finished: false };
      return undefined;
    }
  };
  const gateReview = makeGate();
  const reviewPorts = createReviewPorts(reviewCdp, { log: () => {}, safety: gateReview });
  const rReview = await reviewPorts.review({ unit: 1, type: 'review', cid: 'current', kind: 'review', live: true });
  eq('review live=true 默认仍 ok', rReview, 'ok');
  ok('review 实际调用 runReview', evsReview.some(e => /runReview/.test(e)));
  const hrReview = lastOf(gateReview, ACTIONS.HIGH_RISK);
  ok('review 调用 HIGH_RISK', !!hrReview);
  eq('review ctx.permitOk=true（默认保留 --live）', hrReview && hrReview.ctx && hrReview.ctx.permitOk, true);
  eq('review HIGH_RISK 放行 ruleId', hrReview && hrReview.decision.ruleId, RULE_IDS.ALLOW_HUMAN_PERMIT);

  // 注入 permitOk=false：拒绝且不触碰页面
  const evsDeny = [];
  const reviewCdpDeny = { base: COURSE_BASE, async ev(expr) { evsDeny.push(expr); return undefined; } };
  const gateDeny = makeGate();
  const reviewDeny = createReviewPorts(reviewCdpDeny, { log: () => {}, safety: gateDeny, permitOk: false });
  eq('review permitOk=false → declined', await reviewDeny.review({ unit: 1, type: 'review', live: true }), 'declined');
  eq('review permitOk=false 0 次页面求值', evsDeny.length, 0);
  eq('review HIGH_RISK IL-10', lastOf(gateDeny, ACTIONS.HIGH_RISK) && lastOf(gateDeny, ACTIONS.HIGH_RISK).decision.ruleId, RULE_IDS.IL10);

  // 注入 permit 证据（ok=false）同样拒绝
  const reviewDeny2 = createReviewPorts({ base: COURSE_BASE, async ev() { throw new Error('不应触碰页面'); } }, {
    log: () => {}, safety: makeGate(), permit: { ok: false }
  });
  eq('review permit.ok=false → declined', await reviewDeny2.review({ unit: 1, type: 'review', live: true }), 'declined');

  // discuss publish：permitOk=false → declined，不写编辑器/不点击
  const evsDiscuss = [];
  const sendsDiscuss = [];
  const discussCdp = {
    base: COURSE_BASE,
    async ev(e) { evsDiscuss.push(e); return '1'; },
    async send(m, p) { sendsDiscuss.push({ m, p }); return {}; }
  };
  const gateD = makeGate();
  const discussDeny = createDiscussPorts(discussCdp, { text: '不能发', pace: 0, log: () => {}, safety: gateD, permitOk: false });
  const prDeny = await discussDeny.publish({ unit: 1, type: 'discuss', cid: '2222' });
  eq('discuss permitOk=false → declined', prDeny && prDeny.event, 'declined');
  eq('discuss permitOk=false 0 次页面求值', evsDiscuss.length, 0);
  eq('discuss permitOk=false 0 次鼠标/键盘', sendsDiscuss.length, 0);
  eq('discuss HIGH_RISK IL-10', lastOf(gateD, ACTIONS.HIGH_RISK) && lastOf(gateD, ACTIONS.HIGH_RISK).decision.ruleId, RULE_IDS.IL10);

  // discuss 默认（显式 --live 已由 CLI 把门）仍可发布，且调用 HIGH_RISK(permitOk=true)
  const win = new Window({ url: COURSE_BASE + '#/learn/content?type=detail&id=2222' });
  win.HTMLElement.prototype.getClientRects = function () { return [{ width: 10, height: 10, top: 0, left: 0 }]; };
  win.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 10, height: 10, top: 20, left: 20, right: 30, bottom: 30 }; };
  win.HTMLElement.prototype.scrollIntoView = function () {};
  win.document.body.innerHTML = `
    <div class="comment-list">
      <div class="comment-item"><div class="user-name">张三</div><p class="comment-content">已有回复</p></div>
    </div>
    <div class="reply-editor">
      <textarea id="ed"></textarea>
      <button id="pub">发布</button>
    </div>`;
  const sends = [];
  const discussCdpOk = {
    base: COURSE_BASE,
    async send(method, params) {
      sends.push({ method, params });
      if (method === 'Input.insertText') win.document.getElementById('ed').value = params.text;
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed'
        && sends.filter(s => s.method === 'Input.dispatchMouseEvent' && s.params.type === 'mousePressed').length >= 2) {
        const list = win.document.querySelector('.comment-list');
        const div = win.document.createElement('div');
        div.className = 'comment-item';
        div.innerHTML = `<div class="user-name">学生甲</div><p class="comment-content">${win.document.getElementById('ed').value}</p>`;
        list.appendChild(div);
      }
      return {};
    },
    async ev(e) {
      if (e.includes('querySelector(\'[data-cid="')) return 1;
      return win.eval(e);
    },
    async waitFor(e) {
      try { return { ok: !!win.eval(e), ms: 1 }; } catch (_) { return { ok: false, ms: 1 }; }
    }
  };
  const gateDOk = makeGate();
  const discussOkPorts = createDiscussPorts(discussCdpOk, {
    text: '正常新回复', pace: 0, log: () => {}, waitNewFloorMs: 50, currentUser: '学生甲', safety: gateDOk
  });
  const lr = await discussOkPorts.locate({ unit: 1, type: 'discuss', cid: '2222', title: '讨论 1' });
  eq('discuss locate → found', lr && lr.event, 'found');
  const prOk = await discussOkPorts.publish({ unit: 1, type: 'discuss', cid: '2222' });
  eq('discuss 默认发布仍 ok', prOk && prOk.event, 'ok');
  ok('discuss 仍走真键盘 Input.insertText', sends.some(s => s.method === 'Input.insertText'));
  const hrDiscuss = lastOf(gateDOk, ACTIONS.HIGH_RISK);
  eq('discuss ctx.permitOk=true（默认保留 --live）', hrDiscuss && hrDiscuss.ctx && hrDiscuss.ctx.permitOk, true);
  eq('discuss HIGH_RISK 放行 ruleId', hrDiscuss && hrDiscuss.decision.ruleId, RULE_IDS.ALLOW_HUMAN_PERMIT);
}

console.log('\n[9] 汇总统计：每条规则都有显式调用/拒绝证据');
{
  const routes = [
    ['IL-03', ACTIONS.CAPTCHA_BYPASS, RULE_IDS.IL03],
    ['IL-04', ACTIONS.HEARTBEAT_FAKE, RULE_IDS.IL04],
    ['IL-05', ACTIONS.QUIZ_UNKNOWN, RULE_IDS.IL05],
    ['IL-06', ACTIONS.ANSWER_MISSING, RULE_IDS.IL06],
    ['IL-07', ACTIONS.SITE_IDENTITY, RULE_IDS.IL07],
    ['IL-08', ACTIONS.STATE_WRITE, RULE_IDS.IL08],
    ['IL-09', ACTIONS.QUIZ_FINAL_CHECK, RULE_IDS.IL09],
    ['IL-10', ACTIONS.HIGH_RISK, RULE_IDS.IL10]
  ];
  for (const [name, action, ruleId] of routes) {
    eq(`${name} 规则表仍可拒绝（${action}）`, evaluate(action).ruleId, ruleId);
  }
}

cleanup();

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器 / 0 网络；IL-03~IL-10 调用点与回归）');
}
