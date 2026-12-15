/**
 * tests/hmi-permit-alarm.test.mjs —— Phase 3D 子任务 C：Alarm/Permit 只读投影 + HMI 受控接口
 *
 * 覆盖：
 *   1. read-model：alarms / permits 投影（活跃/已用/撤销/过期/计数/限额/坏项）；
 *      缺失文件、坏 JSON、无 run 均不崩且返回明确空结构；
 *   2. HMI：无 token 拒绝（401）；有 token 但无 confirm 拒绝（400）；
 *      带 token + confirm 后 ack/reset alarm、grant/revoke permit 成功并落盘；
 *      成功/拒绝写审计事件；不改 state.json / run.json / commands/；
 *   3. 坏 alarms.json / permits.json 下 HMI 仍可读（/api/latest、/）且接口不崩；
 *   4. 安全边界：页面/源码无 innerHTML、无开始测验/任务执行入口、无 CDP、仍只 127.0.0.1。
 *
 * 跑（cwd=quizauto）：node tests/hmi-permit-alarm.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readLatestRun,
  readJsonl,
  projectAlarms,
  projectPermits
} from '../../packages/control/read-model.mjs';
import { createHmiServer } from '../../tools/hmi-server.mjs';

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
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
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

const futureIso = () => new Date(Date.now() + 10 * 60 * 1000).toISOString();
const pastIso = () => new Date(Date.now() - 10 * 60 * 1000).toISOString();
const nowIso = () => new Date().toISOString();

/* ============================================================
 * [1] read-model：alarms / permits 投影
 * ============================================================ */
console.log('\n[1] read-model：alarms / permits 投影 + 缺失/坏文件/无 run 容忍');
{
  const dir = tempDir('hmi-proj-');
  const alarmFile = path.join(dir, 'alarms.json');
  const permitFile = path.join(dir, 'permits.json');

  writeJson(alarmFile, {
    version: 1,
    updatedAt: nowIso(),
    alarms: [
      { id: 'al-1', severity: 'critical', code: 'ESTOP', message: '急停', taskKey: 'u1:quiz', ackAt: null, resetAt: null, requiresAck: true },
      { id: 'al-2', severity: 'warning', code: 'WARN', message: '告警', ackAt: nowIso(), ackBy: 'human', resetAt: null },
      { id: 'al-3', severity: 'info', code: 'INFO', message: '已复位', ackAt: nowIso(), resetAt: nowIso() },
      { id: 'al-4', severity: 'critical', code: 'ESTOP2', message: '已确认未复位', ackAt: nowIso(), resetAt: null },
      null,
      { severity: 'warning', message: '缺 id' }
    ]
  });
  const alarms = projectAlarms({ file: alarmFile });
  eq('alarms 文件 ok', [alarms.ok, alarms.missing, alarms.bad, alarms.total], [true, false, 2, 4]);
  eq('alarms active 仅未 reset（3 条）', alarms.active.map(a => a.id), ['al-1', 'al-2', 'al-4']);
  eq('alarms counts', alarms.counts, { total: 4, active: 3, acked: 3, unackedCritical: 1 });
  eq('alarms 默认不截断', [alarms.truncated, alarms.items.length], [false, 4]);
  const limited = projectAlarms({ file: alarmFile, limit: 2 });
  eq('alarms limit=2 取最近 2 条并标记截断', [limited.items.map(a => a.id), limited.truncated], [['al-3', 'al-4'], true]);
  eq('裸数组 alarms 文件缺失时按缺失处理', projectAlarms({ file: path.join(dir, 'alarms-array.json') }).missing, true);
  writeJson(path.join(dir, 'alarms-array.json'), [{ id: 'al-x', severity: 'info', message: 'm' }]);
  eq('alarms 裸数组也可读', projectAlarms({ file: path.join(dir, 'alarms-array.json') }).total, 1);

  writeJson(permitFile, {
    version: 1,
    permits: [
      { id: 'p-active', action: 'unit-quiz.submit', taskKey: 'u1:quiz', expiresAt: futureIso(), usedAt: null, revokedAt: null },
      { id: 'p-used', action: 'unit-quiz.submit', taskKey: 'u1:quiz', expiresAt: futureIso(), usedAt: nowIso(), revokedAt: null },
      { id: 'p-revoked', action: 'unit-quiz.submit', taskKey: 'u2:quiz', expiresAt: futureIso(), usedAt: null, revokedAt: nowIso() },
      { id: 'p-expired', action: 'unit-quiz.submit', taskKey: 'u3:quiz', expiresAt: pastIso(), usedAt: null, revokedAt: null },
      { id: 'p-bad-exp', action: 'unit-quiz.submit', taskKey: 'u4:quiz', expiresAt: 'not-a-date', usedAt: null, revokedAt: null },
      'garbage'
    ]
  });
  const permits = projectPermits({ file: permitFile });
  eq('permits 文件 ok', [permits.ok, permits.missing, permits.bad, permits.total], [true, false, 1, 5]);
  eq('permits active 仅有效未用未撤销', permits.active.map(p => p.id), ['p-active']);
  eq('permits counts', permits.counts, { total: 5, active: 1, used: 1, revoked: 1, expired: 2 });
  ok('permits 带 asOf', typeof permits.asOf === 'string' && !Number.isNaN(Date.parse(permits.asOf)));
  const permitsPast = projectPermits({ file: permitFile, now: () => new Date(Date.now() + 60 * 60 * 1000) });
  eq('permits 时钟推进后 active=0 / expired=3', [permitsPast.counts.active, permitsPast.counts.expired], [0, 3]);

  // 缺失文件：明确空结构，不抛
  const missingAlarm = projectAlarms({ file: path.join(dir, 'nope-alarms.json') });
  eq('缺失 alarms：ok=true/missing=true/空', [missingAlarm.ok, missingAlarm.missing, missingAlarm.total, missingAlarm.active, missingAlarm.error], [true, true, 0, [], null]);
  const missingPermit = projectPermits({ file: path.join(dir, 'nope-permits.json') });
  eq('缺失 permits：ok=true/missing=true/空', [missingPermit.ok, missingPermit.missing, missingPermit.total, missingPermit.active, missingPermit.error], [true, true, 0, [], null]);

  // 坏 JSON：ok=false + error，但结构完整、不抛
  const badAlarmFile = path.join(dir, 'bad-alarms.json');
  const badPermitFile = path.join(dir, 'bad-permits.json');
  fs.writeFileSync(badAlarmFile, '{not json', 'utf8');
  fs.writeFileSync(badPermitFile, '{"permits": [', 'utf8');
  const badAlarms = projectAlarms({ file: badAlarmFile });
  eq('坏 alarms：ok=false 且空列表', [badAlarms.ok, badAlarms.missing, badAlarms.total, badAlarms.active, typeof badAlarms.error], [false, false, 0, [], 'string']);
  const badPermits = projectPermits({ file: badPermitFile });
  eq('坏 permits：ok=false 且空列表', [badPermits.ok, badPermits.missing, badPermits.total, badPermits.active, typeof badPermits.error], [false, false, 0, [], 'string']);
  eq('未知形状也按坏文件处理', (() => {
    const weird = path.join(dir, 'weird.json');
    fs.writeFileSync(weird, '{"other": 1}', 'utf8');
    const p = projectAlarms({ file: weird });
    return [p.ok, p.total, p.error];
  })(), [false, 0, 'unexpected-shape']);

  // 无 run：投影响应仍在（HMI 即使没有运行数据也能看报警/许可）
  const noRuns = readLatestRun({ runsDir: path.join(dir, 'no-such-runs'), alarmFile, permitFile });
  eq('无 run：empty=true 但仍返回 alarms/permits', [noRuns.empty, noRuns.run, noRuns.alarms.counts.active, noRuns.permits.counts.active], [true, null, 3, 1]);

  // 有 run：投影与 run 同包返回
  const runsRoot = path.join(dir, 'runs');
  const runDir = path.join(runsRoot, 'r-proj-0001');
  fs.mkdirSync(runDir, { recursive: true });
  writeJson(path.join(runDir, 'run.json'), { runId: 'r-proj-0001', status: 'running', startedAt: '2026-12-15T01:00:00.000Z' });
  const withRun = readLatestRun({ runsDir: runsRoot, alarmFile, permitFile });
  eq('有 run：alarms/permits 与 run 一起返回',
    [withRun.empty, withRun.runId, withRun.alarms.counts.active, withRun.permits.counts.active], [false, 'r-proj-0001', 3, 1]);
  const missingProj = readLatestRun({ runsDir: runsRoot, alarmFile: path.join(dir, 'nope-a.json'), permitFile: path.join(dir, 'nope-p.json') });
  eq('readLatestRun 缺失投影文件不崩', [missingProj.alarms.missing, missingProj.permits.missing, missingProj.runId],
    [true, true, 'r-proj-0001']);
}

/* ============================================================
 * [2] HMI 受控接口：token + confirm、成功/拒绝写事件、不改运行账本
 * ============================================================ */
console.log('\n[2] HMI 受控接口：无 token 拒绝 / 带 token+confirm 成功 / 审计事件');
{
  const root = tempDir('hmi-control-');
  const runsRoot = path.join(root, 'runs');
  const controlDir = path.join(root, 'control');
  const alarmFile = path.join(controlDir, 'alarms.json');
  const permitFile = path.join(controlDir, 'permits.json');
  const auditFile = path.join(controlDir, 'hmi-events.jsonl');
  const runId = 'r-hmi-0001';
  const runDir = path.join(runsRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });
  writeJson(path.join(runDir, 'run.json'), { runId, status: 'running', startedAt: '2026-12-15T01:00:00.000Z' });
  const stateFile = path.join(runDir, 'state.json');
  fs.writeFileSync(stateFile, '{"done":{}}\n', 'utf8');
  const stateBefore = fs.readFileSync(stateFile, 'utf8');
  const runBefore = fs.readFileSync(path.join(runDir, 'run.json'), 'utf8');

  writeJson(alarmFile, {
    version: 1,
    alarms: [
      { id: 'al-1', severity: 'critical', code: 'ESTOP', message: '急停', taskKey: 'u1:quiz', ackAt: null, resetAt: null, requiresAck: true },
      { id: 'al-2', severity: 'critical', code: 'ESTOP2', message: '第二个急停', taskKey: 'u1:quiz', ackAt: null, resetAt: null, requiresAck: true }
    ]
  });

  const token = 'permit-alarm-test-token-0123456789abcdef';
  const headers = { 'Content-Type': 'application/json', 'X-HMI-Token': token };
  const server = createHmiServer({ runsDir: runsRoot, token, alarmFile, permitFile, auditFile });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const latest0 = await fetchJson(`${base}/api/latest`);
    eq('/api/latest 带 alarms/permits 投影',
      [latest0.res.status, latest0.json.alarms.counts.active, latest0.json.permits.counts.active, latest0.json.permits.missing],
      [200, 2, 0, true]);

    // 无 token：四个受控接口全部 401，且不改文件
    const noTokenCases = [
      ['/api/alarms/ack', { id: 'al-1', confirm: true }],
      ['/api/alarms/reset', { id: 'al-1', confirm: true }],
      ['/api/permits/grant', { action: 'unit-quiz.submit', taskKey: 'u1:quiz', confirm: true }],
      ['/api/permits/revoke', { id: 'p-x', confirm: true }]
    ];
    for (const [route, payload] of noTokenCases) {
      const r = await fetchJson(`${base}${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
      eq(`${route} 无 token → 401`, [r.res.status, r.json && r.json.error], [401, 'unauthorized']);
    }
    eq('无 token 未改 alarms.json', readJson(alarmFile).alarms[0].ackAt, null);
    ok('无 token 未写 permits.json', !fs.existsSync(permitFile));
    let auditEvents = readJsonl(auditFile).items;
    eq('无 token 拒绝写 4 条审计事件',
      auditEvents.filter(e => e.type === 'hmi.denied' && e.reason === 'unauthorized').map(e => e.op).sort(),
      ['alarm.ack', 'alarm.reset', 'permit.grant', 'permit.revoke']);

    // 有 token 但没确认：400，且不改文件
    const noConfirmAck = await fetchJson(`${base}/api/alarms/ack`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'al-1' })
    });
    eq('有 token 无 confirm 的 ack → 400 confirmation-required',
      [noConfirmAck.res.status, noConfirmAck.json && noConfirmAck.json.error], [400, 'confirmation-required']);
    const falseConfirmGrant = await fetchJson(`${base}/api/permits/grant`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'unit-quiz.submit', taskKey: 'u1:quiz', confirm: false })
    });
    eq('confirm=false 的 grant → 400 confirmation-required',
      [falseConfirmGrant.res.status, falseConfirmGrant.json && falseConfirmGrant.json.error], [400, 'confirmation-required']);
    eq('未确认未改 alarms.json', readJson(alarmFile).alarms[0].ackAt, null);
    ok('未确认未写 permits.json', !fs.existsSync(permitFile));

    // 未经 ack 的 critical 不能 reset
    const unackedReset = await fetchJson(`${base}/api/alarms/reset`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'al-2', confirm: true })
    });
    eq('未确认 critical 的 reset → 409 unacked-critical',
      [unackedReset.res.status, unackedReset.json && unackedReset.json.error], [409, 'unacked-critical']);
    eq('unacked-critical 未复位', readJson(alarmFile).alarms[1].resetAt, null);

    // 带 token + confirm：ack 成功
    const ack = await fetchJson(`${base}/api/alarms/ack`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'al-1', confirm: true })
    });
    eq('带 token+confirm 的 ack → 200',
      [ack.res.status, ack.json && ack.json.ok, !!(ack.json && ack.json.alarm && ack.json.alarm.ackAt)],
      [200, true, true]);
    eq('ack 落盘 ackBy=hmi', [readJson(alarmFile).alarms[0].ackBy, !readJson(alarmFile).alarms[0].ackAt], ['hmi', false]);

    // reset 已 ack 的 critical 成功
    const reset = await fetchJson(`${base}/api/alarms/reset`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'al-1', confirm: true })
    });
    eq('ack 后 reset → 200 且落盘 resetAt',
      [reset.res.status, reset.json && reset.json.ok, !!readJson(alarmFile).alarms[0].resetAt], [200, true, true]);

    // 带 token + confirm：grant 成功
    const grant = await fetchJson(`${base}/api/permits/grant`, {
      method: 'POST', headers,
      body: JSON.stringify({ action: 'unit-quiz.submit', taskKey: 'u1:quiz', confirm: true })
    });
    const grantedId = grant.json && grant.json.permit && grant.json.permit.id;
    eq('带 token+confirm 的 grant → 200 且返回 permit',
      [grant.res.status, grant.json && grant.json.ok, typeof grantedId, grant.json && grant.json.permit && grant.json.permit.action],
      [200, true, 'string', 'unit-quiz.submit']);
    const permitOnDisk = readJson(permitFile);
    eq('grant 落盘 permits.json', [Array.isArray(permitOnDisk && permitOnDisk.permits), permitOnDisk && permitOnDisk.permits.length], [true, 1]);

    // HMI 投影可见 active permit
    let latest = await fetchJson(`${base}/api/latest`);
    eq('/api/latest 显示 active permit 与已复位报警',
      [latest.json.permits.counts.active, latest.json.permits.active[0] && latest.json.permits.active[0].action,
        latest.json.alarms.counts.active, latest.json.alarms.active.map(a => a.id)],
      [1, 'unit-quiz.submit', 1, ['al-2']]);

    // 非法参数 / 未知 id
    const badAction = await fetchJson(`${base}/api/permits/grant`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'Bad Action', taskKey: 'u1:quiz', confirm: true })
    });
    eq('非法 permit action → 400 invalid-action',
      [badAction.res.status, badAction.json && badAction.json.error], [400, 'invalid-action']);
    const missingTask = await fetchJson(`${base}/api/permits/grant`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'unit-quiz.submit', confirm: true })
    });
    eq('缺少 taskKey → 400 missing-task-key',
      [missingTask.res.status, missingTask.json && missingTask.json.error], [400, 'missing-task-key']);
    const missingAck = await fetchJson(`${base}/api/alarms/ack`, {
      method: 'POST', headers, body: JSON.stringify({ confirm: true })
    });
    eq('缺少 id 的 ack → 400 missing-id',
      [missingAck.res.status, missingAck.json && missingAck.json.error], [400, 'missing-id']);
    const unknownAck = await fetchJson(`${base}/api/alarms/ack`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'al-nope', confirm: true })
    });
    eq('未知报警 id → 404 not-found',
      [unknownAck.res.status, unknownAck.json && unknownAck.json.error], [404, 'not-found']);
    const unknownRevoke = await fetchJson(`${base}/api/permits/revoke`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'p-nope', confirm: true })
    });
    eq('未知 permit id → 404 not-found',
      [unknownRevoke.res.status, unknownRevoke.json && unknownRevoke.json.error], [404, 'not-found']);

    // revoke 成功
    const revoke = await fetchJson(`${base}/api/permits/revoke`, {
      method: 'POST', headers, body: JSON.stringify({ id: grantedId, confirm: true })
    });
    eq('带 token+confirm 的 revoke → 200 且落盘 revokedAt',
      [revoke.res.status, revoke.json && revoke.json.ok, !!(revoke.json && revoke.json.permit && revoke.json.permit.revokedAt)], [200, true, true]);
    latest = await fetchJson(`${base}/api/latest`);
    eq('revoke 后 active permit=0', latest.json.permits.counts.active, 0);

    // 审计事件：成功 + 拒绝都有
    auditEvents = readJsonl(auditFile).items;
    ok('审计含 alarm.acked', auditEvents.some(e => e.type === 'alarm.acked' && e.id === 'al-1' && e.by === 'hmi'));
    ok('审计含 alarm.reset', auditEvents.some(e => e.type === 'alarm.reset' && e.id === 'al-1'));
    ok('审计含 permit.granted', auditEvents.some(e => e.type === 'permit.granted' && e.id === grantedId
      && e.action === 'unit-quiz.submit' && e.taskKey === 'u1:quiz'));
    ok('审计含 permit.revoked', auditEvents.some(e => e.type === 'permit.revoked' && e.id === grantedId));
    ok('审计含各类拒绝事件', auditEvents.some(e => e.type === 'hmi.denied' && e.reason === 'confirmation-required')
      && auditEvents.some(e => e.type === 'hmi.denied' && e.reason === 'unacked-critical')
      && auditEvents.some(e => e.type === 'hmi.denied' && e.reason === 'invalid-action')
      && auditEvents.some(e => e.type === 'hmi.denied' && e.reason === 'missing-task-key')
      && auditEvents.some(e => e.type === 'hmi.denied' && e.reason === 'not-found'));
    ok('审计事件都有 at 时间', auditEvents.every(e => typeof e.at === 'string' && !Number.isNaN(Date.parse(e.at))));
    const auditRaw = fs.readFileSync(auditFile, 'utf8');
    ok('审计不落 token', !auditRaw.includes(token) && !/"token"\s*:/.test(auditRaw));

    // 不直接改 state.json / run.json，不写命令队列
    eq('state.json 未被修改', fs.readFileSync(stateFile, 'utf8'), stateBefore);
    eq('run.json 未被修改', fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'), runBefore);
    ok('未创建 commands/（不新增任务命令）', !fs.existsSync(path.join(runDir, 'commands')));
  } finally {
    const closed = await closeServer(server);
    ok('HMI 受控接口测试服务可关闭', closed === true);
  }
}

/* ============================================================
 * [3] 坏文件不崩：HMI 读取与接口都返回明确错误
 * ============================================================ */
console.log('\n[3] 坏 alarms/permits 文件：HMI 不崩、返回明确空投影');
{
  const root = tempDir('hmi-badfiles-');
  const runsRoot = path.join(root, 'runs');
  const controlDir = path.join(root, 'control');
  const alarmFile = path.join(controlDir, 'alarms.json');
  const permitFile = path.join(controlDir, 'permits.json');
  const auditFile = path.join(controlDir, 'hmi-events.jsonl');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(alarmFile, '{broken alarms', 'utf8');
  fs.writeFileSync(permitFile, 'not json at all', 'utf8');
  const runId = 'r-bad-0001';
  fs.mkdirSync(path.join(runsRoot, runId), { recursive: true });
  writeJson(path.join(runsRoot, runId, 'run.json'), { runId, status: 'running', startedAt: '2026-12-15T02:00:00.000Z' });

  const token = 'bad-files-token-0123456789abcdef';
  const headers = { 'Content-Type': 'application/json', 'X-HMI-Token': token };
  const server = createHmiServer({ runsDir: runsRoot, token, alarmFile, permitFile, auditFile });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const latest = await fetchJson(`${base}/api/latest`);
    eq('坏文件下 /api/latest 仍 200 且有 run',
      [latest.res.status, latest.json.run && latest.json.run.runId], [200, runId]);
    eq('坏 alarm 文件 → ok=false/空投影',
      [latest.json.alarms.ok, latest.json.alarms.total, latest.json.alarms.active, typeof latest.json.alarms.error],
      [false, 0, [], 'string']);
    eq('坏 permit 文件 → ok=false/空投影',
      [latest.json.permits.ok, latest.json.permits.total, latest.json.permits.active, typeof latest.json.permits.error],
      [false, 0, [], 'string']);

    const page = await fetchJson(`${base}/`);
    eq('坏文件下 GET / 仍 200', page.res.status, 200);

    const ack = await fetchJson(`${base}/api/alarms/ack`, {
      method: 'POST', headers, body: JSON.stringify({ id: 'al-x', confirm: true })
    });
    eq('坏文件下 ack 不崩，返回 404 not-found',
      [ack.res.status, ack.json && ack.json.error], [404, 'not-found']);
    const after = await fetchJson(`${base}/api/latest`);
    eq('接口失败后服务仍可用', after.res.status, 200);
    ok('坏文件下的拒绝也写审计', readJsonl(auditFile).items.some(e => e.type === 'hmi.denied' && e.op === 'alarm.ack' && e.reason === 'not-found'));
  } finally {
    const closed = await closeServer(server);
    ok('坏文件 HMI 测试服务可关闭', closed === true);
  }
}

/* ============================================================
 * [4] 页面显示 / 二次确认 / 安全边界
 * ============================================================ */
console.log('\n[4] HMI 页面：alarms/permits 显示、二次确认、无任务执行入口');
{
  const root = tempDir('hmi-page-');
  const token = 'page-token-0123456789abcdef';
  const server = createHmiServer({
    runsDir: path.join(root, 'runs'),
    token,
    alarmFile: path.join(root, 'control', 'alarms.json'),
    permitFile: path.join(root, 'control', 'permits.json'),
    auditFile: path.join(root, 'control', 'hmi-events.jsonl')
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const page = await fetchJson(`${base}/`);
    const html = page.text;
    eq('GET / 200', page.res.status, 200);
    ok('页面有 alarms/permits 展示区',
      ['alarms', 'permits', 'alarmActiveCount', 'alarmCriticalCount', 'permitActiveCount', 'permitTotalCount', 'btnGrantPermit', 'permitAction', 'permitTaskKey']
        .every(id => html.includes(`id="${id}"`)));
    ok('页面有 Ack/Reset/Revoke 文案', html.includes('Ack 确认') && html.includes('Reset 复位') && html.includes('Revoke 撤销'));
    ok('页面 Grant/Revoke/Ack 都走 window.confirm 二次确认', html.includes('window.confirm'));
    ok('页面只用 textContent，不用 innerHTML', html.includes('textContent') && !html.includes('innerHTML'));
    ok('页面不出现开始测验入口', !html.includes('开始测验') && !html.includes('submitMode'));
    ok('页面声明不改 SafetyGate / 不自动放行自动提交',
      html.includes('不改 SafetyGate') && html.includes('不自动放行自动提交'));
  } finally {
    await closeServer(server);
  }

  const hmiSrc = fs.readFileSync(HMI_SCRIPT, 'utf8');
  ok('HMI 不出现任意 CDP/页面操作入口', !/Runtime\.evaluate|Page\.navigate|bringToFront/i.test(hmiSrc));
  ok('HMI 仍只绑定本地回环（无 0.0.0.0）', !/0\.0\.0\.0/.test(hmiSrc));
  ok('HMI 源码不引用 worker / unitquiz 执行路径', !/worker\.mjs|unitquiz\.mjs/.test(hmiSrc));
  ok('HMI 源码无 innerHTML', !hmiSrc.includes('innerHTML'));
  ok('HMI 受控接口只开放 alarm/permit 四个动作',
    hmiSrc.includes('/api/alarms/ack') && hmiSrc.includes('/api/alarms/reset')
    && hmiSrc.includes('/api/permits/grant') && hmiSrc.includes('/api/permits/revoke')
    && !/api\/(alarms|permits)\/(start|submit|run)/.test(hmiSrc));
}

for (const d of temps) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* 清理失败不影响测试结论 */ }
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（Phase 3D：alarms/permits 投影 / HMI token+confirm 受控接口 / 审计事件，0 浏览器）');
}
