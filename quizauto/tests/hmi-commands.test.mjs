/**
 * tests/hmi-commands.test.mjs —— Phase 1B2a HMI 命令通道（0 浏览器，离线）
 *
 * 覆盖任务卡 §4：
 *   1. 命令队列：allowlist / 唯一 id/createdAt/结果 / 原子写 / 坏文件与未知 type /
 *      幂等消费 / estop 永久锁存且不自动恢复；
 *   2. HMI：POST /api/commands token 校验（header，query 无效）、body 大小/JSON/runId、
 *      只写当前最新 controller run、路径不穿越、其他 POST/PUT/DELETE 仍 405、无 CORS；
 *   3. Worker：pause 在 claim/step 安全点等待、resume 后继续、estop 后不领新任务、
 *      已执行的当前 step 不硬杀、当前任务 paused 结算、不自动恢复；
 *   4. 默认路径（不加 --controller）不受影响；
 *   5. 不出现开始测验/提交动作（命令 allowlist 无 start/submit；HMI 页面无相关按钮）；
 *   6. 命令结果/拒绝原因进事件审计、HMI/read-model 可见；
 *   7. 真机不跑；全部用假 worker/假端口/临时目录。
 *
 * 跑：node tests/hmi-commands.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_TYPES,
  COMMANDS_DIR,
  MAX_COMMAND_BYTES,
  createCommandQueue,
  writeCommand,
  listCommands,
  deriveCommandState
} from '../../packages/control/commands.mjs';
import { createController, createJournal, readJsonl } from '../../packages/control/index.mjs';
import { readLatestRun } from '../../packages/control/read-model.mjs';
import {
  controllerModeEnabled,
  createControlledTaskRunner,
  runControlledTasks
} from '../../packages/control/worker.mjs';
import { createHmiServer } from '../../tools/hmi-server.mjs';
import { runFramework } from '../../bin/mooc.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HMI_SCRIPT = path.resolve(HERE, '..', '..', 'tools', 'hmi-server.mjs');
const COMMANDS_MODULE = path.resolve(HERE, '..', '..', 'packages', 'control', 'commands.mjs');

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
function makeRun(root, runId, { control = true, startedAt = '2026-12-14T12:00:00.000Z' } = {}) {
  const dir = path.join(root, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
    runId,
    status: 'running',
    startedAt
  }, null, 2) + '\n', 'utf8');
  if (control) writeControl(dir, runId);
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
function taskOf(controller, key) {
  return controller.snapshot().tasks.find(t => t.taskKey === key) || null;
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

/* ============================================================
 * [1] 命令队列：allowlist / 原子写 / 幂等消费 / estop 锁存
 * ============================================================ */
console.log('\n[1] 命令队列：allowlist / 唯一 id / 幂等消费 / 坏文件 / estop 锁存');
{
  eq('COMMAND_TYPES 只允许 pause/resume/estop/mode-manual/mode-auto', [...COMMAND_TYPES], ['pause', 'resume', 'estop', 'mode-manual', 'mode-auto']);
  ok('命令 allowlist 不含 start/submit', !COMMAND_TYPES.includes('start') && !COMMAND_TYPES.includes('submit') && !COMMAND_TYPES.includes('start-quiz'));

  const root = tempDir('hmi-cmd-queue-');
  const runId = 'r-20261214-200000-0001';
  const dir = path.join(root, runId);
  fs.mkdirSync(dir, { recursive: true });

  const noControl = writeCommand({ runDir: dir, runId, type: 'pause' });
  eq('无 control.json 拒绝写入', [noControl.ok, noControl.code], [false, 'not-controller-run']);
  ok('无 control.json 不创建 commands/ 目录', !fs.existsSync(path.join(dir, COMMANDS_DIR)));

  writeControl(dir, runId);
  const badType = writeCommand({ runDir: dir, runId, type: 'start-quiz' });
  eq('未知 type 拒绝', [badType.ok, badType.code], [false, 'invalid-command-type']);
  const submit = writeCommand({ runDir: dir, runId, type: 'submit' });
  eq('submit 不在 allowlist', [submit.ok, submit.code], [false, 'invalid-command-type']);
  const traversal = writeCommand({ runDir: dir, runId: '../escape', type: 'pause' });
  eq('runId 路径穿越拒绝', [traversal.ok, traversal.code], [false, 'invalid-run-id']);
  const mismatch = writeCommand({ runDir: dir, runId: 'r-other', type: 'pause' });
  eq('runId 与 control.json 不一致拒绝', [mismatch.ok, mismatch.code], [false, 'run-id-mismatch']);
  eq('被拒绝的命令一条都没写', listCommands({ runDir: dir }).total, 0);

  const a = writeCommand({ runDir: dir, runId, type: 'pause' });
  const b = writeCommand({ runDir: dir, runId, type: 'resume' });
  eq('合法命令写入成功', [a.ok, b.ok], [true, true]);
  ok('命令 id 唯一', a.command.id !== b.command.id);
  ok('每条命令有 id/type/createdAt', typeof a.command.id === 'string' && a.command.type === 'pause'
    && typeof a.command.createdAt === 'string' && !Number.isNaN(Date.parse(a.command.createdAt)));
  eq('命令初始 status=pending、result=null', [a.command.status, a.command.result], ['pending', null]);
  ok('命令文件是合法 JSON 且在 commands/ 下', fs.existsSync(a.file)
    && path.dirname(a.file) === path.join(dir, COMMANDS_DIR) && readJson(a.file).id === a.command.id);
  const leftovers = fs.readdirSync(path.join(dir, COMMANDS_DIR)).filter(n => n.includes('.tmp-'));
  eq('原子写无 .tmp 残留', leftovers, []);
  const dup = writeCommand({ runDir: dir, runId, type: 'pause', id: a.command.id });
  eq('重复命令 id 拒绝', [dup.ok, dup.code], [false, 'command-id-exists']);

  // 幂等消费 + 状态机
  const root2 = tempDir('hmi-cmd-consume-');
  const runId2 = 'r-20261214-200001-0002';
  const dir2 = path.join(root2, runId2);
  writeControl(dir2, runId2);
  const events = [];
  const queue = createCommandQueue({ runDir: dir2, runId: runId2, onEvent: e => events.push(e) });
  const wp = writeCommand({ runDir: dir2, runId: runId2, type: 'pause' });
  const c1 = await queue.consume();
  eq('pause 消费后 applied + paused', [c1.results.length, c1.results[0].status, c1.state], [1, 'applied', { paused: true, estop: false, mode: null }]);
  eq('pause 结果写回同一命令文件', readJson(wp.file).status, 'applied');
  eq('结果含 ok/reason/at', [readJson(wp.file).result.ok, readJson(wp.file).result.reason, typeof readJson(wp.file).result.at], [true, null, 'string']);
  const c1b = await queue.consume();
  eq('重复消费幂等：不再处理、状态不变', [c1b.results.length, c1b.processed, c1b.state], [0, 0, { paused: true, estop: false, mode: null }]);

  const wr = writeCommand({ runDir: dir2, runId: runId2, type: 'resume' });
  const c2 = await queue.consume();
  eq('resume 解除暂停', [c2.results.length, c2.results[0].status, c2.state], [1, 'applied', { paused: false, estop: false, mode: null }]);
  eq('resume 结果写回', readJson(wr.file).status, 'applied');

  const we = writeCommand({ runDir: dir2, runId: runId2, type: 'estop' });
  const c3 = await queue.consume();
  eq('estop 锁存', [c3.results.length, c3.results[0].status, c3.state], [1, 'applied', { paused: false, estop: true, mode: null }]);
  eq('estop 结果写回', readJson(we.file).status, 'applied');

  const wr2 = writeCommand({ runDir: dir2, runId: runId2, type: 'resume' });
  const c4 = await queue.consume();
  eq('estop 后 resume 被拒绝', [c4.results[0].status, c4.results[0].reason], ['rejected', 'estop-latched']);
  eq('estop 仍锁存（不悄悄恢复）', c4.state, { paused: false, estop: true, mode: null });
  eq('resume 拒绝结果写回', [readJson(wr2.file).status, readJson(wr2.file).result.reason], ['rejected', 'estop-latched']);

  const wp2 = writeCommand({ runDir: dir2, runId: runId2, type: 'pause' });
  const c5 = await queue.consume();
  eq('estop 后 pause 也被拒绝', [c5.results[0].status, c5.results[0].reason, c5.state.estop], ['rejected', 'estop-latched', true]);
  eq('pause 拒绝结果写回', readJson(wp2.file).status, 'rejected');
  const c6 = await queue.consume();
  eq('estop 后重复消费幂等', [c6.results.length, c6.state], [0, { paused: false, estop: true, mode: null }]);

  ok('命令结果写入审计事件', events.some(e => e.type === 'command.result' && e.commandId === we.command.id && e.status === 'applied'));
  ok('拒绝原因写入审计事件', events.some(e => e.type === 'command.result' && e.status === 'rejected' && e.reason === 'estop-latched'));
  ok('审计事件不含 token 字段', events.every(e => !Object.prototype.hasOwnProperty.call(e, 'token')));

  // 未知 type / 坏文件
  const root3 = tempDir('hmi-cmd-bad-');
  const runId3 = 'r-20261214-200002-0003';
  const dir3 = path.join(root3, runId3);
  writeControl(dir3, runId3);
  const cmdDir3 = path.join(dir3, COMMANDS_DIR);
  fs.mkdirSync(cmdDir3, { recursive: true });
  const unknownFile = path.join(cmdDir3, 'c-unknown-type.json');
  fs.writeFileSync(unknownFile, JSON.stringify({
    id: 'c-unknown-type', type: 'start-quiz', runId: runId3,
    createdAt: '2026-12-14T12:00:01.000Z', requestedBy: 'manual', status: 'pending', result: null
  }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(cmdDir3, 'broken.json'), '{not json', 'utf8');
  const listed3 = listCommands({ runDir: dir3 });
  eq('坏文件计入 bad、好的仍可读', [listed3.bad, listed3.total], [1, 1]);
  const q3 = createCommandQueue({ runDir: dir3, runId: runId3 });
  const c7 = await q3.consume();
  eq('未知 type 命令 rejected', [c7.results[0].status, c7.results[0].reason], ['rejected', 'unknown-command-type']);
  eq('未知 type 拒绝结果写回', readJson(unknownFile).status, 'rejected');
  eq('坏文件不导致崩溃', [c7.ok, c7.bad, c7.state], [true, 1, { paused: false, estop: false, mode: null }]);

  eq('deriveCommandState：pause', deriveCommandState([
    { id: 'a', type: 'pause', createdAt: '1', status: 'applied' }
  ]), { paused: true, estop: false, mode: null });
  eq('deriveCommandState：estop 后 resume 不解除', deriveCommandState([
    { id: 'a', type: 'estop', createdAt: '1', status: 'applied' },
    { id: 'b', type: 'resume', createdAt: '2', status: 'applied' }
  ]), { paused: false, estop: true, mode: null });
  eq('deriveCommandState：pending 不生效', deriveCommandState([
    { id: 'a', type: 'pause', createdAt: '1', status: 'pending' }
  ]), { paused: false, estop: false, mode: null });
}

/* ============================================================
 * [2] HMI POST /api/commands：token / allowlist / 仅最新 controller run
 * ============================================================ */
console.log('\n[2] HMI POST /api/commands：token 校验 / 只写最新 controller run / 路径不穿越');
{
  const root = tempDir('hmi-cmd-http-');
  const oldId = 'r-20261214-190000-old1';
  const newId = 'r-20261214-200000-new1';
  const oldDir = makeRun(root, oldId, { control: true, startedAt: '2026-12-14T19:00:00.000Z' });
  const newDir = makeRun(root, newId, { control: true, startedAt: '2026-12-14T20:00:00.000Z' });
  const stateFile = path.join(newDir, 'state.json');
  fs.writeFileSync(stateFile, '{"done":{}}\n', 'utf8');
  const controlBefore = fs.readFileSync(path.join(newDir, 'control.json'), 'utf8');
  const runBefore = fs.readFileSync(path.join(newDir, 'run.json'), 'utf8');
  const token = 'hmi-test-token-0123456789abcdef';
  const headers = { 'Content-Type': 'application/json', 'X-HMI-Token': token };
  const server = createHmiServer({ runsDir: root, token });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const page = await fetchJson(`${base}/`);
    eq('GET / 200', page.res.status, 200);
    ok('页面有 Pause/Resume/E-Stop 按钮', ['btnPause', 'btnResume', 'btnEstop'].every(id => page.text.includes(`id="${id}"`)));
    ok('页面内嵌 token（meta）', page.text.includes(`name="hmi-token" content="${token}"`));
    ok('页面仍只用 textContent', page.text.includes('textContent') && !page.text.includes('innerHTML'));
    ok('页面有发送/等待/已生效/已拒绝/已停止文案',
      page.text.includes('已发送') && page.text.includes('等待') && page.text.includes('已生效')
      && page.text.includes('已拒绝') && page.text.includes('已停止'));
    ok('页面有 Manual/Auto 按钮与 current/pending 显示', ['btnModeManual', 'btnModeAuto'].every(id => page.text.includes(`id="${id}"`))
      && page.text.includes('id="modeCurrent"') && page.text.includes('id="modePending"'));
    ok('页面 mode 切换前二次确认', page.text.includes('window.confirm') || page.text.includes('confirm('));
    ok('页面不出现开始测验入口', !page.text.includes('开始测验') && !page.text.includes('submitMode'));

    const noToken = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: newId, type: 'pause' })
    });
    eq('无 token → 401', noToken.res.status, 401);
    const wrongToken = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-HMI-Token': 'wrong-token' },
      body: JSON.stringify({ runId: newId, type: 'pause' })
    });
    eq('错误 token → 401', wrongToken.res.status, 401);
    const queryToken = await fetchJson(`${base}/api/commands?token=${token}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: newId, type: 'pause' })
    });
    eq('token 放 query 仍 401（只认 header）', queryToken.res.status, 401);
    eq('无 token 请求没有写命令', listCommands({ runDir: newDir }).total, 0);

    const valid = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers,
      body: JSON.stringify({ runId: newId, type: 'pause' })
    });
    eq('合法 token + latest controller run + pause → 200', valid.res.status, 200);
    eq('返回 pending 命令意图', [valid.json && valid.json.ok, valid.json && valid.json.command && valid.json.command.type, valid.json && valid.json.command && valid.json.command.status], [true, 'pause', 'pending']);
    ok('命令 id/createdAt/result 返回', !!(valid.json && valid.json.command && valid.json.command.id
      && valid.json.command.createdAt && valid.json.command.result === null));
    const cmdFiles = fs.readdirSync(path.join(newDir, COMMANDS_DIR)).filter(n => n.endsWith('.json'));
    eq('命令写入最新 run 的 commands/', cmdFiles.length, 1);
    eq('命令文件 type=pause', readJson(path.join(newDir, COMMANDS_DIR, cmdFiles[0])).type, 'pause');
    eq('control.json 未被 HMI 修改', fs.readFileSync(path.join(newDir, 'control.json'), 'utf8'), controlBefore);
    eq('run.json 未被 HMI 修改', fs.readFileSync(path.join(newDir, 'run.json'), 'utf8'), runBefore);
    eq('state.json 未被 HMI 修改', fs.readFileSync(stateFile, 'utf8'), '{"done":{}}\n');
    ok('非最新 run 没被写 commands/', !fs.existsSync(path.join(oldDir, COMMANDS_DIR)));

    const badType = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers,
      body: JSON.stringify({ runId: newId, type: 'start-quiz' })
    });
    eq('type=start-quiz → 400', badType.res.status, 400);
    eq('返回 allowlist', [badType.json && badType.json.error, badType.json && badType.json.allowed], ['invalid-command-type', ['pause', 'resume', 'estop', 'mode-manual', 'mode-auto']]);
    const badSubmit = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: newId, type: 'submit' })
    });
    eq('type=submit → 400', badSubmit.res.status, 400);

    const badJson = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: '{bad json'
    });
    eq('坏 JSON → 400', [badJson.res.status, badJson.json && badJson.json.error], [400, 'invalid-json']);
    const missingRun = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'pause' })
    });
    eq('缺 runId → 400', [missingRun.res.status, missingRun.json && missingRun.json.error], [400, 'missing-run-id']);
    const badRun = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: '../escape', type: 'pause' })
    });
    eq('runId 路径穿越 → 400', [badRun.res.status, badRun.json && badRun.json.error], [400, 'invalid-run-id']);
    const stale = await fetchJson(`${base}/api/commands`, {
      method: 'POST', headers, body: JSON.stringify({ runId: oldId, type: 'pause' })
    });
    eq('只写最新 run：旧 runId → 409', [stale.res.status, stale.json && stale.json.error], [409, 'run-not-latest']);
    ok('旧 run 仍没被写 commands/', !fs.existsSync(path.join(oldDir, COMMANDS_DIR)));

    const bigBody = JSON.stringify({ runId: newId, type: 'pause', pad: 'x'.repeat(MAX_COMMAND_BYTES + 100) });
    const tooBig = await fetchJson(`${base}/api/commands`, { method: 'POST', headers, body: bigBody });
    eq('body 超限 → 413', [tooBig.res.status, tooBig.json && tooBig.json.error], [413, 'body-too-large']);

    const latest = await fetchJson(`${base}/api/latest`);
    eq('/api/latest 标记 controller run', latest.json && latest.json.isControllerRun, true);
    eq('/api/latest 展示命令', [latest.json && latest.json.commands.length, latest.json && latest.json.commands[0].type], [1, 'pause']);
    eq('/api/latest 展示 commandState', latest.json && latest.json.commandState, { paused: false, estop: false, mode: null });
    eq('/api/latest 展示 mode（initial/current/pending），无 mode 命令时 pending=null',
      latest.json && latest.json.mode, { initial: 'manual', current: 'manual', pending: null });
    eq('命令响应无 CORS 放开', valid.res.headers.get('access-control-allow-origin'), null);

    for (const [method, route] of [['POST', '/api/latest'], ['PUT', '/api/commands'], ['DELETE', '/api/commands'], ['PATCH', '/api/latest'], ['POST', '/']]) {
      const r = await fetch(`${base}${route}`, {
        method,
        headers,
        body: method === 'DELETE' ? undefined : '{}'
      });
      eq(`${method} ${route} → 405`, r.status, 405);
      eq(`${method} ${route} Allow: GET`, r.headers.get('allow'), 'GET');
      await r.text();
    }
  } finally {
    const closed = await closeServer(server);
    ok('HMI 测试服务可关闭', closed === true);
  }

  // 最新 run 没有 control.json：拒绝（409），不写任何目录
  const rootNoControl = tempDir('hmi-cmd-nocontrol-');
  const noControlId = 'r-20261214-210000-nctl';
  const noControlDir = makeRun(rootNoControl, noControlId, { control: false, startedAt: '2026-12-14T21:00:00.000Z' });
  const server2 = createHmiServer({ runsDir: rootNoControl, token });
  const port2 = await listen(server2);
  try {
    const res = await fetchJson(`http://127.0.0.1:${port2}/api/commands`, {
      method: 'POST', headers,
      body: JSON.stringify({ runId: noControlId, type: 'pause' })
    });
    eq('无 control.json 的最新 run → 409', [res.res.status, res.json && res.json.error], [409, 'not-controller-run']);
    ok('无 control.json 时不创建 commands/', !fs.existsSync(path.join(noControlDir, COMMANDS_DIR)));
  } finally {
    await closeServer(server2);
  }

  // 没有任何 run：409 no-run
  const rootEmpty = tempDir('hmi-cmd-empty-');
  const server3 = createHmiServer({ runsDir: rootEmpty, token });
  const port3 = await listen(server3);
  try {
    const res = await fetchJson(`http://127.0.0.1:${port3}/api/commands`, {
      method: 'POST', headers,
      body: JSON.stringify({ runId: 'r-any', type: 'pause' })
    });
    eq('没有 run → 409 no-run', [res.res.status, res.json && res.json.error], [409, 'no-run']);
  } finally {
    await closeServer(server3);
  }
}

/* ============================================================
 * [3] Worker：pause 安全点等待、resume 继续、estop 不领新任务/不自动恢复
 * ============================================================ */
console.log('\n[3] Worker：claim/step 安全点消费 pause / resume / estop');
{
  // (a) claim 前 pause → 等 resume → 继续
  const rootA = tempDir('hmi-worker-pause-');
  const runIdA = 'r-20261214-220000-pause';
  const dirA = path.join(rootA, runIdA);
  const controllerA = makeController(runIdA, dirA);
  await controllerA.enqueue([
    { unit: 1, type: 'quiz', cid: 'p1' },
    { unit: 1, type: 'quiz', cid: 'p2' }
  ]);
  const auditA = [];
  const queueA = createCommandQueue({ runDir: dirA, runId: runIdA, onEvent: e => auditA.push(e) });
  const pauseA = writeCommand({ runDir: dirA, runId: runIdA, type: 'pause' });
  let callsA = 0;
  const runningA = runControlledTasks({
    controller: controllerA,
    commandQueue: queueA,
    commandPollMs: 10,
    commandWaitTimeoutMs: 2000,
    workerId: 'w-pause',
    runTask: async () => { callsA += 1; return { state: 'done' }; }
  });
  await sleep(80);
  eq('pause 后 worker 不领取新任务', callsA, 0);
  eq('任务仍留在 queued', controllerA.snapshot().counts.queued, 2);
  await writeCommand({ runDir: dirA, runId: runIdA, type: 'resume' });
  const summaryA = await runningA;
  eq('resume 后继续执行全部任务', [callsA, summaryA.done, summaryA.failed], [2, 2, 0]);
  eq('pause/resume 后 stopReason=null', summaryA.stopReason, null);
  ok('审计事件含 pause applied', auditA.some(e => e.type === 'command.result' && e.commandId === pauseA.command.id && e.status === 'applied'));

  // (b) 开始前 estop → 不 claim；resume 也不恢复
  const rootB = tempDir('hmi-worker-estop-');
  const runIdB = 'r-20261214-220001-estop';
  const dirB = path.join(rootB, runIdB);
  const controllerB = makeController(runIdB, dirB);
  await controllerB.enqueue([
    { unit: 1, type: 'quiz', cid: 'e1' },
    { unit: 1, type: 'quiz', cid: 'e2' }
  ]);
  const queueB = createCommandQueue({ runDir: dirB, runId: runIdB });
  writeCommand({ runDir: dirB, runId: runIdB, type: 'estop' });
  let callsB = 0;
  const summaryB = await runControlledTasks({
    controller: controllerB,
    commandQueue: queueB,
    commandPollMs: 10,
    workerId: 'w-estop',
    runTask: async () => { callsB += 1; return { state: 'done' }; }
  });
  eq('estop 后不 claim 新任务', [summaryB.total, callsB], [0, 0]);
  eq('stopReason=estop', summaryB.stopReason, 'estop');
  eq('任务仍 queued、未被悄悄消耗', controllerB.snapshot().counts.queued, 2);
  const resumeB = writeCommand({ runDir: dirB, runId: runIdB, type: 'resume' });
  const summaryB2 = await runControlledTasks({
    controller: controllerB,
    commandQueue: queueB,
    commandPollMs: 10,
    workerId: 'w-estop',
    runTask: async () => { callsB += 1; return { state: 'done' }; }
  });
  eq('estop 后写 resume 也不自动恢复', [summaryB2.total, callsB, summaryB2.stopReason], [0, 0, 'estop']);
  eq('resume 被拒绝（estop-latched）', [readJson(resumeB.file).status, readJson(resumeB.file).result.reason], ['rejected', 'estop-latched']);
  const freshDir = path.join(rootB, 'r-fresh-run');
  eq('新 run 的命令队列没有 estop', createCommandQueue({ runDir: freshDir, runId: 'r-fresh-run' }).snapshot().state, { paused: false, estop: false, mode: null });

  // (c) 任务执行中 estop：当前任务收尾，不再 claim 下一个
  const rootC = tempDir('hmi-worker-estop-mid-');
  const runIdC = 'r-20261214-220002-estopmid';
  const dirC = path.join(rootC, runIdC);
  const controllerC = makeController(runIdC, dirC);
  await controllerC.enqueue([
    { unit: 1, type: 'quiz', cid: 'm1' },
    { unit: 1, type: 'quiz', cid: 'm2' }
  ]);
  const queueC = createCommandQueue({ runDir: dirC, runId: runIdC });
  let callsC = 0;
  const summaryC = await runControlledTasks({
    controller: controllerC,
    commandQueue: queueC,
    commandPollMs: 10,
    workerId: 'w-estop-mid',
    runTask: async () => {
      callsC += 1;
      if (callsC === 1) writeCommand({ runDir: dirC, runId: runIdC, type: 'estop' });
      return { state: 'done' };
    }
  });
  eq('已开始的当前任务不硬杀、正常完成', [callsC, summaryC.done, summaryC.total], [1, 1, 1]);
  eq('之后不再 claim', [summaryC.stopReason, controllerC.snapshot().counts.queued], ['estop', 1]);

  // (d) step 安全点 pause：正在跑的 step 完成，下一个 step 等待 resume
  const rootD = tempDir('hmi-worker-step-pause-');
  const runIdD = 'r-20261214-220003-step';
  const dirD = path.join(rootD, runIdD);
  const controllerD = makeController(runIdD, dirD);
  await controllerD.enqueue([{ unit: 1, type: 'quiz', cid: 'step1', submit: 'machine' }]);
  const queueD = createCommandQueue({ runDir: dirD, runId: runIdD });
  let answerCalls = 0;
  let resumeAt = 0;
  let answerAt = 0;
  const portsD = {
    locate: () => 'found',
    read: () => {
      writeCommand({ runDir: dirD, runId: runIdD, type: 'pause' });
      return 'ok';
    },
    answer: () => { answerCalls += 1; answerAt = Date.now(); return { event: 'ok', answer: 'A' }; },
    fill: () => 'ok',
    submit: () => 'ok',
    verify: () => 'ok'
  };
  const runTaskD = createControlledTaskRunner({
    ports: portsD,
    policy: { pace: 0, retries: 0, submitUnitQuiz: 'human' },
    onEvent: () => {},
    commandQueue: queueD,
    commandPollMs: 10,
    commandWaitTimeoutMs: 2000
  });
  const runningD = runControlledTasks({
    controller: controllerD,
    commandQueue: queueD,
    commandPollMs: 10,
    commandWaitTimeoutMs: 2000,
    workerId: 'w-step',
    runTask: runTaskD
  });
  await sleep(80);
  eq('pause 在下一个 step 前等待（answer 未执行）', answerCalls, 0);
  resumeAt = Date.now();
  await writeCommand({ runDir: dirD, runId: runIdD, type: 'resume' });
  const summaryD = await runningD;
  eq('resume 后 step 继续', [answerCalls, summaryD.done], [1, 1]);
  ok('answer 发生在 resume 之后', answerAt >= resumeAt, `resumeAt=${resumeAt} answerAt=${answerAt}`);

  // (e) step 安全点 estop：已开始 step 完成，后续 step 不执行，当前任务按 paused 结算
  const rootE = tempDir('hmi-worker-step-estop-');
  const runIdE = 'r-20261214-220004-stepestop';
  const dirE = path.join(rootE, runIdE);
  const controllerE = makeController(runIdE, dirE);
  await controllerE.enqueue([{ unit: 1, type: 'video', cid: 'v1' }]);
  const queueE = createCommandQueue({ runDir: dirE, runId: runIdE });
  let playCalls = 0;
  let verifyCalls = 0;
  const portsE = {
    locate: () => 'found',
    play: () => {
      playCalls += 1;
      writeCommand({ runDir: dirE, runId: runIdE, type: 'estop' });
      return 'ok';
    },
    verify: () => { verifyCalls += 1; return 'ok'; }
  };
  const runTaskE = createControlledTaskRunner({
    ports: portsE,
    policy: { pace: 0, retries: 0 },
    onEvent: () => {},
    commandQueue: queueE,
    commandPollMs: 10
  });
  const summaryE = await runControlledTasks({
    controller: controllerE,
    commandQueue: queueE,
    commandPollMs: 10,
    workerId: 'w-step-estop',
    runTask: runTaskE
  });
  eq('已开始的 step 跑完，后续 step 不执行', [playCalls, verifyCalls], [1, 0]);
  eq('当前任务按 paused 结算（不失败、不自动回队）', [summaryE.paused, taskOf(controllerE, 'u1:video:v1').status], [1, 'paused']);
  eq('之后不再 claim 且 stopReason=estop', summaryE.stopReason, 'estop');
  eq('controller 结果没有产生新 claim', summaryE.total, 1);
}

/* ============================================================
 * [4] 命令结果/审计可见；默认路径（不加 --controller）不受影响
 * ============================================================ */
console.log('\n[4] 审计/HMI 可见；默认路径不建/不消费命令队列');
{
  // 审计 + read-model 可见
  const root = tempDir('hmi-cmd-audit-');
  const runId = 'r-20261214-230000-audit';
  const runDir = path.join(root, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const journal = createJournal({ runId, runDir, warn: () => {} });
  journal.start();
  const controller = createController({
    runId,
    dir: runDir,
    leaseTtlMs: 5000,
    onEvent: e => journal.event(e),
    warn: () => {}
  });
  await controller.enqueue([{ unit: 1, type: 'quiz', cid: 'a1' }]);
  const queue = createCommandQueue({ runDir, runId, onEvent: e => journal.event(e) });
  const pause = writeCommand({ runDir, runId, type: 'pause' });
  const running = runControlledTasks({
    controller,
    commandQueue: queue,
    commandPollMs: 10,
    commandWaitTimeoutMs: 2000,
    workerId: 'w-audit',
    runTask: async () => ({ state: 'done' })
  });
  await sleep(80);
  await writeCommand({ runDir, runId, type: 'resume' });
  const summary = await running;
  eq('审计运行完成', [summary.done, summary.failed], [1, 0]);
  const events = readJsonl(journal.eventsFile).items;
  ok('journal 记录 command.result', events.some(e => e.type === 'command.result' && e.commandId === pause.command.id && e.status === 'applied'));
  ok('journal 记录 resume 结果', events.some(e => e.type === 'command.result' && e.commandType === 'resume' && e.status === 'applied'));
  ok('审计日志不落 token', !/token/i.test(fs.readFileSync(journal.eventsFile, 'utf8')));
  journal.finish({ ok: true, total: 1, done: 1 });
  const latest = readLatestRun({ runsDir: root });
  eq('read-model 列出 2 条命令', latest.commands.length, 2);
  eq('read-model 命令结果可见', latest.commands.filter(c => c.status === 'applied').length, 2);
  eq('read-model 可见控制态', latest.commandState, { paused: false, estop: false, mode: null });
  eq('read-model 标记 controller run', latest.isControllerRun, true);

  // 默认路径：不创建/不消费命令队列
  eq('controllerModeEnabled 默认关闭', controllerModeEnabled({}), false);
  const rootDef = tempDir('hmi-cmd-default-');
  const runsDir = path.join(rootDef, 'runs');
  const stateFile = path.join(rootDef, 'state.json');
  const tasks = [{ unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'q1', submit: 'machine' }];
  const controllerCalls = { n: 0 };
  const defaultReport = await runFramework({
    units: [1], max: 6, dry: false, pace: 0, task: 'lesson-quiz', stateFile,
    controller: false,
    course,
    deps: {
      connect: async () => fakeCdp(),
      discover: async () => tasks.map(t => ({ ...t })),
      discoverUnitQuizzes: async () => tasks.map(t => ({ ...t })),
      createPorts: () => okQuizPorts(),
      createUnitQuizPorts: () => okQuizPorts(),
      createJournal: options => createJournal({ ...options, runsDir }),
      createController: options => {
        controllerCalls.n += 1;
        return createController({ ...options, warn: () => {} });
      }
    }
  });
  eq('默认路径 report.ok', defaultReport.ok, true);
  eq('默认路径 done=1', defaultReport.done, 1);
  eq('默认路径不调用 createController', controllerCalls.n, 0);
  eq('默认路径不创建 commands 目录', findByName(rootDef, COMMANDS_DIR).length, 0);
  ok('默认路径无 controller 报告字段', !('controller' in defaultReport));
}

/* ============================================================
 * [5] 安全边界：命令模块不是浏览器/CDP 入口；HMI 无开始/提交按钮
 * ============================================================ */
console.log('\n[5] 安全边界：命令队列只写意图，不碰浏览器；没有开始/提交命令');
{
  const cmdSrc = fs.readFileSync(COMMANDS_MODULE, 'utf8');
  ok('commands.mjs 不引用 CDP/浏览器/提交动作',
    !/cdp|Runtime\.evaluate|Page\.navigate|bringToFront|quiz\.start|\.submit\(/i.test(cmdSrc));
  const hmiSrc = fs.readFileSync(HMI_SCRIPT, 'utf8');
  ok('HMI 源码不出现 0.0.0.0', !/0\.0\.0\.0/.test(hmiSrc));
  ok('HMI 不提供任意 CDP/页面操作入口', !/Runtime\.evaluate|Page\.navigate|bringToFront/i.test(hmiSrc));
  ok('HMI 只允许 allowlist 命令（含 mode-manual/mode-auto）', hmiSrc.includes('pause') && hmiSrc.includes('resume') && hmiSrc.includes('estop')
    && hmiSrc.includes('mode-manual') && hmiSrc.includes('mode-auto')
    && !/api\/commands[\s\S]{0,400}start-quiz/.test(hmiSrc));
}

for (const d of temps) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* 清理失败不影响测试结论 */ }
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（Phase 1B2a：命令队列 / HMI token POST / worker 安全点 / estop 锁存，0 浏览器）');
}
