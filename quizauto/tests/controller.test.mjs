/**
 * tests/controller.test.mjs —— Phase 1A 单写者任务控制器（0 浏览器，毫秒级）
 *
 * 覆盖任务卡 §4：
 *   1. 入队去重、core 优先级/顺序、模型缺省值
 *   2. 一个任务只能被一个 worker 领
 *   3. heartbeat 续租；非 owner / 已过期 / 终态拒绝
 *   4. complete/fail/pause/release 只有 owner 能写；重复 complete 幂等
 *   5. 租约过期：可重试回队；不可逆进 awaiting-human 不自动回队
 *   6. 达到 maxAttempts 后不再重试（过期 / 主动释放）
 *   7. 持久化/重启恢复；原子写无残留 tmp；snapshot 不暴露引用
 *   8. 坏状态文件不崩、可报告可备份；部分坏可救回可用任务
 *   9. 事件齐全、不含敏感信息、形状可被 journal 记录
 *   10. 状态机不非法迁移（done 不能回 queued 等）
 *
 * 跑：node tests/controller.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createController,
  CONTROL_FILE,
  TASK_STATUS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_LEASE_TTL_MS,
  createJournal,
  readJsonl
} from '../../packages/control/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass += 1;
    console.log(`  ✅ ${label}`);
  } else {
    fail += 1;
    failures.push(label);
    console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`);
  }
}
function ok(label, cond, extra) {
  if (cond) {
    pass += 1;
    console.log(`  ✅ ${label}`);
  } else {
    fail += 1;
    failures.push(label);
    console.log(`  ❌ ${label}${extra == null ? '' : `  ${extra}`}`);
  }
}

const temps = [];
function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

const START = '2026-12-14T12:00:00.000Z';
function makeClock(start = START) {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advance: ms => { t += ms; },
    at: () => new Date(t),
    iso: () => new Date(t).toISOString()
  };
}

function taskOf(c, key) {
  return c.snapshot().tasks.find(t => t.taskKey === key) || null;
}

function newController(dir, clock, extra = {}) {
  return createController({
    runId: 'r-controller-test',
    dir,
    leaseTtlMs: 1000,
    now: clock.now,
    warn: () => {},
    ...extra
  });
}

/* ============================================================
 * [1] 入队去重 / 优先级顺序 / 模型缺省值
 * ============================================================ */
console.log('\n[1] 入队去重 / 优先级顺序 / 模型缺省值');
{
  const d = tempDir('controller-enqueue-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-enqueue', onEvent: e => events.push(e) });

  const r = await c.enqueue([
    { unit: 2, type: 'doc', cid: 'd2' },
    { unit: 1, type: 'video', cid: 'v1' },
    {
      unit: 1, type: 'quiz', cid: 'q1',
      maxAttempts: 2, irreversible: true, submit: 'human', kind: 'unit-quiz'
    },
    { unit: 1, type: 'quiz', cid: 'q1', maxAttempts: 9 }   // 同批重复：不得覆盖第一条
  ]);
  eq('入队 3 条 + 1 条重复', r.added, ['u2:doc:d2', 'u1:video:v1', 'u1:quiz:q1']);
  eq('同批重复被认出', r.duplicates, ['u1:quiz:q1']);
  eq('没有非法条目', r.rejected, []);
  ok('入队返回 ok', r.ok === true);

  let snap = c.snapshot();
  eq('总数 3', snap.counts.total, 3);
  eq('全部 queued', snap.counts.queued, 3);
  const q = snap.tasks.find(t => t.taskKey === 'u1:quiz:q1');
  eq('taskKey 由 core 规则生成', q.taskKey, 'u1:quiz:q1');
  eq('status 默认 queued', q.status, 'queued');
  eq('owner 默认 null', q.owner, null);
  eq('leaseExpiresAt 默认 null', q.leaseExpiresAt, null);
  eq('attempts 默认 0', q.attempts, 0);
  eq('irreversible 保留', q.irreversible, true);
  eq('maxAttempts 保留传入值', q.maxAttempts, 2);
  ok('updatedAt 是 ISO', typeof q.updatedAt === 'string' && !Number.isNaN(Date.parse(q.updatedAt)));
  eq('额外字段保留（submit）', q.submit, 'human');
  eq('额外字段保留（kind）', q.kind, 'unit-quiz');
  const d2 = snap.tasks.find(t => t.taskKey === 'u2:doc:d2');
  eq('irreversible 缺省 false', d2.irreversible, false);
  eq('maxAttempts 缺省明确为 3', d2.maxAttempts, DEFAULT_MAX_ATTEMPTS);

  // 重复入队不重置状态
  await c.claim('w1');   // 拿走 u1:quiz:q1
  const dup = await c.enqueue({ unit: 1, type: 'quiz', cid: 'q1', irreversible: false, maxAttempts: 1 });
  eq('重复 taskKey 不再入队', dup.added, []);
  eq('重复 taskKey 被记入 duplicates', dup.duplicates, ['u1:quiz:q1']);
  const qAfter = taskOf(c, 'u1:quiz:q1');
  eq('重复入队不重置 leased', qAfter.status, 'leased');
  eq('重复入队不重置 attempts', qAfter.attempts, 1);
  eq('重复入队不覆盖 maxAttempts', qAfter.maxAttempts, 2);
  eq('重复入队不覆盖 irreversible', qAfter.irreversible, true);

  // 显式 taskKey 优先
  const keyed = await c.enqueue({ taskKey: 'custom-key', unit: 9, type: 'review', cid: 'c1' });
  eq('显式 taskKey 优先', keyed.added, ['custom-key']);
  ok('显式 taskKey 可查到', !!taskOf(c, 'custom-key'));

  // 非法条目：不静默接受、不写坏状态
  const beforeBad = JSON.stringify(c.snapshot());
  const bad = await c.enqueue([
    { unit: 1 },
    { unit: 1, type: 'quiz', cid: 'x', maxAttempts: 0 },
    { unit: 1, type: 'quiz', cid: 'y', maxAttempts: '3' }
  ]);
  eq('非法条目全部 rejected', bad.rejected.length, 3);
  eq('非法条目不新增任务', bad.added, []);
  ok('有非法条目时 ok=false', bad.ok === false);
  eq('非法入队不改变已有状态', JSON.stringify(c.snapshot()), beforeBad);

  // 优先级 / 顺序：沿用 core.reconcile（unit → quiz/video/doc → cid）
  const dOrder = tempDir('controller-order-');
  const cOrder = newController(dOrder, clock, { runId: 'r-order' });
  await cOrder.enqueue([
    { unit: 2, type: 'doc', cid: 'd2' },
    { unit: 1, type: 'doc', cid: 'd1' },
    { unit: 1, type: 'video', cid: 'v1' },
    { unit: 1, type: 'quiz', cid: 'q2' },
    { unit: 1, type: 'quiz', cid: 'q1' }
  ]);
  const order = [];
  for (let i = 0; i < 5; i++) {
    const t = await cOrder.claim('w1');
    order.push(t.taskKey);
  }
  eq('领取顺序：u1 quiz → u1 video → u1 doc → u2 doc', order, [
    'u1:quiz:q1', 'u1:quiz:q2', 'u1:video:v1', 'u1:doc:d1', 'u2:doc:d2'
  ]);
  eq('全部领完后再 claim 返回 null', await cOrder.claim('w2'), null);

  // 事件：入队事件每个新增任务一条
  eq('task.enqueued 事件数 = 新增数', events.filter(e => e.type === 'task.enqueued').length, 4);
  ok('入队事件带 taskKey/status', events.some(e => e.type === 'task.enqueued' && e.taskKey === 'u1:quiz:q1' && e.status === 'queued'));
}

/* ============================================================
 * [2] 一个任务只能被一个 worker 领
 * ============================================================ */
console.log('\n[2] 一个任务只能被一个 worker 领');
{
  const d = tempDir('controller-claim-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-claim', onEvent: e => events.push(e) });
  await c.enqueue([
    { unit: 1, type: 'quiz', cid: 'a' },
    { unit: 1, type: 'video', cid: 'b' }
  ]);

  const t1 = await c.claim('w1');
  eq('w1 领到 quiz:q1', t1.taskKey, 'u1:quiz:a');
  eq('claim 后 status=leased', t1.status, 'leased');
  eq('claim 设置 owner', t1.owner, 'w1');
  eq('claim 后 attempts=1', t1.attempts, 1);
  eq('claim 设置 leaseExpiresAt = now + ttl', t1.leaseExpiresAt, new Date(Date.parse(START) + 1000).toISOString());
  eq('claim 顺带写 heartbeatAt', t1.heartbeatAt, START);

  // 返回的是副本：改它不影响控制器
  t1.status = 'hacked';
  t1.owner = 'hacker';
  eq('claim 返回副本（内部状态未被改）', taskOf(c, 'u1:quiz:a').status, 'leased');
  eq('claim 返回副本（owner 未被改）', taskOf(c, 'u1:quiz:a').owner, 'w1');

  const t2 = await c.claim('w2');
  eq('w2 只能拿到下一个 queued', t2.taskKey, 'u1:video:b');
  eq('w2 拿到的是另一条任务', t2.taskKey !== 'u1:quiz:a', true);
  eq('w1 的任务仍是 w1', taskOf(c, 'u1:quiz:a').owner, 'w1');
  eq('w2 的任务归 w2', taskOf(c, 'u1:video:b').owner, 'w2');
  eq('没有 queued 时 claim 返回 null', await c.claim('w3'), null);

  const snap = c.snapshot();
  eq('两条都在 leased', snap.counts.leased, 2);
  eq('没有 queued 残留', snap.counts.queued, 0);
  eq('leased 事件 2 条', events.filter(e => e.type === 'task.leased').length, 2);
}

/* ============================================================
 * [3] heartbeat 续租；非 owner / 已过期 / 终态拒绝
 * ============================================================ */
console.log('\n[3] heartbeat 续租 / 非 owner / 已过期 / 终态');
{
  const d = tempDir('controller-heartbeat-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-heartbeat', onEvent: e => events.push(e) });
  await c.enqueue([
    { unit: 1, type: 'quiz', cid: 'a' },
    { unit: 1, type: 'quiz', cid: 'b' }
  ]);

  const t = await c.claim('w1');
  clock.advance(400);
  const h = await c.heartbeat(t.taskKey, 'w1');
  eq('owner 心跳成功', h.ok, true);
  eq('心跳后仍 leased', h.task.status, 'leased');
  eq('心跳顺延 leaseExpiresAt', h.task.leaseExpiresAt, new Date(Date.parse(START) + 400 + 1000).toISOString());
  eq('心跳写 heartbeatAt', h.task.heartbeatAt, new Date(Date.parse(START) + 400).toISOString());
  const leaseAfterBeat = h.task.leaseExpiresAt;

  const wrong = await c.heartbeat(t.taskKey, 'w2');
  eq('非 owner 心跳被拒绝', wrong.ok, false);
  eq('拒绝原因是 not-owner', wrong.reason, 'not-owner');
  eq('非 owner 不改 leaseExpiresAt', taskOf(c, t.taskKey).leaseExpiresAt, leaseAfterBeat);
  eq('非 owner 不改 owner', taskOf(c, t.taskKey).owner, 'w1');
  ok('没有多出 task.heartbeat 事件', events.filter(e => e.type === 'task.heartbeat').length === 1);

  // 越过租约：心跳明确拒绝（不静默续租，也不自动改状态）
  clock.advance(1001);
  const expired = await c.heartbeat(t.taskKey, 'w1');
  eq('已过期心跳被拒绝', expired.ok, false);
  eq('拒绝原因是 lease-expired', expired.reason, 'lease-expired');
  eq('过期心跳不改 leaseExpiresAt', taskOf(c, t.taskKey).leaseExpiresAt, leaseAfterBeat);
  eq('过期心跳不改状态（仍等 expireLeases 回收）', taskOf(c, t.taskKey).status, 'leased');

  // 终态拒绝
  const t2 = await c.claim('w2');
  await c.complete(t2.taskKey, 'w2', { state: 'done' });
  const term = await c.heartbeat(t2.taskKey, 'w2');
  eq('终态心跳被拒绝', term.ok, false);
  eq('终态拒绝原因是 terminal', term.reason, 'terminal');

  const missing = await c.heartbeat('no-such-task', 'w1');
  eq('不存在的任务心跳被拒绝', missing.ok, false);
  eq('不存在拒绝原因是 not-found', missing.reason, 'not-found');
}

/* ============================================================
 * [4] complete/fail/pause/release 只有 owner 能写；重复 complete 幂等
 * ============================================================ */
console.log('\n[4] 写状态只有 owner；重复 complete 不重复生效');
{
  const d = tempDir('controller-owner-write-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-owner-write', onEvent: e => events.push(e) });
  await c.enqueue([
    { unit: 1, type: 'quiz', cid: 'a' },
    { unit: 1, type: 'quiz', cid: 'b' },
    { unit: 1, type: 'quiz', cid: 'c' },
    { unit: 1, type: 'quiz', cid: 'd' }
  ]);

  const ta = await c.claim('w1');
  const tb = await c.claim('w1');
  const tc = await c.claim('w2');
  const td = await c.claim('w2');
  const beforeA = JSON.stringify(taskOf(c, ta.taskKey));

  // 非 owner：complete / fail / pause / release 全部拒绝且不改状态
  const nc = await c.complete(ta.taskKey, 'w2', { state: 'done' });
  eq('非 owner complete 被拒绝', nc.ok, false);
  eq('非 owner complete 原因 not-owner', nc.reason, 'not-owner');
  const nf = await c.fail(ta.taskKey, 'w2', 'nope');
  eq('非 owner fail 被拒绝', nf.ok, false);
  eq('非 owner fail 原因 not-owner', nf.reason, 'not-owner');
  const np = await c.pause(ta.taskKey, 'w2', 'nope');
  eq('非 owner pause 被拒绝', np.ok, false);
  eq('非 owner pause 原因 not-owner', np.reason, 'not-owner');
  const nr = await c.release(ta.taskKey, 'w2', 'nope');
  eq('非 owner release 被拒绝', nr.ok, false);
  eq('非 owner release 原因 not-owner', nr.reason, 'not-owner');
  eq('非 owner 四种写法都不改状态', JSON.stringify(taskOf(c, ta.taskKey)), beforeA);

  // owner complete
  const done = await c.complete(ta.taskKey, 'w1', { state: 'done' });
  eq('owner complete 成功', done.ok, true);
  eq('complete 后 status=done', done.task.status, 'done');
  eq('complete 清 leaseExpiresAt', done.task.leaseExpiresAt, null);
  eq('complete 清 heartbeatAt', done.task.heartbeatAt, null);
  eq('complete 保留 owner 供审计', done.task.owner, 'w1');
  const completedEvents = () => events.filter(e => e.type === 'task.completed' && e.taskKey === ta.taskKey).length;
  eq('产生 1 条 task.completed', completedEvents(), 1);

  // 重复 complete：不重复生效、不重复发事件
  const again = await c.complete(ta.taskKey, 'w1', { state: 'done' });
  eq('重复 complete 返回 ok', again.ok, true);
  eq('重复 complete changed=false', again.changed, false);
  eq('重复 complete 标记 idempotent', again.idempotent, true);
  eq('重复 complete 仍为 done', taskOf(c, ta.taskKey).status, 'done');
  eq('重复 complete 不多发事件', completedEvents(), 1);

  // done 之后不能改成别的
  const doneToFail = await c.complete(ta.taskKey, 'w1', { state: 'failed' });
  eq('done → failed 被拒绝', doneToFail.ok, false);
  eq('done → failed 原因 illegal-transition', doneToFail.reason, 'illegal-transition');
  eq('done 仍是 done', taskOf(c, ta.taskKey).status, 'done');

  // owner fail；重复 fail 幂等
  const failed = await c.fail(tb.taskKey, 'w1', 'boom');
  eq('owner fail 成功', failed.ok, true);
  eq('fail 后 status=failed', failed.task.status, 'failed');
  eq('fail 保存 reason', failed.task.reason, 'boom');
  const failedEvents = () => events.filter(e => e.type === 'task.failed' && e.taskKey === tb.taskKey).length;
  eq('产生 1 条 task.failed', failedEvents(), 1);
  const failAgain = await c.fail(tb.taskKey, 'w1', 'again');
  eq('重复 fail 幂等', failAgain.changed, false);
  eq('重复 fail 不多发事件', failedEvents(), 1);

  // owner pause
  const paused = await c.pause(tc.taskKey, 'w2', 'hold');
  eq('owner pause 成功', paused.ok, true);
  eq('pause 后 status=paused', paused.task.status, 'paused');
  eq('pause 保存 reason', paused.task.reason, 'hold');
  eq('pause 清租约', paused.task.leaseExpiresAt, null);
  eq('暂停后 heartbeat 拒绝', (await c.heartbeat(tc.taskKey, 'w2')).reason, 'not-active');
  ok('task.paused 事件存在', events.some(e => e.type === 'task.paused' && e.taskKey === tc.taskKey));

  // owner release：可重试且未超限 → 回 queue
  const released = await c.release(td.taskKey, 'w2', 'shutdown');
  eq('owner release 成功', released.ok, true);
  eq('release 后回到 queued', released.task.status, 'queued');
  eq('release 后 owner=null', released.task.owner, null);
  eq('release 后 leaseExpiresAt=null', released.task.leaseExpiresAt, null);
  eq('release 不重置 attempts', released.task.attempts, 1);
  eq('release 保存原因', released.task.reason, 'shutdown');
  ok('task.released 事件存在', events.some(e => e.type === 'task.released' && e.taskKey === td.taskKey));
  const reclaimed = await c.claim('w3');
  eq('release 后别的 worker 可再领', reclaimed.taskKey, td.taskKey);
  eq('再次领取 attempts=2', reclaimed.attempts, 2);
}

/* ============================================================
 * [5] 租约过期：可重试回队；不可逆不自动回队
 * ============================================================ */
console.log('\n[5] 租约过期：可重试回队 / 不可逆不自动回队');
{
  const d = tempDir('controller-expire-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-expire', onEvent: e => events.push(e) });
  await c.enqueue([
    { unit: 1, type: 'quiz', cid: 'a' },
    { unit: 1, type: 'quiz', cid: 'b', irreversible: true }
  ]);
  const tRetry = await c.claim('w1');
  const tIrrev = await c.claim('w2');
  eq('先领到可重试任务', tRetry.taskKey, 'u1:quiz:a');
  eq('再领到不可逆任务', tIrrev.taskKey, 'u1:quiz:b');

  // 未到期：不动
  clock.advance(999);
  const none = await c.expireLeases();
  eq('未到期不回收', none.count, 0);
  eq('未到期仍 leased', taskOf(c, 'u1:quiz:a').status, 'leased');

  // 到期（now >= leaseExpiresAt）
  clock.advance(1);
  const res = await c.expireLeases();
  eq('到点回收 2 条', res.count, 2);
  const a = taskOf(c, 'u1:quiz:a');
  eq('可重试任务回 queued', a.status, 'queued');
  eq('回队清 owner', a.owner, null);
  eq('回队保留 attempts', a.attempts, 1);
  eq('回队清 leaseExpiresAt', a.leaseExpiresAt, null);
  eq('回队 reason 标明过期回队', a.reason, 'lease-expired:requeued');

  const b = taskOf(c, 'u1:quiz:b');
  eq('不可逆任务不自动回队', b.queued !== true && (b.status === 'paused' || b.status === 'awaiting-human'), true);
  eq('不可逆任务进入 awaiting-human', b.status, 'awaiting-human');
  eq('不可逆清 owner', b.owner, null);
  eq('不可逆保留 attempts', b.attempts, 1);
  eq('不可逆清 leaseExpiresAt', b.leaseExpiresAt, null);
  eq('不可逆 reason 标明过期', b.reason, 'lease-expired:irreversible');

  const snap = c.snapshot();
  eq('队列里只有可重试任务', snap.counts.queued, 1);
  eq('awaiting-human 1 条', snap.counts.awaitingHuman, 1);
  eq('lease.expired 事件 2 条', events.filter(e => e.type === 'lease.expired').length, 2);

  const next = await c.claim('w3');
  eq('别的 worker 只能领回可重试任务', next.taskKey, 'u1:quiz:a');
  eq('第二次 attempts=2', next.attempts, 2);
  eq('不可逆任务不会再被领', await c.claim('w4'), null);
  eq('不可逆任务仍在 awaiting-human', taskOf(c, 'u1:quiz:b').status, 'awaiting-human');
  eq('再次 expireLeases 不重复回收', (await c.expireLeases()).count, 0);
}

/* ============================================================
 * [6] 达到 maxAttempts 后不再无限重试
 * ============================================================ */
console.log('\n[6] 达到 maxAttempts 后不再重试');
{
  const d = tempDir('controller-maxattempts-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-maxattempts', onEvent: e => events.push(e) });
  await c.enqueue([{ unit: 1, type: 'quiz', cid: 'm', maxAttempts: 2 }]);

  let t = await c.claim('w1');
  eq('第 1 次领取 attempts=1', t.attempts, 1);
  clock.advance(1000);
  const e1 = await c.expireLeases();
  eq('第 1 次过期回收 1 条', e1.count, 1);
  eq('仍有余量 → 回 queued', taskOf(c, 'u1:quiz:m').status, 'queued');

  t = await c.claim('w2');
  eq('第 2 次领取 attempts=2', t.attempts, 2);
  clock.advance(1000);
  const e2 = await c.expireLeases();
  eq('第 2 次过期回收 1 条', e2.count, 1);
  eq('次数用尽 → failed', taskOf(c, 'u1:quiz:m').status, 'failed');
  eq('failed 原因标明次数用尽', taskOf(c, 'u1:quiz:m').reason, 'lease-expired:max-attempts');
  eq('次数用尽后 claim 返回 null', await c.claim('w3'), null);
  eq('次数用尽后 expireLeases 不再动', (await c.expireLeases()).count, 0);
  eq('expired 事件仍只有 2 条', events.filter(e => e.type === 'lease.expired').length, 2);

  // 主动 release 也受 maxAttempts 限制（maxAttempts=1 直接耗尽）
  await c.enqueue({ unit: 2, type: 'video', cid: 'r', maxAttempts: 1 });
  const tr = await c.claim('w1');
  eq('领取 maxAttempts=1 的任务', tr.taskKey, 'u2:video:r');
  const rr = await c.release(tr.taskKey, 'w1', 'shutdown');
  eq('释放时次数已用尽 → failed', rr.status, 'failed');
  eq('failed 后无法再领', await c.claim('w2'), null);
}

/* ============================================================
 * [7] 持久化 / 重启恢复 / 原子写 / snapshot 不暴露引用
 * ============================================================ */
console.log('\n[7] 持久化 / 重启恢复 / 原子写 / snapshot 副本');
{
  const d = tempDir('controller-persist-');
  const clock = makeClock();
  const c1 = newController(d, clock, { runId: 'r-persist' });
  await c1.enqueue([
    { unit: 1, type: 'quiz', cid: 'a' },
    { unit: 1, type: 'video', cid: 'b' }
  ]);
  const first = await c1.claim('w1');
  clock.advance(100);
  await c1.heartbeat(first.taskKey, 'w1');

  const stateFile = path.join(d, CONTROL_FILE);
  ok('状态文件写到 <dir>/control.json', fs.existsSync(stateFile));
  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''));
  eq('状态文件 version', raw.version, 1);
  eq('状态文件 runId', raw.runId, 'r-persist');
  eq('状态文件 tasks 是对象', typeof raw.tasks, 'object');
  eq('状态文件含 2 条任务', Object.keys(raw.tasks).length, 2);
  eq('状态文件保留 leased 状态', raw.tasks['u1:quiz:a'].status, 'leased');
  eq('状态文件保留 owner', raw.tasks['u1:quiz:a'].owner, 'w1');
  eq('无残留 tmp 文件', fs.readdirSync(d).filter(n => n.includes('.tmp-')).length, 0);

  // 重启：同一目录新 Controller 从文件恢复，不丢状态
  const c2 = newController(d, clock, { runId: 'r-persist' });
  const snap2 = c2.snapshot();
  eq('重启后任务数 2', snap2.tasks.length, 2);
  const restored = taskOf(c2, 'u1:quiz:a');
  eq('重启恢复 status', restored.status, 'leased');
  eq('重启恢复 owner', restored.owner, 'w1');
  eq('重启恢复 attempts', restored.attempts, 1);
  eq('重启恢复 leaseExpiresAt', restored.leaseExpiresAt, raw.tasks['u1:quiz:a'].leaseExpiresAt);
  eq('重启恢复 heartbeatAt', restored.heartbeatAt, raw.tasks['u1:quiz:a'].heartbeatAt);
  eq('重启后另一条仍 queued', taskOf(c2, 'u1:video:b').status, 'queued');

  const second = await c2.claim('w2');
  eq('重启后 w2 只能领 queued 的那条', second.taskKey, 'u1:video:b');
  eq('重启后未重复领取 leased 任务', taskOf(c2, 'u1:quiz:a').owner, 'w1');
  eq('重启后原 owner 仍可完成', (await c2.complete('u1:quiz:a', 'w1', { state: 'done' })).ok, true);

  const c3 = newController(d, clock, { runId: 'r-persist' });
  eq('二次重启仍保留 done', taskOf(c3, 'u1:quiz:a').status, 'done');
  eq('二次重启仍保留 w2 的租约', taskOf(c3, 'u1:video:b').owner, 'w2');
  eq('二次重启无 tmp 残留', fs.readdirSync(d).filter(n => n.includes('.tmp-')).length, 0);

  // snapshot 返回副本：改返回值不影响控制器
  const snapA = c3.snapshot();
  const target = snapA.tasks.find(t => t.taskKey === 'u1:video:b');
  const originalStatus = target.status;
  target.status = 'hacked';
  target.owner = 'hacker';
  snapA.tasks.push({ taskKey: 'injected' });
  snapA.counts.queued = 999;
  const snapB = c3.snapshot();
  eq('snapshot 副本：任务 status 未受影响', taskOf(c3, 'u1:video:b').status, originalStatus);
  eq('snapshot 副本：owner 未受影响', taskOf(c3, 'u1:video:b').owner, 'w2');
  eq('snapshot 副本：任务数组未被注入', snapB.tasks.some(t => t.taskKey === 'injected'), false);
  ok('snapshot 副本：counts 未被影响', snapB.counts.queued !== 999);

  // 默认路径：<cwd>/artifacts/runs/<runId>/control.json（用临时 cwd，不污染仓库）
  const dDefault = tempDir('controller-defaultpath-');
  const oldCwd = process.cwd();
  try {
    process.chdir(dDefault);
    const cDefault = createController({
      runId: 'r-default-path', leaseTtlMs: 1000, now: clock.now, warn: () => {}
    });
    await cDefault.enqueue({ unit: 1, type: 'quiz', cid: 'x' });
    const expected = path.join(dDefault, 'artifacts', 'runs', 'r-default-path', CONTROL_FILE);
    ok('默认状态路径为 artifacts/runs/<runId>/control.json', fs.existsSync(expected));
  } finally {
    process.chdir(oldCwd);
  }

  // runId 文件系统安全
  let threw = false;
  try {
    createController({ runId: '../evil', dir: tempDir('controller-badrun-'), leaseTtlMs: 1000, now: clock.now, warn: () => {} });
  } catch (_) {
    threw = true;
  }
  ok('不安全 runId 被拒绝', threw);
  eq('默认 lease TTL 常量存在', Number.isFinite(DEFAULT_LEASE_TTL_MS) && DEFAULT_LEASE_TTL_MS > 0, true);
}

/* ============================================================
 * [8] 坏状态文件：不崩、报告、备份；部分坏可救回
 * ============================================================ */
console.log('\n[8] 坏状态文件不崩、报告、备份、可救回');
{
  // (a) 半截 JSON → 空状态 + 备份 + 事件 + 告警
  const d = tempDir('controller-corrupt-');
  const clock = makeClock();
  const half = '{"version":1,"tasks":{';
  const stateFile = path.join(d, CONTROL_FILE);
  fs.writeFileSync(stateFile, half, 'utf8');
  const events = [];
  const warns = [];
  let created = null;
  let threw = false;
  try {
    created = createController({
      runId: 'r-corrupt', dir: d, leaseTtlMs: 1000, now: clock.now,
      onEvent: e => events.push(e), warn: m => warns.push(m)
    });
  } catch (_) {
    threw = true;
  }
  ok('半截 JSON 不抛异常', threw === false && !!created);
  const snap = created.snapshot();
  eq('坏文件 → 空任务状态', snap.tasks.length, 0);
  ok('坏文件 → recovery 报告', !!created.recovery && created.recovery.ok === false);
  eq('recovery code = corrupt-state', created.recovery.code, 'corrupt-state');
  ok('坏文件已备份', !!created.recovery.backupPath && fs.existsSync(created.recovery.backupPath));
  eq('备份内容与原文件一致', fs.readFileSync(created.recovery.backupPath, 'utf8'), half);
  ok('有 warn 告警', warns.length >= 1);
  ok('发出 state.corrupt 事件', events.some(e => e.type === 'state.corrupt' && e.code === 'corrupt-state'));
  eq('恢复后不残留 tmp', fs.readdirSync(d).filter(n => n.includes('.tmp-')).length, 0);

  // 恢复后仍可用：能入队/领取并正常写盘
  const r = await created.enqueue({ unit: 1, type: 'quiz', cid: 'x' });
  eq('坏文件恢复后可入队', r.added, ['u1:quiz:x']);
  const t = await created.claim('w1');
  eq('坏文件恢复后可领取', t && t.taskKey, 'u1:quiz:x');
  const after = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''));
  eq('恢复后状态文件是合法 JSON', Object.keys(after.tasks).join(','), 'u1:quiz:x');

  // (b) 结构非法（不是对象/没有 tasks）
  const dBad = tempDir('controller-badshape-');
  fs.writeFileSync(path.join(dBad, CONTROL_FILE), '[]', 'utf8');
  const cBad = createController({
    runId: 'r-badshape', dir: dBad, leaseTtlMs: 1000, now: clock.now,
    onEvent: () => {}, warn: () => {}
  });
  eq('非对象结构 → 空任务状态', cBad.snapshot().tasks.length, 0);
  ok('非对象结构 → recovery 报告', !!cBad.recovery && cBad.recovery.code === 'corrupt-state');
  ok('非对象结构 → 已备份', !!cBad.recovery.backupPath && fs.existsSync(cBad.recovery.backupPath));

  // (c) 部分坏：保留可用任务，明确报告丢弃的条目
  const dPartial = tempDir('controller-partial-');
  const cGood = newController(dPartial, clock, { runId: 'r-partial' });
  await cGood.enqueue([
    { unit: 1, type: 'quiz', cid: 'good' },
    { unit: 1, type: 'video', cid: 'good2' }
  ]);
  const partialFile = path.join(dPartial, CONTROL_FILE);
  const obj = JSON.parse(fs.readFileSync(partialFile, 'utf8').replace(/^\uFEFF/, ''));
  obj.tasks['u1:quiz:broken'] = { taskKey: 'u1:quiz:broken', status: 'not-a-status', attempts: 1, maxAttempts: 3 };
  fs.writeFileSync(partialFile, JSON.stringify(obj, null, 2) + '\n', 'utf8');

  const partialEvents = [];
  const cPartial = createController({
    runId: 'r-partial', dir: dPartial, leaseTtlMs: 1000, now: clock.now,
    onEvent: e => partialEvents.push(e), warn: () => {}
  });
  const psnap = cPartial.snapshot();
  eq('部分坏：可用任务保留 2 条', psnap.tasks.length, 2);
  ok('部分坏：保留 u1:quiz:good', !!taskOf(cPartial, 'u1:quiz:good'));
  ok('部分坏：保留 u1:video:good2', !!taskOf(cPartial, 'u1:video:good2'));
  ok('部分坏：recovery 报告 droppedTaskKeys', Array.isArray(cPartial.recovery.droppedTaskKeys) && cPartial.recovery.droppedTaskKeys.includes('u1:quiz:broken'));
  eq('部分坏：code = partial-corrupt-state', cPartial.recovery.code, 'partial-corrupt-state');
  ok('部分坏：备份存在', !!cPartial.recovery.backupPath && fs.existsSync(cPartial.recovery.backupPath));
  ok('部分坏：发出 state.corrupt 事件', partialEvents.some(e => e.type === 'state.corrupt' && e.code === 'partial-corrupt-state'));
}

/* ============================================================
 * [9] 事件：齐全、最小字段、不泄漏敏感信息、可被 journal 记录
 * ============================================================ */
console.log('\n[9] 事件齐全 / 不含敏感信息 / 可被 journal 记录');
{
  const d = tempDir('controller-events-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-events', onEvent: e => events.push(e) });
  await c.enqueue([
    { unit: 1, type: 'quiz', cid: 'a', password: 'pw-SECRET-123', token: 'tok-SECRET-456', answer: 'ans-SECRET-789' },
    { unit: 1, type: 'quiz', cid: 'b' },
    { unit: 1, type: 'quiz', cid: 'c' },
    { unit: 1, type: 'quiz', cid: 'd', irreversible: true },
    { unit: 1, type: 'quiz', cid: 'e' },
    { unit: 1, type: 'quiz', cid: 'f' }
  ]);

  const ta = await c.claim('w1');
  await c.complete(ta.taskKey, 'w1', { state: 'done', answer: 'RESULT-SECRET-AAA', token: 'RESULT-TOKEN-BBB' });
  const tb = await c.claim('w1');
  await c.fail(tb.taskKey, 'w1', 'boom');
  const tc = await c.claim('w1');
  await c.pause(tc.taskKey, 'w1', 'hold');
  const td = await c.claim('w1');   // d：不可逆，等租约过期触发 lease.expired
  clock.advance(1000);
  await c.expireLeases();
  const te = await c.claim('w1');   // e：心跳 + 完成
  await c.heartbeat(te.taskKey, 'w1');
  await c.complete(te.taskKey, 'w1', { state: 'done' });
  const tf = await c.claim('w1');   // f：主动释放
  await c.release(tf.taskKey, 'w1', 'shutdown');

  const types = new Set(events.map(e => e.type));
  for (const type of [
    'task.enqueued', 'task.leased', 'task.heartbeat', 'task.completed',
    'task.failed', 'task.released', 'lease.expired', 'task.paused'
  ]) {
    ok(`发出事件 ${type}`, types.has(type));
  }
  ok('任务事件都带必要字段', events.every(e => (
    typeof e.type === 'string' && typeof e.at === 'string' && e.runId === 'r-events'
    && typeof e.taskKey === 'string' && typeof e.status === 'string'
    && (e.owner === null || typeof e.owner === 'string') && typeof e.attempts === 'number'
  )));
  const allText = JSON.stringify(events);
  ok('事件不泄漏任务里的 password', !allText.includes('pw-SECRET-123'));
  ok('事件不泄漏任务里的 token', !allText.includes('tok-SECRET-456'));
  ok('事件不泄漏任务里的 answer', !allText.includes('ans-SECRET-789'));
  ok('事件不泄漏 complete result 的 answer', !allText.includes('RESULT-SECRET-AAA'));
  ok('事件不泄漏 complete result 的 token', !allText.includes('RESULT-TOKEN-BBB'));
  ok('事件不出现 password 字段名', !allText.includes('"password"'));
  ok('事件不出现 answer 字段名', !allText.includes('"answer"'));
  ok('lease.expired 事件带 status', events.some(e => e.type === 'lease.expired' && e.status === 'awaiting-human'));

  // 形状可被 journal 记录
  const journalDir = tempDir('controller-journal-');
  const j = createJournal({ runId: 'r-journal-compat', runsDir: journalDir, warn: () => {} });
  for (const e of events) j.event(e);
  const read = readJsonl(j.eventsFile);
  eq('journal 记录行数 = 事件数', read.items.length, events.length);
  eq('journal 没有坏行', read.badLines, 0);
  ok('journal 行有 runId/seq/at/type', read.items.every(x => (
    x.runId === 'r-journal-compat' && Number.isInteger(x.seq) && typeof x.at === 'string' && typeof x.type === 'string'
  )));
  ok('journal 记录里仍无敏感值', !JSON.stringify(read.items).includes('SECRET'));

  // onEvent 抛错不得破坏控制/持久化
  const dThrow = tempDir('controller-eventthrows-');
  const warnings = [];
  const cThrow = createController({
    runId: 'r-eventthrows', dir: dThrow, leaseTtlMs: 1000, now: clock.now,
    onEvent: () => { throw new Error('sink exploded'); },
    warn: m => warnings.push(m)
  });
  const rThrow = await cThrow.enqueue({ unit: 1, type: 'quiz', cid: 'z' });
  eq('onEvent 抛错不影响入队返回', rThrow.ok, true);
  eq('onEvent 抛错不影响持久化', taskOf(cThrow, 'u1:quiz:z') && taskOf(cThrow, 'u1:quiz:z').status, 'queued');
  ok('onEvent 抛错给告警', warnings.some(w => String(w).includes('sink exploded')));
}

/* ============================================================
 * [10] 状态机：非法迁移被拒 / done 不能回 queued / paused 不可领
 * ============================================================ */
console.log('\n[10] 状态机不非法迁移 / paused 不可领 / running 可达');
{
  const d = tempDir('controller-state-machine-');
  const clock = makeClock();
  const events = [];
  const c = newController(d, clock, { runId: 'r-state-machine', onEvent: e => events.push(e) });
  await c.enqueue([
    { unit: 1, type: 'quiz', cid: 'a' },
    { unit: 1, type: 'quiz', cid: 'b' },
    { unit: 1, type: 'quiz', cid: 'c' },
    { unit: 1, type: 'quiz', cid: 'd' },
    { unit: 1, type: 'quiz', cid: 'e' }
  ]);

  const ta = await c.claim('w1');
  // 非法目标态
  const invalidTarget = await c.complete(ta.taskKey, 'w1', { state: TASK_STATUS.QUEUED });
  eq('complete 不能把任务改回 queued', invalidTarget.ok, false);
  eq('非法目标态原因 invalid-target-state', invalidTarget.reason, 'invalid-target-state');
  const invalidTarget2 = await c.complete(ta.taskKey, 'w1', { state: TASK_STATUS.LEASED });
  eq('complete 目标态不能是 leased', invalidTarget2.reason, 'invalid-target-state');
  eq('非法目标态不改状态', taskOf(c, ta.taskKey).status, 'leased');

  await c.complete(ta.taskKey, 'w1', { state: 'done' });
  const doneBefore = JSON.stringify(taskOf(c, ta.taskKey));
  eq('done 不能通过重复入队回 queued', (await c.enqueue({ unit: 1, type: 'quiz', cid: 'a' })).added, []);
  eq('done 后 release 被拒', (await c.release(ta.taskKey, 'w1', 'x')).reason, 'illegal-transition');
  eq('done 后 heartbeat 被拒', (await c.heartbeat(ta.taskKey, 'w1')).reason, 'terminal');
  eq('done 后 fail 被拒', (await c.fail(ta.taskKey, 'w1', 'x')).reason, 'illegal-transition');
  eq('done 后 complete(failed) 被拒', (await c.complete(ta.taskKey, 'w1', { state: 'failed' })).reason, 'illegal-transition');
  eq('done 仍未被改写', JSON.stringify(taskOf(c, ta.taskKey)), doneBefore);

  // paused 不可被 claim，且重复入队不重置
  const tb = await c.claim('w1');
  await c.pause(tb.taskKey, 'w1', 'hold');
  eq('paused 后重复入队不重置', (await c.enqueue({ unit: 1, type: 'quiz', cid: 'b' })).added, []);
  eq('paused 仍是 paused', taskOf(c, tb.taskKey).status, 'paused');
  eq('paused 后 release 被拒', (await c.release(tb.taskKey, 'w1', 'x')).reason, 'illegal-transition');
  eq('paused 后 fail 被拒', (await c.fail(tb.taskKey, 'w1', 'x')).reason, 'illegal-transition');

  // awaiting-human 可达、不可自动领
  const tc = await c.claim('w1');
  const ah = await c.complete(tc.taskKey, 'w1', { state: 'awaiting-human' });
  eq('complete(state=awaiting-human) 成功', ah.ok, true);
  eq('状态 awaiting-human', ah.task.status, 'awaiting-human');
  ok('发出 task.awaiting-human 事件', events.some(e => e.type === 'task.awaiting-human'));
  const afterAh = await c.claim('w2');
  eq('awaiting-human 不可被 claim（领到的是下一条 queued）', afterAh && afterAh.taskKey, 'u1:quiz:d');
  eq('awaiting-human 仍是 awaiting-human', taskOf(c, tc.taskKey).status, 'awaiting-human');

  // blocked 可达、终态
  const td = afterAh;
  const blocked = await c.complete(td.taskKey, 'w2', { state: 'blocked' });
  eq('complete(state=blocked) 成功', blocked.ok, true);
  eq('状态 blocked', blocked.task.status, 'blocked');
  ok('发出 task.blocked 事件', events.some(e => e.type === 'task.blocked'));
  eq('blocked 后 heartbeat 被拒', (await c.heartbeat(td.taskKey, 'w2')).reason, 'terminal');

  // start：leased → running；幂等；running 可心跳
  const te = await c.claim('w1');
  eq('claim 后是 leased', te.status, 'leased');
  const started = await c.start(te.taskKey, 'w1');
  eq('start 成功', started.ok, true);
  eq('start 后 running', started.task.status, 'running');
  ok('发出 task.started 事件', events.some(e => e.type === 'task.started'));
  const startedAgain = await c.start(te.taskKey, 'w1');
  eq('重复 start 幂等', startedAgain.changed, false);
  const runBeat = await c.heartbeat(te.taskKey, 'w1');
  eq('running 可心跳', runBeat.ok, true);
}

/* ============================================================
 * [11] 状态写入失败：返回明确错误、内存不变、不半写、不留 tmp
 * ============================================================ */
console.log('\n[11] 状态写入失败：明确错误 / 不半写 / 无 tmp');
{
  const d = tempDir('controller-writefail-');
  const clock = makeClock();
  const c = newController(d, clock, { runId: 'r-writefail' });
  await c.enqueue({ unit: 1, type: 'quiz', cid: 'a' });

  // 把状态文件换成一个同名目录：tmp 能写，rename 目标非法 → 持久化失败
  const stateFile = path.join(d, CONTROL_FILE);
  fs.rmSync(stateFile);
  fs.mkdirSync(stateFile);
  const before = JSON.stringify(c.snapshot());

  const enqFailed = await c.enqueue({ unit: 1, type: 'quiz', cid: 'b' });
  eq('入队写盘失败 → ok=false', enqFailed.ok, false);
  eq('入队写盘失败 → reason=state-write-failed', enqFailed.reason, 'state-write-failed');
  ok('入队写盘失败 → 带明确 error', typeof enqFailed.error === 'string' && enqFailed.error.length > 0);
  eq('入队写盘失败 → added 为空', enqFailed.added, []);
  eq('入队写盘失败 → 内存状态未变（不半写）', JSON.stringify(c.snapshot()), before);
  eq('入队写盘失败 → 无 tmp 残留', fs.readdirSync(d).filter(n => n.includes('.tmp-')).length, 0);

  const claimFailed = await c.claim('w1');
  eq('claim 写盘失败 → ok=false', claimFailed && claimFailed.ok, false);
  eq('claim 写盘失败 → reason=state-write-failed', claimFailed.reason, 'state-write-failed');
  ok('claim 写盘失败 → 带明确 error', typeof claimFailed.error === 'string' && claimFailed.error.length > 0);
  const still = taskOf(c, 'u1:quiz:a');
  eq('claim 写盘失败 → 不推进 attempts', still.attempts, 0);
  eq('claim 写盘失败 → 状态仍 queued', still.status, 'queued');
  eq('claim 写盘失败 → owner 仍 null', still.owner, null);
  eq('claim 写盘失败 → 无 tmp 残留', fs.readdirSync(d).filter(n => n.includes('.tmp-')).length, 0);
  ok('lastError 暴露最近写盘错误', typeof c.lastError === 'string' && c.lastError.length > 0);

  // 恢复可写后，控制器还能继续工作（错误不是永久毒化）
  fs.rmSync(stateFile, { recursive: true, force: true });
  const okAgain = await c.enqueue({ unit: 1, type: 'quiz', cid: 'b' });
  eq('恢复可写后可继续入队', okAgain.ok, true);
  eq('恢复后任务数 2', c.snapshot().tasks.length, 2);
  const claimed = await c.claim('w1');
  ok('恢复可写后可继续领取', !!claimed && claimed.attempts === 1);
}

for (const d of temps) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* 清理失败不影响测试结论 */ }
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（Phase 1A：Controller / 租约 / 恢复，0 浏览器）');
}
