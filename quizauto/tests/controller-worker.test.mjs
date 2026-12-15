/**
 * tests/controller-worker.test.mjs —— Phase 1B1 Controller 单 worker 接线（0 浏览器，离线）
 *
 * 覆盖任务卡 §4：
 *   1. 默认模式（不加 --controller）不创建 Controller / control.json；--dry 不建 Controller
 *   2. --controller 单 worker：入队 → claim → 执行 → complete（含 bin 接线与 runId/runDir 一致）
 *   3. 长任务执行期间 heartbeat 续租，租约不因任务时长误过期
 *   4. human / unit-quiz 任务 irreversible，租约过期不自动回队
 *   5. 执行失败 / 异常任务状态正确（failed / awaiting-human），不无限重试
 *   6. Controller 事件写入 journal（同一 runId），control.json 与 journal 同目录
 *   7. 无任务可领时安全退出
 *   8. 不修改 SafetyGate 行为，不绕过它（单元测验仍停在 awaiting-human）
 *
 * 跑：node tests/controller-worker.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createController,
  createJournal,
  readJsonl
} from '../../packages/control/index.mjs';
import {
  controllerModeEnabled,
  isIrreversibleTask,
  prepareControllerTasks,
  createControlledTaskRunner,
  runControlledTasks
} from '../../packages/control/worker.mjs';
import { createSafetyGate, ACTIONS } from '../../packages/safety/index.mjs';
import { runFramework } from '../../bin/mooc.mjs';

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
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (_) {
    return null;
  }
}
function findByName(dir, name) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...findByName(p, name));
    else if (e.name === name) out.push(p);
  }
  return out;
}
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
function makeClock(start = '2026-12-14T12:00:00.000Z') {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advance: ms => { t += ms; }
  };
}
function taskOf(controller, key) {
  return controller.snapshot().tasks.find(t => t.taskKey === key) || null;
}

const course = {
  name: '测试课程（离线）',
  config: {
    baseUrl: 'http://127.0.0.1:1/not-used',
    courseKey: 'TEST-COURSE',
    policy: { submitUnitQuiz: 'human', pace: 0, maxPerRun: 99 }
  }
};
function fakeCdp() {
  return { closed: false, close() { this.closed = true; } };
}
function okQuizPorts() {
  return {
    locate: () => 'found',
    read: () => 'ok',
    answer: () => ({ event: 'ok', answer: 'A' }),
    fill: () => 'ok',
    submit: () => 'ok',
    verify: () => 'ok'
  };
}
function frameworkDeps({ tasks, ports, runsDir, journals, controllers, controllerCalls }) {
  return {
    connect: async () => fakeCdp(),
    discover: async () => tasks.map(t => ({ ...t })),
    discoverUnitQuizzes: async () => tasks.map(t => ({ ...t })),
    createPorts: () => ports,
    createUnitQuizPorts: () => ports,
    createJournal: options => {
      const j = createJournal({ ...options, runsDir });
      if (journals) journals.push(j);
      return j;
    },
    createController: options => {
      if (controllerCalls) controllerCalls.n += 1;
      const c = createController({ ...options, warn: () => {} });
      if (controllers) controllers.push(c);
      return c;
    }
  };
}

/* ============================================================
 * [1] 默认模式 / --dry：不创建 Controller、不写 control.json
 * ============================================================ */
console.log('\n[1] 默认模式不创建 Controller / control.json；--dry 也不创建');
{
  eq('controllerModeEnabled 默认关闭', controllerModeEnabled({}), false);
  eq('controllerModeEnabled 仅 --controller 关闭', controllerModeEnabled({ enabled: false }), false);
  eq('controllerModeEnabled legacy 永不接', controllerModeEnabled({ enabled: true, engine: 'legacy' }), false);
  eq('controllerModeEnabled dry 不接', controllerModeEnabled({ enabled: true, dry: true }), false);
  eq('controllerModeEnabled framework 非 dry 才开', controllerModeEnabled({ enabled: true }), true);

  const root = tempDir('controller-worker-default-');
  const runsDir = path.join(root, 'runs');
  const stateFile = path.join(root, 'state.json');
  const journals = [];
  const controllerCalls = { n: 0 };
  const tasks = [{ unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'q1', submit: 'machine' }];

  const report = await runFramework({
    units: [1], max: 6, dry: false, pace: 0, task: 'lesson-quiz', stateFile,
    controller: false,
    course,
    deps: {
      ...frameworkDeps({ tasks, ports: okQuizPorts(), runsDir, journals, controllerCalls }),
      createController: options => {
        controllerCalls.n += 1;
        return createController({ ...options, warn: () => {} });
      }
    }
  });

  eq('默认模式 report.ok', report.ok, true);
  eq('默认模式 done=1', report.done, 1);
  eq('默认模式没有调用 createController', controllerCalls.n, 0);
  eq('默认模式无 control.json', findByName(root, 'control.json').length, 0);
  ok('默认模式仍写 journal 事件', !!journals[0] && fs.existsSync(journals[0].eventsFile));
  eq('默认模式 state.json 仍写 done', readJson(stateFile).done['u1:quiz:q1'].state, 'done');

  // --dry + --controller：也不建 Controller / control.json
  const dryRoot = tempDir('controller-worker-dry-');
  const dryRuns = path.join(dryRoot, 'runs');
  const dryCalls = { n: 0 };
  const dryReport = await runFramework({
    units: [1], max: 6, dry: true, pace: 0, task: 'lesson-quiz',
    stateFile: path.join(dryRoot, 'state.json'),
    controller: true,
    course,
    deps: {
      connect: async () => fakeCdp(),
      discover: async () => tasks,
      createPorts: () => okQuizPorts(),
      createJournal: options => createJournal({ ...options, runsDir: dryRuns }),
      createController: options => {
        dryCalls.n += 1;
        return createController({ ...options, warn: () => {} });
      }
    }
  });
  eq('dry report.dry=true', dryReport.dry, true);
  eq('dry + controller 不调用 createController', dryCalls.n, 0);
  eq('dry 无 control.json', findByName(dryRoot, 'control.json').length, 0);
}

/* ============================================================
 * [2] --controller 单 worker：入队 → claim → 执行 → complete
 * ============================================================ */
console.log('\n[2] --controller 单 worker：入队 → claim → 执行 → complete（bin 接线）');
{
  const root = tempDir('controller-worker-bin-');
  const runsDir = path.join(root, 'runs');
  const stateFile = path.join(root, 'state.json');
  const journals = [];
  const controllers = [];
  const tasks = [{ unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'q1', submit: 'machine' }];

  const report = await runFramework({
    units: [1], max: 6, dry: false, pace: 0, task: 'lesson-quiz', stateFile,
    controller: true,
    course,
    deps: frameworkDeps({
      tasks, ports: okQuizPorts(), runsDir, journals, controllers, controllerCalls: { n: 0 }
    })
  });

  const journal = journals[0];
  const controller = controllers[0];
  eq('controller report.ok', report.ok, true);
  eq('controller done=1', report.done, 1);
  eq('controller 模式被标记', !!report.controller, true);
  eq('Controller 与 journal 同一 runId', controller.runId, journal.runId);
  eq('control.json 在 journal 同目录', controller.stateFile, path.join(journal.runDir, 'control.json'));
  ok('control.json 已落盘', fs.existsSync(controller.stateFile));
  eq('control.json runId', readJson(controller.stateFile).runId, journal.runId);
  const task = taskOf(controller, 'u1:quiz:q1');
  eq('任务状态 done', task.status, 'done');
  eq('任务 attempts=1', task.attempts, 1);
  eq('任务 owner=worker-1', task.owner, 'worker-1');
  eq('report 带 controller.runId', report.controller.runId, journal.runId);
  eq('report 入队 added=1', report.controller.enqueued.added, 1);
  eq('state.json 仍写 done', readJson(stateFile).done['u1:quiz:q1'].state, 'done');
  ok('report 结果 key/state', report.results.some(r => r.key === 'u1:quiz:q1' && r.state === 'done'));
}

/* ============================================================
 * [3] 长任务 heartbeat 续租
 * ============================================================ */
console.log('\n[3] 长任务执行期间 heartbeat 续租，租约不误过期');
{
  const dir = tempDir('controller-worker-heartbeat-');
  const events = [];
  const controller = createController({
    runId: 'r-worker-heartbeat',
    dir,
    leaseTtlMs: 300,
    onEvent: e => events.push(e),
    warn: () => {}
  });
  let initialLease = null;
  let midLease = null;
  let midExpired = null;
  const runTask = async task => {
    initialLease = task.leaseExpiresAt;
    await sleep(200);
    const mid = taskOf(controller, task.taskKey);
    midLease = mid && mid.leaseExpiresAt;
    midExpired = await controller.expireLeases();
    await sleep(200);
    return { state: 'done' };
  };
  const summary = await runControlledTasks({
    controller,
    tasks: [{ unit: 1, type: 'video', cid: 'v1' }],
    workerId: 'w-heartbeat',
    runTask,
    heartbeatIntervalMs: 40
  });

  eq('长任务最终 done', summary.done, 1);
  ok('执行期间有 heartbeat', summary.heartbeats > 0, `count=${summary.heartbeats}`);
  ok('heartbeat 续租：leaseExpiresAt 被顺延',
    !!initialLease && !!midLease && Date.parse(midLease) > Date.parse(initialLease),
    `initial=${initialLease} mid=${midLease}`);
  eq('任务中途 expireLeases 不回收', midExpired && midExpired.count, 0);
  eq('长任务最终无错误', summary.errors, []);
  eq('controller 最终 done', taskOf(controller, 'u1:video:v1').status, 'done');
  ok('journal 侧事件有 task.heartbeat', events.some(e => e.type === 'task.heartbeat'));
}

/* ============================================================
 * [4] human / unit-quiz 不可逆；过期不自动回队
 * ============================================================ */
console.log('\n[4] human / unit-quiz 任务 irreversible，过期不自动回队');
{
  const tasks = [
    { unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'machine', submit: 'machine' },
    { unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'human', submit: 'human' },
    { unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'unit', submit: 'human' }
  ];
  const prep = prepareControllerTasks({ tasks, state: {}, policy: {} });
  const byCid = cid => prep.pending.find(t => t.cid === cid);
  eq('随堂 machine 不标 irreversible', byCid('machine').irreversible, false);
  eq('submit=human 标 irreversible', byCid('human').irreversible, true);
  eq('kind=unit-quiz 标 irreversible', byCid('unit').irreversible, true);
  eq('isIrreversibleTask unit-quiz', isIrreversibleTask({ kind: 'unit-quiz' }), true);
  eq('isIrreversibleTask submit=human', isIrreversibleTask({ submit: 'human' }), true);
  eq('isIrreversibleTask 普通 machine', isIrreversibleTask({ submit: 'machine' }), false);

  const dir = tempDir('controller-worker-irreversible-');
  const clock = makeClock();
  const controller = createController({
    runId: 'r-worker-irreversible',
    dir,
    leaseTtlMs: 1000,
    now: clock.now,
    warn: () => {}
  });
  await controller.enqueue(prep.pending);
  const claimed = [];
  for (let i = 0; i < 3; i++) claimed.push(await controller.claim('w1'));
  const tMachine = claimed.find(t => t.cid === 'machine');
  const tHuman = claimed.find(t => t.cid === 'human');
  const tUnit = claimed.find(t => t.cid === 'unit');
  ok('三条任务都被领取', !!tMachine && !!tHuman && !!tUnit);
  eq('human 任务 claim 后不可逆', tHuman.irreversible, true);
  eq('unit-quiz 任务 claim 后不可逆', tUnit.irreversible, true);
  eq('普通任务 claim 后仍可重试', tMachine.irreversible, false);
  await controller.complete(tMachine.taskKey, 'w1', { state: 'done' });

  clock.advance(1000);   // 只让两条不可逆任务过期
  const expired = await controller.expireLeases();
  eq('到期回收 2 条', expired.count, 2);
  eq('submit=human → awaiting-human', taskOf(controller, 'u1:quiz:human').status, 'awaiting-human');
  eq('kind=unit-quiz → awaiting-human', taskOf(controller, 'u1:quiz:unit').status, 'awaiting-human');
  eq('不可逆任务未回队', controller.snapshot().counts.queued, 0);
  eq('不可逆任务不会被再次 claim', await controller.claim('w2'), null);
  eq('过期后仍等人工', taskOf(controller, 'u1:quiz:unit').reason, 'lease-expired:irreversible');
}

/* ============================================================
 * [5] 失败 / 异常：状态正确、不无限重试
 * ============================================================ */
console.log('\n[5] 执行失败/异常任务状态正确（failed/awaiting-human），不无限重试');
{
  const dir = tempDir('controller-worker-fail-');
  const events = [];
  const controller = createController({
    runId: 'r-worker-fail',
    dir,
    leaseTtlMs: 5000,
    onEvent: e => events.push(e),
    warn: () => {}
  });
  const tasks = [
    { unit: 1, type: 'quiz', cid: 'boom' },
    { unit: 1, type: 'quiz', cid: 'bad' },
    { unit: 1, type: 'quiz', cid: 'human' },
    { unit: 1, type: 'quiz', cid: 'ok' },
    { unit: 1, type: 'quiz', cid: 'weird' }
  ];
  let calls = 0;
  const runTask = async task => {
    calls += 1;
    if (task.cid === 'boom') throw new Error('runTask 爆炸');
    if (task.cid === 'bad') return { state: 'failed', reason: 'bad-answer' };
    if (task.cid === 'human') return { state: 'awaiting-human' };
    if (task.cid === 'ok') return { state: 'done' };
    return { state: 'nonsense' };   // 未知结果 fail-closed
  };
  const summary = await runControlledTasks({
    controller,
    tasks,
    workerId: 'w-fail',
    runTask,
    heartbeatIntervalMs: 1000
  });

  eq('每个任务只执行一次（不无限重试）', calls, 5);
  eq('total=5', summary.total, 5);
  eq('done=1', summary.done, 1);
  eq('awaitingHuman=1', summary.awaitingHuman, 1);
  eq('failed=3（含异常与未知结果）', summary.failed, 3);
  eq('summary.ok=false', summary.ok, false);
  eq('抛错任务 → failed', taskOf(controller, 'u1:quiz:boom').status, 'failed');
  eq('抛错原因保留', taskOf(controller, 'u1:quiz:boom').reason, 'runTask 爆炸');
  eq('失败结果 → failed', taskOf(controller, 'u1:quiz:bad').status, 'failed');
  eq('失败原因保留', taskOf(controller, 'u1:quiz:bad').reason, 'bad-answer');
  eq('awaiting-human 不当作 failed', taskOf(controller, 'u1:quiz:human').status, 'awaiting-human');
  eq('成功任务 done', taskOf(controller, 'u1:quiz:ok').status, 'done');
  eq('未知结果 fail-closed → failed', taskOf(controller, 'u1:quiz:weird').status, 'failed');
  eq('每个任务 attempts 都是 1', tasks.every(t => taskOf(controller, t.taskKey || `u${t.unit}:${t.type}:${t.cid}`).attempts === 1), true);
  eq('失败后没有可再领任务', await controller.claim('w-fail'), null);
  ok('发出 task.failed 事件', events.some(e => e.type === 'task.failed'));
  ok('发出 task.awaiting-human 事件', events.some(e => e.type === 'task.awaiting-human'));
}

/* ============================================================
 * [6] 事件写 journal；runId/目录一致
 * ============================================================ */
console.log('\n[6] Controller 事件写入 journal，runId/runDir 一致');
{
  const root = tempDir('controller-worker-journal-');
  const runId = 'r-worker-journal';
  const journal = createJournal({ runId, runsDir: root, warn: () => {} });
  journal.start();
  const controller = createController({
    runId,
    dir: journal.runDir,
    leaseTtlMs: 5000,
    onEvent: e => journal.event(e),
    warn: () => {}
  });
  const tasks = [
    { unit: 1, type: 'quiz', cid: 'j1' },
    { unit: 1, type: 'quiz', cid: 'j2' }
  ];
  let n = 0;
  const summary = await runControlledTasks({
    controller,
    tasks,
    workerId: 'w-journal',
    heartbeatIntervalMs: 1000,
    runTask: async () => {
      n += 1;
      return n === 1 ? { state: 'done' } : { state: 'failed', reason: 'journal-fail' };
    }
  });
  journal.finish({
    ok: summary.ok,
    total: summary.total,
    done: summary.done,
    failed: summary.failed,
    awaitingHuman: summary.awaitingHuman,
    paused: summary.paused
  });

  eq('Controller runId = journal runId', controller.runId, journal.runId);
  eq('control.json 与 run.json 同目录', path.dirname(controller.stateFile), path.dirname(journal.runFile));
  ok('control.json 已落盘', fs.existsSync(controller.stateFile));
  const read = readJsonl(journal.eventsFile);
  const types = new Set(read.items.map(e => e.type));
  for (const type of ['task.enqueued', 'task.leased', 'task.started', 'task.completed', 'task.failed']) {
    ok(`journal 记录 ${type}`, types.has(type));
  }
  eq('journal 事件无坏行', read.badLines, 0);
  ok('journal 每行 runId 都是同一个', read.items.length > 0 && read.items.every(e => e.runId === runId));
  eq('run.json runId', readJson(journal.runFile).runId, runId);
}

/* ============================================================
 * [7] 无任务安全退出
 * ============================================================ */
console.log('\n[7] 无任务可领时安全退出');
{
  const dir = tempDir('controller-worker-empty-');
  const controller = createController({
    runId: 'r-worker-empty', dir, leaseTtlMs: 5000, warn: () => {}
  });
  let calls = 0;
  const summary = await runControlledTasks({
    controller,
    tasks: [],
    workerId: 'w-empty',
    runTask: async () => { calls += 1; return { state: 'done' }; }
  });
  eq('无任务 total=0', summary.total, 0);
  eq('无任务未执行 runTask', calls, 0);
  eq('无任务 summary.ok=true', summary.ok, true);
  eq('无任务无错误', summary.errors, []);
  ok('空队列不写 control.json（没有写入必要）', !fs.existsSync(controller.stateFile));

  const prep = prepareControllerTasks({
    tasks: [{ unit: 1, type: 'quiz', cid: 'done-one' }],
    state: { done: { 'u1:quiz:done-one': { state: 'done' } } },
    policy: {}
  });
  eq('全部已完成 → 不入队任何任务', prep.pending, []);
  eq('skippedDone=1（state 跳过语义不变）', prep.skippedDone, 1);
}

/* ============================================================
 * [8] 不修改 SafetyGate 行为，不绕过它
 * ============================================================ */
console.log('\n[8] SafetyGate 行为不变、Controller 路径不绕过它');
{
  // (a) SafetyGate 本身：单元测验提交仍永远拒绝，拒绝时执行体一次都不跑
  const safetyEvents = [];
  const gate = createSafetyGate({ log: e => safetyEvents.push(e) });
  let executed = 0;
  const decision = await gate.act(
    ACTIONS.QUIZ_SUBMIT,
    { task: { kind: 'unit-quiz', submit: 'human' }, unitQuiz: true },
    async () => { executed += 1; return 'clicked'; }
  );
  eq('SafetyGate 仍拒绝单元测验提交', decision.blocked, true);
  eq('拒绝时执行体未调用', executed, 0);
  eq('拒绝规则仍是 IL-02', decision.ruleId, 'IL-02');

  // (b) Controller 路径：单元测验任务经 FSM 走到 submit，端口里调用 SafetyGate；
  //     被拒绝 → declined → awaiting-human。worker 不摘掉 task.kind/submit，也不自动提交。
  const dir = tempDir('controller-worker-safety-');
  const controller = createController({
    runId: 'r-worker-safety', dir, leaseTtlMs: 5000, warn: () => {}
  });
  const task = { unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'safe', submit: 'human' };
  const prep = prepareControllerTasks({ tasks: [task], state: {}, policy: {} });
  eq('准备入队时已标 irreversible', prep.pending[0].irreversible, true);

  let gateCalls = 0;
  let bodyCalls = 0;
  const safetyPorts = {
    locate: () => 'found',
    read: () => 'ok',
    answer: () => ({ event: 'ok', answer: 'A' }),
    fill: () => 'ok',
    submit: async t => {
      gateCalls += 1;
      const out = await gate.act(
        ACTIONS.QUIZ_SUBMIT,
        { task: t, unitQuiz: t.kind === 'unit-quiz' },
        async () => { bodyCalls += 1; return 'ok'; }
      );
      return out && out.blocked ? 'declined' : 'ok';
    },
    verify: () => 'ok'
  };
  const baseRunTask = createControlledTaskRunner({
    ports: safetyPorts,
    policy: { pace: 0, retries: 0, submitUnitQuiz: 'human' },
    onEvent: () => {}
  });
  let seenTask = null;
  const runTask = async t => {
    seenTask = t;
    return baseRunTask(t);
  };
  const summary = await runControlledTasks({
    controller,
    tasks: prep.pending,
    workerId: 'w-safe',
    runTask,
    heartbeatIntervalMs: 1000
  });

  eq('Controller 路径调用了 SafetyGate', gateCalls, 1);
  eq('危险执行体仍然 0 次', bodyCalls, 0);
  eq('单元测验停在 awaiting-human', summary.awaitingHuman, 1);
  eq('controller 任务状态 awaiting-human', taskOf(controller, 'u1:quiz:safe').status, 'awaiting-human');
  eq('worker 未摘掉 kind', seenTask && seenTask.kind, 'unit-quiz');
  eq('worker 未摘掉 submit=human', seenTask && seenTask.submit, 'human');
  eq('worker 保留 irreversible 标记', seenTask && seenTask.irreversible, true);
}

for (const d of temps) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* 清理失败不影响测试结论 */ }
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（Phase 1B1：Controller 单 worker / 心跳 / 不可逆 / 事件，0 浏览器）');
}
