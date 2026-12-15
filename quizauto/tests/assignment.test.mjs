/**
 * tests/assignment.test.mjs —— 单元作业能力端口 fail-closed 断言（0 浏览器、0 网络）
 *
 * 背景：2026-12-15 有限检索未找到「书面/口头单元作业」的可复用旧提交实现；
 * 只能确认作业详情外壳（路由/列表入口/阶段条）。本测试守住：
 *   1. 只认已核实的作业详情路由，其他页面一律 missing
 *   2. 阶段条缺失/读失败/返回坏 JSON 都 missing（不把未知当找到）
 *   3. 列表页只报告入口在/不在，不自动导航
 *   4. 到作业详情后 compose 仍是 awaiting-human（不写 DOM、不猜测输入/上传控件）
 *   5. submit 永远 declined，即使伪造 live/submitMode/permit；0 次 CDP 调用
 *   6. verify 永远 mismatch（页面出现「已提交」也不判 ok）
 *   7. 只读探针不含点击、输入、上传、导航代码
 *
 * 跑：node tests/assignment.test.mjs（cwd=quizauto）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAssignmentPorts,
  classifyAssignmentPage,
  classifyStageLabel,
  isAssignmentHash,
  isTestListHash,
  OBSERVED_SHELL_SELECTORS,
  ASSIGNMENT_FACTS
} from '../../packages/site-icourse163/assignment.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(__dirname, '../../packages/site-icourse163/assignment.mjs');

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

const HW_HASH = '#/learn/hw?id=1258951472';
const HW_URL = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457' + HW_HASH;
const VALID_SNAP = {
  url: HW_URL,
  hash: HW_HASH,
  hasStageBar: true,
  tabs: ['完成并提交 作业', '互评训练', '互评 作业', '自评 作业', '查看成绩'],
  entryRows: 0,
  pageTextPresent: true
};

/** 假 cdp：只提供 ev(expr)，记录调用；没有 send / clickText / waitFor。 */
function fakeCdp({ snapshot = VALID_SNAP, raw, throws = false } = {}) {
  const calls = [];
  return {
    calls,
    async ev(expr) {
      calls.push(expr);
      if (throws) throw new Error('boom');
      return raw !== undefined ? raw : JSON.stringify(snapshot);
    }
  };
}

console.log('\n[1] 路由识别：只认已核实形状');
{
  ok('作业详情 URL 命中', isAssignmentHash(HW_URL));
  ok('作业详情 hash 命中', isAssignmentHash(HW_HASH));
  ok('测验页不命中', !isAssignmentHash('#/learn/quiz?id=1'));
  ok('学习内容页不命中', !isAssignmentHash('#/learn/content?type=detail&id=1&cid=2'));
  ok('testlist 识别为列表页', isTestListHash('#/learn/testlist'));
  ok('作业详情不是列表页', !isTestListHash(HW_HASH));
}

console.log('\n[2] 阶段页签粗分类（仅诊断）');
{
  eq('提交页签', classifyStageLabel('完成并提交 作业'), 'submit');
  eq('互评训练优先于互评', classifyStageLabel('互评训练'), 'review-training');
  eq('互评页签', classifyStageLabel('互评 作业'), 'peer-review');
  eq('自评页签', classifyStageLabel('自评 作业'), 'self-review');
  eq('成绩页签', classifyStageLabel('查看成绩'), 'grade');
  eq('空文案', classifyStageLabel('  '), 'unknown');
}

console.log('\n[3] 纯函数判定：缺入口/缺外壳/未知一律 missing');
{
  const r = classifyAssignmentPage(VALID_SNAP);
  eq('有效作业详情 → awaiting-human', { state: r.state, reason: r.reason }, { state: 'awaiting-human', reason: 'human-compose-required' });
  eq('阶段分类集合', r.stages, ['submit', 'review-training', 'peer-review', 'self-review', 'grade']);

  eq('无非作业页', classifyAssignmentPage({ url: 'https://x/#/learn/content', hash: '#/learn/content' }),
    { state: 'missing', reason: 'not-assignment-detail' });
  eq('作业详情但无阶段条', classifyAssignmentPage({ url: HW_URL, hash: HW_HASH, hasStageBar: false, tabs: ['提交 作业'] }),
    { state: 'missing', reason: 'stage-bar-not-found' });
  eq('阶段条在但无页签', classifyAssignmentPage({ url: HW_URL, hash: HW_HASH, hasStageBar: true, tabs: [] }),
    { state: 'missing', reason: 'stage-tabs-not-found' });
  eq('列表页有入口：不导航', classifyAssignmentPage({ url: 'https://x/#/learn/testlist', hash: '#/learn/testlist', entryRows: 3 }),
    { state: 'missing', reason: 'assignment-entry-found-needs-navigation', entryRows: 3 });
  eq('列表页无入口', classifyAssignmentPage({ url: 'https://x/#/learn/testlist', hash: '#/learn/testlist', entryRows: 0 }),
    { state: 'missing', reason: 'assignment-entry-not-found' });
  eq('空快照不崩', classifyAssignmentPage(null), { state: 'missing', reason: 'not-assignment-detail' });
}

console.log('\n[4] locate：只读、仅当前页，不导航不点击');
{
  const cdp = fakeCdp();
  const ports = createAssignmentPorts(cdp, { log: () => {} });
  eq('作业详情 → found', await ports.locate({}), 'found');
  eq('只读调用 1 次 ev', cdp.calls.length, 1);
  const expr = cdp.calls[0];
  ok('探针只用已核实外壳选择器',
    expr.includes('.j-jd') && expr.includes('.jdtab') && expr.includes('.u-quizHwListItem'));
  ok('探针不含点击/输入/上传/导航',
    !/\.click\s*\(/.test(expr) && !/insertText/.test(expr) && !/input\[type=file\]/.test(expr)
      && !/Page\.navigate/.test(expr) && !/\.value\s*=/.test(expr));
  ok('入口按钮选择器集中声明（a.j-quizBtn）', OBSERVED_SHELL_SELECTORS.entryButton === 'a.j-quizBtn');

  const listCdp = fakeCdp({ snapshot: { url: 'https://x/#/learn/testlist', hash: '#/learn/testlist', hasStageBar: false, tabs: [], entryRows: 2 } });
  eq('列表页 → missing（不自动进作业）', await createAssignmentPorts(listCdp).locate({}), 'missing');
  eq('列表页只读 1 次', listCdp.calls.length, 1);

  const badCdp = fakeCdp({ throws: true });
  const badPorts = createAssignmentPorts(badCdp, { log: () => {} });
  eq('读页面抛错 → missing', await badPorts.locate({}), 'missing');
  eq('抛错诊断原因明确', (await badPorts.diagnose()).reason, 'page-read-failed');

  const broken = createAssignmentPorts(fakeCdp({ raw: '{not-json' }), { log: () => {} });
  eq('坏 JSON → missing', await broken.locate({}), 'missing');
  eq('坏 JSON 诊断原因明确', (await broken.diagnose()).reason, 'snapshot-unparseable');

  const noCdp = createAssignmentPorts(null, { log: () => {} });
  eq('无 cdp → missing', await noCdp.locate({}), 'missing');
  eq('无 cdp 诊断原因明确', (await noCdp.diagnose()).reason, 'cdp-unavailable');
}

console.log('\n[5] compose：到页也停 awaiting-human，绝不写 DOM/上传');
{
  const cdp = fakeCdp();
  const ports = createAssignmentPorts(cdp, { log: () => {} });
  eq('有效页 compose → awaiting-human', await ports.compose({}), 'awaiting-human');
  eq('compose 只读 1 次', cdp.calls.length, 1);
  ok('compose 未调用 send/输入', typeof cdp.send === 'undefined' && !/insertText/.test(cdp.calls[0]));

  const missing = createAssignmentPorts(fakeCdp({ snapshot: { url: 'https://x/#/learn/content', hash: '#/learn/content', hasStageBar: false, tabs: [] } }), { log: () => {} });
  eq('非作业页 compose → missing', await missing.compose({}), 'missing');
}

console.log('\n[6] submit：无论传什么都 declined，0 次 CDP 调用');
{
  const cdp = fakeCdp();
  const ports = createAssignmentPorts(cdp, { log: () => {} });
  const tasks = [
    {},
    { live: true },
    { live: true, submitMode: 'auto', permit: true, autoSubmit: true },
    { content: 'written answer', attachment: 'x.mp3', submit: 'machine' }
  ];
  for (const t of tasks) {
    eq('submit(' + JSON.stringify(t) + ') → declined', await ports.submit(t), 'declined');
  }
  eq('submit 一次都没碰 cdp', cdp.calls.length, 0);
}

console.log('\n[7] verify：没有核实回读，永远 mismatch');
{
  const cdp = fakeCdp({ snapshot: { ...VALID_SNAP, pageTextPresent: true }, raw: JSON.stringify({ submitted: true, successText: '提交成功 已提交' }) });
  const ports = createAssignmentPorts(cdp, { log: () => {} });
  const r = await ports.verify({});
  eq('verify 事件 mismatch', r.event, 'mismatch');
  eq('verify ok=false 且原因明确', { ok: r.value.ok, reason: r.value.reason }, { ok: false, reason: 'no-verified-platform-evidence' });
  eq('verify 不读/不写页面', cdp.calls.length, 0);
}

console.log('\n[8] diagnose：状态与未验证项显式');
{
  const d = await createAssignmentPorts(fakeCdp()).diagnose();
  eq('诊断状态 awaiting-human', d.state, 'awaiting-human');
  eq('诊断 autoSubmit=false', d.autoSubmit, false);
  eq('诊断 next=人工填写并提交', d.next, 'human-compose-and-submit');
  ok('诊断声明未验证项（填写/提交/回读）', ASSIGNMENT_FACTS.unknown.length >= 3);
  ok('诊断声明无旧可复用实现', ASSIGNMENT_FACTS.noReusableImplementation.length >= 3);
}

console.log('\n[9] 源码静态守卫：没有提交/点击/输入/上传实现');
{
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  ok('源码无 .click( 调用', !/\.click\s*\(/.test(src));
  ok('源码无 Input.insertText 调用', !/['"]Input\.insertText['"]/.test(src));
  ok('源码无 input[type=file] / 上传控件', !/input\[type=file\]|type=["']file["']/.test(src));
  ok('源码无自动导航', !/Page\.navigate/.test(src));
}

console.log(`\n==== assignment.test: ${pass} passed, ${fail} failed ====`);
if (fail) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
