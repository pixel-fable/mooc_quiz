/**
 * tests/answer-live.test.mjs —— answer.lookup provider 链接进 ports.answer（离线）
 *
 * 守住任务卡 Phase 3D · 子任务 A：
 *   1. 平台接口成功：默认路径结果不变（items / unresolved / truth / recordStems）
 *   2. 平台失败 → 下游 provider 命中，且能拿到 ctx（task/question/blocks/questions）
 *   3. 平台成功时不调用下游（短路）
 *   4. 全失败（平台失败 + 下游空/未命中/抛错/无效）→ noAnswer，不崩
 *   5. 缺省无额外 provider 时与显式 [] 行为一致；平台失败仍返回 noAnswer
 *   6. 异常 provider（同步抛/异步拒绝/坏形状）不崩，后面的 provider 仍能命中
 *   7. 下游命中不写 answer_bank（只有平台 source=api 才入指纹库）
 *
 * 跑（cwd=quizauto）：node tests/answer-live.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPorts } from '../../packages/site-icourse163/ports.mjs';
import { stemHash } from '../../packages/core/stem.mjs';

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

const TASK = { unit: 1, type: 'quiz', cid: 'q1', kind: 'lesson-quiz', submit: 'machine' };

/** 三个题块：填空 / 判断题（radio + 图标）/ 多选题（checkbox） */
const BLOCKS = [
  { i: 0, hasBlank: true, radios: 0, checks: 0, icons: [], stems: 'I ___ him yesterday.' },
  { i: 1, hasBlank: false, radios: 2, checks: 0, icons: ['correct', 'wrong'], stems: 'He is a teacher.' },
  { i: 2, hasBlank: false, radios: 0, checks: 4, icons: ['correct', '', 'correct', ''], stems: 'Choose two words.' }
];

/** 平台接口返回（与 cdp.fetchAnswers 同形） */
const PLATFORM_ITEMS = [
  { kind: 'blank', letter: '', letters: [], text: 'met', labels: [] },
  { kind: 'choice', letter: 'A', letters: ['A'], text: '正确', labels: [] },
  { kind: 'choice', letter: 'A', letters: ['A', 'C'], text: '', labels: [] }
];

/** 假 cdp：ports.answer 只用 ensureDist / fetchAnswers */
function makeCdp(handler) {
  const calls = { ensureDist: 0, fetchAnswers: 0 };
  return {
    calls,
    base: 'https://example.test',
    async ensureDist() { calls.ensureDist++; return false; },
    async fetchAnswers() { calls.fetchAnswers++; return handler(); }
  };
}

const platformOk = () => ({ ok: true, items: PLATFORM_ITEMS });
const platformDown = () => ({ ok: false, error: 'api-down' });

console.log('\n[1] 平台成功：默认路径（不传 answerProviders）行为不变');
{
  const cdp = makeCdp(platformOk);
  const logs = [];
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')) });
  const r = await ports.answer(TASK, { blocks: BLOCKS });
  eq('event = ok', r && r.event, 'ok');
  eq('items 数 = 3', r.answer.items.length, 3);
  eq('填空：type/answer', [r.answer.items[0].type, r.answer.items[0].answer], ['completion', 'met']);
  eq('判断：A=对，图标推出 truth=T', r.answer.items[1].truth, 'T');
  eq('判断：保留 letter/text（选项重排仍按原文匹配）',
    [r.answer.items[1].letter, r.answer.items[1].text], ['A', '正确']);
  eq('多选：indices / answer', [r.answer.items[2].indices, r.answer.items[2].answer], [[0, 2], 'AC']);
  eq('unresolved = []', r.answer.unresolved, []);
  eq('ensureDist 1 次 / fetchAnswers 1 次', [cdp.calls.ensureDist, cdp.calls.fetchAnswers], [1, 1]);
  ok('没有失败日志', !logs.some(l => /answer 失败/.test(l)), logs.join(' | '));
}

console.log('\n[2] 新跑边存：平台成功仍写题干指纹（record 打开）');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-answer-live-'));
  const bank = path.join(dir, 'answer_bank.json');
  fs.writeFileSync(bank, JSON.stringify({ _meta: {}, units: {} }), 'utf8');
  try {
    const logs = [];
    const ports = createPorts(makeCdp(platformOk), { pace: 0, record: bank, log: (...a) => logs.push(a.join(' ')) });
    const r = await ports.answer(TASK, { blocks: BLOCKS });
    eq('event = ok', r && r.event, 'ok');
    const saved = JSON.parse(fs.readFileSync(bank, 'utf8'));
    const stems = (saved._meta && saved._meta.stems) || {};
    eq('写入 3 条指纹', Object.keys(stems).length, 3);
    eq('指纹 → 平台答案',
      [stems[stemHash(BLOCKS[0].stems)], stems[stemHash(BLOCKS[1].stems)], stems[stemHash(BLOCKS[2].stems)]],
      ['met', 'A', 'AC']);
    ok('记录日志带 +3', logs.some(l => /指纹 \+3/.test(l)), logs.join(' | '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n[3] 平台失败 → 下游 provider 命中，且拿到完整 ctx');
{
  let bankCalls = 0;
  const ctxs = [];
  const bank = {
    name: 'local-bank',
    async lookup(ctx) { bankCalls++; ctxs.push(ctx); return ['met', 'A', 'AC']; }
  };
  const logs = [];
  const ports = createPorts(makeCdp(platformDown), {
    pace: 0, log: (...a) => logs.push(a.join(' ')), answerProviders: [bank]
  });
  const r = await ports.answer(TASK, { blocks: BLOCKS });
  eq('event = ok（下游命中）', r && r.event, 'ok');
  eq('下游 items = 3', r.answer.items.length, 3);
  eq('下游填空答案', r.answer.items[0].answer, 'met');
  eq('下游判断 truth 由图标推出', r.answer.items[1].truth, 'T');
  eq('下游多选 indices', r.answer.items[2].indices, [0, 2]);
  eq('local-bank 被调用 1 次', bankCalls, 1);
  eq('ctx 带 task/blocks/questions',
    [ctxs[0].task === TASK, ctxs[0].blocks.length, ctxs[0].questions.length], [true, 3, 3]);
  eq('ctx.questions 带题干指纹', ctxs[0].questions[1].hash, stemHash(BLOCKS[1].stems));
  eq('ctx.questions 带题型', ctxs[0].questions.map(q => q.type), ['completion', 'judgement', 'multiple']);
  ok('平台失败日志仍保留', logs.some(l => /接口没给答案（api-down）/.test(l)), logs.join(' | '));
}

console.log('\n[4] 平台成功时不调用下游（短路）');
{
  let called = 0;
  const spy = { name: 'spy', async lookup() { called++; return ['met', 'A', 'AC']; } };
  const ports = createPorts(makeCdp(platformOk), { pace: 0, answerProviders: [spy] });
  const r = await ports.answer(TASK, { blocks: BLOCKS });
  eq('event = ok', r && r.event, 'ok');
  eq('下游没被调用', called, 0);
  eq('结果来自平台（judgement truth=T）', r.answer.items[1].truth, 'T');
}

console.log('\n[5] 全失败：平台失败 + 下游空/抛错/无效 → noAnswer，不抛异常');
{
  const calls = [];
  const providers = [
    { name: 'empty', async lookup() { calls.push('empty'); return null; } },
    { name: 'nullish', async lookup() { calls.push('nullish'); return []; } },
    { name: 'throws-sync', lookup() { calls.push('throws-sync'); throw new Error('sync boom'); } },
    { name: 'throws-async', async lookup() { calls.push('throws-async'); throw new Error('async boom'); } },
    { name: 'invalid', lookup: null },
    { name: 'weird', async lookup() { calls.push('weird'); return 12345; } }
  ];
  const logs = [];
  const ports = createPorts(makeCdp(platformDown), {
    pace: 0, log: (...a) => logs.push(a.join(' ')), answerProviders: providers
  });
  let r, err = null;
  try { r = await ports.answer(TASK, { blocks: BLOCKS }); } catch (e) { err = e; }
  eq('不抛异常', err, null);
  eq('返回 noAnswer', r, 'noAnswer');
  eq('每个有效 provider 都试过', calls, ['empty', 'nullish', 'throws-sync', 'throws-async', 'weird']);
  ok('平台失败日志留', logs.some(l => /接口没给答案（api-down）/.test(l)), logs.join(' | '));
}

console.log('\n[6] 默认路径不回归：缺省 = 显式 []；平台失败/零可解仍 noAnswer');
{
  const r1 = await createPorts(makeCdp(platformOk), { pace: 0, log: () => {} }).answer(TASK, { blocks: BLOCKS });
  const r2 = await createPorts(makeCdp(platformOk), { pace: 0, log: () => {}, answerProviders: [] })
    .answer(TASK, { blocks: BLOCKS });
  eq('缺省与显式空数组结果一致', r2, r1);

  const cdpDown = makeCdp(platformDown);
  const logs = [];
  const p3 = createPorts(cdpDown, { pace: 0, log: (...a) => logs.push(a.join(' ')) });
  eq('平台失败且无下游 → noAnswer', await p3.answer(TASK, { blocks: BLOCKS }), 'noAnswer');
  eq('ensureDist 1 次 / fetchAnswers 1 次', [cdpDown.calls.ensureDist, cdpDown.calls.fetchAnswers], [1, 1]);
  ok('原有失败日志文案保留', logs.some(l => /answer 失败：接口没给答案（api-down）/.test(l)), logs.join(' | '));

  const logs2 = [];
  const p4 = createPorts(makeCdp(async () => ({ ok: true, items: [] })), {
    pace: 0, log: (...a) => logs2.push(a.join(' '))
  });
  eq('平台 ok 但零题可解 → noAnswer', await p4.answer(TASK, { blocks: BLOCKS }), 'noAnswer');
  ok('原有零可解日志保留', logs2.some(l => /0 道题一条都没解出/.test(l)), logs2.join(' | '));
}

console.log('\n[7] 异常 provider 不崩：抛错/坏形状后继续到下一个命中');
{
  const calls = [];
  const providers = [
    { name: 'throws', lookup() { calls.push('throws'); throw new Error('sync boom'); } },
    { name: 'rejects', async lookup() { calls.push('rejects'); throw new Error('async boom'); } },
    { name: 'bad-shape', async lookup() { calls.push('bad-shape'); return { answers: [{ i: 99, answer: 'X' }] }; } },
    { name: 'good', async lookup() { calls.push('good'); return { answers: ['met', 'A', 'AC'] }; } }
  ];
  const ports = createPorts(makeCdp(platformDown), { pace: 0, log: () => {}, answerProviders: providers });
  let r, err = null;
  try { r = await ports.answer(TASK, { blocks: BLOCKS }); } catch (e) { err = e; }
  eq('不抛异常', err, null);
  eq('event = ok（good 命中）', r && r.event, 'ok');
  eq('good 之前的都试过', calls, ['throws', 'rejects', 'bad-shape', 'good']);
  eq('结果来自 good（多选 indices）', r.answer.items[2].indices, [0, 2]);
}

console.log('\n[8] 平台接口抛异常 → 仍走下游（不把整任务炸掉）');
{
  let called = 0;
  const bank = { name: 'bank', async lookup() { called++; return ['met', 'A', 'AC']; } };
  const logs = [];
  const ports = createPorts(makeCdp(async () => { throw new Error('cdp down'); }), {
    pace: 0, log: (...a) => logs.push(a.join(' ')), answerProviders: [bank]
  });
  let r, err = null;
  try { r = await ports.answer(TASK, { blocks: BLOCKS }); } catch (e) { err = e; }
  eq('不抛异常', err, null);
  eq('event = ok', r && r.event, 'ok');
  eq('下游被调用 1 次', called, 1);
  ok('平台异常日志点名', logs.some(l => /平台接口异常/.test(l)), logs.join(' | '));
}

console.log('\n[9] 下游命中不写 answer_bank（只有平台 source=api 才入库）');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-answer-live-'));
  const bank = path.join(dir, 'answer_bank.json');
  fs.writeFileSync(bank, JSON.stringify({ _meta: {}, units: {} }), 'utf8');
  try {
    const provider = { name: 'bank', async lookup() { return ['met', 'A', 'AC']; } };
    const ports = createPorts(makeCdp(platformDown), {
      pace: 0, record: bank, log: () => {}, answerProviders: [provider]
    });
    const r = await ports.answer(TASK, { blocks: BLOCKS });
    eq('event = ok', r && r.event, 'ok');
    const saved = JSON.parse(fs.readFileSync(bank, 'utf8'));
    const stems = (saved._meta && saved._meta.stems) || {};
    eq('没有写指纹', Object.keys(stems).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n[10] 平台返回但零题可解 → 视为失败，继续下游');
{
  const items = [
    { kind: 'choice', letter: '', letters: [], text: '' },       // 填空空答案 → 解不出
    { kind: 'choice', letter: 'Z', letters: ['Z'], text: '' },   // 判断 Z 越界 → 解不出
    { kind: 'choice', letter: 'Z', letters: ['Z'], text: '' }    // 多选 Z 越界 → 解不出
  ];
  let called = 0;
  const bank = { name: 'bank', async lookup() { called++; return ['met', 'A', 'AC']; } };
  const ports = createPorts(makeCdp(async () => ({ ok: true, items })), {
    pace: 0, log: () => {}, answerProviders: [bank]
  });
  const r = await ports.answer(TASK, { blocks: BLOCKS });
  eq('event = ok（下游命中）', r && r.event, 'ok');
  eq('下游被调用 1 次', called, 1);
  eq('结果来自下游（多选 indices）', r.answer.items[2].indices, [0, 2]);
}

console.log('\n[11] 下游可返回结构化条目（按 i 对齐 / truth 显式）');
{
  const provider = {
    name: 'manual-json',
    async lookup() {
      return {
        items: [
          { i: 1, truth: 'F', letter: 'B', text: '' },
          { i: 0, text: 'met' },
          { i: 2, letters: ['B', 'D'] }
        ]
      };
    }
  };
  const ports = createPorts(makeCdp(platformDown), { pace: 0, log: () => {}, answerProviders: [provider] });
  const r = await ports.answer(TASK, { blocks: BLOCKS });
  eq('event = ok', r && r.event, 'ok');
  eq('按 i 对齐：block1 truth=F', r.answer.items.find(x => x.i === 1).truth, 'F');
  eq('block2 letters → indices=[1,3]',
    r.answer.items.find(x => x.i === 2).indices, [1, 3]);
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器）');
}
