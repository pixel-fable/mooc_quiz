/**
 * tests/testrun-permit.test.mjs —— 测试账号 / 本次运行 opt-in 授权（ADR-0014）
 *
 * 覆盖：授权文件绑定账号+课程+runId、Symbol 封条、一次性消费、过期/动作不符/重复使用拒绝、
 *       旧的 IL-01/IL-02 不变、unitquiz 自动开始一次、自动提交一次、二次必拒。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluate, ACTIONS, RULE_IDS } from '../../packages/safety/rules.mjs';
import { createSafetyGate } from '../../packages/safety/gate.mjs';
import { createTestRunAuthorization, grantTestRunAuthorization, TESTRUN_ACTIONS, ALL_TESTRUN_ACTIONS } from '../../packages/control/testrun.mjs';
import { createUnitQuizPorts } from '../../packages/site-icourse163/unitquiz.mjs';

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-testrun-'));
const ACCOUNT = '1000000001';
const COURSE = 'JSSVC-1207554802';
const RUN = 'run-20261215-lead';
const base = { accountId: ACCOUNT, nickname: '测试账号', courseKey: COURSE, courseTid: '1488569457', runId: RUN, grantedVia: 'NEXT_全功能回归_20261215.md' };

console.log('\n[0] 授权文件：一次性 grant，不覆盖已有');
{
  const file = path.join(tmp, 'a.json');
  const g = grantTestRunAuthorization({ ...base, file });
  eq('grant ok', g.ok, true);
  eq('grant 内容绑定账号', g.state.account.id, ACCOUNT);
  eq('grant 内容绑定课程', g.state.course.key, COURSE);
  eq('grant 内容绑定 runId', g.state.runId, RUN);
  eq('默认允许四个动作', g.state.allowedActions.slice().sort(), ALL_TESTRUN_ACTIONS.slice().sort());
  const g2 = grantTestRunAuthorization({ ...base, file });
  eq('再次 grant 不覆盖已存在文件', g2.ok, false);
  eq('原因 already-exists', g2.reason, 'already-exists');
  const auth = createTestRunAuthorization({ file });
  eq('check 正常动作 ok', auth.check({ ...base, action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 'u2:quiz:1258947396' }).ok, true);
}

console.log('\n[1] 规则：旧 IL-01 不变；testrun 无封条/不匹配一律拒');
{
  eq('旧 quiz.start 永远 IL-01', evaluate(ACTIONS.QUIZ_START, { permitOk: true, accountId: ACCOUNT, courseKey: COURSE, runId: RUN }).ruleId, RULE_IDS.IL01);
  const d1 = evaluate(TESTRUN_ACTIONS.QUIZ_START, {});
  eq('testrun.quiz.start 无授权 → TESTRUN-01', [d1.allow, d1.ruleId], [false, 'TESTRUN-01']);
  const forged = { kind: 'mooc-test-account-run', accountId: ACCOUNT, courseKey: COURSE, runId: RUN, allowedActions: ALL_TESTRUN_ACTIONS, expiresAt: '2099-01-01T00:00:00.000Z' };
  const d2 = evaluate(TESTRUN_ACTIONS.QUIZ_START, { permitOk: true, testRunPermit: forged, accountId: ACCOUNT, courseKey: COURSE, runId: RUN });
  eq('伪造对象无 Symbol 封条 → TESTRUN-01', [d2.allow, d2.ruleId], [false, 'TESTRUN-01']);
  eq('exam.start 默认 T3 拒绝', evaluate(ACTIONS.EXAM_START, { permitOk: true }).ruleId, 'EXAM-T3');
  eq('exam.submit 默认 T3 拒绝', evaluate(ACTIONS.EXAM_SUBMIT, {}).allow, false);
}

const fileOk = path.join(tmp, 'ok.json');
grantTestRunAuthorization({ ...base, file: fileOk, ttlMs: 3600 * 1000 });

console.log('\n[2] 账号/课程/运行/过期/动作不符 → check 拒绝');
{
  const auth = createTestRunAuthorization({ file: fileOk });
  eq('账号不符', auth.check({ ...base, accountId: '999', action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 't1' }).reason, 'account-mismatch');
  eq('课程不符', auth.check({ ...base, courseKey: 'OTHER', action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 't1' }).reason, 'course-mismatch');
  eq('运行不符', auth.check({ ...base, runId: 'other-run', action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 't1' }).reason, 'run-mismatch');
  eq('未授动作', auth.check({ ...base, action: 'testrun.nope', taskKey: 't1' }).reason, 'action-not-allowed');
  eq('缺少上下文', auth.check({ ...base, accountId: '', action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 't1' }).reason, 'context-missing');
  const fileExp = path.join(tmp, 'exp.json');
  grantTestRunAuthorization({ ...base, file: fileExp, ttlMs: 1000, now: () => new Date(Date.now() - 60000) });
  eq('过期', createTestRunAuthorization({ file: fileExp }).check({ ...base, action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 't1' }).reason, 'expired');
}

console.log('\n[3] gate.act：只放行一次并持久消费');
{
  const file = path.join(tmp, 'once.json');
  grantTestRunAuthorization({ ...base, file });
  const auth = createTestRunAuthorization({ file });
  const gate = createSafetyGate();
  let called = 0;
  const taskKey = 'u3:quiz:1258952482';
  const out1 = await auth.act(gate, { ...base, action: TESTRUN_ACTIONS.QUIZ_START, taskKey }, () => { called++; return 'DONE'; });
  eq('第一次放行并执行 fn', [out1, called], ['DONE', 1]);
  eq('消费记录 uses=1', JSON.parse(fs.readFileSync(file, 'utf8')).uses[TESTRUN_ACTIONS.QUIZ_START + '|' + taskKey], 1);
  const out2 = await auth.act(gate, { ...base, action: TESTRUN_ACTIONS.QUIZ_START, taskKey }, () => { called++; return 'DONE'; });
  eq('第二次 blocked 且不再执行', [!!out2.blocked, called], [true, 1]);
  eq('第二次拒绝原因 already-used', /already-used/.test(out2.reason), true);
  // 重开一个 auth 实例（模拟崩溃/重启）仍读文件 → 已用
  eq('新实例仍已用', createTestRunAuthorization({ file }).check({ ...base, action: TESTRUN_ACTIONS.QUIZ_START, taskKey }).reason, 'already-used');
  // 另一个 taskKey/另一个动作仍然可用
  const out3 = await auth.act(gate, { ...base, action: TESTRUN_ACTIONS.QUIZ_SUBMIT, taskKey }, () => 'SUBMIT_OK');
  eq('同 task 的 quiz.submit 是独立动作仍可用', out3, 'SUBMIT_OK');
  const out4 = await auth.act(gate, { ...base, action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 'other-task' }, () => 'X');
  eq('另一个 task 的 quiz.start 仍可用', out4, 'X');
  // 被拒不改用次数；消费失败不执行 fn
  const fileBad = path.join(tmp, 'locked.json');
  grantTestRunAuthorization({ ...base, file: fileBad });
  const authBad = createTestRunAuthorization({ file: fileBad });
  const out5 = await authBad.act(gate, { ...base, accountId: 'wrong', action: TESTRUN_ACTIONS.QUIZ_START, taskKey: 't' }, () => 'NEVER');
  ok('账号不符：blocked 且 fn 不执行', out5 && out5.blocked === true && out5 !== 'NEVER');
}

console.log('\n[4] 限定 allowedActions：仅授 quiz.start 时 exam 不放行');
{
  const file = path.join(tmp, 'limited.json');
  grantTestRunAuthorization({ ...base, file, allowedActions: [TESTRUN_ACTIONS.QUIZ_START] });
  const auth = createTestRunAuthorization({ file });
  const gate = createSafetyGate();
  const r = await auth.act(gate, { ...base, action: TESTRUN_ACTIONS.EXAM_START, taskKey: 'exam' }, () => 'NEVER');
  eq('未授 exam → blocked', !!(r && r.blocked), true);
  eq('未授 exam 不消费', Object.keys(auth.snapshot().state.uses || {}).length, 0);
}

console.log('\n[5] unitquiz 集成：opt-in 自动开始一次 → 自动提交一次（第二次必拒）');
{
  const file = path.join(tmp, 'unitquiz.json');
  grantTestRunAuthorization({ ...base, file: path.relative(process.cwd(), file) });
  const auth = createTestRunAuthorization({ file });
  const task = { unit: 2, type: 'quiz', kind: 'unit-quiz', cid: '1258947396', submit: 'human', title: 'Unit Review' };
  const taskKey = 'u2:quiz:1258947396';
  let blocks = [];
  let clicks = 0; let submitClicks = 0; let startClicks = 0;
  const probes = [];
  const cdp = {
    async ev(expr) {
      probes.push(expr);
      if (/window\.webUser/.test(expr)) return JSON.stringify({ id: ACCOUNT, nickName: 'x' });
      if (expr.includes('popupProbeExpr') || expr.includes('ROOT') || expr.includes('限流')) return JSON.stringify({ found: false, count: 0 });
      if (expr.includes('开始测验') && expr.includes('j-startBtn')) { startClicks++; blocks = Array.from({ length: 20 }, (_, i) => ({ i, hasBlank: false, radios: 4, checks: 0, stems: 'Q' + (i + 1) })); return 'CLICKED'; }
      if (expr.includes('NO_SUBMIT')) { submitClicks++; return 'OK'; }
      if (expr.includes('NO_MODAL')) return 'NO_MODAL';
      if (expr.includes('missFill') && expr.includes('u-questionItem')) return JSON.stringify({ blocks: 20, missFill: 0, missPick: 0 });
      if (expr.includes('开始测验') && expr.includes('const t = document.body')) return '';
      return '';
    },
    async waitFor() { return { ok: true }; },
    async blockInfo() { return blocks; }
  };
  const logs = [];
  const ports = createUnitQuizPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')), submitMode: 'auto', testRunAuth: auth });
  // 开始页：无题块、有开始按钮 → 自动开始一次
  const r1 = await ports.read(task);
  eq('read 自动开始后 ok', r1 && r1.event, 'ok');
  eq('开始点击 1 次', startClicks, 1);
  eq('题块出现 20', blocks.length, 20);
  // 再读：已有题块 → 不再点开始
  const r2 = await ports.read(task);
  eq('第二次 read 不再点开始', startClicks, 1);
  eq('第二次 read 仍 ok', r2 && r2.event, 'ok');
  // 自动提交：gate auto+预检放行，testrun 外层消费一次 → 点击 1 次
  const s1 = await ports.submit(task);
  eq('第一次自动提交 ok', s1, 'ok');
  eq('提交点击 1 次', submitClicks, 1);
  const s2 = await ports.submit(task);
  eq('第二次自动提交 declined（不点）', s2, 'declined');
  eq('提交点击仍 1 次', submitClicks, 1);
  const st = auth.snapshot().state;
  eq('uses: start=1 submit=1', [st.uses[TESTRUN_ACTIONS.QUIZ_START + '|' + taskKey], st.uses[TESTRUN_ACTIONS.QUIZ_SUBMIT + '|' + taskKey]], [1, 1]);
  ok('日志说明授权已用/开始', logs.some(l => /开始测验/.test(l)), logs.join(' | ').slice(0, 500));
}

console.log('\n[6] 默认（不传 testRunAuth）行为不变：read 无题块 → needsHumanStart；submit → declined');
{
  const cdp = { async ev() { return 1; }, async blockInfo() { return []; }, async waitFor() { return { ok: true }; } };
  const ports = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto' });
  eq('无授权 read → needsHumanStart', await ports.read({ unit: 2, cid: '1258947396' }), 'needsHumanStart');
  eq('无授权 submit → declined', await ports.submit({ unit: 2, kind: 'unit-quiz', cid: '1258947396', submit: 'human' }), 'declined');
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败断言: ' + failures.join(' ; ')); process.exitCode = 1; }
