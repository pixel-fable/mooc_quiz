/**
 * tests/permit-runtime.test.mjs —— Phase 3F 子任务 B：CLI/Controller 的 opt-in Permit 运行时接线（0 浏览器）
 *
 * 守住：
 *   1. 默认（不传 --require-permit / runFramework 不传 requirePermit）：不创建、不传 permitStore，
 *      auto 单元测验仍按原行为（无 Permit 也可提交一次），report 不带 Permit 字段；
 *   2. 显式 requirePermit=true：才创建 permitStore 并传给 createUnitQuizPorts，默认文件 =
 *      packages/control/permits.mjs 的 DEFAULT_PERMIT_FILE；--permit-file=<path> 可覆盖；
 *   3. 缺 permit → 拒绝（declined / awaiting-human），0 预检 DOM、0 点击、0 次「开始测验」；
 *   4. 有效 permit → 只放行一次并一次性消费；再次运行用同一 permit → 拒绝且不再点击；
 *   5. 过期 / 已用 / 动作不符 / 任务不符 → 拒绝，不消费、不点击；
 *   6. --controller 路径透传同一 permitStore（同一份端口 opts），worker/controller 语义不变；
 *   7. runFramework 参数与 CLI 解析非法值 fail-closed（抛错/非 0 退出），不静默降级/不连浏览器；
 *   8. 不自动开始、不自动重试（提交表达式里没有「开始测验」点击；第二次 submit 不再读 DOM）。
 *
 * 跑（cwd=quizauto）：node tests/permit-runtime.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ACTIONS, RULE_IDS } from '../../packages/safety/rules.mjs';
import { createPermitStore, DEFAULT_PERMIT_FILE } from '../../packages/control/permits.mjs';
import { createUnitQuizPorts } from '../../packages/site-icourse163/unitquiz.mjs';
import { createJournal, createController } from '../../packages/control/index.mjs';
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
const logsOf = logs => logs.join(' | ');

const temps = [];
function tempDir(prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; }
function cleanupAll() { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } }

const course = {
  name: '测试课程（离线）',
  config: {
    baseUrl: 'http://127.0.0.1:1/not-used',
    courseKey: 'TEST',
    policy: { submitUnitQuiz: 'human', pace: 0, maxPerRun: 99 }
  }
};
const unitTask = (extra = {}) => ({
  unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'u1q', title: 'Unit 1', submit: 'human', ...extra
});
const TASK_KEY = 'u1:quiz:u1q';
const PERMIT_ACTION = ACTIONS.QUIZ_SUBMIT;

/** 假 cdp：只回答提交/预检需要的表达式；记录所有 ev 表达式（含是否点过「开始测验」） */
function trackedCdp({ precheck = { blocks: 2, missFill: 0, missPick: 0 } } = {}) {
  const exprs = [];
  const cdp = {
    exprs,
    async ev(expr) {
      exprs.push(expr);
      if (expr.includes('missFill') && expr.includes('u-questionItem')) return JSON.stringify(precheck);
      if (expr.includes('NO_SUBMIT')) return 'OK';
      if (expr.includes('NO_CONFIRM')) return 'NO_MODAL';
      return 1;
    },
    async waitFor() { return { ok: true }; },
    async send() { return {}; },
    async clickText() { return 'OK'; },
    async rows() { return []; },
    async blockInfo() { return []; },
    async close() {}
  };
  return cdp;
}
const clickCount = exprs => exprs.filter(e => e.includes('NO_SUBMIT')).length;
const precheckCount = exprs => exprs.filter(e => e.includes('missFill') && e.includes('u-questionItem')).length;
const startClicks = exprs => exprs.filter(e => /开始测验|开始答题|j-startBtn|j-agreeCt|#agreeCheck/.test(e)).length;

/** 假端口（不碰 permitStore），用于仅检验接线/默认文件 */
function fakePorts() {
  return {
    locate: () => 'found',
    read: () => ({ event: 'ok', question: { blocks: [{ i: 0 }] } }),
    answer: () => ({ event: 'ok', answer: 'A' }),
    fill: () => 'ok',
    submit: () => 'ok',
    verify: () => 'ok'
  };
}

/** 真 unitquiz 端口（submit 真走 permit 门），其余工序用桩避免浏览器 DOM */
function realPermitPorts(cdp, opts) {
  // 保留 runFramework 传入的 log，接线测试才能断言 Permit 审计日志。
  const real = createUnitQuizPorts(cdp, { ...opts, pace: 0 });
  return {
    ...real,
    locate: () => 'found',
    read: () => ({ event: 'ok', question: { blocks: [{ i: 0 }] } }),
    answer: () => ({ event: 'ok', answer: 'A' }),
    fill: () => 'ok',
    verify: () => 'ok'
  };
}

function depsFor({ tasks, root, captured, cdp, makePorts }) {
  return {
    connect: async () => cdp,
    discover: async () => tasks.map(t => ({ ...t })),
    discoverUnitQuizzes: async () => tasks.map(t => ({ ...t })),
    createPorts: (c, opts) => {
      if (captured) captured.push({ port: 'ports', ...opts });
      return fakePorts();
    },
    createUnitQuizPorts: (c, opts) => {
      if (captured) captured.push({ port: 'unitquiz', ...opts });
      return makePorts ? makePorts(c, opts) : fakePorts();
    },
    createJournal: options => createJournal({ ...options, runsDir: path.join(root, 'runs') }),
    createController: options => createController({ ...options, warn: () => {} }),
    createObserver: () => ({ onEvent() {}, ok() { return true; }, render() { return ''; } })
  };
}

/** 捕获 runFramework 期间的 console.log，便于断言审计日志 */
async function withLogs(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    return { result: await fn(), logs };
  } finally {
    console.log = orig;
  }
}

function writePermitFile(file, permits) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), permits }, null, 2) + '\n', 'utf8');
}
function readPermitFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).permits;
}

/** 跑一轮 auto unit-quiz（真 permit 端口），返回 report/cdp/captured */
async function runUnitFramework(extra = {}) {
  const root = extra.root || tempDir('permit-runtime-run-');
  const cdp = extra.cdp || trackedCdp();
  const captured = extra.captured || [];
  const tasks = extra.tasks || [unitTask()];
  const report = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz', submitMode: 'auto',
    stateFile: path.join(root, 'state.json'), course,
    ...extra.options,
    deps: depsFor({ tasks, root, captured, cdp, makePorts: extra.makePorts === undefined ? realPermitPorts : extra.makePorts })
  });
  return { report, cdp, captured };
}

console.log('\n[1] 默认行为不变：不传 requirePermit 不创建/不传 permitStore，auto 仍无需 Permit');
{
  const { report, cdp, captured } = await runUnitFramework();
  const uq = captured.find(x => x.port === 'unitquiz');
  ok('默认运行创建了 unit-quiz 端口', !!uq);
  eq('默认端口收到 submitMode=auto', uq && uq.submitMode, 'auto');
  ok('默认不传 requirePermit', uq && !('requirePermit' in uq));
  ok('默认不传 permitStore', uq && !('permitStore' in uq));
  eq('默认 report 无 requirePermit 字段', report.requirePermit, undefined);
  eq('默认 report 无 permitFile 字段', report.permitFile, undefined);
  eq('默认 auto 单元测验无 Permit 也提交成功 → done', report.done, 1);
  eq('默认提交点击 1 次', clickCount(cdp.exprs), 1);
  eq('默认预检 1 次', precheckCount(cdp.exprs), 1);
  eq('默认没有「开始测验」点击', startClicks(cdp.exprs), 0);
}

console.log('\n[2] 显式 requirePermit=true：才创建 store 并传给 createUnitQuizPorts；缺 permit 拒绝');
{
  const root = tempDir('permit-runtime-require-');
  const permitFile = path.join(root, 'permits.json');
  const cdp = trackedCdp();
  const captured = [];
  const { result: run, logs } = await withLogs(() => runUnitFramework({
    root, cdp, captured,
    options: { requirePermit: true, permitFile }
  }));
  const report = run.report;
  const uq = captured.find(x => x.port === 'unitquiz');
  eq('端口收到 requirePermit=true', uq && uq.requirePermit, true);
  ok('端口收到 permitStore（含 check/consume）',
    !!(uq && uq.permitStore && typeof uq.permitStore.check === 'function' && typeof uq.permitStore.consume === 'function'));
  eq('permitStore 使用 --permit-file 指定文件', uq && uq.permitStore && uq.permitStore.file, path.resolve(permitFile));
  eq('report.requirePermit=true', report.requirePermit, true);
  eq('report.permitFile=解析后的绝对路径', report.permitFile, path.resolve(permitFile));
  eq('缺 permit：submit declined → awaiting-human', report.awaitingHuman, 1);
  eq('缺 permit：done=0', report.done, 0);
  eq('缺 permit：results[0].state=awaiting-human', report.results[0] && report.results[0].state, 'awaiting-human');
  eq('缺 permit：0 次预检 DOM（直接拒绝）', precheckCount(cdp.exprs), 0);
  eq('缺 permit：0 次提交点击', clickCount(cdp.exprs), 0);
  eq('缺 permit：0 次「开始测验」点击（不自动开始）', startClicks(cdp.exprs), 0);
  eq('缺 permit：不创建/不写 permit 文件', fs.existsSync(permitFile), false);
  ok('日志写明已要求 Permit 及文件', logs.some(l => /Permit：已要求/.test(l) && l.includes(path.resolve(permitFile))), logsOf(logs));
  ok('日志带 AUTO-PERMIT-01 且说明缺少有效 Permit',
    logs.some(l => l.includes(RULE_IDS.AUTO_PERMIT_REQUIRED) && /缺少有效 Permit/.test(l)), logsOf(logs));
  ok('缺 permit 不产生已消费日志', !logs.some(l => /已一次性消费/.test(l)), logsOf(logs));

  // 不给 --permit-file 时使用 DEFAULT_PERMIT_FILE（fakePorts 不触碰 store，只验文件路径）
  const rootDefault = tempDir('permit-runtime-default-file-');
  const capturedDefault = [];
  const { result: runDefault, logs: logsDefault } = await withLogs(() => runUnitFramework({
    root: rootDefault, cdp: trackedCdp(), captured: capturedDefault,
    options: { requirePermit: true }, makePorts: fakePorts
  }));
  const reportDefault = runDefault.report;
  const uqDefault = capturedDefault.find(x => x.port === 'unitquiz');
  eq('默认 permitFile=DEFAULT_PERMIT_FILE', uqDefault && uqDefault.permitStore && uqDefault.permitStore.file, DEFAULT_PERMIT_FILE);
  eq('report.permitFile=DEFAULT_PERMIT_FILE', reportDefault.permitFile, DEFAULT_PERMIT_FILE);
  eq('默认文件 + 假端口：仍按原流程 done', reportDefault.done, 1);
  ok('日志带默认文件绝对路径', logsDefault.some(l => l.includes(DEFAULT_PERMIT_FILE)), logsOf(logsDefault));
}

console.log('\n[3] 有效 permit：只放行一次并一次性消费；第二次拒绝且不再点击');
{
  const root = tempDir('permit-runtime-valid-');
  const permitFile = path.join(root, 'permits.json');
  const store = createPermitStore({ file: permitFile });
  eq('grant 有效 permit 成功', store.grant({ action: PERMIT_ACTION, taskKey: TASK_KEY, ttlMs: 60000 }).ok, true);

  const cdp1 = trackedCdp();
  const captured1 = [];
  const { result: run1, logs: logs1 } = await withLogs(() => runUnitFramework({
    root, cdp: cdp1, captured: captured1,
    options: { requirePermit: true, permitFile }
  }));
  const report1 = run1.report;
  eq('有效 permit：第 1 次 submit ok → done', report1.done, 1);
  eq('有效 permit：第 1 次点击提交 1 次', clickCount(cdp1.exprs), 1);
  eq('有效 permit：第 1 次预检 1 次', precheckCount(cdp1.exprs), 1);
  eq('有效 permit：第 1 次 no「开始测验」点击', startClicks(cdp1.exprs), 0);
  ok('permit 一次性消费（usedAt 有值 / uses=1）',
    (() => { const p = readPermitFile(permitFile)[0]; return p && p.usedAt && p.uses === 1; })(),
    JSON.stringify(readPermitFile(permitFile)[0]));
  eq('消费后 store.check=already-used',
    createPermitStore({ file: permitFile }).check({ action: PERMIT_ACTION, taskKey: TASK_KEY }).reason, 'already-used');
  ok('日志记录 Permit 已一次性消费', logs1.some(l => /已一次性消费/.test(l)), logsOf(logs1));

  // 同一 permit 第二次运行（新 store 从文件加载已用状态）→ 拒绝、0 DOM、0 点击
  const root2 = tempDir('permit-runtime-valid-second-');
  const cdp2 = trackedCdp();
  const captured2 = [];
  const { result: run2, logs: logs2 } = await withLogs(() => runUnitFramework({
    root: root2, cdp: cdp2, captured: captured2,
    options: { requirePermit: true, permitFile }
  }));
  const report2 = run2.report;
  eq('已用 permit 第 2 次：declined → awaiting-human', report2.awaitingHuman, 1);
  eq('已用 permit 第 2 次：done=0', report2.done, 0);
  eq('已用 permit 第 2 次：0 次预检 DOM', precheckCount(cdp2.exprs), 0);
  eq('已用 permit 第 2 次：0 次点击', clickCount(cdp2.exprs), 0);
  eq('已用 permit 第 2 次：0 次「开始测验」点击', startClicks(cdp2.exprs), 0);
  eq('已用 permit 未被再次消费（uses 仍 1）', readPermitFile(permitFile)[0].uses, 1);
  ok('日志带 already-used 且未再消费',
    logs2.some(l => /缺少有效 Permit/.test(l) && /already-used/.test(l)) && !logs2.some(l => /Permit 已一次性消费/.test(l)),
    logsOf(logs2));
}

console.log('\n[4] 过期 / 已用 / 动作不符 / 任务不符 → 拒绝，不消费、0 点击');
{
  // 过期
  {
    const root = tempDir('permit-runtime-expired-');
    const permitFile = path.join(root, 'permits.json');
    writePermitFile(permitFile, [{
      id: 'p-expired', action: PERMIT_ACTION, taskKey: TASK_KEY, grantedBy: 'human',
      grantedAt: new Date(Date.now() - 120000).toISOString(),
      expiresAt: new Date(Date.now() - 60000).toISOString(),
      usedAt: null, uses: 0, maxUses: 1, revokedAt: null
    }]);
    const { report, cdp } = await runUnitFramework({ root, options: { requirePermit: true, permitFile } });
    eq('过期 permit：declined → awaiting-human', [report.awaitingHuman, report.done], [1, 0]);
    eq('过期 permit：0 次预检 DOM', precheckCount(cdp.exprs), 0);
    eq('过期 permit：0 次点击', clickCount(cdp.exprs), 0);
    eq('过期 permit：未被消费（uses 仍 0）', readPermitFile(permitFile)[0].uses, 0);
  }
  // 已用（外部先消费）
  {
    const root = tempDir('permit-runtime-used-');
    const permitFile = path.join(root, 'permits.json');
    const store = createPermitStore({ file: permitFile });
    store.grant({ action: PERMIT_ACTION, taskKey: TASK_KEY, ttlMs: 60000 });
    eq('外部预消费成功', store.consume({ action: PERMIT_ACTION, taskKey: TASK_KEY }).ok, true);
    const { report, cdp } = await runUnitFramework({ root, options: { requirePermit: true, permitFile } });
    eq('已用 permit：declined → awaiting-human', [report.awaitingHuman, report.done], [1, 0]);
    eq('已用 permit：0 次点击', clickCount(cdp.exprs), 0);
    eq('已用 permit：uses 仍 1', readPermitFile(permitFile)[0].uses, 1);
  }
  // 动作不符（只发了 quiz.start）
  {
    const root = tempDir('permit-runtime-action-');
    const permitFile = path.join(root, 'permits.json');
    const store = createPermitStore({ file: permitFile });
    store.grant({ action: ACTIONS.QUIZ_START, taskKey: TASK_KEY, ttlMs: 60000 });
    const { report, cdp } = await runUnitFramework({ root, options: { requirePermit: true, permitFile } });
    eq('动作不符：declined → awaiting-human', [report.awaitingHuman, report.done], [1, 0]);
    eq('动作不符：0 次点击', clickCount(cdp.exprs), 0);
    eq('动作不符：未被消费（uses 仍 0）', readPermitFile(permitFile)[0].uses, 0);
  }
  // 任务不符（许可发给 Unit 2）
  {
    const root = tempDir('permit-runtime-task-');
    const permitFile = path.join(root, 'permits.json');
    const store = createPermitStore({ file: permitFile });
    store.grant({ action: PERMIT_ACTION, taskKey: 'u2:quiz:u2q', ttlMs: 60000 });
    const { report, cdp } = await runUnitFramework({ root, options: { requirePermit: true, permitFile } });
    eq('任务不符：declined → awaiting-human', [report.awaitingHuman, report.done], [1, 0]);
    eq('任务不符：0 次点击', clickCount(cdp.exprs), 0);
    eq('任务不符：未被消费（uses 仍 0）', readPermitFile(permitFile)[0].uses, 0);
  }
}

console.log('\n[5] --controller 路径透传同一 permitStore；worker/controller 语义不变');
{
  // 有有效 permit：controller + auto → 提交一次并消费
  const root = tempDir('permit-runtime-controller-valid-');
  const permitFile = path.join(root, 'permits.json');
  const store = createPermitStore({ file: permitFile });
  eq('controller：grant 成功', store.grant({ action: PERMIT_ACTION, taskKey: TASK_KEY, ttlMs: 60000 }).ok, true);
  const cdp = trackedCdp();
  const captured = [];
  const { result: run, logs } = await withLogs(() => runUnitFramework({
    root, cdp, captured,
    options: { requirePermit: true, permitFile, controller: true }
  }));
  const report = run.report;
  const uq = captured.find(x => x.port === 'unitquiz');
  eq('controller：端口收到 requirePermit=true', uq && uq.requirePermit, true);
  ok('controller：端口收到同一 permitStore',
    !!(uq && uq.permitStore && uq.permitStore.file === path.resolve(permitFile) && typeof uq.permitStore.check === 'function'));
  ok('controller：确实走了 controller（有 runId）', !!(report.controller && report.controller.runId), JSON.stringify(report.controller));
  eq('controller：有效 permit → done=1', report.done, 1);
  eq('controller：results[0].state=done', report.results[0] && report.results[0].state, 'done');
  eq('controller：点击 1 次', clickCount(cdp.exprs), 1);
  eq('controller：no「开始测验」点击', startClicks(cdp.exprs), 0);
  eq('controller：permit 已一次性消费（uses=1）', readPermitFile(permitFile)[0].uses, 1);
  ok('controller：日志记录已一次性消费', logs.some(l => /已一次性消费/.test(l)), logsOf(logs));

  // 无 permit：controller + auto + requirePermit → 拒绝，不再点击
  const root2 = tempDir('permit-runtime-controller-missing-');
  const cdp2 = trackedCdp();
  const captured2 = [];
  const missing = await withLogs(() => runUnitFramework({
    root: root2, cdp: cdp2, captured: captured2,
    options: { requirePermit: true, permitFile: path.join(root2, 'none.json'), controller: true }
  }));
  const report2 = missing.result.report;
  eq('controller 缺 permit：awaiting-human=1 / done=0', [report2.awaitingHuman, report2.done], [1, 0]);
  eq('controller 缺 permit：results[0].state=awaiting-human', report2.results[0] && report2.results[0].state, 'awaiting-human');
  eq('controller 缺 permit：0 次点击', clickCount(cdp2.exprs), 0);
  ok('controller 缺 permit：仍走了 controller', !!(report2.controller && report2.controller.runId), JSON.stringify(report2.controller));

  // controller 默认（不传 requirePermit）：不传 permitStore，auto 照旧提交
  const root3 = tempDir('permit-runtime-controller-default-');
  const cdp3 = trackedCdp();
  const captured3 = [];
  const { report: report3 } = await runUnitFramework({ root: root3, cdp: cdp3, captured: captured3, options: { controller: true } });
  const uq3 = captured3.find(x => x.port === 'unitquiz');
  ok('controller 默认：不传 requirePermit', uq3 && !('requirePermit' in uq3));
  ok('controller 默认：不传 permitStore', uq3 && !('permitStore' in uq3));
  eq('controller 默认：auto 无需 Permit → done=1', report3.done, 1);
  eq('controller 默认：点击 1 次', clickCount(cdp3.exprs), 1);
}

console.log('\n[6] runFramework 参数守卫：非法/半配置一律抛错，不静默降级、不连浏览器');
{
  async function frameworkRejects(label, options, re) {
    let err = null;
    try {
      await runFramework({
        units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz', submitMode: 'auto',
        stateFile: path.join(tempDir('permit-runtime-invalid-'), 'state.json'), course,
        ...options,
        deps: { connect: async () => { throw new Error('UNEXPECTED_CONNECT'); } }
      });
    } catch (e) { err = e; }
    ok(`${label} → 拒绝（且未连接浏览器）`,
      !!err && re.test(err.message) && !/UNEXPECTED_CONNECT/.test(err.message), err && err.message);
  }
  await frameworkRejects('requirePermit="yes"', { requirePermit: 'yes' }, /boolean/);
  await frameworkRejects('requirePermit=1', { requirePermit: 1 }, /boolean/);
  await frameworkRejects('requirePermit=null', { requirePermit: null }, /boolean/);
  await frameworkRejects('permitFile=""（require=true）', { requirePermit: true, permitFile: '' }, /非空字符串/);
  await frameworkRejects('permitFile="   "（require=true）', { requirePermit: true, permitFile: '   ' }, /非空字符串/);
  await frameworkRejects('permitFile=123（require=true）', { requirePermit: true, permitFile: 123 }, /非空字符串/);
  await frameworkRejects('只给 permitFile 不开 requirePermit', { permitFile: '/tmp/x.json' }, /只在 requirePermit=true/);
}

console.log('\n[7] CLI 解析非法值：非 0 退出且给出明确提示（不进入 run）');
{
  function cli(args) {
    const r = spawnSync(process.execPath, ['bin/mooc.mjs', ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000 });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
  }
  const cases = [
    ['--require-permit=yes 取值', ['run', '--require-permit=yes', '--dry', '--units=1'], /不接受取值/],
    ['--permit-file 缺等号/值', ['run', '--require-permit', '--permit-file', '--dry', '--units=1'], /--permit-file=<path>/],
    ['--permit-file= 空路径', ['run', '--require-permit', '--permit-file=', '--dry', '--units=1'], /非空/],
    ['只给 --permit-file 不开 --require-permit', ['run', '--permit-file=/tmp/permits.json', '--dry', '--units=1'], /只在 --require-permit/],
    ['--require-permit + legacy', ['run', '--require-permit', '--engine=legacy', '--dry', '--units=1'], /legacy/]
  ];
  for (const [label, args, re] of cases) {
    const r = cli(args);
    ok(`CLI ${label}：非 0 退出`, r.status !== 0 && r.status !== null, `status=${r.status}`);
    ok(`CLI ${label}：提示明确`, re.test(r.out), r.out.slice(0, 240));
  }
}

cleanupAll();

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器；opt-in Permit 接线 / 默认不变 / CLI fail-closed）');
}
