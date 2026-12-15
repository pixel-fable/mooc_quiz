/**
 * tests/actual-adapter.test.mjs —— 平台实际态适配器（离线、无浏览器、无文件回读）
 * 跑：cd quizauto && node tests/actual-adapter.test.mjs
 */
import fs from 'node:fs';
import {
  collectActual,
  actualFromEvidence,
  classifyEvidence,
  UNKNOWN_REASONS,
  DEFAULT_TIMEOUT_MS
} from '../../packages/core/actual.mjs';
import { reconcile, taskKey } from '../../packages/core/reconcile.mjs';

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
const doc = { unit: 1, type: 'doc', cid: 'd1' };
const quiz = { unit: 1, type: 'quiz', cid: 'q1' };
const KEY = t => taskKey(t);

/** 单任务 + 单注入函数，返回 collectActual 结果 */
async function onlyResult(result, mode, task = video) {
  const sources = { [KEY(task)]: { [mode]: () => result } };
  return collectActual({ tasks: [task], sources, timeoutMs: 100, now: NOW });
}

console.log('\n[1] 注入 verify：成功（ports.verify 形状）');
{
  const tasks = [video, doc, quiz];
  const seen = [];
  const sources = {
    [KEY(video)]: {
      verify: async (t, k) => {
        seen.push(k);
        return {
          event: 'ok',
          value: {
            kind: 'video', ok: true, evidence: 'player',
            hasVideo: true, duration: 40, ct: 40, ended: true, paused: false,
            weak: { learned: true }
          }
        };
      }
    },
    [KEY(doc)]: {
      verify: async () => ({
        event: 'ok',
        value: {
          kind: 'doc', ok: true, evidence: 'download',
          file: 'docs_dl/unit1.pdf', size: 2048, via: 'browser'
        }
      })
    },
    [KEY(quiz)]: { verify: async () => 'ok' }
  };
  const r = await collectActual({ tasks, sources, now: NOW });
  ok('done 是 Set', r.done instanceof Set);
  eq('三个任务都完成', [...r.done].sort(), tasks.map(KEY).sort());
  eq('unknown 为空', r.unknown, []);
  eq('每条完成都有证据', r.evidence.length, 3);
  ok('verify 收到 taskKey', seen.includes(KEY(video)));
  ok('文件证据保留路径与大小',
    r.evidence.some(e => e.file === 'docs_dl/unit1.pdf' && e.size === 2048));
  ok('视频证据保留读数',
    r.evidence.some(e => e.ended === true && e.duration === 40 && e.ct === 40));
  ok('证据带检查项',
    r.evidence.some(e => Array.isArray(e.checks) && e.checks.includes('player-ended')));
  ok('证据不夹带弱标记',
    r.evidence.every(e => JSON.stringify(e).indexOf('learned') === -1));
  const rec = reconcile({ tasks, actual: r });
  eq('reconcile 全部跳过', rec.pending.length, 0);
  eq('reconcile skippedDone=3', rec.skippedDone, 3);
}

console.log('\n[2] 注入 read：快照必须带可复核字段');
{
  const tasks = [video, doc, quiz];
  const sources = {
    [KEY(video)]: {
      read: async () => ({ hasVideo: true, duration: 30, ct: 30, ended: true, paused: false })
    },
    [KEY(doc)]: { read: () => ({ file: 'docs_dl/b.pdf', size: 1024, via: 'href' }) },
    [KEY(quiz)]: { read: () => ({ blocks: 4, missFill: 0, missPick: 0 }) }
  };
  const r = await collectActual({ tasks, sources, now: NOW });
  eq('视频/文件/测验快照都完成', [...r.done].sort(), tasks.map(KEY).sort());
  const checks = r.evidence.flatMap(e => e.checks || []);
  ok('检查项覆盖三类判据',
    ['player-ended', 'file-artifact', 'quiz-readback'].every(c => checks.includes(c)),
    JSON.stringify(checks));
  eq('unknown 为空', r.unknown, []);
}

console.log('\n[3] 注入函数：空读 / 明确未完成 / 弱标记 / 矛盾 → unknown');
{
  const cases = [
    ['verify 返回 mismatch', 'verify', 'mismatch', UNKNOWN_REASONS.NOT_DONE],
    ['verify 返回 null', 'verify', null, UNKNOWN_REASONS.NO_READBACK],
    ['verify 返回 undefined', 'verify', undefined, UNKNOWN_REASONS.NO_READBACK],
    ['verify 返回空串', 'verify', '', UNKNOWN_REASONS.NO_READBACK],
    ['verify 返回空对象', 'verify', {}, UNKNOWN_REASONS.NO_READBACK],
    ['verify ok=false', 'verify', { ok: false }, UNKNOWN_REASONS.NOT_DONE],
    ['verify event=mismatch', 'verify', { event: 'mismatch' }, UNKNOWN_REASONS.NOT_DONE],
    ['verify 只有弱标记', 'verify', { learned: true }, UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['read 只有弱标记', 'read', { learned: true }, UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['read 只有 done=true', 'read', { done: true }, UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['read 只有 ok=true', 'read', { ok: true }, UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['verify ok 但测验有漏填', 'verify', { ok: true, missFill: 1, missPick: 0 },
      UNKNOWN_REASONS.VERDICT_CONTRADICTS],
    ['verify 视频没播完', 'verify', { ended: false, duration: 30, ct: 5 },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['verify 文件 0 字节', 'verify', { file: 'x.pdf', size: 0 },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['verify 内层 ok=false', 'verify',
      { event: 'ok', value: { ok: false, ended: true, duration: 30, ct: 30 } },
      UNKNOWN_REASONS.NOT_DONE]
  ];
  for (const [label, mode, result, reason] of cases) {
    const r = await onlyResult(result, mode);
    eq(`${label} → unknown`, r.done.size, 0);
    eq(`${label} → 原因 ${reason}`, r.unknown.length === 1 ? r.unknown[0].reason : r.unknown, reason);
    eq(`${label} → 无证据`, r.evidence.length, 0);
  }
  // 正面对照：verify 的明确 ok 仍算完成（即使没有额外读数）
  const good = await onlyResult({ event: 'ok' }, 'verify');
  eq('verify event=ok 算完成', [...good.done], [KEY(video)]);
  // 兜底函数 & sources 直接给函数（按 verify）
  const fallback = await collectActual({ tasks: [video], verify: () => 'ok', now: NOW });
  eq('兜底 verify 生效', fallback.done.has(KEY(video)), true);
  const shorthand = await collectActual({
    tasks: [video], sources: { [KEY(video)]: () => 'ok' }, now: NOW
  });
  eq('sources 直接给函数按 verify', shorthand.done.has(KEY(video)), true);
}

console.log('\n[4] 注入函数：异常 / 异步拒绝 / 超时 → unknown（不抛出）');
{
  let r = await collectActual({
    tasks: [video],
    sources: { [KEY(video)]: { verify: () => { throw new Error('boom-sync'); } } },
    now: NOW
  });
  eq('同步异常不抛出、不进 done', r.done.size, 0);
  eq('同步异常原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.EXCEPTION);
  ok('异常详情保留', /boom-sync/.test(r.unknown[0] && r.unknown[0].detail || ''));

  r = await collectActual({
    tasks: [video],
    sources: { [KEY(video)]: { verify: async () => { throw new Error('net-down'); } } },
    now: NOW
  });
  eq('异步拒绝原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.EXCEPTION);
  eq('异步拒绝不进 done', r.done.size, 0);

  r = await collectActual({
    tasks: [video],
    sources: { [KEY(video)]: { read: () => new Promise(() => {}) } },
    timeoutMs: 15,
    now: NOW
  });
  eq('超时原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.TIMEOUT);
  eq('超时不进 done', r.done.size, 0);
  eq('超时无证据', r.evidence.length, 0);
  ok('默认超时可用', DEFAULT_TIMEOUT_MS > 0);
}

console.log('\n[5] 空 actual：不猜、不退回本地 state.done');
{
  const tasks = [video, doc, quiz];
  const r = await collectActual({ tasks, now: NOW });
  eq('无来源时 done 为空 Set', r.done.size, 0);
  eq('全部任务进 unknown', r.unknown.map(u => u.taskKey).sort(), tasks.map(KEY).sort());
  ok('原因是 no-source', r.unknown.every(u => u.reason === UNKNOWN_REASONS.NO_SOURCE));
  eq('证据为空', r.evidence, []);

  const empty = await collectActual({});
  eq('完全无输入：done 为空', empty.done.size, 0);
  eq('完全无输入：unknown 为空', empty.unknown, []);
  eq('完全无输入：evidence 为空', empty.evidence, []);

  const fromEmpty = actualFromEvidence([]);
  eq('actualFromEvidence([]) 为空', fromEmpty.done.size, 0);
  eq('actualFromEvidence([]) unknown 为空', fromEmpty.unknown, []);

  const local = { done: { [KEY(quiz)]: { at: '2026-12-15T00:00:00.000Z' } } };
  const rec = reconcile({ tasks, state: local, actual: r });
  eq('空 actual 不退回本地 state.done', rec.pending.length, 3);
  eq('本地 done 不再被当成平台完成', rec.skippedDone, 0);
}

console.log('\n[6] 证据记录 → done（保留路径/哈希/元数据）');
{
  const video2 = { unit: 1, type: 'video', cid: 'v2' };
  const tasks = [video, doc, quiz, video2];
  const records = [
    {
      id: 'ev-video', task: KEY(video), state: 'done', kind: 'verify', source: 'verify',
      at: '2026-12-15T01:00:00.000Z',
      value: {
        kind: 'video', ok: true, evidence: 'player',
        hasVideo: true, duration: 60, ct: 60, ended: true, paused: false,
        weak: { learned: true }
      }
    },
    {
      id: 'ev-doc', taskKey: KEY(doc), kind: 'platform', source: 'file',
      summary: 'download saved', rawRef: 'docs_dl/c.pdf', hash: 'sha256:abc123',
      size: 4096, at: '2026-12-15T01:01:00.000Z'
    },
    {
      id: 'ev-quiz', taskKey: KEY(quiz), kind: 'platform', source: 'dom',
      blocks: 5, missFill: 0, missPick: 0, at: '2026-12-15T01:02:00.000Z'
    },
    {
      id: 'ev-video2', taskKey: KEY(video2), kind: 'platform', source: 'player',
      summary: 'player ended', ended: true, duration: 45, ct: 45,
      rawRef: 'artifacts/v2.json', hash: 'sha256:def456'
    }
  ];
  const before = JSON.stringify(records);
  const r = actualFromEvidence(records, { now: NOW });
  eq('证据记录映射出 4 个完成', [...r.done].sort(), tasks.map(KEY).sort());
  eq('无 unknown', r.unknown, []);
  eq('入参未被修改', JSON.stringify(records), before);

  const evDoc = r.evidence.find(e => e.id === 'ev-doc');
  ok('文件证据保留 rawRef/hash/size/at',
    !!evDoc && evDoc.rawRef === 'docs_dl/c.pdf' && evDoc.hash === 'sha256:abc123'
    && evDoc.size === 4096 && evDoc.at === '2026-12-15T01:01:00.000Z');
  ok('文件证据检查项', !!evDoc && evDoc.checks.includes('file-artifact'));
  const evVideo2 = r.evidence.find(e => e.id === 'ev-video2');
  ok('平台视频证据保留 rawRef/hash',
    !!evVideo2 && evVideo2.rawRef === 'artifacts/v2.json'
    && evVideo2.hash === 'sha256:def456');
  ok('平台视频证据检查项', !!evVideo2 && evVideo2.checks.includes('player-ended'));
  ok('证据里不含内层弱字段',
    r.evidence.every(e => JSON.stringify(e).indexOf('learned') === -1));
  ok('classifyEvidence 可单独调用', classifyEvidence(records[2], { now: NOW }).done === true);

  // collectActual 同时吃证据记录：已由证据确认的不再调用函数
  let called = 0;
  const mixed = await collectActual({
    tasks,
    evidence: records,
    sources: { [KEY(video)]: { verify: () => { called++; return 'mismatch'; } } },
    now: NOW
  });
  eq('混合模式也已全部完成', [...mixed.done].sort(), tasks.map(KEY).sort());
  eq('证据已确认的任务不调用函数', called, 0);
  const rec = reconcile({ tasks, actual: mixed });
  eq('证据 actual 被 reconcile 认作全部完成', rec.skippedDone, 4);
}

console.log('\n[7] 证据记录：不可复核/未完成/弱标记一律不认');
{
  const cases = [
    ['kind=verify 但 state=failed',
      { task: KEY(video), state: 'failed', kind: 'verify', source: 'verify',
        value: { ok: true, ended: true, duration: 30, ct: 30 } },
      UNKNOWN_REASONS.STATE_NOT_DONE],
    ['kind=verify 缺 state',
      { task: KEY(video), kind: 'verify', source: 'verify',
        value: { ok: true, ended: true, duration: 30, ct: 30 } },
      UNKNOWN_REASONS.STATE_NOT_DONE],
    ['只有弱标记',
      { taskKey: KEY(video), kind: 'platform', source: 'dom', learned: true },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['verify value 只有 ok 和弱标记',
      { task: KEY(video), state: 'done', kind: 'verify', source: 'verify',
        value: { ok: true, weak: { learned: true } } },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['视频未 ended',
      { taskKey: KEY(video), kind: 'platform', source: 'player', ended: false, duration: 30, ct: 30 },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['视频 ct 不足 duration-1',
      { taskKey: KEY(video), kind: 'platform', source: 'player', ended: true, duration: 30, ct: 20 },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['文件 0 字节',
      { taskKey: KEY(doc), kind: 'platform', source: 'file', file: 'x.pdf', size: 0 },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['文件既无大小也无哈希',
      { taskKey: KEY(doc), kind: 'platform', source: 'file', file: 'x.pdf' },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['测验有漏填',
      { taskKey: KEY(quiz), kind: 'platform', source: 'dom', blocks: 5, missFill: 1, missPick: 0 },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['测验 blocks=0',
      { taskKey: KEY(quiz), kind: 'platform', source: 'dom', blocks: 0, missFill: 0, missPick: 0 },
      UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE],
    ['不支持的 kind',
      { taskKey: KEY(video), kind: 'guess', ended: true, duration: 30, ct: 30 },
      UNKNOWN_REASONS.UNSUPPORTED_KIND],
    ['缺 taskKey',
      { kind: 'platform', source: 'player', ended: true, duration: 30, ct: 30 },
      UNKNOWN_REASONS.MISSING_TASK_KEY],
    ['内层 event 非 ok',
      { task: KEY(video), kind: 'verify', state: 'done',
        value: { event: 'mismatch', ended: true, duration: 30, ct: 30 } },
      UNKNOWN_REASONS.NOT_DONE],
    ['非对象记录',
      'u1:video:v1',
      UNKNOWN_REASONS.INVALID_RECORD]
  ];
  for (const [label, record, reason] of cases) {
    const r = actualFromEvidence([record], { now: NOW });
    eq(`${label} → 不完成`, r.done.size, 0);
    eq(`${label} → 原因 ${reason}`,
      r.unknown.length ? r.unknown[0].reason : r.unknown, reason);
    eq(`${label} → 无证据`, r.evidence.length, 0);
  }
}

console.log('\n[8] 不把 learned 当完成（含源码静态断言）');
{
  const tasks = [
    { unit: 1, type: 'video', cid: 'lv1', learned: true },
    { unit: 1, type: 'quiz', cid: 'lq1', learned: true }
  ];
  const sources = {
    [KEY(tasks[0])]: { read: () => ({ learned: true }) },
    [KEY(tasks[1])]: { verify: () => ({ learned: true }) }
  };
  const r = await collectActual({ tasks, sources, now: NOW });
  eq('learned=true 的任务不进 done', r.done.size, 0);
  eq('两个任务都进 unknown', r.unknown.length, 2);
  ok('原因都是无复核证据',
    r.unknown.every(u => u.reason === UNKNOWN_REASONS.NO_VERIFIABLE_EVIDENCE));
  eq('证据为空', r.evidence, []);

  const src = fs.readFileSync(
    new URL('../../packages/core/actual.mjs', import.meta.url), 'utf8'
  );
  ok('实际态适配器源码不引用 learned 字段', !/learned/i.test(src));
}

console.log('\n[9] 证据与函数混合：完成/未知各自归类');
{
  const tasks = [video, doc];
  const records = [
    { taskKey: KEY(video), kind: 'platform', source: 'player', ended: true, duration: 20, ct: 20 }
  ];
  const sources = {
    [KEY(doc)]: { read: async () => { throw new Error('download-unreadable'); } }
  };
  const r = await collectActual({ tasks, evidence: records, sources, now: NOW });
  eq('证据中的视频完成', r.done.has(KEY(video)), true);
  eq('函数异常的文件仍 unknown', r.unknown.length === 1 ? r.unknown[0].taskKey : r.unknown, KEY(doc));
  eq('异常原因', r.unknown[0] && r.unknown[0].reason, UNKNOWN_REASONS.EXCEPTION);
  const rec = reconcile({ tasks, actual: r });
  eq('reconcile 只跳过已完成', rec.pending.map(KEY), [KEY(doc)]);
  eq('reconcile skippedDone=1', rec.skippedDone, 1);
}

console.log(`\n===== 实际态适配器：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
}
