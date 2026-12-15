/**
 * tests/actual-cli.test.mjs —— actual 接 CLI/run（离线：假端口 + 临时文件，0 浏览器）
 *
 * 守住：
 *   1. 缺省（不传 actual）：行为不变，不采集平台实际态，仍按本地 state.done 跳过；
 *      report 没有 actual 字段，ports.verify 只被 FSM 的正常 verify 调用；
 *   2. 显式 actual=true：先 collectHostActual 再 reconcile；平台回读成立的任务跳过，
 *      unknown 的任务照常执行；本地 state.done 不再冒充平台完成；
 *   3. actualEvidence 证据记录参与对账（platform 记录可确认完成）；
 *   4. 控制器路径：actual 先采集、prepareControllerTasks 以 actual 为准（跳过平台已完成任务）；
 *   5. 参数 fail-closed：actual 非 boolean / actualEvidence 非数组 / 无 actual 却给证据 /
 *      timeout 非法 / actual 与 dry 或 discuss 同时给 → 抛错或非 0 退出，不静默降级；
 *   6. CLI 参数非法在连浏览器前退出：--actual=<值>、裸 --actual-evidence、
 *      --actual --dry、--actual 与 legacy、--actual-timeout-ms=0。
 *
 * 跑（cwd=quizauto）：node tests/actual-cli.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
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

const videoTask = (cid, extra = {}) => ({ unit: 1, type: 'video', cid, kind: 'video', title: cid, ...extra });
const KEY1 = 'u1:video:v1';
const KEY2 = 'u1:video:v2';
const DONE_READBACK = { ended: true, duration: 10, ct: 10 };

function writeState(file, done) {
  fs.writeFileSync(file, JSON.stringify({
    version: 1, done: Object.fromEntries(done.map(k => [k, { at: new Date().toISOString(), state: 'done' }])), updatedAt: new Date().toISOString()
  }, null, 2) + '\n', 'utf8');
}

function fakeCdp() {
  return { async ev() { return 1; }, async send() { return {}; }, async waitFor() { return { ok: true }; }, close() {} };
}

/** 假端口：verify(task) 由测试注入；记录 FSM 正常 verify 的调用次数 */
function makePorts(verifyFn, calls) {
  return {
    locate: () => 'found',
    play: () => 'ok',
    verify: (task) => { calls.push(task.cid); return verifyFn(task); }
  };
}

function depsFor({ tasks, ports, cdp, root, makePorts }) {
  return {
    connect: async () => cdp,
    discover: async () => tasks.map(t => ({ ...t })),
    discoverUnitQuizzes: async () => tasks.map(t => ({ ...t })),
    createPorts: () => ports,
    createUnitQuizPorts: () => ports,
    createDiscussPorts: () => ports,
    createJournal: options => createJournal({ ...options, runsDir: path.join(root, 'runs') }),
    createController: options => createController({ ...options, warn: () => {} }),
    createObserver: () => ({ onEvent() {}, ok() { return true; }, render() { return ''; } })
  };
}

async function run(extra = {}) {
  const root = extra.root || tempDir('actual-cli-');
  const tasks = extra.tasks || [videoTask('v1'), videoTask('v2')];
  const calls = [];
  const ports = extra.ports || makePorts(extra.verify || (() => ({})), calls);
  const cdp = fakeCdp();
  const stateFile = extra.stateFile || path.join(root, 'state.json');
  const report = await runFramework({
    units: [1], max: 99, dry: false, pace: 0, task: 'video',
    stateFile, course,
    ...(extra.options || {}),
    deps: depsFor({ tasks, ports, cdp, root })
  });
  return { report, calls, stateFile, root };
}

console.log('\n[1] 缺省：不采集平台实际态，仍用本地 state.done');
{
  const root = tempDir('actual-cli-default-');
  const stateFile = path.join(root, 'state.json');
  writeState(stateFile, [KEY1]);
  const calls = [];
  const ports = makePorts(task => ({ ...DONE_READBACK }), calls);
  const { report } = await run({ root, stateFile, ports });
  eq('缺省 report 无 actual 字段', report.actual, undefined);
  eq('缺省按本地 state.done 跳过 v1', [report.skippedDone, report.total], [1, 1]);
  eq('缺省只跑 v2', report.results.map(r => r.key), [KEY2]);
  eq('缺省 verify 仅来自 FSM（1 次）', calls, ['v2']);
}

console.log('\n[2] 显式 actual：平台回读优先；本地 state.done 不再冒充完成');
{
  const root = tempDir('actual-cli-platform-');
  const stateFile = path.join(root, 'state.json');
  writeState(stateFile, [KEY1]);   // 本地说 v1 完成；平台回读只说 v2 完成
  const calls = [];
  const ports = makePorts(task => (task.cid === 'v2' ? { ...DONE_READBACK } : {}), calls);
  const { report } = await run({ root, stateFile, ports, options: { actual: true } });
  ok('actual report 存在', !!report.actual && typeof report.actual === 'object', JSON.stringify(report.actual));
  eq('平台完成 v2（不采信本地 v1）', report.actual.done, [KEY2]);
  eq('平台 unknown 1 个（v1）', report.actual.unknownCount, 1);
  eq('按 actual 跳过 1 个（v2），pending 只有 v1', [report.skippedDone, report.total], [1, 1]);
  eq('v1 仍被执行（本地 done 不冒充平台完成）', report.results.map(r => r.key), [KEY1]);
  eq('collect 调 verify 两任务 + FSM 对 v1 verify 一次', calls, ['v1', 'v2', 'v1']);
  eq('report.actual.mode=collected', report.actual.mode, 'collected');
}

console.log('\n[3] actual + 证据记录：platform 证据可确认完成');
{
  const root = tempDir('actual-cli-evidence-');
  const stateFile = path.join(root, 'state.json');
  const calls = [];
  const ports = makePorts(() => ({}), calls);
  const actualEvidence = [
    { task: KEY1, kind: 'platform', state: 'done', value: { ended: true, duration: 10, ct: 10 } }
  ];
  const { report } = await run({ root, stateFile, ports, options: { actual: true, actualEvidence } });
  eq('证据确认 v1 完成', report.actual.done, [KEY1]);
  eq('v1 被跳过、只跑 v2', report.results.map(r => r.key), [KEY2]);
  eq('仅未被证据确认的 v2 做平台回读（unknown 1）', report.actual.unknownCount, 1);
  eq('collect 跳过 v1，仅 v2 verify；FSM 再 verify v2', calls, ['v2', 'v2']);
}

console.log('\n[4] 控制器路径：actual 先采集，prepareControllerTasks 以 actual 为准');
{
  const root = tempDir('actual-cli-controller-');
  const stateFile = path.join(root, 'state.json');
  writeState(stateFile, [KEY1]);
  const calls = [];
  const ports = makePorts(task => (task.cid === 'v2' ? { ...DONE_READBACK } : {}), calls);
  const { report } = await run({
    root, stateFile, ports,
    options: { actual: true, controller: true }
  });
  eq('控制器按 actual 跳过 v2（而不是本地 v1）', [report.skippedDone, report.total], [1, 1]);
  eq('控制器只把 v1 入队执行', report.results.map(r => r.key), [KEY1]);
  eq('控制器 report 带 actual', report.actual && report.actual.done, [KEY2]);
  eq('控制器 results[0] done', report.results[0].state, 'done');
}

console.log('\n[5] 参数 fail-closed（runFramework 直接调用）');
{
  const cases = [
    ['actual 非 boolean', { actual: 'yes' }, /actual 只接受 boolean/],
    ['actualEvidence 非数组', { actual: true, actualEvidence: 'x' }, /actualEvidence 只接受证据记录数组/],
    ['actual=false 却给证据', { actualEvidence: [{ task: KEY1 }] }, /actualEvidence 只在 actual=true/],
    ['actualTimeoutMs 非正整数', { actual: true, actualTimeoutMs: 0 }, /actualTimeoutMs 只接受正整数/],
    ['actualTimeoutMs 无 actual', { actualTimeoutMs: 100 }, /actualTimeoutMs 只在 actual=true/],
    ['actual + dry', { actual: true, dry: true }, /不能在 --dry/],
    ['actual + discuss', { actual: true, task: 'discuss' }, /暂不支持 discuss/]
  ];
  for (const [label, options, re] of cases) {
    let err = null;
    try {
      await run({ options });
    } catch (e) { err = e; }
    ok(label + ' → 抛错', !!err && re.test(String(err.message)), err ? err.message : '未抛错');
  }
}

console.log('\n[6] CLI 参数非法：非 0 退出且不连浏览器');
{
  const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'bin/mooc.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000
  });
  const cases = [
    [['run', '--task=lesson-quiz', '--actual=1', '--dry'], /--actual 是开关/],
    [['run', '--task=lesson-quiz', '--actual-evidence', '--dry'], /--actual-evidence 需要写成/],
    [['run', '--task=lesson-quiz', '--actual', '--dry'], /不能在 --dry/],
    [['run', '--task=lesson-quiz', '--actual', '--engine=legacy', '--dry'], /legacy 引擎未接平台实际态/],
    [['run', '--task=lesson-quiz', '--actual-timeout-ms=0', '--dry'], /正整数毫秒/]
  ];
  for (const [args, re] of cases) {
    const r = cli(args);
    ok(args.join(' ') + ` → 退出码 2（实际 ${r.status}）`, r.status === 2, (r.stderr || '').trim());
    ok(args.join(' ') + ' → 报错命中', re.test(String(r.stderr || '')), (r.stderr || '').trim());
  }
}

cleanupAll();
console.log(`\n===== actual-cli.test: ${pass} passed, ${fail} failed =====`);
if (fail) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
