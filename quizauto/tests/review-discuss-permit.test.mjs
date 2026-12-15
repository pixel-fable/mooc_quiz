/**
 * tests/review-discuss-permit.test.mjs —— review/discuss 接严格一次性 PermitStore（离线）
 *
 * 守住：
 *   1. 默认（不传 requirePermit）：保持既有 --live 语义，行为不变；
 *   2. review：缺 store / 无有效 Permit / 动作或任务不符 / 已用 → declined，
 *      0 次页面求值、0 次提交；有效 Permit 在页面身份核验/helper 就绪后、runReview 前
 *      一次性消费；同一 Permit 第二次调用拒绝且不再求值；
 *   3. discuss：缺 Permit → 0 次页面求值/写入/点击；有效 Permit 在身份核验后、
 *      第一次写入前一次性消费；第二次拒绝；
 *   4. 导出 action/taskKey 约定：social.review / social.reply 与对应 taskKey；
 *   5. 参数非法（requirePermit 非 boolean / permitAction 空 / permitTaskKey 非函数）创建即抛错；
 *   6. runFramework 的 discuss 接线：显式 requirePermit 才传 requirePermit+permitStore 给
 *      createDiscussPorts，默认不传；report 带 requirePermit/permitFile；
 *   7. CLI 参数 fail-closed：review/discuss 的 --require-permit=<取值>、只给 --permit-file
 *      不给 --require-permit → 非 0 退出且不连浏览器。
 *
 * 跑（cwd=quizauto）：node tests/review-discuss-permit.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createPermitStore } from '../../packages/control/permits.mjs';
import { createJournal } from '../../packages/control/index.mjs';
import {
  createReviewPorts,
  REVIEW_PERMIT_ACTION,
  reviewPermitTaskKey
} from '../../packages/site-icourse163/review.mjs';
import {
  createDiscussPorts,
  DISCUSS_PERMIT_ACTION,
  discussPermitTaskKey
} from '../../packages/site-icourse163/discuss.mjs';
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

const temps = [];
function tempDir(prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; }
function cleanupAll() { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } }

const REVIEW_TASK = { unit: 0, type: 'review', cid: 'current', kind: 'review', live: true, reviewMode: 'peer', peerCount: 5, selfCount: 1 };
const REVIEW_KEY = 'u0:review:current';
const DISCUSS_TASK = { unit: 1, type: 'discuss', cid: 'd1', kind: 'discuss', title: '讨论：Discussion' };
const DISCUSS_KEY = 'u1:discuss:d1';

function reviewCdp() {
  const evs = [];
  return {
    evs,
    async ev(expr) {
      evs.push(String(expr));
      if (/runReview/.test(expr)) return { ok: true, peer: 5, self: 1, finished: true };
      if (/__moocReviewHelper/.test(expr)) return true;
      return true;
    }
  };
}

function discussCdp() {
  const evs = [];
  const sends = [];
  return {
    evs, sends,
    async ev(expr) { evs.push(String(expr)); return 'NO_EDITOR'; },
    async send(method, params) { sends.push({ method, params }); return {}; },
    async waitFor() { return { ok: true }; }
  };
}

console.log('\n[1] 导出约定：action / taskKey');
{
  eq('review action=social.review', REVIEW_PERMIT_ACTION, 'social.review');
  eq('review taskKey=u0:review:current', reviewPermitTaskKey(REVIEW_TASK), REVIEW_KEY);
  eq('discuss action=social.reply', DISCUSS_PERMIT_ACTION, 'social.reply');
  eq('discuss taskKey=u1:discuss:d1', discussPermitTaskKey(DISCUSS_TASK), DISCUSS_KEY);
}

console.log('\n[2] review：默认行为不变；严格 Permit 缺/不符拒绝；有效一次性消费');
{
  const cdp = reviewCdp();
  const ports = createReviewPorts(cdp, { log: () => {} });
  eq('默认（无 requirePermit）仍可走 helper', await ports.review(REVIEW_TASK), 'ok');
  ok('默认仍调用 runReview', cdp.evs.some(e => /runReview/.test(e)));

  const cdp2 = reviewCdp();
  const portsDeny = createReviewPorts(cdp2, { log: () => {}, permitOk: false });
  eq('显式 permitOk=false 仍拒绝', await portsDeny.review(REVIEW_TASK), 'declined');
  eq('permitOk=false 0 次页面求值', cdp2.evs.length, 0);

  const cdp3 = reviewCdp();
  const portsNoStore = createReviewPorts(cdp3, { log: () => {}, requirePermit: true });
  eq('requirePermit 但缺 store → declined', await portsNoStore.review(REVIEW_TASK), 'declined');
  eq('缺 store 0 次页面求值', cdp3.evs.length, 0);

  const root = tempDir('review-permit-');
  const file = path.join(root, 'permits.json');
  const store = createPermitStore({ file });
  const cdp4 = reviewCdp();
  const ports4 = createReviewPorts(cdp4, { log: () => {}, requirePermit: true, permitStore: store });
  eq('无 Permit → declined', await ports4.review(REVIEW_TASK), 'declined');
  eq('无 Permit 0 次页面求值', cdp4.evs.length, 0);

  eq('grant social.review 成功', store.grant({ action: REVIEW_PERMIT_ACTION, taskKey: REVIEW_KEY, ttlMs: 60000 }).ok, true);
  eq('有效 Permit → 走 helper 返回 ok', await ports4.review(REVIEW_TASK), 'ok');
  ok('有效 Permit 调用了 runReview', cdp4.evs.some(e => /runReview/.test(e)));
  const used = store.list()[0];
  ok('Permit 已一次性消费（usedAt 有值 / uses=1）', !!used.usedAt && used.uses === 1, JSON.stringify(used));

  const evCount = cdp4.evs.length;
  eq('同一 Permit 第二次 → declined', await ports4.review(REVIEW_TASK), 'declined');
  eq('第二次 0 次新页面求值', cdp4.evs.length, evCount);

  // 动作/任务不符不消费、0 求值
  const storeBad = createPermitStore({ file: path.join(root, 'bad.json') });
  storeBad.grant({ action: 'social.reply', taskKey: REVIEW_KEY, ttlMs: 60000 });
  storeBad.grant({ action: REVIEW_PERMIT_ACTION, taskKey: 'u0:review:other', ttlMs: 60000 });
  const cdp5 = reviewCdp();
  const ports5 = createReviewPorts(cdp5, { log: () => {}, requirePermit: true, permitStore: storeBad });
  eq('动作/任务不符 → declined', await ports5.review(REVIEW_TASK), 'declined');
  eq('不符 0 次页面求值', cdp5.evs.length, 0);
  ok('不符的 Permit 未被消费', storeBad.list().every(p => !p.usedAt));
}

console.log('\n[3] discuss：严格 Permit 在第一次写入前消费；缺/已用拒绝');
{
  const cdp = discussCdp();
  const ports = createDiscussPorts(cdp, { text: '测试回复', pace: 0, log: () => {} });
  const rDefault = await ports.publish(DISCUSS_TASK);
  eq('默认仍按页面实际情况返回（no-editor → stalled）', rDefault && rDefault.event, 'stalled');
  ok('默认仍会碰页面', cdp.evs.length > 0);

  const cdp2 = discussCdp();
  const portsNoStore = createDiscussPorts(cdp2, { text: '测试回复', pace: 0, log: () => {}, requirePermit: true });
  const rNoStore = await portsNoStore.publish(DISCUSS_TASK);
  eq('requirePermit 但缺 store → declined', rNoStore && rNoStore.event, 'declined');
  eq('缺 store 0 次页面求值', cdp2.evs.length, 0);

  const root = tempDir('discuss-permit-');
  const file = path.join(root, 'permits.json');
  const store = createPermitStore({ file });
  const cdp3 = discussCdp();
  const ports3 = createDiscussPorts(cdp3, { text: '测试回复', pace: 0, log: () => {}, requirePermit: true, permitStore: store });
  const rNone = await ports3.publish(DISCUSS_TASK);
  eq('无 Permit → declined', rNone && rNone.event, 'declined');
  eq('无 Permit 0 次页面求值', cdp3.evs.length, 0);
  eq('无 Permit 0 次输入/鼠标', cdp3.sends.length, 0);

  store.grant({ action: DISCUSS_PERMIT_ACTION, taskKey: DISCUSS_KEY, ttlMs: 60000 });
  const rOk = await ports3.publish(DISCUSS_TASK);
  eq('有效 Permit 后按页面实际情况返回 stalled', rOk && rOk.event, 'stalled');
  ok('有效 Permit 后已触碰页面', cdp3.evs.length > 0);
  const used = store.list()[0];
  ok('discuss Permit 已一次性消费', !!used.usedAt && used.uses === 1, JSON.stringify(used));

  const evCount = cdp3.evs.length;
  const rSecond = await ports3.publish(DISCUSS_TASK);
  eq('同一 Permit 第二次 → declined', rSecond && rSecond.event, 'declined');
  eq('第二次 0 次新页面求值', cdp3.evs.length, evCount);
}

console.log('\n[4] 端口参数 fail-closed');
{
  for (const [label, fn] of [
    ['review requirePermit 非 boolean', () => createReviewPorts(reviewCdp(), { requirePermit: 'yes' })],
    ['review permitAction 空', () => createReviewPorts(reviewCdp(), { permitAction: '  ' })],
    ['review permitTaskKey 非函数', () => createReviewPorts(reviewCdp(), { permitTaskKey: 'x' })],
    ['discuss requirePermit 非 boolean', () => createDiscussPorts(discussCdp(), { requirePermit: 'yes' })],
    ['discuss permitAction 空', () => createDiscussPorts(discussCdp(), { permitAction: '  ' })],
    ['discuss permitTaskKey 非函数', () => createDiscussPorts(discussCdp(), { permitTaskKey: 'x' })]
  ]) {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    ok(label + ' → 创建即抛错', !!err && /TypeError/.test(String(err)), err ? String(err) : '未抛错');
  }
}

console.log('\n[5] runFramework 的 discuss 接线：显式 requirePermit 才传 store');
{
  const root = tempDir('discuss-wire-');
  const tasks = [{ ...DISCUSS_TASK }];
  const captured = [];
  const fakePorts = {
    async locate() { return 'found'; },
    async publish() { return { event: 'ok', value: {} }; },
    async verify() { return { event: 'ok', value: { ok: true } }; }
  };
  const deps = {
    connect: async () => ({ close() {} }),
    discover: async () => tasks.map(t => ({ ...t })),
    createDiscussPorts: (cdp, opts) => { captured.push(opts); return fakePorts; },
    createJournal: options => createJournal({ ...options, runsDir: path.join(root, 'runs') }),
    createObserver: () => ({ onEvent() {}, ok() { return true; }, render() { return ''; } })
  };
  const course = {
    name: '测试课程（离线）',
    config: { baseUrl: 'http://127.0.0.1:1/not-used', courseKey: 'TEST', policy: { submitUnitQuiz: 'human', pace: 0, maxPerRun: 99 } }
  };
  const permitFile = path.join(root, 'permits.json');
  const report = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'discuss', course,
    live: true, replyText: '测试回复',
    requirePermit: true, permitFile,
    deps
  });
  eq('discuss 端口收到 requirePermit=true', captured[0] && captured[0].requirePermit, true);
  ok('discuss 端口收到 permitStore（含 check/consume）',
    !!(captured[0] && captured[0].permitStore && typeof captured[0].permitStore.check === 'function' && typeof captured[0].permitStore.consume === 'function'));
  eq('discuss permitStore 使用指定文件', captured[0] && captured[0].permitStore && captured[0].permitStore.file, path.resolve(permitFile));
  eq('report.requirePermit=true', report.requirePermit, true);
  eq('report.permitFile=指定文件', report.permitFile, path.resolve(permitFile));

  const reportDefault = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'discuss', course,
    live: true, replyText: '测试回复',
    deps
  });
  ok('默认不传 requirePermit', captured[1] && !('requirePermit' in captured[1]));
  ok('默认不传 permitStore', captured[1] && !('permitStore' in captured[1]));
  eq('默认 report 无 requirePermit', reportDefault.requirePermit, undefined);
}

console.log('\n[6] CLI 参数 fail-closed（不连浏览器）');
{
  const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'bin/mooc.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000
  });
  const cases = [
    [['review', '--live', '--require-permit=1'], /--require-permit 是开关/],
    [['review', '--live', '--permit-file=x.json'], /只在 --require-permit 开启时有效/],
    [['run', '--task=discuss', '--live', '--dry', '--text=hi', '--require-permit=1'], /--require-permit 是开关/],
    [['run', '--task=discuss', '--live', '--dry', '--text=hi', '--permit-file=x.json'], /只在 --require-permit 开启时有效/]
  ];
  for (const [args, re] of cases) {
    const r = cli(args);
    ok(args.join(' ') + ` → 退出码 2（实际 ${r.status}）`, r.status === 2, (r.stderr || '').trim());
    ok(args.join(' ') + ' → 报错命中', re.test(String(r.stderr || '')), (r.stderr || '').trim());
    ok(args.join(' ') + ' → 未连接浏览器', !/即将执行/.test(String(r.stdout || '')), String(r.stdout || ''));
  }
}

cleanupAll();
console.log(`\n===== review-discuss-permit.test: ${pass} passed, ${fail} failed =====`);
if (fail) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
