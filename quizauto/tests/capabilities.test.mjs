/**
 * tests/capabilities.test.mjs —— 能力层 / 功能卡契约（离线）
 *
 * 守住：
 *   - features 功能卡可装载、无重复、与能力定义一一对应；
 *   - 缺字段/未核许可证/verified 无证据 → 拒绝；
 *   - 旧端口能通过 binding 跑 core FSM；未实现能力不伪造；
 *   - answer provider 链顺序/失败/空答案语义。
 */
import {
  createCapabilityRegistry,
  createDefaultCapabilityRegistry,
  loadFeatureCards,
  validateCapability,
  validateFeatureCard,
  createAnswerProviderChain,
  createIcourse163Bindings,
  runBoundCapability,
  CAPABILITY_STATUSES
} from '../../packages/capabilities/index.mjs';
import { createReviewPorts } from '../../packages/site-icourse163/review.mjs';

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

const card = (over = {}) => ({
  id: 'x.y', title: 'x', capability: 'x', layer: 'capability',
  interface: ['locate'], runtime: ['cdp'], sites: ['*'], policy: [],
  source: { repo: 'local', license: 'MIT', version: '1', file: 'x.mjs', lines: '1', relation: 'port' },
  tests: { unit: '', fake: '', real: '' },
  status: 'planned', evidence: [], canonical: true, replaces: [],
  ...over
});

console.log('\n[1] features 功能卡装载');
{
  const loaded = loadFeatureCards();
  eq('loadFeatureCards.ok', loaded.ok, true);
  eq('契约错误为空', loaded.errors, []);
  ok('至少 13 张卡', loaded.cards.length >= 13, `实际 ${loaded.cards.length}`);
  const ids = loaded.cards.map(c => c.id);
  eq('id 唯一', new Set(ids).size, ids.length);
  for (const id of ['quiz.attempt', 'video.complete', 'video.watch', 'interactive.question', 'doc.read', 'social.reply', 'social.review', 'answer.lookup']) {
    ok(`包含 ${id}`, ids.includes(id));
  }
  ok('verified 都有 evidence', loaded.cards.filter(c => c.status === 'verified').every(c => c.evidence.length > 0));
  ok('port 的许可证都已核', loaded.cards.filter(c => c.source.relation === 'port')
    .every(c => !/^(未核|unknown|unverified)$/i.test(c.source.license)));
}

console.log('\n[2] 能力注册表与功能卡一一对应');
{
  const reg = createDefaultCapabilityRegistry();
  const report = reg.report();
  eq('report.ok', report.ok, true);
  eq('report.errors', report.errors, []);
  eq('能力数 = 功能卡数', report.capabilities, report.cards);
  ok('能力数 13', report.capabilities === 13, `实际 ${report.capabilities}`);
  ok('get(video.complete)', !!reg.get('video.complete'));
  ok('canonical(quiz.attempt)', reg.canonical('quiz.attempt'));
  const bound = reg.bind('icourse163').map(c => c.id);
  for (const id of ['quiz.attempt', 'video.complete', 'doc.read', 'social.reply', 'social.review']) {
    ok(`绑定包含 ${id}`, bound.includes(id));
  }
  const other = reg.bind('site-chaoxing');
  ok('通配能力可给第二站点', other.some(c => c.id === 'answer.lookup') && other.some(c => c.id === 'text.ocr'));
  ok('icourse 专属能力不给第二站点', !other.some(c => c.id === 'quiz.attempt'));
  let dup = null;
  try { reg.registerCapability(reg.get('quiz.attempt')); } catch (e) { dup = e; }
  ok('重复注册能力被拒绝', !!dup && /重复能力/.test(dup.message));
  let dupCard = null;
  try { reg.registerCard(reg.card('quiz.attempt')); } catch (e) { dupCard = e; }
  ok('重复注册功能卡被拒绝', !!dupCard && /重复功能卡/.test(dupCard.message));
}

console.log('\n[3] 契约校验：不能把“设计”写成“实现”');
{
  eq('合法卡通过', validateFeatureCard(card()).ok, true);
  eq('缺 status 拒绝', validateFeatureCard(card({ status: 'done' })).ok, false);
  eq('verified 无证据拒绝', validateFeatureCard(card({ status: 'verified', evidence: [] })).ok, false);
  eq('verified 有证据通过', validateFeatureCard(card({ status: 'verified', evidence: ['artifacts/x.md'] })).ok, true);
  eq('port + 未核许可证拒绝', validateFeatureCard(card({
    source: { ...card().source, license: '未核' }
  })).ok, false);
  eq('borrow-idea + 未核许可证允许', validateFeatureCard(card({
    source: { ...card().source, license: '未核', relation: 'borrow-idea' }
  })).ok, true);
  eq('缺 source.relation 拒绝', validateFeatureCard(card({
    source: { ...card().source, relation: 'copy' }
  })).ok, false);
  const badCap = {
    id: 'x.y', title: 'x', steps: ['locate'], siteBindings: ['*'], hosts: [],
    safety: { permit: false, irreversible: false, actions: [] },
    failure: ['fatal'], evidence: {}, canonical: true, status: 'planned'
  };
  eq('缺 hosts 能力拒绝', validateCapability(badCap).ok, false);
  eq('非法状态能力拒绝', validateCapability({ ...badCap, hosts: ['cdp'], status: 'done' }).ok, false);
  eq('合法能力通过', validateCapability({ ...badCap, hosts: ['cdp'] }).ok, true);
  ok('状态集合含 verified', CAPABILITY_STATUSES.includes('verified'));
}

console.log('\n[4] binding → core FSM（quiz / video / doc）');
{
  const makePorts = (calls, kind) => ({
    locate: async () => { calls.push('locate'); return 'found'; },
    read: async () => { calls.push('read'); return { event: 'ok', question: { blocks: [] } }; },
    answer: async () => { calls.push('answer'); return { event: 'ok', answer: { items: [] } }; },
    fill: async () => { calls.push('fill'); return 'ok'; },
    submit: async () => { calls.push('submit'); return 'ok'; },
    verify: async () => { calls.push('verify'); return { event: 'ok', value: { kind } }; },
    play: async () => { calls.push('play'); return 'ok'; }
  });
  const bindings = createIcourse163Bindings({ ports: makePorts([], 'all') });
  ok('createIcourse163Bindings 生成 3 条端口绑定', bindings.length === 3);

  const calls = [];
  const quiz = await runBoundCapability({
    binding: { capabilityId: 'quiz.attempt', site: 'icourse163', ports: makePorts(calls, 'quiz') },
    task: { unit: 1, type: 'quiz', cid: 'q1', kind: 'lesson-quiz', submit: 'machine' },
    policy: {}
  });
  eq('quiz 结果 done', quiz.state, 'done');
  eq('quiz 工序顺序', calls, ['locate', 'read', 'answer', 'fill', 'submit', 'verify']);

  const mediaCalls = [];
  const video = await runBoundCapability({
    binding: { capabilityId: 'video.complete', site: 'icourse163', ports: makePorts(mediaCalls, 'video') },
    task: { unit: 1, type: 'video', cid: 'v1' },
    policy: {}
  });
  eq('video 结果 done', video.state, 'done');
  eq('video 工序顺序', mediaCalls, ['locate', 'play', 'verify']);
  eq('task.end 带 verify value', video.value, { kind: 'video' });

  const docCalls = [];
  const doc = await runBoundCapability({
    binding: { capabilityId: 'doc.read', site: 'icourse163', ports: makePorts(docCalls, 'doc') },
    task: { unit: 1, type: 'doc', cid: 'd1' },
    policy: {}
  });
  eq('doc 结果 done', doc.state, 'done');
  eq('doc 工序顺序', docCalls, ['locate', 'play', 'verify']);
}

console.log('\n[5] social.reply 三连（不伪造未实现能力）');
{
  const calls = [];
  const events = [];
  const ports = {
    locate: async () => { calls.push('locate'); return 'found'; },
    publish: async () => { calls.push('publish'); return { event: 'ok' }; },
    verify: async () => { calls.push('verify'); return { event: 'ok', value: { floor: 3 } }; }
  };
  const r = await runBoundCapability({
    binding: { capabilityId: 'social.reply', site: 'icourse163', ports },
    task: { unit: 1, type: 'discuss', cid: 'x1' },
    policy: {},
    onEvent: e => events.push(e.type)
  });
  eq('social.reply 结果 done', r.state, 'done');
  eq('social.reply 工序顺序', calls, ['locate', 'publish', 'verify']);
  ok('social.reply 发 task.start/task.end', events.includes('task.start') && events.includes('task.end'));
  ok('social.reply 带 value', JSON.stringify(r.value) === JSON.stringify({ floor: 3 }));

  const missing = await runBoundCapability({
    binding: {
      capabilityId: 'social.reply', site: 'icourse163',
      ports: { locate: async () => 'missing', publish: async () => 'ok', verify: async () => 'ok' }
    },
    task: { unit: 1, type: 'discuss', cid: 'x2' },
    policy: {}
  });
  eq('social.reply locate=missing → failed', missing.state, 'failed');
}

console.log('\n[5b] social.review 接 mooc-peer-review-helper（MIT）');
{
  const exprs = [];
  const cdp = {
    ev: async (expr) => {
      exprs.push(expr);
      if (expr === '!!window.__moocReviewHelper') return true;
      if (/detectPage/.test(expr)) return { list: true, eval: false, finished: false };
      if (/runReview/.test(expr)) return { ok: true, peer: 1, self: 0, requested: { peer: 1, self: 0 }, finished: false };
      return undefined;
    }
  };
  const ports = createReviewPorts(cdp, { log: () => {} });
  const binding = { capabilityId: 'social.review', site: 'icourse163', ports };
  const r = await runBoundCapability({
    binding,
    task: { unit: 1, type: 'review', cid: 'r1', live: true },
    policy: {}
  });
  eq('review 结果 done', r.state, 'done');
  ok('走 helper detectPage', exprs.some(e => /detectPage/.test(e)));
  ok('走 helper runReview', exprs.some(e => /runReview/.test(e)));
  ok('不再依赖旧 autoReviewAll', !exprs.some(e => /autoReviewAll/.test(e)));
  eq('review value 带 source', r.value && r.value.source, 'mooc-peer-review-helper@3.5.0');

  const beforeReview = exprs.filter(e => /runReview/.test(e)).length;
  const noLive = await runBoundCapability({
    binding,
    task: { unit: 1, type: 'review', cid: 'r2', live: false },
    policy: {}
  });
  eq('未 live → awaiting-human', noLive.state, 'awaiting-human');
  eq('未 live 不新增 runReview', exprs.filter(e => /runReview/.test(e)).length, beforeReview);
}

console.log('\n[6] answer provider 链');
{
  const events = [];
  const p = createAnswerProviderChain({
    providers: [
      { name: 'bad', lookup: () => { throw new Error('boom'); } },
      { name: 'p2', lookup: async () => ({ answers: ['B'] }) },
      { name: 'p3', lookup: async () => 'C' }
    ],
    onEvent: e => events.push(e.type)
  });
  const hit = await p.lookup({ question: 'q' });
  eq('短路到 p2', hit.source, 'p2');
  eq('answers 归一化', hit.answers, ['B']);
  eq('p3 不被调用（attempt 只有 2 条）', hit.attempts.length, 2);
  ok('记录 error/hit 事件', events.includes('answer.error') && events.includes('answer.hit'));

  const raw = createAnswerProviderChain({ providers: [{ name: 'str', lookup: async () => ' A ' }] });
  const r2 = await raw.lookup({});
  eq('字符串答案归一化', r2.answers, ['A']);

  const none = createAnswerProviderChain({ providers: [
    { name: 'empty', lookup: async () => [] },
    { name: 'invalid', lookup: null }
  ] });
  const r3 = await none.lookup({});
  eq('全失败 no-answer', r3.reason, 'no-answer');
  eq('尝试记录包含 invalid-provider', r3.attempts.some(a => a.reason === 'invalid-provider'), true);
}

console.log(`\n===== 能力层：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败断言:', failures.join('; ')); process.exitCode = 1; }
