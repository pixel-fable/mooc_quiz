/**
 * tests/hmi-mode.test.mjs —— Phase 1B2b HMI Manual/Auto 提交模式切换（0 浏览器，离线）
 *
 * 覆盖任务卡 §4：
 *   1. 初始 manual；无 HMI 命令仍 manual；任务 payload 不能伪造模式；
 *   2. mode 命令只在下一个任务 claim 前生效，当前任务保持原模式；
 *   3. mode-manual 切回；ports / unitquiz / FSM 读同一运行期可信源；
 *   4. auto 单元测验仍要求人工已开始 + 提交前预检；IL-01 / quiz.start 仍拒绝；
 *   5. 无 token / 未知 type / 旧 run / estop 后拒绝；estop 后 mode 命令 estop-latched；
 *   6. HMI / read-model 显示 current / pending / 结果；
 *   7. 默认路径不创建/不消费 commands/。
 *
 * 跑：node tests/hmi-mode.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMANDS_DIR,
  createCommandQueue,
  createSubmitModeSource,
  isSubmitMode,
  commandModeOf,
  listCommands,
  writeCommand
} from '../../packages/control/commands.mjs';
import { createController, createJournal } from '../../packages/control/index.mjs';
import { readLatestRun } from '../../packages/control/read-model.mjs';
import { createControlledTaskRunner, runControlledTasks } from '../../packages/control/worker.mjs';
import { needsHumanSubmit, resolveSubmitMode } from '../../packages/core/runner.mjs';
import { createPorts } from '../../packages/site-icourse163/ports.mjs';
import { createUnitQuizPorts } from '../../packages/site-icourse163/unitquiz.mjs';
import { createHmiServer } from '../../tools/hmi-server.mjs';
import { runFramework } from '../../bin/mooc.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HMI_SCRIPT = path.resolve(HERE, '..', '..', 'tools', 'hmi-server.mjs');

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
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function findByName(dir, name) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findByName(p, name));
    else if (entry.name === name) out.push(p);
  }
  return out;
}
function writeControl(dir, runId) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'control.json'), JSON.stringify({
    version: 1,
    runId,
    updatedAt: '2026-12-14T12:00:00.000Z',
    tasks: {}
  }, null, 2) + '\n', 'utf8');
}
function makeRun(root, runId, { submitMode = 'manual', startedAt = '2026-12-14T12:00:00.000Z' } = {}) {
  const dir = path.join(root, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
    runId,
    status: 'running',
    submitMode,
    startedAt
  }, null, 2) + '\n', 'utf8');
  writeControl(dir, runId);
  return dir;
}
function makeController(runId, dir, extra = {}) {
  return createController({
    runId,
    dir,
    leaseTtlMs: 5000,
    warn: () => {},
    ...extra
  });
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr && typeof addr === 'object' ? addr.port : 0);
    });
  });
}
function closeServer(server) {
  return new Promise(resolve => {
    try {
      server.close(() => resolve(true));
    } catch (_) {
      resolve(false);
    }
  });
}
async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { res, text, json };
}

const unitTask = (extra = {}) => ({
  unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'u1q', title: 'Unit 1', submit: 'human', ...extra
});
const lessonTask = (extra = {}) => ({
  unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'l1q', title: 'Lesson 1', submit: 'machine', ...extra
});

/** 假 cdp：只回答提交/预检需要的表达式；记录所有 ev 表达式 */
function submitCdp({ precheck = { blocks: 2, missFill: 0, missPick: 0 } } = {}) {
  const exprs = [];
  const cdp = {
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
    async blockInfo() { return []; }
  };
  return { cdp, exprs };
}
const clickCount = exprs => exprs.filter(e => e.includes('NO_SUBMIT')).length;
const startClicks = exprs => exprs.filter(e => /开始测验|开始答题|j-startBtn|j-agreeCt|#agreeCheck/.test(e)).length;

/* ============================================================
 * [1] 可信 mode 源：默认 manual；FSM policy.submitMode 读同一运行期值
 * ============================================================ */
console.log('\n[1] 可信 mode 源：默认 manual / 运行期读取 / task 不能伪造');
{
  const source = createSubmitModeSource();
  eq('mode 源默认 manual', source.get(), 'manual');
  ok('isSubmitMode / commandModeOf', isSubmitMode('manual') && isSubmitMode('auto')
    && !isSubmitMode('AUTO') && commandModeOf('mode-auto') === 'auto'
    && commandModeOf('mode-manual') === 'manual' && commandModeOf('pause') === null);

  eq('FSM：运行期 manual → 单元测验仍等人', needsHumanSubmit(unitTask(), { submitMode: source }), true);
  eq('source.set(auto) 返回变化', source.set('auto'), { changed: true, previous: 'manual', mode: 'auto' });
  eq('FSM：运行期 auto → 单元测验不再等人', needsHumanSubmit(unitTask(), { submitMode: source }), false);
  eq('resolveSubmitMode 读运行期源', resolveSubmitMode({ submitMode: source }), 'auto');
  eq('source.set(manual) 切回', source.set('manual'), { changed: true, previous: 'auto', mode: 'manual' });
  eq('FSM：切回 manual → 单元测验仍等人', needsHumanSubmit(unitTask(), { submitMode: source }), true);

  eq('task.submitMode=auto 不能伪造：源 manual 仍等人',
    needsHumanSubmit(unitTask({ submitMode: 'auto', autoSubmit: true }), { submitMode: source }), true);
  eq('task.submitMode=manual 不能否决：源 auto 仍放开',
    needsHumanSubmit(unitTask({ submitMode: 'manual' }), { submitMode: createSubmitModeSource('auto') }), false);
  eq('非单元任务不受 auto 影响',
    needsHumanSubmit(lessonTask({ submit: 'human' }), { submitMode: createSubmitModeSource('auto') }), true);

  let badSet = null;
  try { source.set('AUTO'); } catch (e) { badSet = e; }
  ok('非法 mode 值 set 抛错（不静默降级）', !!badSet && /manual\|auto/.test(badSet.message));
  let badInit = null;
  try { createSubmitModeSource('bogus'); } catch (e) { badInit = e; }
  ok('非法初始 mode 抛错', !!badInit && /manual\|auto/.test(badInit.message));
  eq('非法 policy.submitMode 字符串 → fail-closed manual', resolveSubmitMode({ submitMode: 'AUTO' }), 'manual');
  eq('非法运行期源返回值 → fail-closed manual',
    resolveSubmitMode({ submitMode: { get() { return 'sometimes'; } } }), 'manual');
  eq('缺 policy → manual', resolveSubmitMode({}), 'manual');
}

/* ============================================================
 * [2] ports / unitquiz 读运行期源：manual ↔ auto 行为切换
 * ============================================================ */
console.log('\n[2] ports / unitquiz 运行期模式源：manual→auto→manual');
{
  const source = createSubmitModeSource('manual');
  const { cdp, exprs } = submitCdp();
  const ports = createPorts(cdp, { pace: 0, submitMode: 'manual', modeSource: source, log: () => {} });
  eq('port 初始 manual：单元测验 declined', await ports.submit(unitTask({ cid: 'm1' })), 'declined');
  eq('port 初始 manual：0 次 DOM', exprs.length, 0);
  source.set('auto');
  eq('源切 auto 后：单元测验提交 ok', await ports.submit(unitTask({ cid: 'm1' })), 'ok');
  eq('源切 auto 后：提交点击 1 次', clickCount(exprs), 1);
  ok('source 切换后没有开始测验点击', startClicks(exprs) === 0);

  source.set('manual');
  const back = submitCdp();
  const portsBack = createPorts(back.cdp, { pace: 0, submitMode: 'manual', modeSource: source, log: () => {} });
  eq('源切回 manual：单元测验 declined', await portsBack.submit(unitTask({ cid: 'm2' })), 'declined');
  eq('源切回 manual：0 次 DOM', back.exprs.length, 0);

  const uqSource = createSubmitModeSource('manual');
  const uqDom = submitCdp();
  const uq = createUnitQuizPorts(uqDom.cdp, { pace: 0, submitMode: 'manual', modeSource: uqSource, log: () => {} });
  eq('unitquiz 初始 manual：declined', await uq.submit(unitTask({ cid: 'uq1' })), 'declined');
  eq('unitquiz 初始 manual：0 次 DOM', uqDom.exprs.length, 0);
  uqSource.set('auto');
  eq('unitquiz 源切 auto：ok', await uq.submit(unitTask({ cid: 'uq1' })), 'ok');
  eq('unitquiz 源切 auto：点击 1 次', clickCount(uqDom.exprs), 1);
  ok('unitquiz auto 不点开始', startClicks(uqDom.exprs) === 0);
  uqSource.set('manual');
  const uqBack = submitCdp();
  const uqManual = createUnitQuizPorts(uqBack.cdp, { pace: 0, submitMode: 'manual', modeSource: uqSource, log: () => {} });
  eq('unitquiz 源切回 manual：declined', await uqManual.submit(unitTask({ cid: 'uq2' })), 'declined');
  eq('unitquiz 源切回 manual：0 次 DOM', uqBack.exprs.length, 0);

  // task payload 伪造无效（端口只认运行期源）
  const forgedDom = submitCdp();
  const forgedSource = createSubmitModeSource('manual');
  const forgedPorts = createPorts(forgedDom.cdp, {
    pace: 0, submitMode: 'manual', modeSource: forgedSource, log: () => {}
  });
  eq('port + 伪造 task.submitMode → declined',
    await forgedPorts.submit(unitTask({ cid: 'forge', submitMode: 'auto', autoSubmit: true })), 'declined');
  eq('伪造 task 模式 → 0 次 DOM', forgedDom.exprs.length, 0);

  // 运行期源给出垃圾值 → 按 manual fail-closed（不悄悄 auto）
  let liveMode = 'manual';
  const liveSource = { get() { return liveMode; } };
  const badDom = submitCdp();
  const badPorts = createPorts(badDom.cdp, {
    pace: 0, submitMode: 'manual', modeSource: liveSource, log: () => {}
  });
  liveMode = 'sometimes';
  eq('运行期源非法值 → manual fail-closed（declined）', await badPorts.submit(unitTask({ cid: 'bad' })), 'declined');
  eq('运行期源非法值 → 0 次 DOM', badDom.exprs.length, 0);

  // auto 预检失败仍不点击（安全门未变）
  const failDom = submitCdp({ precheck: { blocks: 1, missFill: 1, missPick: 0 } });
  const failSource = createSubmitModeSource('auto');
  const failPorts = createUnitQuizPorts(failDom.cdp, {
    pace: 0, submitMode: 'auto', modeSource: failSource, log: () => {}
  });
  eq('auto 运行期源 + 预检失败 → declined', await failPorts.submit(unitTask({ cid: 'prefail' })), 'declined');
  eq('auto 运行期源 + 预检失败 → 0 次点击', clickCount(failDom.exprs), 0);
  ok('auto 运行期源 + 预检失败 → 只回读不点开始',
    failDom.exprs.some(e => e.includes('missFill')) && startClicks(failDom.exprs) === 0);
}

/* ============================================================
 * [3] Worker：mode 只在任务边界生效；当前任务不变；无后续任务保持 pending
 * ============================================================ */
console.log('\n[3] Worker：mode 只在下一个任务 claim 前生效');
{
  const root = tempDir('hmi-mode-boundary-');
  const runId = 'r-20261214-240000-mode1';
  const runDir = path.join(root, runId);
  const controller = makeController(runId, runDir);
  await controller.enqueue([
    { unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'm1', submit: 'human' },
    { unit: 2, type: 'quiz', kind: 'unit-quiz', cid: 'm2', submit: 'human' }
  ]);
  const runtime = createSubmitModeSource('manual');
  const audit = [];
  const queue = createCommandQueue({ runDir, runId, onEvent: e => audit.push(e) });
  const seenSteps = [];
  let wroteMode = false;
  let modeStatusAtAnswer = [];
  const ports = {
    locate: () => 'found',
    read: () => {
      if (!wroteMode) {
        wroteMode = true;
        writeCommand({ runDir, runId, type: 'mode-auto' });
      }
      return 'ok';
    },
    answer: (task) => {
      seenSteps.push({ step: 'answer', cid: task.cid, mode: runtime.get() });
      if (task.cid === 'm1') {
        modeStatusAtAnswer = listCommands({ runDir }).items
          .filter(c => c.type === 'mode-auto')
          .map(c => c.status);
      }
      return { event: 'ok', answer: 'A' };
    },
    fill: () => 'ok',
    submit: (task) => {
      seenSteps.push({ step: 'submit', cid: task.cid, mode: runtime.get() });
      return task.cid === 'm1' ? 'declined' : 'ok';
    },
    verify: () => 'ok'
  };
  const policy = { pace: 0, retries: 0, submitUnitQuiz: 'human', submitMode: runtime };
  const runTask = createControlledTaskRunner({
    ports,
    policy,
    onEvent: () => {},
    commandQueue: queue,
    commandPollMs: 10
  });
  const summary = await runControlledTasks({
    controller,
    workerId: 'w-mode-boundary',
    runTask,
    commandQueue: queue,
    modeSource: runtime,
    commandPollMs: 10
  });
  eq('任务边界：第一任务 manual、第二任务 auto',
    seenSteps.filter(s => s.step === 'submit'), [
      { step: 'submit', cid: 'm1', mode: 'manual' },
      { step: 'submit', cid: 'm2', mode: 'auto' }
    ]);
  eq('当前任务（m1）在 answer 时仍是 manual',
    seenSteps.filter(s => s.step === 'answer'), [
      { step: 'answer', cid: 'm1', mode: 'manual' },
      { step: 'answer', cid: 'm2', mode: 'auto' }
    ]);
  eq('第一任务进行中 mode 命令仍 pending（未被 step 安全点提前结算）', modeStatusAtAnswer, ['pending']);
  eq('FSM 行为：manual 任务 awaiting-human，auto 任务 done',
    [summary.awaitingHuman, summary.done, summary.failed], [1, 1, 0]);
  eq('运行结束运行期源=auto', runtime.get(), 'auto');
  const listed = listCommands({ runDir });
  eq('mode 命令最终 applied', listed.items.filter(c => c.type === 'mode-auto').map(c => c.status), ['applied']);
  eq('命令队列状态 mode=auto / pending=null',
    [listed.state.mode, listed.pendingMode], ['auto', null]);
  ok('审计事件：mode-auto applied 且 commandState.mode=auto',
    audit.some(e => e.type === 'command.result' && e.commandType === 'mode-auto'
      && e.status === 'applied' && e.commandState && e.commandState.mode === 'auto'));
}
{
  const root = tempDir('hmi-mode-no-next-');
  const runId = 'r-20261214-240001-nomode';
  const runDir = path.join(root, runId);
  const controller = makeController(runId, runDir);
  await controller.enqueue([{ unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'only1', submit: 'human' }]);
  const runtime = createSubmitModeSource('manual');
  const queue = createCommandQueue({ runDir, runId });
  let wrote = false;
  const ports = {
    locate: () => 'found',
    read: () => {
      if (!wrote) {
        wrote = true;
        writeCommand({ runDir, runId, type: 'mode-auto' });
      }
      return 'ok';
    },
    answer: () => ({ event: 'ok', answer: 'A' }),
    fill: () => 'ok',
    submit: () => 'declined',
    verify: () => 'ok'
  };
  const policy = { pace: 0, retries: 0, submitUnitQuiz: 'human', submitMode: runtime };
  const runTask = createControlledTaskRunner({
    ports, policy, onEvent: () => {}, commandQueue: queue, commandPollMs: 10
  });
  const summary = await runControlledTasks({
    controller,
    workerId: 'w-mode-nonext',
    runTask,
    commandQueue: queue,
    modeSource: runtime,
    commandPollMs: 10
  });
  eq('无后续任务：当前任务仍 manual（awaiting-human）', [summary.awaitingHuman, runtime.get()], [1, 'manual']);
  eq('无后续任务：mode 命令保持 pending（不凭空生效）',
    listCommands({ runDir }).items.filter(c => c.type === 'mode-auto').map(c => c.status), ['pending']);
  eq('无后续任务：队列 state.mode=null / pendingMode=auto',
    (() => { const s = listCommands({ runDir }); return [s.state.mode, s.pendingMode]; })(), [null, 'auto']);
}

/* ============================================================
 * [4] HMI POST mode + read-model current/pending；estop 锁存；旧 run / 无 token / 未知 type
 * ============================================================ */
console.log('\n[4] HMI mode 命令 / read-model / estop 锁存');
{
  const root = tempDir('hmi-mode-http-');
  const oldId = 'r-20261214-230000-oldm';
  const newId = 'r-20261214-240000-newm';
  makeRun(root, oldId, { submitMode: 'manual', startedAt: '2026-12-14T23:00:00.000Z' });
  const newDir = makeRun(root, newId, { submitMode: 'manual', startedAt: '2026-12-15T00:00:00.000Z' });
  const token = 'mode-test-token-0123456789abcdef';
  const headers = { 'Content-Type': 'application/json', 'X-HMI-Token': token };
  const server = createHmiServer({ runsDir: root, token });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const page = await fetchJson(`${base}/`);
    ok('HMI 页面有 Manual/Auto 按钮与 current/pending 显示',
      ['btnModeManual', 'btnModeAuto', 'modeCurrent', 'modePending'].every(id => page.text.includes(`id="${id}"`)));
    ok('HMI 页面 mode 切换前二次确认', page.text.includes('window.confirm'));
    ok('HMI 页面仍有 Pause/Resume/E-Stop 按钮',
      ['btnPause', 'btnResume', 'btnEstop'].every(id => page.text.includes(`id="${id}"`)));
    ok('HMI 页面不出现开始测验入口', !page.text.includes('开始测验'));

    const noToken = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: newId, type: 'mode-auto' })
    });
    eq('无 token mode-auto → 401', noToken.res.status, 401);
    const badType = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: newId, type: 'mode-bogus' })
    });
    eq('未知 mode type → 400', [badType.res.status, badType.json && badType.json.error], [400, 'invalid-command-type']);
    ok('allowlist 含 mode-manual/mode-auto',
      badType.json && Array.isArray(badType.json.allowed)
      && badType.json.allowed.includes('mode-manual') && badType.json.allowed.includes('mode-auto'));
    const stale = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: oldId, type: 'mode-auto' })
    });
    eq('旧 run 的 mode 命令 → 409 run-not-latest', [stale.res.status, stale.json && stale.json.error], [409, 'run-not-latest']);

    const accepted = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: newId, type: 'mode-auto' })
    });
    eq('合法 mode-auto 写入成功（pending）',
      [accepted.res.status, accepted.json && accepted.json.command && accepted.json.command.type,
        accepted.json && accepted.json.command && accepted.json.command.status], [200, 'mode-auto', 'pending']);
    const cmdFiles = fs.readdirSync(path.join(newDir, COMMANDS_DIR)).filter(n => n.endsWith('.json'));
    eq('只写最新 run', [cmdFiles.length, fs.existsSync(path.join(root, oldId, COMMANDS_DIR))], [1, false]);
    const cmd = readJson(path.join(newDir, COMMANDS_DIR, cmdFiles[0]));
    ok('mode 命令有 requestedBy/createdAt', cmd && cmd.requestedBy === 'hmi'
      && typeof cmd.createdAt === 'string' && !Number.isNaN(Date.parse(cmd.createdAt)));

    let latest = await fetchJson(`${base}/api/latest`);
    eq('待生效：current=manual / pending=auto / initial=manual',
      latest.json && latest.json.mode, { initial: 'manual', current: 'manual', pending: 'auto' });
    ok('pending 命令在 /api/latest 可见',
      latest.json && latest.json.commands.some(c => c.type === 'mode-auto' && c.status === 'pending'));

    const queue = createCommandQueue({ runDir: newDir, runId: newId });
    const applied = await queue.consume();
    eq('任务边界消费：mode-auto applied', [applied.state.mode, applied.state.estop], ['auto', false]);
    latest = await fetchJson(`${base}/api/latest`);
    eq('生效后：current=auto / pending=null',
      latest.json && latest.json.mode, { initial: 'manual', current: 'auto', pending: null });
    eq('命令结果可见（applied）',
      latest.json && latest.json.commands.filter(c => c.type === 'mode-auto' && c.status === 'applied').length, 1);

    const manual = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: newId, type: 'mode-manual' })
    });
    eq('mode-manual 写入成功', [manual.res.status, manual.json && manual.json.ok], [200, true]);
    latest = await fetchJson(`${base}/api/latest`);
    eq('切回 manual：current=auto / pending=manual',
      latest.json && latest.json.mode, { initial: 'manual', current: 'auto', pending: 'manual' });
    await queue.consume();
    latest = await fetchJson(`${base}/api/latest`);
    eq('manual 生效后 current=manual', latest.json && latest.json.mode,
      { initial: 'manual', current: 'manual', pending: null });

    const estop = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: newId, type: 'estop' })
    });
    eq('estop 写入成功', [estop.res.status, estop.json && estop.json.ok], [200, true]);
    const pendingEstopCount = listCommands({ runDir: newDir }).total;
    const whileEstopPending = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: newId, type: 'mode-auto' })
    });
    eq('estop 待消费时 mode 命令已拒绝（409 estop-latched）',
      [whileEstopPending.res.status, whileEstopPending.json && whileEstopPending.json.error],
      [409, 'estop-latched']);
    eq('estop 待消费时被拒绝的 mode 命令没有写入队列',
      listCommands({ runDir: newDir }).total, pendingEstopCount);
    await queue.consume();
    const countBefore = listCommands({ runDir: newDir }).total;
    const afterEstop = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: newId, type: 'mode-auto' })
    });
    eq('estop 后 HMI mode 命令 → 409 estop-latched',
      [afterEstop.res.status, afterEstop.json && afterEstop.json.error], [409, 'estop-latched']);
    eq('estop 后被拒绝的 mode 命令没有写入队列', listCommands({ runDir: newDir }).total, countBefore);
    latest = await fetchJson(`${base}/api/latest`);
    eq('estop 锁存仍在、当前模式不变',
      [latest.json && latest.json.commandState.estop, latest.json && latest.json.mode.current,
        latest.json && latest.json.mode.pending], [true, 'manual', null]);

    // 队列消费端也必须拒绝（防御绕过 HMI 直接写的命令）
    const direct = writeCommand({ runDir: newDir, runId: newId, type: 'mode-auto' });
    ok('直接写 mode 命令成功（用于验证消费端拒绝）', direct.ok === true);
    const consumed = await queue.consume();
    const directFile = readJson(direct.file);
    eq('estop 后 mode 命令被消费端 rejected(estop-latched)',
      [directFile.status, directFile.result && directFile.result.reason], ['rejected', 'estop-latched']);
    eq('被拒绝的 mode 不改变状态（仍 manual）', consumed.state.mode, 'manual');
    eq('mode 命令拒绝结果写回文件', readJson(direct.file).status, 'rejected');
  } finally {
    const closed = await closeServer(server);
    ok('HMI mode 测试服务可关闭', closed === true);
  }

  // 初始模式来自 CLI：run.json submitMode=auto 时，无 mode 命令 current=auto
  const rootAuto = tempDir('hmi-mode-initial-auto-');
  const autoId = 'r-20261214-240010-clia';
  makeRun(rootAuto, autoId, { submitMode: 'auto' });
  const latestAuto = readLatestRun({ runsDir: rootAuto });
  eq('初始 CLI auto：current=auto / pending=null',
    latestAuto.mode, { initial: 'auto', current: 'auto', pending: null });

  // step 安全点（applyModes:false）同批出现 mode 与 estop：mode 必须被拒，不能永远 pending
  const rootBatch = tempDir('hmi-mode-estop-batch-');
  const batchId = 'r-20261214-240020-batch';
  const batchDir = path.join(rootBatch, batchId);
  makeRun(rootBatch, batchId);
  writeCommand({
    runDir: batchDir, runId: batchId, type: 'mode-auto', id: 'c-batch-mode',
    now: () => new Date('2026-12-14T12:00:01.000Z')
  });
  writeCommand({
    runDir: batchDir, runId: batchId, type: 'estop', id: 'c-batch-estop',
    now: () => new Date('2026-12-14T12:00:02.000Z')
  });
  const batchQueue = createCommandQueue({ runDir: batchDir, runId: batchId });
  const batchConsumed = await batchQueue.consume({ applyModes: false });
  const modeResult = batchConsumed.results.find(r => r.type === 'mode-auto');
  const estopResult = batchConsumed.results.find(r => r.type === 'estop');
  eq('同批 mode 在 step 安全点被拒绝', [modeResult && modeResult.status, modeResult && modeResult.reason],
    ['rejected', 'estop-latched']);
  eq('同批 estop 仍锁存', [estopResult && estopResult.status, batchConsumed.state.estop], ['applied', true]);
  eq('同批 mode 不生效、不留 pending',
    [batchConsumed.state.mode, readJson(path.join(batchDir, COMMANDS_DIR, 'c-batch-mode.json')).status],
    [null, 'rejected']);
}

/* ============================================================
 * [5] 接线：CLI 初始值进运行期源；默认路径不创建 commands/
 * ============================================================ */
console.log('\n[5] bin 接线：默认路径不建 commands/；controller 路径共享 modeSource');
{
  const course = {
    name: '测试课程（离线）',
    config: {
      baseUrl: 'http://127.0.0.1:1/not-used',
      courseKey: 'TEST-COURSE',
      policy: { submitUnitQuiz: 'human', pace: 0, maxPerRun: 99 }
    }
  };
  const fakeCdp = () => ({ close() {} });
  const okPorts = () => ({
    locate: () => 'found',
    read: () => 'ok',
    answer: () => ({ event: 'ok', answer: 'A' }),
    fill: () => 'ok',
    submit: () => 'ok',
    verify: () => 'ok'
  });
  const root = tempDir('hmi-mode-default-');
  const runsDir = path.join(root, 'runs');
  const seen = [];
  const report = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'lesson-quiz',
    stateFile: path.join(root, 'state.json'), course, submitMode: 'manual', controller: false,
    deps: {
      connect: async () => fakeCdp(),
      discover: async () => [lessonTask({ cid: 'd1' })],
      discoverUnitQuizzes: async () => [lessonTask({ cid: 'd1' })],
      createPorts: (cdp, opts) => { seen.push(opts); return okPorts(); },
      createUnitQuizPorts: (cdp, opts) => { seen.push(opts); return okPorts(); },
      createJournal: options => createJournal({ ...options, runsDir }),
      createObserver: () => ({ onEvent() {}, ok() { return true; }, render() { return ''; } })
    }
  });
  eq('默认路径 report.ok / done=1', [report.ok, report.done], [true, 1]);
  eq('默认路径 ports 收到 CLI 初始模式（submitMode 字符串）', seen[0] && seen[0].submitMode, 'manual');
  eq('默认路径 ports 共享可信 modeSource（初始 manual）',
    seen[0] && seen[0].modeSource && seen[0].modeSource.get(), 'manual');
  eq('默认路径不创建 commands/ 目录', findByName(root, COMMANDS_DIR).length, 0);

  // controller 路径：初始 manual 无命令 → 单元测验仍 await human，且 ports 收到同一源
  const rootC = tempDir('hmi-mode-controller-');
  const runsC = path.join(rootC, 'runs');
  const seenC = [];
  const reportC = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootC, 'state.json'), course, submitMode: 'manual', controller: true,
    deps: {
      connect: async () => fakeCdp(),
      discover: async () => [unitTask({ cid: 'c1' })],
      discoverUnitQuizzes: async () => [unitTask({ cid: 'c1' })],
      createPorts: (cdp, opts) => { seenC.push(opts); return okPorts(); },
      createUnitQuizPorts: (cdp, opts) => { seenC.push(opts); return okPorts(); },
      createJournal: options => createJournal({ ...options, runsDir: runsC }),
      createController: options => createController({ ...options, warn: () => {} }),
      createObserver: () => ({ onEvent() {}, ok() { return true; }, render() { return ''; } })
    }
  });
  eq('controller 路径初始 manual：单元测验仍 awaiting-human',
    [reportC.awaitingHuman, reportC.done, reportC.failed], [1, 0, 0]);
  eq('controller 路径 ports 拿到同一可信 modeSource',
    seenC[0] && seenC[0].modeSource && seenC[0].modeSource.get(), 'manual');
  eq('controller 路径 ports 仍收到 CLI submitMode 字符串', seenC[0] && seenC[0].submitMode, 'manual');
  ok('controller 路径确实走了 controller', !!(reportC.controller && reportC.controller.runId));
}

/* ============================================================
 * [6] 安全边界：HMI/命令源没有新增页面/开始/提交命令
 * ============================================================ */
console.log('\n[6] 安全边界：允许的命令只有 5 种；没有 start/submit/任意 CDP');
{
  const hmiSrc = fs.readFileSync(HMI_SCRIPT, 'utf8');
  ok('HMI 不出现任意 CDP/页面操作入口', !/Runtime\.evaluate|Page\.navigate|bringToFront/i.test(hmiSrc));
  ok('HMI 不出现开始测验/提交命令', !/type\s*===\s*['"]start|['"]submit['"]|start-quiz/.test(hmiSrc));
  ok('HMI 的 mode 命令必须二次确认', hmiSrc.includes('window.confirm'));
  ok('HMI 不暴露 /api/commands 给外部网卡（仍只 127.0.0.1）', !/0\.0\.0\.0/.test(hmiSrc));
  ok('HMI 页面仍是 textContent/no innerHTML', hmiSrc.includes('textContent') && !hmiSrc.includes('innerHTML'));
}

for (const d of temps) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* 清理失败不影响测试结论 */ }
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（Phase 1B2b：Manual/Auto 运行期模式源 / 任务边界生效 / HMI 二次确认 / estop 锁存，0 浏览器）');
}
