/**
 * tests/control-extras.test.mjs —— Alarm / Permit / Host / actual / IL-03~IL-10（离线）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAlarmStore } from '../../packages/control/alarms.mjs';
import { createPermitStore } from '../../packages/control/permits.mjs';
import { ACTIONS, RULE_IDS, evaluate } from '../../packages/safety/rules.mjs';
import { createSafetyGate } from '../../packages/safety/gate.mjs';
import { createCdpHost, createFileHost, validateHost } from '../../packages/hosts/index.mjs';
import { reconcile, actualDoneSet } from '../../packages/core/reconcile.mjs';
import { createHmiServer } from '../../apps/hmi/index.mjs';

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
const tempDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} };

console.log('\n[1] Alarm 存储');
{
  const dir = tempDir('alarm-');
  const events = [];
  const store = createAlarmStore({ file: path.join(dir, 'alarms.json'), onEvent: e => events.push(e) });
  const r = store.raise({ severity: 'critical', code: 'SAFETY-BLOCKED', message: '安全联锁拒绝', taskKey: 'u1:quiz:1' });
  eq('raise 成功', r.ok, true);
  const id = r.alarm.id;
  eq('critical 需要确认', r.alarm.requiresAck, true);
  eq('未确认时 active=1', store.list({ activeOnly: true }).length, 1);
  const badReset = store.reset(id);
  eq('critical 未确认不能复位', badReset.ok, false);
  eq('拒绝原因', badReset.reason, 'unacked-critical');
  eq('ack 成功', store.ack(id).ok, true);
  eq('ack 幂等', store.ack(id).already, true);
  eq('确认后可复位', store.reset(id).ok, true);
  eq('复位后 active=0', store.list({ activeOnly: true }).length, 0);
  eq('事件含 raised/acked/reset', ['alarm.raised', 'alarm.acked', 'alarm.reset'].every(t => events.some(e => e.type === t)), true);

  const info = store.raise({ severity: 'info', code: 'DONE', message: '完成' });
  eq('info 不需要确认', info.alarm.requiresAck, false);
  eq('info 可直接复位', store.reset(info.alarm.id).ok, true);
  eq('非法 severity 拒绝', store.raise({ severity: 'fatal', code: 'X', message: 'x' }).reason, 'invalid-severity');

  const store2 = createAlarmStore({ file: path.join(dir, 'alarms.json') });
  ok('重载后保留历史', store2.list().length >= 2);
  eq('重载后 critical 已确认', store2.snapshot().counts.acked >= 1, true);

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{bad json', 'utf8');
  const bad = createAlarmStore({ file: badFile });
  eq('坏文件不崩', bad.snapshot().ok, false);
  ok('坏文件有 loadError', !!bad.snapshot().loadError);
  cleanup(dir);
}

console.log('\n[2] Permit 存储：一次性 / 过期 / 动作与任务匹配');
{
  const dir = tempDir('permit-');
  let t = Date.parse('2026-12-15T00:00:00Z');
  const events = [];
  const store = createPermitStore({ file: path.join(dir, 'permits.json'), now: () => new Date(t), onEvent: e => events.push(e) });
  const g = store.grant({ action: 'quiz.submit', taskKey: 'u1:quiz:1', ttlMs: 5000 });
  eq('grant 成功', g.ok, true);
  eq('grant 事件', events.some(e => e.type === 'permit.granted'), true);
  const p = g.permit;
  eq('check 匹配', store.check({ action: 'quiz.submit', taskKey: 'u1:quiz:1' }).ok, true);
  eq('动作不符拒绝', store.check({ action: 'quiz.start', taskKey: 'u1:quiz:1' }).reason, 'action-mismatch');
  eq('任务不符拒绝', store.check({ action: 'quiz.submit', taskKey: 'u2:quiz:2' }).reason, 'task-mismatch');
  eq('consume 一次', store.consume({ action: 'quiz.submit', taskKey: 'u1:quiz:1' }).ok, true);
  eq('第二次拒绝', store.consume({ action: 'quiz.submit', taskKey: 'u1:quiz:1' }).reason, 'already-used');
  eq('used 事件', events.some(e => e.type === 'permit.used'), true);

  const g2 = store.grant({ action: 'quiz.submit', taskKey: 'u1:quiz:2', ttlMs: 1000 });
  t += 2000;
  eq('过期拒绝', store.consume({ action: 'quiz.submit', taskKey: 'u1:quiz:2' }).reason, 'expired');
  ok('过期 permit id 存在', !!g2.permit.id);

  const g3 = store.grant({ action: 'quiz.submit', taskKey: 'u1:quiz:3' });
  eq('revoke 成功', store.revoke(g3.permit.id).ok, true);
  eq('撤销后拒绝', store.check({ action: 'quiz.submit', taskKey: 'u1:quiz:3' }).reason, 'revoked');
  eq('非法 action 拒绝', store.grant({ action: 'bad', taskKey: 'x' }).reason, 'invalid-action');
  eq('缺 taskKey 拒绝', store.grant({ action: 'quiz.submit' }).reason, 'missing-task-key');

  const store2 = createPermitStore({ file: path.join(dir, 'permits.json'), now: () => new Date(t) });
  ok('重载后保留历史', store2.list().length >= 3);
  eq('重载后已用 permit 仍不可用', store2.check({ action: 'quiz.submit', taskKey: 'u1:quiz:1' }).reason, 'already-used');
  cleanup(dir);
}

console.log('\n[3] SafetyGate IL-03~IL-10（纯规则）');
{
  eq('IL-03 验证码绕过拒绝', evaluate(ACTIONS.CAPTCHA_BYPASS).ruleId, RULE_IDS.IL03);
  eq('IL-04 伪造心跳拒绝', evaluate(ACTIONS.HEARTBEAT_FAKE).ruleId, RULE_IDS.IL04);
  eq('IL-05 未知题型拒绝', evaluate(ACTIONS.QUIZ_UNKNOWN).ruleId, RULE_IDS.IL05);
  eq('IL-06 无答案拒绝', evaluate(ACTIONS.ANSWER_MISSING).ruleId, RULE_IDS.IL06);
  eq('IL-07 未核页面身份拒绝', evaluate(ACTIONS.SITE_IDENTITY).allow, false);
  eq('IL-07 页面身份不符 ruleId', evaluate(ACTIONS.SITE_IDENTITY).ruleId, RULE_IDS.IL07);
  eq('IL-07 已核页面身份放行', evaluate(ACTIONS.SITE_IDENTITY, { pageVerified: true }).allow, true);
  eq('IL-08 非租约写状态拒绝', evaluate(ACTIONS.STATE_WRITE).ruleId, RULE_IDS.IL08);
  eq('IL-08 租约持有者放行', evaluate(ACTIONS.STATE_WRITE, { leaseHeld: true }).allow, true);
  eq('IL-09 终局校验未过拒绝', evaluate(ACTIONS.QUIZ_FINAL_CHECK).ruleId, RULE_IDS.IL09);
  eq('IL-09 终局校验通过放行', evaluate(ACTIONS.QUIZ_FINAL_CHECK, { finalCheckOk: true }).allow, true);
  eq('IL-10 高风险无许可拒绝', evaluate(ACTIONS.HIGH_RISK).ruleId, RULE_IDS.IL10);
  eq('IL-10 有许可放行', evaluate(ACTIONS.HIGH_RISK, { permitOk: true }).allow, true);
  eq('IL-07 null ctx 不崩', evaluate(ACTIONS.SITE_IDENTITY, null).allow, false);
  // 既有红线不变
  eq('IL-01 仍永远拒绝', evaluate(ACTIONS.QUIZ_START).ruleId, RULE_IDS.IL01);
  eq('IL-02 仍拒绝单元测验提交', evaluate(ACTIONS.QUIZ_SUBMIT, { unitQuiz: true }).ruleId, RULE_IDS.IL02);

  const gate = createSafetyGate();
  let called = 0;
  const blocked = await gate.act(ACTIONS.HIGH_RISK, {}, () => { called++; });
  eq('gate 拒绝时不调用 fn', called, 0);
  eq('gate 返回 blocked', blocked.blocked, true);
  const allowed = await gate.act(ACTIONS.HIGH_RISK, { permitOk: true }, () => { called++; return 'ok'; });
  eq('gate 放行时调用 fn', called, 1);
  eq('gate 放行返回值', allowed, 'ok');
}

console.log('\n[4] Host：file / cdp 适配');
{
  const dir = tempDir('host-');
  const host = createFileHost({ root: dir });
  eq('合法 host', validateHost(host).ok, true);
  host.writeText('a/b.txt', 'hello');
  eq('write/read 往返', host.readText('a/b.txt'), 'hello');
  eq('exists', host.exists('a/b.txt'), true);
  eq('list 目录', host.list('a'), ['b.txt']);
  eq('stat size', host.stat('a/b.txt').size, 5);
  let escaped = null;
  try { host.writeText('../escape.txt', 'x'); } catch (e) { escaped = e; }
  ok('越界路径被拒绝', !!escaped && /越界/.test(escaped.message));

  const calls = [];
  const cdpHost = createCdpHost({
    send: (m, p, t) => { calls.push(['send', m]); return Promise.resolve({}); },
    ev: (expr) => { calls.push(['ev', expr]); return Promise.resolve(true); },
    waitFor: (expr) => { calls.push(['waitFor', expr]); return Promise.resolve({ ok: true }); },
    close: () => calls.push(['close'])
  });
  eq('cdp host kind', cdpHost.kind, 'cdp');
  await cdpHost.send('Page.navigate', { url: 'x' });
  await cdpHost.evaluate('1+1');
  await cdpHost.waitFor('true');
  cdpHost.close();
  eq('cdp host 透传调用', calls.map(c => c[0]), ['send', 'ev', 'waitFor', 'close']);
  eq('非法 host kind 拒绝', validateHost({ name: 'x', kind: 'magic' }).ok, false);
  eq('apps/hmi 别名可导入', typeof createHmiServer, 'function');
  cleanup(dir);
}

console.log('\n[5] reconcile actual（平台实际态接入口）');
{
  const tasks = [
    { unit: 1, type: 'quiz', cid: '1' },
    { unit: 1, type: 'video', cid: '2' }
  ];
  const local = { done: { 'u1:quiz:1': { state: 'done' } } };
  const r1 = reconcile({ tasks, state: local });
  eq('缺省 actual：用本地 state.done', r1.pending.map(t => t.cid), ['2']);

  const r2 = reconcile({ tasks, state: local, actual: new Set(['u1:video:2']) });
  eq('actual 给了就以 actual 为准', r2.pending.map(t => t.cid), ['1']);
  eq('actual 命中计入 skippedDone', r2.skippedDone, 1);

  const r3 = reconcile({ tasks, state: local, actual: { done: { 'u1:quiz:1': true } } });
  eq('actual 对象形式', r3.pending.map(t => t.cid), ['2']);
  const r4 = reconcile({ tasks, state: local, actual: ['u1:video:2'] });
  eq('actual 数组形式', r4.pending.map(t => t.cid), ['1']);
  eq('actualDoneSet(null) 返回 null', actualDoneSet(null), null);
  eq('actual 空集合 → 全部待办（不凭本地记忆）', reconcile({ tasks, state: local, actual: [] }).pending.length, 2);
}

console.log(`\n===== 控制扩展：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败断言:', failures.join('; ')); process.exitCode = 1; }
