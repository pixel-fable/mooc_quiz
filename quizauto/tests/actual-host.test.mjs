/**
 * tests/actual-host.test.mjs —— actual 接宿主（ports.verify / file host → collectActual → reconcile）
 *
 * 离线、无浏览器、无网络：只用假 ports、临时目录 + createFileHost。
 * 跑：cd quizauto && node tests/actual-host.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileHost } from '../../packages/hosts/index.mjs';
import {
  actualSourcesFromPorts,
  parseEvidenceText,
  readHostEvidence,
  fileHostArtifact,
  hostArtifactSource,
  collectHostActual,
  summarizeActual,
  emptyActualWithUnknown,
  DEFAULT_EVIDENCE_PATH
} from '../../packages/core/actual-host.mjs';
import { collectActual, actualFromEvidence, UNKNOWN_REASONS } from '../../packages/core/actual.mjs';
import { reconcile, taskKey } from '../../packages/core/reconcile.mjs';
import { runPipeline } from '../../packages/core/runner.mjs';
import { projectActualEvidence } from '../../packages/control/read-model.mjs';
import * as core from '../../packages/core/index.mjs';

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

const NOW = () => new Date('2026-12-15T00:00:00.000Z');
const video = { unit: 1, type: 'video', cid: 'v1' };
const video2 = { unit: 1, type: 'video', cid: 'v2' };
const doc = { unit: 1, type: 'doc', cid: 'd1' };
const quiz = { unit: 1, type: 'quiz', cid: 'q1' };
const KEY = t => taskKey(t);

const temps = [];
function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

console.log('\n[1] ports.verify 真实回读形状 → collectActual');
{
  // 端口 verify 原样返回真实形状：视频 value、文档 value、测验 value
  const ports = {
    verify: async (task) => {
      if (task.type === 'video') {
        return {
          event: 'ok',
          value: {
            kind: 'video', ok: true, evidence: 'player',
            hasVideo: true, duration: 40, ct: 40, ended: true, paused: false,
            weak: { learned: false }
          }
        };
      }
      if (task.type === 'doc') {
        return {
          event: 'ok',
          value: {
            kind: 'doc', ok: true, evidence: 'download',
            file: 'docs_dl/unit1.pdf', size: 2048, hash: 'sha256:abc123', via: 'browser'
          }
        };
      }
      return {
        event: 'ok',
        value: { ok: true, missFill: 0, missPick: 0, blocks: 5 }
      };
    }
  };
  const tasks = [video, doc, quiz];
  const r = await collectHostActual({ tasks, ports, now: NOW });
  eq('三类任务都完成', [...r.done].sort(), tasks.map(KEY).sort());
  eq('unknown 为空', r.unknown, []);
  eq('evidence 3 条', r.evidence.length, 3);
  ok('视频证据保留 ended/duration/ct',
    r.evidence.some(e => e.ended === true && e.duration === 40 && e.ct === 40));
  ok('文档证据保留 file/size/hash',
    r.evidence.some(e => e.file === 'docs_dl/unit1.pdf' && e.size === 2048 && e.hash === 'sha256:abc123'));
  const checks = r.evidence.flatMap(e => e.checks || []);
  ok('检查项覆盖三类判据',
    ['player-ended', 'file-artifact', 'quiz-readback'].every(c => checks.includes(c)),
    JSON.stringify(checks));
  ok('证据不夹带 learned',
    r.evidence.every(e => JSON.stringify(e).indexOf('learned') === -1));
  eq('reconcile 全部跳过', reconcile({ tasks, actual: r }).pending.length, 0);
  eq('reconcile skippedDone=3', reconcile({ tasks, actual: r }).skippedDone, 3);

  // 字符串 'ok' / { event:'ok' } / 测验 missFill+missPick+blocks
  let good = await collectHostActual({ tasks: [quiz], ports: { verify: () => 'ok' }, now: NOW });
  eq("verify 返回 'ok' 算完成", good.done.has(KEY(quiz)), true);
  good = await collectHostActual({ tasks: [video], ports: { verify: () => ({ event: 'ok' }) }, now: NOW });
  eq("verify 返回 {event:'ok'} 算完成", good.done.has(KEY(video)), true);
  good = await collectHostActual({
    tasks: [quiz],
    sources: { [KEY(quiz)]: { read: () => ({ missFill: 0, missPick: 0, blocks: 4 }) } },
    now: NOW
  });
  eq('测验 missFill/missPick/blocks 读数算完成', good.done.has(KEY(quiz)), true);

  const map = actualSourcesFromPorts(ports, tasks);
  ok('actualSourcesFromPorts 返回 Map', map instanceof Map);
  eq('每个任务一个 verify source', [...map.keys()].sort(), tasks.map(KEY).sort());
  eq('无 verify 端口时 sources 为空', actualSourcesFromPorts({}, tasks).size, 0);
}

console.log('\n[2] unknown：no-source / timeout / exception / not-done / 无复核证据');
{
  // no-source
  let r = await collectHostActual({ tasks: [video], now: NOW });
  eq('no-source 不进 done', r.done.size, 0);
  eq('no-source 原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.NO_SOURCE);
  eq('no-source 无证据', r.evidence, []);

  // timeout
  r = await collectHostActual({
    tasks: [video],
    ports: { verify: () => new Promise(() => {}) },
    timeoutMs: 15,
    now: NOW
  });
  eq('timeout 不进 done', r.done.size, 0);
  eq('timeout 原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.TIMEOUT);
  eq('timeout 无证据', r.evidence, []);

  // exception（同步抛 + 异步拒绝）
  r = await collectHostActual({
    tasks: [video],
    ports: { verify: () => { throw new Error('cdp-down'); } },
    now: NOW
  });
  eq('exception 不进 done', r.done.size, 0);
  eq('exception 原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.EXCEPTION);
  ok('exception 保留详情', /cdp-down/.test((r.unknown[0] && r.unknown[0].detail) || ''));
  r = await collectHostActual({
    tasks: [video],
    ports: { verify: async () => { throw new Error('async-down'); } },
    now: NOW
  });
  eq('异步异常原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.EXCEPTION);

  // not-done
  r = await collectHostActual({ tasks: [video], ports: { verify: () => 'mismatch' }, now: NOW });
  eq('mismatch 不进 done', r.done.size, 0);
  eq('mismatch 原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.NOT_DONE);
  r = await collectHostActual({ tasks: [video], ports: { verify: () => ({ event: 'mismatch' }) }, now: NOW });
  eq('event=mismatch 原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.NOT_DONE);

  // no-verifiable-evidence
  r = await collectHostActual({ tasks: [video], ports: { verify: () => ({ learned: true }) }, now: NOW });
  eq('learned-only 不进 done', r.done.size, 0);
  eq('learned-only 原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE);
  r = await collectHostActual({
    tasks: [quiz],
    sources: { [KEY(quiz)]: { read: () => ({ ok: true }) } },
    now: NOW
  });
  eq('read 只有 ok 不算完成', r.done.size, 0);
  eq('read 只有 ok 的原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE);

  // 空 actual
  const empty = await collectHostActual({});
  eq('空输入 done 为空 Set', empty.done instanceof Set && empty.done.size === 0, true);
  eq('空输入 unknown 为空', empty.unknown, []);
  eq('空输入 evidence 为空', empty.evidence, []);
  const noSource = await collectHostActual({ tasks: [video, doc], now: NOW });
  eq('无来源任务全 unknown', noSource.unknown.map(u => u.taskKey).sort(), [KEY(video), KEY(doc)].sort());
  ok('原因都是 no-source', noSource.unknown.every(u => u.reason === UNKNOWN_REASONS.NO_SOURCE));
  const local = { done: { [KEY(video)]: { at: '2026-12-15T00:00:00.000Z' } } };
  eq('空 actual 不退回本地 state.done', reconcile({ tasks: [video], state: local, actual: empty }).skippedDone, 0);
  eq('空 actual 不退回本地 state.done（pending）', reconcile({ tasks: [video], state: local, actual: empty }).pending.length, 1);

  // 便携兜底
  const fallback = emptyActualWithUnknown(UNKNOWN_REASONS.EXCEPTION, 'boom', [video]);
  eq('emptyActualWithUnknown 生成 unknown', fallback.unknown, [{ taskKey: KEY(video), reason: UNKNOWN_REASONS.EXCEPTION, detail: 'boom' }]);
}

console.log('\n[3] file host：证据记录 → collectActual（只读，临时目录）');
{
  const dir = tempDir('mooc-actual-host-ev-');
  const host = createFileHost({ root: dir });
  const lines = [
    JSON.stringify({
      task: KEY(video), state: 'done', kind: 'verify', source: 'verify',
      value: { kind: 'video', ok: true, ended: true, duration: 40, ct: 40, weak: { learned: false } }
    }),
    JSON.stringify({ taskKey: KEY(doc), kind: 'platform', source: 'file', file: 'docs_dl/unit1.pdf', size: 2048, hash: 'sha256:abc' }),
    JSON.stringify({ taskKey: KEY(quiz), kind: 'platform', source: 'dom', blocks: 4, missFill: 0, missPick: 0 }),
    JSON.stringify({ taskKey: KEY(video2), kind: 'platform', source: 'dom', learned: true }),
    'not-json-at-all'
  ];
  host.writeText(DEFAULT_EVIDENCE_PATH, lines.join('\n'));
  const before = host.readText(DEFAULT_EVIDENCE_PATH);

  const read = readHostEvidence(host);
  eq('读到 4 条记录', read.records.length, 4);
  eq('坏行计数=1', read.badLines, 1);
  eq('host evidence ok=true/missing=false', [read.ok, read.missing], [true, false]);

  const tasks = [video, doc, quiz, video2];
  const r = await collectHostActual({ tasks, fileHost: host, now: NOW });
  eq('证据确认 3 个完成', [...r.done].sort(), [KEY(video), KEY(doc), KEY(quiz)].sort());
  ok('learned-only 的 video2 仍在 unknown',
    r.unknown.some(u => u.taskKey === KEY(video2) && u.reason === UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE),
    JSON.stringify(r.unknown));
  eq('evidence 3 条', r.evidence.length, 3);
  eq('hostEvidence 摘要', {
    ok: r.hostEvidence.ok, missing: r.hostEvidence.missing, records: r.hostEvidence.records, badLines: r.hostEvidence.badLines
  }, { ok: true, missing: false, records: 4, badLines: 1 });
  eq('回读不改文件', host.readText(DEFAULT_EVIDENCE_PATH), before);
  eq('reconcile 只跳过证据确认的', reconcile({ tasks, actual: r }).pending.map(KEY), [KEY(video2)]);

  // 缺失 / 越界 / 非法宿主都不抛
  eq('缺失 evidence 文件 → missing', readHostEvidence(host, { path: 'nope.jsonl' }).missing, true);
  eq('越界路径 → missing（不读）', readHostEvidence(host, { path: '../outside.jsonl' }).missing, true);
  const invalid = readHostEvidence(null);
  eq('非法 host → ok=false', invalid.ok, false);
  eq('非法 host → error=invalid-host', invalid.error, 'invalid-host');
  eq('非法 host → 空记录', invalid.records, []);

  // 整份 JSON 与 JSONL 都接受
  const arr = parseEvidenceText(JSON.stringify([{ task: 'u1:video:v1', ended: true, duration: 5, ct: 5 }]));
  eq('整份 JSON 数组', arr.records.length, 1);
  const wrapped = parseEvidenceText(JSON.stringify({ evidence: [{ task: 'a' }, { task: 'b' }] }));
  eq('{evidence:[]} 包装', wrapped.records.length, 2);
  const single = parseEvidenceText(JSON.stringify({ task: 'a' }));
  eq('单条对象', single.records.length, 1);
  eq('空文本 → 0 条', parseEvidenceText('   ').records.length, 0);
}

console.log('\n[4] file host：可复核产物（stat → source，只读）');
{
  const dir = tempDir('mooc-actual-host-art-');
  const host = createFileHost({ root: dir });
  host.writeText('docs_dl/unit1.pdf', 'PDF-data-here');
  const st = fileHostArtifact(host, 'docs_dl/unit1.pdf');
  ok('产物读数含 file/size', !!st && st.file === 'docs_dl/unit1.pdf' && st.size > 0, JSON.stringify(st));
  eq('不存在 → null', fileHostArtifact(host, 'docs_dl/missing.pdf'), null);
  eq('越界 → null', fileHostArtifact(host, '../outside.pdf'), null);

  const r = await collectHostActual({
    tasks: [doc],
    sources: { [KEY(doc)]: hostArtifactSource(host, 'docs_dl/unit1.pdf') },
    now: NOW
  });
  eq('host 产物 → done', r.done.has(KEY(doc)), true);
  ok('产物证据保留 file/size', r.evidence.some(e => e.file === 'docs_dl/unit1.pdf' && e.size === st.size));
  ok('产物证据检查项 file-artifact', r.evidence.some(e => (e.checks || []).includes('file-artifact')));

  const missing = await collectHostActual({
    tasks: [doc],
    sources: { [KEY(doc)]: hostArtifactSource(host, 'docs_dl/missing.pdf') },
    now: NOW
  });
  eq('缺失产物不认完成', missing.done.size, 0);
  eq('缺失产物原因', missing.unknown[0] && missing.unknown[0].reason, UNKNOWN_REASONS.NO_READBACK);
}

console.log('\n[5] summarizeActual（给 report / CLI 的 actual 摘要）');
{
  const tasks = [video, doc, quiz];
  const actual = await collectHostActual({
    tasks,
    evidence: [
      { taskKey: KEY(video), kind: 'platform', ended: true, duration: 30, ct: 30 },
      { taskKey: KEY(doc), kind: 'platform', learned: true }
    ],
    now: NOW
  });
  const sum = summarizeActual(actual);
  eq('摘要 mode=collected', sum.mode, 'collected');
  eq('done 键排序', sum.done, [KEY(video)]);
  eq('doneCount=1', sum.doneCount, 1);
  eq('unknown 含 doc+quiz', sum.unknown.map(u => u.taskKey).sort(), [KEY(doc), KEY(quiz)].sort());
  eq('unknownCount=2', sum.unknownCount, 2);
  eq('unknownReasons 分类', sum.unknownReasons, {
    [UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE]: 1,
    [UNKNOWN_REASONS.NO_SOURCE]: 1
  });
  eq('evidenceCount=1', sum.evidenceCount, 1);
  ok('unknown 带 reason', sum.unknown.every(u => typeof u.reason === 'string' && u.reason));
  eq('provided Set 摘要', summarizeActual(new Set([KEY(video)]), { mode: 'provided' }),
    { mode: 'provided', done: [KEY(video)], doneCount: 1, unknown: [], unknownCount: 0, unknownReasons: {}, evidenceCount: 0 });
}

console.log('\n[6] runPipeline：不传 actual 时旧行为不变（本地 state.done）');
{
  const events = [];
  let calls = 0;
  const ports = {
    locate: () => { calls++; return 'found'; },
    play: () => { calls++; return 'ok'; },
    verify: () => { calls++; return 'ok'; }
  };
  const state = { done: { [KEY(video)]: { at: '2026-12-15T00:00:00.000Z' } } };
  const rep = await runPipeline({
    tasks: [video],
    state,
    policy: { pace: 0, retries: 0 },
    ports,
    onEvent: e => events.push(e)
  });
  eq('本地 done 被跳过', rep.total, 0);
  eq('skippedDone=1', rep.skippedDone, 1);
  eq('端口未调用', calls, 0);
  ok('report 不带 actual 字段（旧形状）', !('actual' in rep), Object.keys(rep).join(','));
  eq('事件里没有 task.start', events.filter(e => e.type === 'task.start').length, 0);
  ok('结果为空', Array.isArray(rep.results) && rep.results.length === 0);

  // 不传 actual 且本地无 done：正常执行（旧行为）
  const rep2 = await runPipeline({
    tasks: [video], state: {}, policy: { pace: 0, retries: 0 }, ports
  });
  eq('旧行为正常执行到 done', [rep2.total, rep2.done, rep2.skippedDone], [1, 1, 0]);
  ok('旧行为报告仍无 actual', !('actual' in rep2));
}

console.log('\n[7] runPipeline：显式 actual 时本地 done 不冒充完成，unknown 进 pending 执行');
{
  const state = { done: { [KEY(video)]: { at: '2026-12-15T00:00:00.000Z' } } };
  const events = [];
  let locateCalls = 0;
  const ports = {
    locate: () => { locateCalls++; return 'found'; },
    play: () => 'ok'
    // 不给 verify：collectHostActual 里没有可回读来源，task 应为 unknown
  };
  // evidence: [] 是显式 opt-in，但没有任何证据/来源
  const rep = await runPipeline({
    tasks: [video],
    state,
    policy: { pace: 0, retries: 0 },
    ports,
    evidence: [],
    onEvent: e => events.push(e)
  });
  eq('本地 done 不再被跳过', rep.skippedDone, 0);
  eq('unknown 任务进入 pending 并执行', [rep.total, rep.done], [1, 1]);
  eq('locate 被调用', locateCalls, 1);
  ok('actual 摘要 unknown 含 no-source',
    rep.actual.unknown.some(u => u.taskKey === KEY(video) && u.reason === UNKNOWN_REASONS.NO_SOURCE),
    JSON.stringify(rep.actual));
  eq('actual 摘要 done 为空', rep.actual.done, []);
  eq('actual 摘要 mode=collected', rep.actual.mode, 'collected');
  eq('actual 摘要 evidenceCount=0', rep.actual.evidenceCount, 0);
  ok('结果里有该任务', rep.results.some(r => r.key === KEY(video) && r.state === 'done'));
  ok('事件里有 task.start', events.some(e => e.type === 'task.start' && e.task === KEY(video)));
}

console.log('\n[8] runPipeline：actual 证据确认的任务被跳过；端口不被调用');
{
  const events = [];
  const calls = [];
  const ports = {
    locate: () => { calls.push('locate'); return 'found'; },
    play: () => { calls.push('play'); return 'ok'; },
    verify: () => { calls.push('verify'); throw new Error('should-not-verify'); }
  };
  const evidence = [
    { taskKey: KEY(video), kind: 'platform', ended: true, duration: 12, ct: 12 }
  ];
  const rep = await runPipeline({
    tasks: [video],
    state: { done: {} },
    policy: { pace: 0, retries: 0 },
    ports,
    evidence,
    onEvent: e => events.push(e)
  });
  eq('证据确认 → 不执行', [rep.total, rep.done, rep.skippedDone], [0, 0, 1]);
  eq('没有端口调用', calls, []);
  eq('actual.done 含该键', rep.actual.done, [KEY(video)]);
  eq('actual.doneCount=1', rep.actual.doneCount, 1);
  eq('actual.evidenceCount=1', rep.actual.evidenceCount, 1);
  eq('actual.mode=collected', rep.actual.mode, 'collected');
  ok('没有 task.start', events.filter(e => e.type === 'task.start').length === 0);
}

console.log('\n[9] runPipeline：ports.verify → collectActual → reconcile（真实回读形状）');
{
  let verifyCalls = 0;
  let locateCalls = 0;
  const ports = {
    locate: () => { locateCalls++; return 'found'; },
    play: () => 'ok',
    verify: () => {
      verifyCalls++;
      return {
        event: 'ok',
        value: {
          kind: 'video', ok: true, evidence: 'player',
          hasVideo: true, duration: 33, ct: 33, ended: true, paused: false,
          weak: { learned: false }
        }
      };
    }
  };
  // evidence: [] 是 opt-in 开关；没有证据时由端口 verify 回读补齐
  const rep = await runPipeline({
    tasks: [video],
    state: {},
    policy: { pace: 0, retries: 0 },
    ports,
    evidence: []
  });
  eq('端口回读确认 → 跳过执行', [rep.total, rep.skippedDone], [0, 1]);
  eq('verify 恰好回读 1 次', verifyCalls, 1);
  eq('locate 未被调用', locateCalls, 0);
  eq('actual.done 含该键', rep.actual.done, [KEY(video)]);
  eq('actual.evidenceCount=1', rep.actual.evidenceCount, 1);
}

console.log('\n[10] runPipeline：actual 直接入参 / fileHost 入参 / null 不回流本地');
{
  // actual 直接入参（Set）
  let calls = 0;
  const ports = {
    locate: () => { calls++; return 'found'; },
    play: () => 'ok',
    verify: () => 'ok'
  };
  let rep = await runPipeline({
    tasks: [video],
    state: { done: {} },
    policy: { pace: 0, retries: 0 },
    ports,
    actual: new Set([KEY(video)])
  });
  eq('actual Set → 跳过', [rep.total, rep.skippedDone], [0, 1]);
  eq('actual 直传不调用端口', calls, 0);
  eq('actual 摘要 mode=provided', rep.actual.mode, 'provided');
  eq('actual 摘要 done', rep.actual.done, [KEY(video)]);

  // actual: null 显式给“平台未知”，不能回流本地 state.done
  calls = 0;
  rep = await runPipeline({
    tasks: [video],
    state: { done: { [KEY(video)]: { at: '2026-12-15T00:00:00.000Z' } } },
    policy: { pace: 0, retries: 0 },
    ports,
    actual: null
  });
  eq('actual=null 不回流本地 done', [rep.total, rep.skippedDone], [1, 0]);
  eq('actual=null 时任务仍执行', calls > 0, true);
  eq('actual=null 摘要 done 为空', rep.actual.done, []);

  // fileHost 入参：证据文件确认完成
  const dir = tempDir('mooc-actual-host-run-');
  const host = createFileHost({ root: dir });
  host.writeText(DEFAULT_EVIDENCE_PATH, JSON.stringify({
    task: KEY(video), state: 'done', kind: 'verify', source: 'verify',
    value: { kind: 'video', ok: true, ended: true, duration: 8, ct: 8 }
  }));
  calls = 0;
  rep = await runPipeline({
    tasks: [video],
    state: {},
    policy: { pace: 0, retries: 0 },
    ports,
    fileHost: host,
    actualEvidencePath: DEFAULT_EVIDENCE_PATH
  });
  eq('fileHost 证据 → 跳过', [rep.total, rep.skippedDone], [0, 1]);
  eq('fileHost 证据确认不调用端口', calls, 0);
  eq('fileHost actual.done', rep.actual.done, [KEY(video)]);
}

console.log('\n[11] runPipeline：证据确认一部分 + 其余 unknown 执行（混合）');
{
  let locateKeys = [];
  const ports = {
    locate: (task) => { locateKeys.push(KEY(task)); return 'found'; },
    play: () => 'ok'
  };
  const evidence = [
    { taskKey: KEY(video), kind: 'platform', ended: true, duration: 9, ct: 9 }
  ];
  const rep = await runPipeline({
    tasks: [video, video2],
    state: {},
    policy: { pace: 0, retries: 0 },
    ports,
    evidence
  });
  eq('一个跳过、一个执行', [rep.total, rep.done, rep.skippedDone], [1, 1, 1]);
  eq('执行的是 unknown 的那个', locateKeys, [KEY(video2)]);
  eq('actual.done 只含证据确认项', rep.actual.done, [KEY(video)]);
  ok('actual.unknown 含另一个 no-source',
    rep.actual.unknown.some(u => u.taskKey === KEY(video2) && u.reason === UNKNOWN_REASONS.NO_SOURCE),
    JSON.stringify(rep.actual.unknown));
}

console.log('\n[12] read-model 只读投影（evidence → actual 摘要）');
{
  const records = [
    { task: KEY(video), state: 'done', kind: 'verify', source: 'verify',
      value: { ok: true, ended: true, duration: 20, ct: 20 } },
    { taskKey: KEY(quiz), kind: 'platform', source: 'dom', blocks: 3, missFill: 0, missPick: 0 },
    { taskKey: KEY(doc), kind: 'platform', source: 'dom', learned: true }
  ];
  const p = projectActualEvidence(records);
  eq('投影 done', p.done, [KEY(video), KEY(quiz)].sort());
  eq('投影 doneCount=2', p.doneCount, 2);
  eq('learned-only 不在 done', p.done.includes(KEY(doc)), false);
  ok('learned-only 进 unknown', p.unknown.some(u => u.taskKey === KEY(doc)));
  eq('投影 evidenceCount=2', p.evidenceCount, 2);
  eq('投影 records=3', p.records, 3);
  const empty = projectActualEvidence([]);
  eq('空记录投影为空', [empty.done.length, empty.unknown.length, empty.evidenceCount, empty.records], [0, 0, 0, 0]);

  // 端到端：journal 形状 evidence 记录经 actualFromEvidence 后喂 reconcile
  const a = actualFromEvidence(records);
  eq('actualFromEvidence 结果', [...a.done].sort(), [KEY(video), KEY(quiz)].sort());
  eq('reconcile 接受该 actual', reconcile({ tasks: [video, quiz, doc], actual: a }).pending.map(KEY), [KEY(doc)]);
}

console.log('\n[13] 导出与兼容（core/index.mjs）');
{
  for (const name of [
    'actualSourcesFromPorts', 'parseEvidenceText', 'readHostEvidence',
    'fileHostArtifact', 'hostArtifactSource', 'collectHostActual',
    'summarizeActual', 'emptyActualWithUnknown', 'DEFAULT_EVIDENCE_PATH',
    'collectActual', 'actualFromEvidence', 'runPipeline', 'reconcile'
  ]) {
    ok(`index 导出 ${name}`, typeof core[name] !== 'undefined', typeof core[name]);
  }
  eq('DEFAULT_EVIDENCE_PATH', DEFAULT_EVIDENCE_PATH, 'evidence.jsonl');
  ok('collectActual 仍可用', typeof collectActual === 'function');
  ok('hostArtifactSource 返回 read 函数', typeof hostArtifactSource({ stat: () => null }, 'x').read === 'function');
}

// 清理临时目录（都来自 mkdtemp，安全）
for (const d of temps) {
  try {
    const base = path.resolve(os.tmpdir());
    if (path.dirname(path.resolve(d)) === base && path.basename(d).startsWith('mooc-actual-host-')) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  } catch (_) { /* 清理失败不影响测试结论 */ }
}

console.log(`\n===== actual 接宿主：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
}
