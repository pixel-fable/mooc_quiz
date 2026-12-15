/**
 * tests/control-hmi.test.mjs —— Phase 0B 事件/证据 + 只读 HMI（0 浏览器，毫秒~秒级）
 *
 * 覆盖任务卡 §4：
 *   1. journal：events 行数/seq/runId；run.json 开始 running / 结束摘要；写失败不抛
 *   2. evidence：来自 verify 的 value；经 runner task.end 带出；无 value 不编造
 *   3. read-model：目录缺失/坏行/半截 run.json 容忍；按 startedAt 选最新；限制条数
 *   4. HMI HTTP：GET /、/api/latest、/api/runs；POST/PUT/DELETE → 405
 *   5. HMI 在临时端口+临时目录启动，测试结束关闭，不依赖真实平台
 *   6. 转义：escapeHtml + 客户端 textContent（不用 innerHTML）
 *
 * 跑：node tests/control-hmi.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createJournal,
  createRunId,
  sanitizeForJournal
} from '../../packages/control/journal.mjs';
import {
  readLatestRun,
  listRuns,
  readJsonl
} from '../../packages/control/read-model.mjs';
import { runPipeline } from '../../packages/core/runner.mjs';
import {
  DEFAULT_PORT,
  HOST,
  DEFAULT_RUNS_DIR as HMI_DEFAULT_RUNS_DIR,
  parseArgs,
  escapeHtml
} from '../../tools/hmi-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HMI_SCRIPT = path.resolve(HERE, '..', '..', 'tools', 'hmi-server.mjs');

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
function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return null; }
}

function makeRun(root, name, runBody, eventsText, evidenceText) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (runBody !== undefined && runBody !== null) {
    fs.writeFileSync(path.join(dir, 'run.json'), typeof runBody === 'string' ? runBody : JSON.stringify(runBody), 'utf8');
  }
  if (eventsText !== undefined) fs.writeFileSync(path.join(dir, 'events.jsonl'), eventsText, 'utf8');
  if (evidenceText !== undefined) fs.writeFileSync(path.join(dir, 'evidence.jsonl'), evidenceText, 'utf8');
  return dir;
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { res, text, json };
}

function startHmi(args) {
  return new Promise((resolve, reject) => {
    const cp = spawn(process.execPath, [HMI_SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { cp.kill(); } catch (_) {}
      reject(new Error(`HMI 启动超时: ${out} ${err}`));
    }, 15000);
    cp.stdout.setEncoding('utf8');
    cp.stdout.on('data', chunk => {
      out += chunk;
      if (settled) return;
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        settled = true;
        clearTimeout(timer);
        resolve({ cp, port: Number(m[1]), getOutput: () => out });
      }
    });
    cp.stderr.setEncoding('utf8');
    cp.stderr.on('data', chunk => { err += chunk; });
    cp.on('exit', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`HMI 提前退出 code=${code}: ${out} ${err}`));
    });
  });
}

function stopHmi(child) {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    let done = false;
    const finish = val => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      finish(false);
    }, 5000);
    child.once('exit', () => finish(true));
    try { child.kill(); } catch (_) { finish(true); }
  });
}

console.log('\n[1] journal：events 行数/seq/runId、run.json 开始/结束、写失败不抛');
{
  const root = tempDir('mooc-journal-');
  const runId = 'r-20261214-120000-abcd';
  const j = createJournal({ runId, runsDir: root, meta: { engine: 'framework', task: 'lesson-quiz' } });
  eq('启动前不写 run.json', fs.existsSync(path.join(root, runId, 'run.json')), false);
  j.start();
  const runStart = readJson(path.join(root, runId, 'run.json'));
  eq('开始 run.json status=running', runStart && runStart.status, 'running');
  eq('开始 run.json runId', runStart && runStart.runId, runId);
  ok('开始时间 startedAt 合法', !!(runStart && typeof runStart.startedAt === 'string' && !Number.isNaN(Date.parse(runStart.startedAt))));

  j.event({ type: 'task.start', task: 'u1:video:v1', flow: 'media', unit: 1, kind: 'video' });
  j.event({ type: 'step.start', step: 'locate', task: 'u1:video:v1' });
  j.event({ type: 'step.ok', step: 'locate', task: 'u1:video:v1', ms: 12 });
  j.event({ type: 'task.end', task: 'u1:video:v1', state: 'done' });

  const evFile = path.join(root, runId, 'events.jsonl');
  const lines = fs.readFileSync(evFile, 'utf8').split(/\r?\n/).filter(Boolean);
  eq('events 行数 4', lines.length, 4);
  const evs = lines.map(l => JSON.parse(l));
  eq('seq 从 1 递增', evs.map(e => e.seq), [1, 2, 3, 4]);
  ok('每行 runId 一致', evs.every(e => e.runId === runId));
  ok('每行有 at/type', evs.every(e => typeof e.at === 'string' && typeof e.type === 'string'));
  eq('原始事件字段保留', evs[0].flow, 'media');
  eq('没有 value 不写 evidence.jsonl', fs.existsSync(path.join(root, runId, 'evidence.jsonl')), false);

  const runMid = readJson(path.join(root, runId, 'run.json'));
  eq('运行中计数 done=1', runMid && runMid.done, 1);
  eq('运行中 status 仍 running', runMid && runMid.status, 'running');

  j.finish({ ok: true, total: 1, done: 1, failed: 0, awaitingHuman: 0, paused: 0 });
  const runEnd = readJson(path.join(root, runId, 'run.json'));
  eq('结束 status=done', runEnd && runEnd.status, 'done');
  eq('结束 ok=true', runEnd && runEnd.ok, true);
  eq('结束 done=1', runEnd && runEnd.done, 1);
  ok('结束 endedAt 存在', !!(runEnd && typeof runEnd.endedAt === 'string'));

  const fixed = createRunId(new Date(2026, 11, 14, 19, 20, 21), () => 0x0abc / 0x10000);
  eq('runId 形状 r-YYYYMMDD-HHmmss-xxxx', fixed, 'r-20261214-192021-0abc');
  ok('runId 文件系统安全', !/[\\/:*?"<>|]/.test(fixed));

  // 敏感字段脱敏：不落密码/token/答案全文
  const jSec = createJournal({ runId: 'r-20261214-120001-0001', runsDir: root });
  jSec.start();
  jSec.event({
    type: 'step.error', step: 'answer', task: 'u1:quiz:q1', message: 'boom',
    password: 'sup3r-secret', token: 'tok-123', answer: 'A', nested: { cookie: 'c=1' }
  });
  const rawSec = fs.readFileSync(jSec.eventsFile, 'utf8');
  ok('不落密码值', !rawSec.includes('sup3r-secret'));
  ok('不落 token 值', !rawSec.includes('tok-123'));
  ok('不落答案全文', !rawSec.includes('"answer":"A"'));
  ok('敏感字段打脱敏标记', rawSec.includes('[redacted]'));
  eq('sanitizeForJournal 不改入参', sanitizeForJournal({ password: 'p', ok: 1 }), { password: '[redacted]', ok: 1 });

  // 写日志失败不能抛、不能改变主流程：把 runDir 指到一个普通文件
  const badTarget = path.join(root, 'not-a-dir');
  fs.writeFileSync(badTarget, 'x', 'utf8');
  const warnings = [];
  const jBad = createJournal({ runDir: badTarget, warn: m => warnings.push(String(m)) });
  let threw = false;
  try {
    jBad.start();
    jBad.event({ type: 'task.start', task: 'u1:video:v1' });
    jBad.finish({ ok: true, total: 1, done: 1 });
  } catch (_) { threw = true; }
  eq('写日志失败不抛出', threw, false);
  ok('写日志失败有告警', warnings.length > 0, warnings.join(' | '));
}

console.log('\n[2] evidence：verify value → task.end → evidence.jsonl（假端口，不碰浏览器）');
{
  const root = tempDir('mooc-evidence-');
  const runId = 'r-20261214-130000-0002';
  const j = createJournal({ runId, runsDir: root });
  j.start();
  const seen = [];
  const mediaValue = { kind: 'video', ok: true, ended: true, ct: 99.5, d: 100, weak: { learned: false } };
  const ports = {
    locate: () => 'found',
    play: () => 'ok',
    verify: () => ({ event: 'ok', value: mediaValue })
  };
  const report = await runPipeline({
    tasks: [{ unit: 1, type: 'video', cid: 'v1' }],
    state: {},
    policy: { pace: 0, retries: 0 },
    ports,
    onEvent: e => { seen.push(e); j.event(e); }
  });
  eq('假端口媒体任务 ok', report.ok, true);
  eq('媒体任务 done=1', report.done, 1);
  const endEv = seen.find(e => e.type === 'task.end');
  ok('task.end 带 verify 的 value', !!(endEv && endEv.value && endEv.value.ct === 99.5), endEv && Object.keys(endEv));
  const evid = readJsonl(path.join(root, runId, 'evidence.jsonl'));
  eq('evidence 记录 1 条', evid.items.length, 1);
  eq('evidence source=verify', evid.items[0].source, 'verify');
  eq('evidence value.ct=99.5', evid.items[0].value && evid.items[0].value.ct, 99.5);
  eq('evidence task 来自 task.end', evid.items[0].task, 'u1:video:v1');
  eq('evidence runId', evid.items[0].runId, runId);
  ok('evidence 有 id/at', !!(evid.items[0].id && evid.items[0].at));

  // 没有 value 的业务：不编造 value / evidence
  const seenQuiz = [];
  const quizPorts = {
    locate: () => 'found',
    read: () => 'ok',
    answer: () => ({ event: 'ok', answer: 'B' }),
    fill: () => 'ok',
    submit: () => 'ok',
    verify: () => 'ok'
  };
  const reportQuiz = await runPipeline({
    tasks: [{ unit: 1, type: 'quiz', cid: 'q1', submit: 'machine' }],
    state: {},
    policy: { pace: 0, retries: 0 },
    ports: quizPorts,
    onEvent: e => { seenQuiz.push(e); j.event(e); }
  });
  eq('无 value 的测验 done=1', reportQuiz.done, 1);
  const quizEnd = seenQuiz.find(e => e.type === 'task.end');
  ok('无 value 的 task.end 不带 value 字段', !!(quizEnd && !('value' in quizEnd)), quizEnd && Object.keys(quizEnd));
  eq('evidence 仍只有 1 条（未编造）', readJsonl(path.join(root, runId, 'evidence.jsonl')).items.length, 1);
  j.finish({ ok: true, total: 2, done: 2, failed: 0, awaitingHuman: 0, paused: 0 });
}

console.log('\n[3] read-model：缺失/坏行/半截容忍 + 最新 run 选择 + 条数上限');
{
  const root = tempDir('mooc-read-');
  const missing = readLatestRun({ runsDir: path.join(root, 'no-such-dir') });
  eq('目录缺失 empty=true', missing.empty, true);
  eq('目录缺失 run=null', missing.run, null);
  eq('目录缺失 events=[]', missing.events, []);
  eq('目录缺失不抛；ok=true', missing.ok, true);
  eq('目录缺失 listRuns 为空', listRuns({ runsDir: path.join(root, 'no-such-dir') }).runs, []);

  // 旧 run：事件/证据里塞坏行
  const oldEvents = [
    JSON.stringify({ runId: 'r-old', seq: 1, at: '2026-12-14T10:00:00.000Z', type: 'task.start', task: 'u1:quiz:q1' }),
    '{broken line',
    '',
    JSON.stringify({ runId: 'r-old', seq: 2, at: '2026-12-14T10:00:01.000Z', type: 'task.end', task: 'u1:quiz:q1', state: 'done' })
  ].join('\n') + '\n';
  const oldEvidence = [
    JSON.stringify({ id: 'ev-old-1', runId: 'r-old', task: 'u1:quiz:q1', value: { ok: true }, at: '2026-12-14T10:00:01.000Z' }),
    'not json at all'
  ].join('\n') + '\n';
  const oldDir = makeRun(root, 'r-old', {
    runId: 'r-old', status: 'done', startedAt: '2026-12-14T10:00:00.000Z',
    endedAt: '2026-12-14T10:00:01.000Z', ok: true, total: 1, done: 1
  }, oldEvents, oldEvidence);

  // 新 run：600 条有效事件 + 1 条坏行；2 条有效证据 + 1 条坏行
  const bigLines = [];
  bigLines.push(JSON.stringify({ runId: 'r-new', seq: 0, at: '2026-12-14T11:00:00.000Z', type: 'task.start', task: 'u1:video:v1' }));
  for (let i = 1; i <= 600; i++) {
    bigLines.push(JSON.stringify({ runId: 'r-new', seq: i, at: '2026-12-14T11:00:01.000Z', type: 'step.ok', step: 'play', task: 'u1:video:v1', i }));
    if (i === 300) bigLines.push('{"half-written": ');
  }
  bigLines.push(JSON.stringify({ runId: 'r-new', seq: 601, at: '2026-12-14T11:00:02.000Z', type: 'task.end', task: 'u1:video:v1', state: 'done' }));
  const bigEvidence = [
    JSON.stringify({ id: 'ev-new-1', runId: 'r-new', task: 'u1:video:v1', value: { ct: 100 }, at: '2026-12-14T11:00:02.000Z' }),
    '<<<bad>>>',
    JSON.stringify({ id: 'ev-new-2', runId: 'r-new', task: 'u1:video:v1', value: { ct: 100, ended: true }, at: '2026-12-14T11:00:02.000Z' })
  ].join('\n') + '\n';
  const newDir = makeRun(root, 'r-new', {
    runId: 'r-new', status: 'done', startedAt: '2026-12-14T11:00:00.000Z',
    endedAt: '2026-12-14T11:00:02.000Z', ok: true, total: 1, done: 1
  }, bigLines.join('\n') + '\n', bigEvidence);

  // 故意把旧 run 的目录 mtime 调新：最新 run 仍必须按 run.json.startedAt 选
  try {
    fs.utimesSync(oldDir, new Date('2026-12-15T00:00:00.000Z'), new Date('2026-12-15T00:00:00.000Z'));
    fs.utimesSync(newDir, new Date('2026-12-01T00:00:00.000Z'), new Date('2026-12-01T00:00:00.000Z'));
  } catch (_) {}

  const latest = readLatestRun({ runsDir: root });
  eq('最新 run 按 startedAt 选 r-new', latest.runId, 'r-new');
  eq('events 数量上限 500', latest.events.length, 500);
  ok('返回的是最近 500 条', latest.events[0].seq === 102 && latest.events[499].seq === 601,
    `first=${latest.events[0] && latest.events[0].seq} last=${latest.events[499] && latest.events[499].seq}`);
  eq('eventsTotal=602（含坏行不计）', latest.eventsTotal, 602);
  eq('坏事件行跳过并计数', latest.badEventLines, 1);
  eq('证据 2 条（坏行跳过）', latest.evidence.length, 2);
  eq('坏证据行计数', latest.badEvidenceLines, 1);
  eq('eventsTruncated=true', latest.eventsTruncated, true);
  eq('runs 列表按 startedAt 降序', listRuns({ runsDir: root }).runs.map(r => r.runId), ['r-new', 'r-old']);
  const oldDetail = readLatestRun({ runsDir: oldDir });
  eq('--run-dir 指向单个 run 目录也可读', oldDetail.runId, 'r-old');
  eq('旧 run 坏事件行后可读有效事件', oldDetail.events.length, 2);

  // 半截 run.json
  const rootBroken = tempDir('mooc-read-broken-');
  makeRun(rootBroken, 'r-broken', '{"runId":"r-broken","status":"running"', JSON.stringify({
    runId: 'r-broken', seq: 1, at: '2026-12-14T12:00:00.000Z', type: 'task.start', task: 'u1:video:v1'
  }) + '\n', undefined);
  const broken = readLatestRun({ runsDir: rootBroken });
  eq('半截 run.json 不抛', broken.empty, false);
  eq('半截 run.json 退回 unknown', broken.run && broken.run.status, 'unknown');
  eq('半截 run.json 仍能读事件', broken.events.length, 1);
}

console.log('\n[4] HMI HTTP：GET /、/api/latest、/api/runs；唯一写入口 POST /api/commands 需 token');
{
  const root = tempDir('mooc-hmi-');
  let hmi = null;
  let exited = false;
  try {
    const started = await startHmi(['--port=0', `--run-dir=${root}`]);
    hmi = started.cp;
    const base = `http://127.0.0.1:${started.port}`;

    eq('HMI 默认端口 8734', DEFAULT_PORT, 8734);
    eq('HMI 默认绑定 127.0.0.1', HOST, '127.0.0.1');
    eq('parseArgs 默认端口', parseArgs([]).port, 8734);
    eq('parseArgs 默认运行目录', parseArgs([]).runsDir, HMI_DEFAULT_RUNS_DIR);
    ok('HMI 源码不出现 0.0.0.0', !/0\.0\.0\.0/.test(fs.readFileSync(HMI_SCRIPT, 'utf8')));

    // 空数据：明确的空结果
    const empty = await fetchJson(`${base}/api/latest`);
    eq('空数据 /api/latest HTTP 200', empty.res.status, 200);
    eq('空数据 empty=true', empty.json && empty.json.empty, true);
    eq('空数据 run=null', empty.json && empty.json.run, null);
    eq('空数据 events=[]', empty.json && empty.json.events, []);

    // 服务运行中写入一个 run（测试自动刷新/动态读取的数据源）
    const j = createJournal({
      runId: 'r-20261214-140000-abcd', runsDir: root,
      meta: { engine: 'framework', task: 'video' }
    });
    j.start();
    j.event({ type: 'task.start', task: 'u1:video:v1', flow: 'media', unit: 1, kind: 'video' });
    j.event({ type: 'step.start', step: 'play', task: 'u1:video:v1' });
    j.event({ type: 'step.error', step: 'play', task: 'u1:video:v1', message: 'xss <script>alert(1)</script>' });
    j.event({
      type: 'task.end', task: 'u1:video:v1', state: 'failed',
      value: { kind: 'video', ok: false, d: 100, ct: 50, ended: false, note: '<img src=x onerror=alert(1)>' }
    });
    j.finish({ ok: false, total: 1, done: 0, failed: 1, awaitingHuman: 0, paused: 0 });

    const latest = await fetchJson(`${base}/api/latest`);
    eq('/api/latest HTTP 200', latest.res.status, 200);
    eq('/api/latest runId 来自最新 run.json', latest.json && latest.json.run && latest.json.run.runId, 'r-20261214-140000-abcd');
    eq('/api/latest status=failed', latest.json && latest.json.run && latest.json.run.status, 'failed');
    eq('/api/latest 返回 4 条事件', latest.json && latest.json.events && latest.json.events.length, 4);
    eq('/api/latest 返回 1 条证据', latest.json && latest.json.evidence && latest.json.evidence.length, 1);
    eq('/api/latest 证据 value.ct=50', latest.json && latest.json.evidence && latest.json.evidence[0].value.ct, 50);
    eq('/api/latest 最近 step=play', latest.json && latest.json.latestStep && latest.json.latestStep.step, 'play');
    ok('JSON Content-Type', /application\/json/.test(latest.res.headers.get('content-type') || ''));
    eq('JSON nosniff', latest.res.headers.get('x-content-type-options'), 'nosniff');

    const runs = await fetchJson(`${base}/api/runs`);
    eq('/api/runs HTTP 200', runs.res.status, 200);
    eq('/api/runs 含 runId', runs.json && runs.json.runs && runs.json.runs.map(r => r.runId), ['r-20261214-140000-abcd']);

    const page = await fetchJson(`${base}/`);
    eq('GET / HTTP 200', page.res.status, 200);
    ok('HTML 是看板', page.text.includes('MOOC 运行看板'));
    ok('HTML 有明确空状态文案', page.text.includes('暂无运行数据'));
    ok('客户端用 textContent 渲染', page.text.includes('textContent') && !page.text.includes('innerHTML'));
    ok('HTML 不内联恶意事件文本', !page.text.includes('xss <script>') && !page.text.includes('<img src=x'));
    eq('escapeHtml 转义尖括号/引号', escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    ok('HTML 中服务端注入的运行目录已转义', page.text.includes(escapeHtml(root)));
    const tokenMatch = page.text.match(/name="hmi-token" content="([^"]+)"/);
    ok('页面内嵌随机 HMI token', !!(tokenMatch && tokenMatch[1] && tokenMatch[1].length >= 16));
    const hmiToken = tokenMatch ? tokenMatch[1] : '';

    // 唯一写入口：POST /api/commands 必须带自定义 header token；query 不算
    const noToken = await fetchJson(`${base}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: 'r-20261214-140000-abcd', type: 'pause' })
    });
    eq('POST /api/commands 无 token → 401', noToken.res.status, 401);
    const wrongToken = await fetchJson(`${base}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-HMI-Token': 'not-the-token' },
      body: JSON.stringify({ runId: 'r-20261214-140000-abcd', type: 'pause' })
    });
    eq('POST /api/commands 错 token → 401', wrongToken.res.status, 401);
    const queryToken = await fetchJson(`${base}/api/commands?token=${encodeURIComponent(hmiToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: 'r-20261214-140000-abcd', type: 'pause' })
    });
    eq('POST /api/commands token 放 query → 401', queryToken.res.status, 401);
    const validTokenNoController = await fetchJson(`${base}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-HMI-Token': hmiToken },
      body: JSON.stringify({ runId: 'r-20261214-140000-abcd', type: 'pause' })
    });
    eq('POST /api/commands 当前 run 无 control.json → 409', validTokenNoController.res.status, 409);
    eq('无 control.json 拒绝原因', validTokenNoController.json && validTokenNoController.json.error, 'not-controller-run');
    ok('被拒绝的命令没有写 commands/', !fs.existsSync(path.join(root, 'r-20261214-140000-abcd', 'commands')));

    // 其他 POST/PUT/DELETE/PATCH 仍 405
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await fetch(`${base}/api/latest`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'DELETE' ? undefined : '{}'
      });
      eq(`${method} /api/latest → 405`, r.status, 405);
      eq(`${method} 返回 Allow: GET`, r.headers.get('allow'), 'GET');
      await r.text();
    }
    const postRoot = await fetch(`${base}/`, { method: 'POST', body: 'x' });
    eq('POST / → 405（无控制端点）', postRoot.status, 405);
    await postRoot.text();

    const unknown = await fetchJson(`${base}/not-a-route`);
    eq('未知路由 404', unknown.res.status, 404);
  } finally {
    exited = await stopHmi(hmi);
  }
  ok('HMI 临时端口启动后可关闭（无残留进程）', exited === true, String(exited));
}

for (const d of temps) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（Phase 0B：journal / read-model / 只读 HMI，0 浏览器）');
}
