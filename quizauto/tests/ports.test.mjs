/**
 * tests/ports.test.mjs —— B3 修 bug 的回归断言（0 浏览器，毫秒级）
 *
 * 每修一条 bug 先在这里补一条断言，再改实现：
 *   1 视频端口：videoTimeoutMs 未定义 / 倍速 → 按 duration 动态超时 + 跳 99% + 等 ended
 *   2 文档端口：打开即 ok（假成功）→ 点下载 + 等落盘 + 显式降级
 *   3 单元测验 read()：绝不点「开始测验」，返回 needsHumanStart
 *   4 单元测验 cid：取 testlist 的真实 quiz id，locate 只进页面
 *   5 tools/sync.mjs：Buffer 上无 endsWith（类型级回归，守源码写法）
 *   6 locate 按任务类型分叉（lesson-quiz 等题块 / video 等播放器 / doc 等下载锚点），诊断带 kind
 *   7 视频完成判定改 AND（ended && ct>=d-1）+ 卡住再推一把 + 失败退出前 pause()
 *   8 媒体 verify 改主证据（同页复读播放器 / 落盘文件），learned 只进 value.weak
 *   9 文档降级一律 stalled（learned 亮也不能兜成 ok）
 *  10 play() 不再回目录查 cid（B3-5，locate 已点开），兜底复用 LOCATE_READY + expandUnits
 *  11 文档：浏览器点了不落盘 → 直链自取（Node fetch 落盘，size>0 才算），失败一律 stalled
 *  12 pace 硬下限：调用方传低于 MIN_PACE_MS 的非 0 值 → 抬到红线并点名（K8）
 *
 * 跑：node tests/ports.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { createPorts, MIN_PACE_MS } from '../../packages/site-icourse163/ports.mjs';
import { createUnitQuizPorts, toUnitQuizTasks } from '../../packages/site-icourse163/unitquiz.mjs';
import { start, transition } from '../../packages/core/flow.mjs';
import { DEFAULT_POLICY } from '../../packages/core/course.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

console.log('\n[1] 视频端口：动态超时 + 跳 99% + 等 ended');
{
  const calls = [];
  const cdp = {
    base: 'https://example.test',
    async send(method, params) { calls.push({ send: method, params }); return {}; },
    async ev(expr) {
      calls.push({ ev: expr });
      if (expr.includes('[data-cid=')) return 1;
      if (expr.includes('return v ? Number(v.duration) : 0')) return 120;
      return 1;
    },
    async waitFor(expr, ms) {
      calls.push({ waitFor: expr, ms });
      if (expr.startsWith('!!document.querySelector("video")')) return { ok: true };
      if (expr.includes('Number.isFinite(d) && d > 0')) return { ok: true };   // play 的就绪门（LOCATE_READY.video）
      if (expr.includes('Number.isFinite(v.duration)')) return { ok: true };
      if (expr.includes('v.ended')) return { ok: true };
      return { ok: false };
    },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  const r = await ports.play({ unit: 1, type: 'video', cid: 'v1' });
  eq('视频 play 返回 ok（不再 ReferenceError）', r, 'ok');
  const end = calls.filter(c => c.waitFor && c.waitFor.includes('v.ended')).pop();
  ok('按 duration 动态给超时（120s → 192000ms）', end && end.ms === 192000, end && end.ms);
  const jump = calls.find(c => c.ev && c.ev.includes('0.99'));
  ok('用跳 99% 而不是倍速', !!jump && !jump.ev.includes('playbackRate'));
}

console.log('\n[2] 文档端口：打开不算成功，下载落盘才算');
{
  // 无下载按钮：必须显式降级，绝不能报 ok（原来"打开即 ok"的假成功）
  const logs = [];
  const noBtn = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) {
      if (expr.includes('[data-cid=')) return 1;
      if (expr.includes('文档下载')) return 'NO_BUTTON';
      return 1;
    },
    async waitFor() { return { ok: false }; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createPorts(noBtn, { pace: 0, log: (...a) => logs.push(a.join(' ')) });
  const r = await ports.play({ unit: 1, type: 'doc', cid: 'd1' });
  ok('无下载按钮 → 不报 ok', r !== 'ok', r);
  ok('降级要留下日志/事件', logs.some(l => /降级|无.*下载/.test(l)), logs.join(' | '));
}
{
  // 有下载按钮 + 文件真的落盘 → ok
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-doc-'));
  const logs = [];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) {
      if (expr.includes('[data-cid=')) return 1;
      if (expr.includes('文档下载')) {
        fs.writeFileSync(path.join(dir, 'Unit 1.pdf'), '%PDF-1.4 test');
        return 'OK';
      }
      return 1;
    },
    async waitFor() { return { ok: false }; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createPorts(cdp, { pace: 0, downloadDir: dir, downloadPollMs: 10, log: (...a) => logs.push(a.join(' ')) });
  const r = await ports.play({ unit: 1, type: 'doc', cid: 'd1' });
  eq('按钮 + 落盘 → ok', r, 'ok');
  ok('日志记下落盘文件', logs.some(l => /落盘/.test(l)), logs.join(' | '));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n[3] 单元测验 read()：绝不点「开始测验」');
{
  const exprs = [];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) { exprs.push(expr); return 1; },
    async waitFor() { return { ok: false }; },
    async blockInfo() { return []; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createUnitQuizPorts(cdp, { pace: 0, log: () => {} });
  const r = await ports.read({ unit: 1 });
  eq('未开卷 → read 返回 needsHumanStart', r, 'needsHumanStart');
  ok('没有任何一次 evaluate 去点「开始测验」', !exprs.some(e => e.includes('开始测验')), exprs.find(e => e.includes('开始测验')));

  let m = transition(start('quiz'), 'found');
  eq('needsHumanStart → awaiting-human（FSM 认这个事件）', transition(m, 'needsHumanStart').step, 'awaiting-human');
}
{
  // 人已经点过开始（题块已渲染）：read 直接读，不再点开始
  const exprs = [];
  const blocks = [{ i: 0, hasBlank: true, radios: 0, checks: 0, icons: [], stems: 'q1' }];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) { exprs.push(expr); return 1; },
    async waitFor() { return { ok: false }; },
    async blockInfo() { return blocks; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createUnitQuizPorts(cdp, { pace: 0, log: () => {} });
  const r = await ports.read({ unit: 1 });
  eq('已开卷 → 返回 ok + 题块', (r && r.event) + '/' + (r && r.question && r.question.blocks.length), 'ok/1');
  ok('已开卷也不点「开始测验」', !exprs.some(e => e.includes('开始测验')));
}

console.log('\n[4] 单元测验 cid：取 testlist 的真实 quiz id，locate 只进页面');
{
  const tasks = toUnitQuizTasks([
    { unit: 1, qid: '1258947393', title: 'Unit 1 Meet' },
    { unit: 2, qid: '1258947396', title: 'Unit 2 Brands' },
    { unit: 3, qid: null, title: 'Unit 3 Festivals' },
    { unit: 1, qid: '1258947393', title: 'Unit 1 重复行' }
  ], [1, 2, 3]);
  eq('cid = testlist 的真实 quiz id', tasks.map(t => t.cid), ['1258947393', '1258947396', null]);
  ok('unit-quiz 仍交给人提交', tasks.every(t => t.submit === 'human'));
  eq('同单元去重', tasks.length, 3);
}
{
  const nav = [], exprs = [];
  const cdp = {
    base: 'https://example.test',
    async send(method, params) { if (method === 'Page.navigate') nav.push(params.url); return {}; },
    async ev(expr) { exprs.push(expr); return 1; },
    async waitFor() { return { ok: true }; },
    async clickText() { return 'OK'; },
    async rows() { return []; },
    async blockInfo() { return []; }
  };
  const ports = createUnitQuizPorts(cdp, { pace: 0, log: () => {} });
  const r = await ports.locate({ unit: 1, cid: '1258947393' });
  eq('locate 返回 found', r, 'found');
  ok('有 cid 就直达 quiz?id=<cid>', nav.length === 1 && /#\/learn\/quiz\?id=1258947393$/.test(nav[0]), nav);
  ok('locate 不点「开始测验」', !exprs.some(e => e.includes('开始测验')));
}

console.log('\n[5] tools/sync.mjs：Buffer 上无 endsWith（TS2339 回归）');
{
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'sync.mjs'), 'utf8');
  ok("readdir 结果先 String(f) 再 endsWith('.md')", /String\(f\)\.endsWith\('\.md'\)/.test(src));
}

console.log('\n[6] 提交确认层：点完提交要处理「确定要提交吗」');
{
  // 无确认层：点完提交直接 ok
  const exprs = [], logs = [];
  const cdp = {
    async ev(expr) {
      exprs.push(expr);
      if (expr.includes('NO_SUBMIT')) return 'OK';
      if (expr.includes('NO_CONFIRM')) return 'NO_MODAL';
      return 1;
    }
  };
  const ports = createPorts(cdp, { pace: 0, submitConfirmTries: 2, submitConfirmPollMs: 1, log: (...a) => logs.push(a.join(' ')) });
  eq('无确认层 → ok', await ports.submit({ unit: 1, type: 'quiz', cid: 'q1', submit: 'machine' }), 'ok');
  ok('点完提交后确实检查了确认层', exprs.some(e => e.includes('NO_CONFIRM')));
  ok('日志说明无确认层', logs.some(l => /无确认层/.test(l)), logs.join(' | '));
}
{
  // 有确认层：必须点「确定/确认」，且不许点「取消」
  const exprs = [];
  const cdp = {
    async ev(expr) {
      exprs.push(expr);
      if (expr.includes('NO_SUBMIT')) return 'OK';
      if (expr.includes('NO_CONFIRM')) return 'CONFIRMED';
      return 1;
    }
  };
  const ports = createPorts(cdp, { pace: 0, submitConfirmTries: 2, submitConfirmPollMs: 1, log: () => {} });
  eq('确认层出现并点确定 → ok', await ports.submit({ unit: 1, type: 'quiz', cid: 'q1', submit: 'machine' }), 'ok');
  const confirmExpr = exprs.find(e => e.includes('NO_CONFIRM')) || '';
  ok('确认按钮按文本「确定/确认」找', /确定|确认/.test(confirmExpr));
  ok('确认按钮真的被点（.click()）', /\.click\(\)/.test(confirmExpr));
  ok('覆盖平台 .ux-modal-btn 叶子按钮', /ux-modal-btn/.test(confirmExpr));
  ok('绝不点「取消」', !/取消/.test(confirmExpr));
}
{
  // 确认层出现但找不到「确定」：不许假报 ok
  const logs = [];
  const cdp = {
    async ev(expr) {
      if (expr.includes('NO_SUBMIT')) return 'OK';
      if (expr.includes('NO_CONFIRM')) return 'NO_CONFIRM';
      return 1;
    }
  };
  const ports = createPorts(cdp, { pace: 0, submitConfirmTries: 2, submitConfirmPollMs: 1, log: (...a) => logs.push(a.join(' ')) });
  eq('确认层无确定按钮 → declined', await ports.submit({ unit: 1, type: 'quiz', cid: 'q1', submit: 'machine' }), 'declined');
  ok('日志点名确认层（不静默）', logs.some(l => /确认层/.test(l)), logs.join(' | '));
}
{
  // 红线：单元测验 submit='human' 一次 evaluate 都不许发
  const exprs = [];
  const cdp = { async ev(expr) { exprs.push(expr); return 1; } };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('单元测验 → declined', await ports.submit({ unit: 1, type: 'quiz', cid: 'q1', submit: 'human' }), 'declined');
  ok('单元测验不点提交（0 次 evaluate）', exprs.length === 0, exprs.length);
}

console.log('\n[7] 作答节奏：默认 pace 不得低于 1 秒（K8）');
{
  ok('MIN_PACE_MS ≥ 1000ms', MIN_PACE_MS >= 1000, MIN_PACE_MS);
  ok('core 默认 pace ≥ 1000ms', DEFAULT_POLICY.pace >= 1000, DEFAULT_POLICY.pace);

  const courseFile = path.join(__dirname, '..', '..', 'courses', 'oral-english.json');
  const course = JSON.parse(fs.readFileSync(courseFile, 'utf8').replace(/^\uFEFF/, ''));
  ok('课程配置 pace ≥ 1000ms', course.policy.pace >= 1000, course.policy.pace);

  const portsSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'packages', 'site-icourse163', 'ports.mjs'), 'utf8');
  ok('ports 默认 pace 跟 MIN_PACE_MS', /pace = MIN_PACE_MS/.test(portsSrc));

  const uqSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'packages', 'site-icourse163', 'unitquiz.mjs'), 'utf8');
  ok('unitquiz 默认 pace 跟 MIN_PACE_MS', /pace = MIN_PACE_MS/.test(uqSrc));

  const legacySrc = fs.readFileSync(path.join(__dirname, '..', '..', 'run_lesson_quizzes.mjs'), 'utf8');
  const legacy = legacySrc.match(/arg\('pace',\s*(\d+)\)/);
  ok('legacy 驱动默认 pace ≥ 1000ms', !!legacy && Number(legacy[1]) >= 1000, legacy && legacy[1]);
}

console.log('\n[8] 确认层真 DOM（happy-dom）：span.ux-modal-btn');
{
  // 真 DOM：平台确认键是 <span class="ux-btn ... ux-modal-btn">确定</span>，不是 button/a
  const win = new Window({ url: 'https://example.test' });
  win.HTMLElement.prototype.getClientRects = function () { return [{ width: 1, height: 1 }]; };
  win.document.body.innerHTML = `
    <div class="ux-modal">
      <div class="ux-modal_content_ft">
        <span class="ux-btn ux-modal-btn" id="cancel">取消</span>
        <span class="ux-btn ux-modal-btn" id="ok">确定</span>
      </div>
    </div>`;
  const hits = [];
  win.document.getElementById('ok').addEventListener('click', () => hits.push('ok'));
  win.document.getElementById('cancel').addEventListener('click', () => hits.push('cancel'));
  const cdp = {
    async ev(expr) {
      if (expr.includes('NO_SUBMIT')) return 'OK';
      return win.eval(expr);
    }
  };
  const ports = createPorts(cdp, { pace: 0, submitConfirmTries: 2, submitConfirmPollMs: 1, log: () => {} });
  eq('happy-dom：确认层点确定 → ok', await ports.submit({ unit: 1, type: 'quiz', cid: 'q1', submit: 'machine' }), 'ok');
  eq('happy-dom：只点确定，不点取消', hits, ['ok']);
}

console.log('\n[9] locate 按任务类型分叉：测验等题块 / 视频等 duration / 文档等下载锚点');
{
  // quiz：现状不动，仍等 .u-questionItem（20s）
  const waits = [];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev() { return 1; },
    async waitFor(expr, ms) { waits.push({ expr, ms }); return { ok: true }; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('quiz locate → found', await ports.locate({ unit: 1, type: 'quiz', cid: 'q1' }), 'found');
  const q = waits.find(w => w.expr.includes('u-questionItem'));
  ok('quiz 仍等 .u-questionItem（20s）', !!q && q.ms === 20000, q && q.ms);
}
{
  // video：等「有 video 且 duration 有限且 > 0」，不许再等题块
  const waits = [];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev() { return 1; },
    async waitFor(expr, ms) { waits.push({ expr, ms }); return { ok: true }; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('video locate → found', await ports.locate({ unit: 1, type: 'video', cid: 'v1' }), 'found');
  const v = waits.find(w => w.expr.includes('querySelector("video")') && w.expr.includes('duration'));
  ok('video 等「video + duration>0」', !!v && v.expr.includes('Number.isFinite') && v.expr.includes('> 0'), v && v.expr.slice(0, 80));
  ok('video locate 不再等题块', !waits.some(w => w.expr.includes('u-questionItem')));
  ok('video locate 超时仍是 20s', v && v.ms === 20000, v && v.ms);
}
{
  // doc：等「文档下载」锚点，或出现视频（有些"文档"其实是视频页）
  const waits = [];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev() { return 1; },
    async waitFor(expr, ms) { waits.push({ expr, ms }); return { ok: true }; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('doc locate → found', await ports.locate({ unit: 1, type: 'doc', cid: 'd1' }), 'found');
  const d = waits.find(w => w.expr.includes('文档下载'));
  ok('doc 等「文档下载」锚点（文本匹配）', !!d);
  ok('doc 也接受视频页', !!d && d.expr.includes('querySelector("video")'));
  ok('doc locate 不再等题块', !waits.some(w => w.expr.includes('u-questionItem')));
  ok('doc locate 超时仍是 20s', d && d.ms === 20000, d && d.ms);
}
{
  // 超时诊断 JSON 必须带 kind：别再让人读日志猜是哪个类型卡住
  const logs = [];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) {
      if (expr.includes('[data-cid=')) return 1;
      if (expr.includes('kind')) return JSON.stringify({ kind: 'video', url: 'https://example.test/#/learn/x', video: null });
      return 1;
    },
    async waitFor() { return { ok: false }; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')) });
  eq('视频 locate 超时 → missing', await ports.locate({ unit: 1, type: 'video', cid: 'v1' }), 'missing');
  const line = logs.find(l => /locate 失败/.test(l)) || '';
  ok('诊断 JSON 带 kind=video', /"kind"\s*:\s*"video"/.test(line), line);
  ok('日志行也点名 kind', /kind=video/.test(line), line);
}

console.log('\n[10] 视频完成判定改 AND：ended && ct>=d-1（OR 会把「播了几秒」判成完成）');
function videoWindow({ duration = 100, currentTime = 50, ended = true, ignoreSeek = false } = {}) {
  const win = new Window({ url: 'https://example.test' });
  const v = win.document.createElement('video');
  const state = { duration, position: currentTime, ended, paused: false, plays: 0, pauses: 0 };
  Object.defineProperty(v, 'duration', { get: () => state.duration, configurable: true });
  Object.defineProperty(v, 'currentTime', {
    get: () => state.position,
    // ignoreSeek：模拟跳转没生效（缓冲/平台拒绝），播放位置只在原地 —— B5 的「播了几秒」
    set: x => { if (!ignoreSeek) state.position = Number(x); },
    configurable: true
  });
  Object.defineProperty(v, 'ended', { get: () => state.ended, configurable: true });
  Object.defineProperty(v, 'paused', { get: () => state.paused, configurable: true });
  v.play = () => { state.plays++; state.paused = false; return Promise.resolve(); };
  v.pause = () => { state.pauses++; state.paused = true; };
  win.document.body.appendChild(v);
  return { win, state };
}
function mediaCdp(win, { duration = 100, rows = [], skipCatalog = false } = {}) {
  const calls = [];
  const cdp = {
    base: 'https://example.test',
    async send(method, params) { calls.push({ send: method, params }); return {}; },
    async ev(expr) {
      calls.push({ ev: expr });
      // skipCatalog：模拟 B3-5 的真实处境 —— locate 之后页面已离开目录，目录里查不到 cid
      if (expr.includes('[data-cid=')) return skipCatalog ? 0 : 1;
      if (expr.includes('return v ? Number(v.duration) : 0')) return duration;
      try { return win.eval(expr); } catch (_) { return 1; }
    },
    async waitFor(expr, ms) {
      calls.push({ waitFor: expr, ms });
      if (expr.includes('!!document.querySelector("video")')) return { ok: true, ms: 0 };
      if (expr.includes('Number.isFinite(v.duration)')) return { ok: true, ms: 0 };
      try { return { ok: !!win.eval(expr), ms: 1 }; } catch (_) { return { ok: false, ms: 1 }; }
    },
    async clickText(re) { calls.push({ clickText: re }); return 'OK'; },
    async rows() { return rows; }
  };
  return { cdp, calls };
}
{
  // ended=true 但只播到 50/100：AND 下不许判完成（OR 会直接 ok）
  const { win } = videoWindow({ duration: 100, currentTime: 50, ended: true, ignoreSeek: true });
  const { cdp } = mediaCdp(win);
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('ended=true 但 ct=50/100 → stalled', await ports.play({ unit: 1, type: 'video', cid: 'v1' }), 'stalled');
}
{
  // ended=true 且 ct>=d-1：真播完 → ok
  const { win } = videoWindow({ duration: 100, currentTime: 99.5, ended: true });
  const { cdp } = mediaCdp(win);
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('ended=true 且 ct=99.5/100 → ok', await ports.play({ unit: 1, type: 'video', cid: 'v1' }), 'ok');
}
{
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'packages', 'site-icourse163', 'ports.mjs'), 'utf8');
  ok('完成判定是 AND（源码不再有 ended ||）', !/v\.ended\s*\|\|/.test(src));
  ok('卡住再推一把：paused && !ended 时再 play()', /v\.paused\s*&&\s*!v\.ended/.test(src) && /v\.play\(\)/.test(src));
}

console.log('\n[11] 媒体 verify 改主证据：视频同页复读播放器 / 文档看落盘文件；learned 只进 value.weak');
{
  // 视频播完 → ok；learned=false 也照样 ok（证明判定不看 learned）
  const { win } = videoWindow({ duration: 100, currentTime: 100, ended: true });
  const { cdp, calls } = mediaCdp(win, { rows: [{ cid: 'v1', learned: false }] });
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  const r = await ports.verify({ unit: 1, type: 'video', cid: 'v1' });
  eq('视频 verify：ended 且 ct>=d-1 → ok', r && r.event, 'ok');
  ok('主证据是播放器（同页复读 currentTime）', !!r && r.value && r.value.evidence === 'player' && calls.some(c => c.ev && c.ev.includes('currentTime')), JSON.stringify(r && r.value));
  const iRead = calls.findIndex(c => c.ev && c.ev.includes('currentTime'));
  const iCourse = calls.findIndex(c => c.clickText && c.clickText === '^课件$');
  ok('先读播放器，再（可选）回目录取弱信号', iRead >= 0 && (iCourse < 0 || iRead < iCourse), iRead + '/' + iCourse);
  ok('learned 只在 value.weak（false 不影响 ok）', r && r.value && r.value.weak && r.value.weak.learned === false, JSON.stringify(r && r.value));
}
{
  // 视频没播完，但 learned 已被平台点亮 → 必须 mismatch
  const { win } = videoWindow({ duration: 100, currentTime: 10, ended: false });
  const { cdp } = mediaCdp(win, { rows: [{ cid: 'v1', learned: true }] });
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  const r = await ports.verify({ unit: 1, type: 'video', cid: 'v1' });
  eq('learned=true 但播放器没播完 → mismatch', r && r.event, 'mismatch');
  ok('value.weak 仍如实记下 learned', !!r && r.value && r.value.weak && r.value.weak.learned === true);
}
{
  // 文档：play 真的落了盘 → verify 看文件存在且 size>0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-verify-doc-'));
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) {
      if (expr.includes('[data-cid=')) return 1;
      if (expr.includes('文档下载')) { fs.writeFileSync(path.join(dir, 'Unit 1.pdf'), '%PDF-1.4 test'); return 'OK'; }
      return 1;
    },
    async waitFor() { return { ok: false }; },
    async clickText() { return 'OK'; },
    async rows() { return [{ cid: 'd1', learned: false }]; }
  };
  const ports = createPorts(cdp, { pace: 0, downloadDir: dir, downloadPollMs: 10, log: () => {} });
  eq('文档 play → ok（落盘）', await ports.play({ unit: 1, type: 'doc', cid: 'd1' }), 'ok');
  const r = await ports.verify({ unit: 1, type: 'doc', cid: 'd1' });
  eq('文档 verify：新文件 size>0 → ok（learned=false 也算 ok）', r && r.event, 'ok');
  ok('证据是落盘文件（size>0）', !!r && r.value && r.value.evidence === 'download' && r.value.size > 0, JSON.stringify(r && r.value));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n[12] 文档降级一律 stalled：learned 亮也不能兜成 ok');
{
  const logs = [];
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) {
      if (expr.includes('[data-cid=')) return 1;
      if (expr.includes('文档下载')) return 'NO_BUTTON';
      return 1;
    },
    async waitFor() { return { ok: false }; },
    async clickText() { return 'OK'; },
    async rows() { return [{ cid: 'd1', learned: true }]; }   // 平台已点亮
  };
  const ports = createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')) });
  eq('learned=true + 无按钮 → stalled（不是 ok）', await ports.play({ unit: 1, type: 'doc', cid: 'd1' }), 'stalled');
  ok('降级日志写明 learned 只是弱信号', logs.some(l => /弱信号/.test(l)), logs.join(' | '));
  eq('verify 仍 mismatch（learned 救不回）', (await ports.verify({ unit: 1, type: 'doc', cid: 'd1' })).event, 'mismatch');
}
{
  // 0 字节：看着"落盘了"，但没有内容 → stalled
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-doc-zero-'));
  const cdp = {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) {
      if (expr.includes('[data-cid=')) return 1;
      if (expr.includes('文档下载')) { fs.writeFileSync(path.join(dir, 'Unit 1.pdf'), ''); return 'OK'; }
      return 1;
    },
    async waitFor() { return { ok: false }; },
    async clickText() { return 'OK'; },
    async rows() { return [{ cid: 'd1', learned: true }]; }
  };
  const ports = createPorts(cdp, { pace: 0, downloadDir: dir, downloadTimeoutMs: 60, downloadPollMs: 10, log: () => {} });
  eq('0 字节 → stalled（learned 亮也不行）', await ports.play({ unit: 1, type: 'doc', cid: 'd1' }), 'stalled');
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n[13] 失败退出前 pause()：failed 之后视频不许还在后台播到 ended');
{
  const { win, state } = videoWindow({ duration: 100, currentTime: 90, ended: false, ignoreSeek: true });
  const { cdp, calls } = mediaCdp(win);
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('超时未播完 → stalled', await ports.play({ unit: 1, type: 'video', cid: 'v1' }), 'stalled');
  ok('失败退出前调了 pause()', state.pauses >= 1 && calls.some(c => c.ev && /\.pause\(\)/.test(c.ev)), 'pauses=' + state.pauses);
  const iWait = calls.findIndex(c => c.waitFor && c.waitFor.includes('v.ended'));
  const iPause = calls.findIndex(c => c.ev && /\.pause\(\)/.test(c.ev));
  ok('pause 发生在等待判失败之后', iWait >= 0 && iPause > iWait, iWait + '/' + iPause);
}

console.log('\n[14] B3-5：play 不再回目录查 cid（locate 已点开），兜底复用 LOCATE_READY + expandUnits');
{
  // 目录里"查不到 cid"（locate 之后已离开目录页）也不影响 play：直接等目标就绪
  const { win } = videoWindow({ duration: 100, currentTime: 99.5, ended: true });
  const { cdp, calls } = mediaCdp(win, { skipCatalog: true });
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('目录里没有 cid 也能 play → ok（旧码在这里 missing）', await ports.play({ unit: 1, type: 'video', cid: 'v1' }), 'ok');
  ok('play 没有查目录 cid', !calls.some(c => c.ev && c.ev.includes('[data-cid=')));
}
{
  // 第一次没就绪（行在被折叠的单元里）→ 兜底 expandUnits 再等一次，仍走同一套 LOCATE_READY
  const { win } = videoWindow({ duration: 100, currentTime: 99.5, ended: true });
  const { cdp, calls } = mediaCdp(win);
  const baseWait = cdp.waitFor;
  let readyTries = 0;
  cdp.waitFor = async (expr, ms) => {
    if (expr.includes('Number.isFinite(d) && d > 0')) {   // 就是 LOCATE_READY.video
      calls.push({ waitFor: expr, ms });
      readyTries++;
      return { ok: readyTries > 1, ms: 1 };
    }
    return baseWait(expr, ms);
  };
  const ports = createPorts(cdp, { pace: 0, log: () => {} });
  eq('第一次没就绪 → 展开后重试 → ok', await ports.play({ unit: 1, type: 'video', cid: 'v1' }), 'ok');
  ok('兜底复用了 expandUnits（查 j-titleName）', calls.some(c => c.ev && c.ev.includes('j-titleName')));
  ok('门只有一套：重试用的还是 LOCATE_READY.video', readyTries === 2);
}
{
  // 源码级：play 体内不许出现第三套目录查找
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'packages', 'site-icourse163', 'ports.mjs'), 'utf8');
  const playBody = src.slice(src.indexOf('async play(task)'), src.indexOf('/** ⑤ 提交'));
  ok('play 里没有第二套目录查找（无 [data-cid=）', !playBody.includes('[data-cid='), playBody.slice(0, 100));
  ok('play 复用 LOCATE_READY', playBody.includes('LOCATE_READY'));
  ok('play 兜底复用 expandUnits()', playBody.includes('expandUnits(cdp)'));
  ok('play 里不自带 clickText 回目录', !playBody.includes("clickText('^课件$'"));
}

console.log('\n[15] 文档：浏览器点了不落盘 → 直链自取（B3-5 实测 Edge target=_blank 直链点了不出文件）');
const PDF_URL = 'https://cdn.example.test/37D1?download=Unit1%20Script.pdf';
function docCdp({ href = PDF_URL, click = 'OK', rows = [{ cid: 'd1', learned: true }] } = {}) {
  return {
    base: 'https://example.test',
    async send() { return {}; },
    async ev(expr) {
      if (expr.includes("return a ? a.href : ''")) return href;
      if (expr.includes('文档下载')) return click;
      return 1;
    },
    async waitFor(expr) {
      if (expr.includes('文档下载')) return { ok: true };   // doc 的就绪门
      return { ok: false };                                 // 没有 video → 走文档分支
    },
    async clickText() { return 'OK'; },
    async rows() { return rows; }
  };
}
{
  // 浏览器无文件落盘 → 按直链自取，真的写进 docs_dl
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-doc-href-'));
  const fetched = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    fetched.push(String(url));
    return new Response(Buffer.from('%PDF-1.4 test'), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  };
  try {
    const logs = [];
    const ports = createPorts(docCdp(), { pace: 0, downloadDir: dir, downloadTimeoutMs: 60, downloadPollMs: 10, log: (...a) => logs.push(a.join(' ')) });
    eq('浏览器不落盘 → 直链自取 → ok', await ports.play({ unit: 1, type: 'doc', cid: 'd1' }), 'ok');
    ok('真的请求了直链', fetched.some(u => /download=Unit1/.test(u)), JSON.stringify(fetched));
    const files = fs.readdirSync(dir);
    const size = files.length ? fs.statSync(path.join(dir, files[0])).size : 0;
    ok('docs_dl 里有新文件且 size>0', files.length === 1 && size === 13, JSON.stringify(files) + '/' + size);
    ok('文件名取自 ?download= 且不含非法字符', files[0] === 'Unit1 Script.pdf', files[0]);
    ok('日志说明走了直链自取', logs.some(l => /直链自取/.test(l)), logs.join(' | '));
    eq('play 后 verify → ok', (await ports.verify({ unit: 1, type: 'doc', cid: 'd1' })).event, 'ok');
    const v = await ports.verify({ unit: 1, type: 'doc', cid: 'd1' });
    ok('证据 = download + via=href', v.value.evidence === 'download' && v.value.via === 'href', JSON.stringify(v.value));
  } finally {
    globalThis.fetch = origFetch;
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
{
  // 直链 404 → 一律 stalled（不许假绿）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-doc-404-'));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('not found', { status: 404 });
  try {
    const ports = createPorts(docCdp(), { pace: 0, downloadDir: dir, downloadTimeoutMs: 60, downloadPollMs: 10, log: () => {} });
    eq('直链 404 → stalled', await ports.play({ unit: 1, type: 'doc', cid: 'd1' }), 'stalled');
    ok('404 时没有假文件落盘', fs.readdirSync(dir).length === 0, fs.readdirSync(dir).join(','));
  } finally {
    globalThis.fetch = origFetch;
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
{
  // 直链返回 HTML（登录页/错误页）→ 不是文件，一律 stalled
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-doc-html-'));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  try {
    const ports = createPorts(docCdp(), { pace: 0, downloadDir: dir, downloadTimeoutMs: 60, downloadPollMs: 10, log: () => {} });
    eq('直链给 HTML → stalled', await ports.play({ unit: 1, type: 'doc', cid: 'd1' }), 'stalled');
    ok('HTML 不落盘', fs.readdirSync(dir).length === 0, fs.readdirSync(dir).join(','));
  } finally {
    globalThis.fetch = origFetch;
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n[16] pace 硬下限：低于红线的调用方被抬到 MIN_PACE_MS，并留日志（K8）');
{
  const logs = [];
  const cdp = { async ev() { return 1; }, async waitFor() { return { ok: true }; }, async clickText() { return 'OK'; }, async rows() { return []; } };
  createPorts(cdp, { pace: 300, log: (...a) => logs.push(a.join(' ')) });
  ok('pace=300 被点名抬到红线', logs.some(l => /pace=300/.test(l) && /红线/.test(l)), logs.join(' | '));
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'packages', 'site-icourse163', 'ports.mjs'), 'utf8');
  ok('实现里有下限（Math.max 到 MIN_PACE_MS）', /Math\.max\([^;\n]*MIN_PACE_MS/.test(src));
}
{
  // 0 = 测试/免等待，不是违规：不告警、不睡眠
  const logs = [];
  const cdp = { async ev() { return 1; }, async waitFor() { return { ok: true }; }, async clickText() { return 'OK'; }, async rows() { return []; } };
  createPorts(cdp, { pace: 0, log: (...a) => logs.push(a.join(' ')) });
  ok('pace=0 不告警（免等待是显式选择）', !logs.some(l => /红线/.test(l)), logs.join(' | '));
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器）');
}
