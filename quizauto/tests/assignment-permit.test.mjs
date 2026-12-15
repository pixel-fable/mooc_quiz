/**
 * tests/assignment-permit.test.mjs —— 作业提交 T2 Permit 门 + 一次性消费（离线：假 CDP + happy-dom + 临时 permit 文件）
 *
 * 守住：
 *   1. 默认不要求 Permit：不传 requirePermit / permitStore 时行为与旧实现完全一致；
 *   2. 导出 ASSIGNMENT_PERMIT_ACTION / assignmentPermitTaskKey，且 action/taskKey 可注入；
 *   3. requirePermit 非 boolean / permitAction / permitTaskKey 非法 → 创建端口即报错（fail-closed）；
 *   4. requirePermit=true：缺 store / 无 permit / 过期 / 已用 / 已撤销 / action 或 taskKey 不符 /
 *      消费失败 / store 抛错或形状不对 → 拒绝提交且 0 次点击；
 *   5. 有效 Permit 只放行一次并一次性消费；同一作业第二次 submit 被既有 submitAttempted 拒绝；
 *      新端口再提交因 Permit 已用被拒绝；点击异常后不重试（Permit 不退回）；
 *   6. Permit 门在既有文本/附件/确认层预检之后、点击之前：预检失败不消费、不点击；
 *      文本路径 / 附件路径 / 确认层路径不被破坏；
 *   7. CLI 参数 fail-closed：--require-permit=<取值>、裸 --permit-file、空路径、只给
 *      --permit-file 不给 --require-permit → 非 0 退出且不连浏览器（输出不含「即将执行」）；
 *   8. 只使用假 CDP / happy-dom / 临时文件，不跑真机。
 *
 * 跑（cwd=quizauto）：node tests/assignment-permit.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Window } from 'happy-dom';
import {
  createAssignmentSubmitPorts,
  ASSIGNMENT_PERMIT_ACTION,
  assignmentPermitTaskKey
} from '../../packages/site-icourse163/assignment-submit.mjs';
import { createPermitStore } from '../../packages/control/permits.mjs';
import { ACTIONS } from '../../packages/safety/rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const HW = '1258948617';
const PAGE_URL = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';
const ACTION = ASSIGNMENT_PERMIT_ACTION;
const KEY = `u0:assignment:${HW}`;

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
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const temps = [];
function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}
function cleanupAll() {
  for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}

const OPTS = {
  log: () => {},
  locateTimeoutMs: 200,
  uploadTimeoutMs: 30,
  verifyTimeoutMs: 30,
  pollMs: 2,
  confirmTries: 2,
  confirmPollMs: 0
};
const TASK = {
  unit: 0, type: 'assignment', kind: 'assignment', cid: HW, hwId: HW,
  live: true, text: 'Hello, this is my assignment answer.'
};

function assignmentHtml({ submitted = false, dialog = false } = {}) {
  return `
    <h2 class="j-hwname">My Favorite Festival</h2>
    <div class="u-questionItem">
      <div class="f-richEditorText j-richTxt ql-editor">题面不会被当成正文框</div>
      <pre class="ql-container ql-snow">
        <div class="ql-editor" contenteditable="true"><p><br></p></div>
        <div class="ql-clipboard" contenteditable="true"></div>
      </pre>
      <a class="j-upload showIpt u-btn u-btn-default">+ 上传附件
        <input type="file" class="j-upload realIpt" name="file">
      </a>
      <div class="j-attachment attachment"><div class="j-attchInfo attchinfo"></div></div>
    </div>
    <div class="bottombtnwrap j-btnwrap"><a class="u-btn f-fr u-btn-default j-submit">提交答案</a></div>
    <p class="cxinfo cxinfo3 f-cb j-aftersubmit" style="${submitted ? 'display:block;' : 'display:none;'}">
      <span class="f-fl f-f0 f-fc3">作业已完成并提交</span>
    </p>
    ${dialog ? `<div class="u-dialog" style="display:none;"><span class="ux-btn ux-modal-btn">确定</span><span class="ux-btn ux-cancel-btn">取消</span></div>` : ''}
  `;
}

function patchVisibility(win) {
  const proto = (win.Element || win.HTMLElement).prototype;
  proto.getClientRects = function () {
    let el = this;
    while (el && el.nodeType === 1) {
      const style = (el.getAttribute && el.getAttribute('style')) || '';
      if (/display\s*:\s*none/i.test(style) || /visibility\s*:\s*hidden/i.test(style) || el.hidden) return [];
      el = el.parentElement;
    }
    return [{ x: 0, y: 0, width: 10, height: 10 }];
  };
}

function makePage({ hwId = HW, submitted = false, dialog = false, hash } = {}) {
  const win = new Window({ url: `${PAGE_URL}${hash || `#/learn/hw?id=${hwId}`}` });
  patchVisibility(win);
  win.document.body.innerHTML = assignmentHtml({ submitted, dialog });
  return win;
}

function makeCdp(win, options = {}) {
  const calls = [];
  const sends = [];
  const cdp = {
    calls,
    sends,
    async ev(expr) {
      calls.push(expr);
      let out;
      try { out = win.eval(expr); }
      catch (e) { return 'EXC:' + String((e && e.message) || e); }
      if (out && typeof out.then === 'function') out = await out;
      return out;
    },
    async waitFor(expr, timeoutMs = 100, pollMs = 5) {
      const t0 = Date.now();
      while (true) {
        let truthy = false;
        try { truthy = !!(await cdp.ev(expr)); } catch (_) {}
        if (truthy) return { ok: true, ms: Date.now() - t0 };
        if (Date.now() - t0 >= timeoutMs) return { ok: false, ms: Date.now() - t0 };
        await sleep(pollMs);
      }
    },
    async send(method, params = {}) {
      sends.push({ method, params });
      if (method === 'Input.insertText') {
        const editor = win.document.querySelector('pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]');
        if (options.onInsertText) options.onInsertText(editor, params.text, win);
        else if (editor) editor.textContent = params.text;
        return { result: {} };
      }
      if (method === 'DOM.getDocument') return { result: { root: { nodeId: 1 } } };
      if (method === 'DOM.querySelector') {
        const found = win.document.querySelector(params.selector);
        return { result: { nodeId: found ? 2 : 0 } };
      }
      if (method === 'DOM.setFileInputFiles') {
        if (options.onSetFiles) options.onSetFiles(win, params);
        else {
          const area = win.document.querySelector('div.j-attachment.attachment > div.j-attchInfo.attchinfo');
          if (area) area.textContent = (params.files || []).map(f => path.basename(f)).join(', ');
        }
        return { result: {} };
      }
      return { result: {} };
    }
  };
  return cdp;
}

/** 给提交按钮挂行为：none | success | confirm（确认层）。 */
function wireSubmit(win, mode = 'success') {
  const btn = win.document.querySelector('div.bottombtnwrap.j-btnwrap a.j-submit');
  const after = win.document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit');
  const dialog = win.document.querySelector('.u-dialog');
  let clicks = 0;
  let confirms = 0;
  let cancels = 0;
  if (btn) {
    btn.addEventListener('click', () => {
      clicks++;
      if (mode === 'success') after.style.display = 'block';
      else if (mode === 'confirm' && dialog) dialog.style.display = 'block';
    });
  }
  if (dialog) {
    const confirmBtn = dialog.querySelector('.ux-modal-btn');
    const cancelBtn = dialog.querySelector('.ux-cancel-btn');
    if (confirmBtn) confirmBtn.addEventListener('click', () => { confirms++; after.style.display = 'block'; dialog.style.display = 'none'; });
    if (cancelBtn) cancelBtn.addEventListener('click', () => { cancels++; dialog.style.display = 'none'; });
  }
  return { clicks: () => clicks, confirms: () => confirms, cancels: () => cancels };
}

function portsFor(win, cdpOpts, extra = {}) {
  const cdp = makeCdp(win, cdpOpts);
  return { cdp, ports: createAssignmentSubmitPorts(cdp, { ...OPTS, ...extra }) };
}
const clickExprs = cdp => cdp.calls.filter(e => /\.click\s*\(/.test(e));
const submitClickExprs = cdp => cdp.calls.filter(e => /\.j-submit/.test(e) && /\.click\s*\(/.test(e));

function writePermitFile(file, permits) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), permits }, null, 2) + '\n', 'utf8');
}
function readPermits(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).permits;
}
function freshStore() {
  const dir = tempDir('assignment-permit-store-');
  const file = path.join(dir, 'permits.json');
  return { file, store: createPermitStore({ file }) };
}
function grantValid(store) {
  const g = store.grant({ action: ACTION, taskKey: KEY, ttlMs: 60000 });
  ok('grant 有效 Permit', g.ok === true, JSON.stringify(g));
  return g;
}
/** 组装「有 Permit 门」的端口；默认成功点击。 */
function gatedPorts(store, { pageOpts = {}, wireMode = 'success', extra = {}, log } = {}) {
  const win = makePage(pageOpts);
  const wire = wireSubmit(win, wireMode);
  const cdp = makeCdp(win);
  const ports = createAssignmentSubmitPorts(cdp, {
    ...OPTS,
    ...(log ? { log } : {}),
    requirePermit: true,
    permitStore: store,
    ...extra
  });
  return { win, wire, cdp, ports };
}
async function composeThenSubmit(env, task = TASK, extraTask = {}) {
  eq('  前置：compose ok', await env.ports.compose({ ...task, ...extraTask }), 'ok');
  return env.ports.submit({ ...task, ...extraTask });
}

console.log('\n[1] 常量 / helper / 默认不要求 Permit（旧行为不变）');
{
  eq('export ASSIGNMENT_PERMIT_ACTION', ACTION, 'assignment.submit');
  eq('taskKey 用 hwId', assignmentPermitTaskKey(TASK), KEY);
  eq('taskKey 可用 cid', assignmentPermitTaskKey({ cid: HW }), KEY);
  eq('taskKey 保留 unit', assignmentPermitTaskKey({ unit: 3, hwId: HW }), `u3:assignment:${HW}`);
  eq('taskKey 缺 hwId 时确定退回 unknown', assignmentPermitTaskKey({ unit: 2 }), 'u2:assignment:unknown');

  // 默认不传 requirePermit / permitStore：compose+submit 与旧实现一致。
  const win = makePage();
  const wire = wireSubmit(win, 'success');
  const cdp = makeCdp(win);
  const ports = createAssignmentSubmitPorts(cdp, OPTS);
  eq('默认 requirePermit 关闭：compose ok', await ports.compose(TASK), 'ok');
  eq('默认 requirePermit 关闭：submit ok', await ports.submit(TASK), 'ok');
  eq('默认只点击提交 1 次', wire.clicks(), 1);

  // 即使误传 permitStore，只要 requirePermit 未开启就不检查/不消费。
  let touched = 0;
  const spy = {
    check: () => { touched++; return { ok: false, reason: 'spy' }; },
    consume: () => { touched++; return { ok: false, reason: 'spy' }; }
  };
  const def = portsFor(makePage(), {}, { permitStore: spy });
  eq('requirePermit 缺省：compose ok', await def.ports.compose(TASK), 'ok');
  eq('requirePermit 缺省：submit ok（不检查 Permit）', await def.ports.submit(TASK), 'ok');
  eq('requirePermit 缺省：store 未被调用', touched, 0);

  // 非法 requirePermit 值：创建端口即抛错（fail-closed）。
  for (const bad of ['yes', 1, null, {}, []]) {
    let err = null;
    try { createAssignmentSubmitPorts(makeCdp(makePage()), { ...OPTS, requirePermit: bad }); }
    catch (e) { err = e; }
    ok(`requirePermit=${JSON.stringify(bad)} → 抛 TypeError`, !!err && err instanceof TypeError && /boolean/.test(err.message), err && err.message);
  }
  // 可注入字段非法也 fail-closed。
  for (const [label, extra, re] of [
    ['permitAction=""', { permitAction: '' }, /permitAction/],
    ['permitAction=123', { permitAction: 123 }, /permitAction/],
    ['permitTaskKey="not-a-fn"', { permitTaskKey: 'x' }, /permitTaskKey/]
  ]) {
    let err = null;
    try { createAssignmentSubmitPorts(makeCdp(makePage()), { ...OPTS, requirePermit: true, ...extra }); }
    catch (e) { err = e; }
    ok(`${label} → 抛错`, !!err && re.test(err.message), err && err.message);
  }
  // 可注入 action / taskKey 真正生效。
  const inj = freshStore();
  grantValid(inj.store);
  const custom = `u0:assignment:${HW}`;
  const env = gatedPorts(inj.store, { extra: { permitAction: ACTION, permitTaskKey: () => custom } });
  eq('注入 permitAction/permitTaskKey 后有效 Permit 放行', await composeThenSubmit(env), 'ok');
  eq('注入后点击 1 次', env.wire.clicks(), 1);
}

console.log('\n[2] requirePermit=true：缺 store / store 抛错或形状不对 / 缺 permit → 拒绝且 0 点击');
{
  // 缺 store。
  const win = makePage();
  const wire = wireSubmit(win, 'success');
  const cdp = makeCdp(win);
  const logs = [];
  const ports = createAssignmentSubmitPorts(cdp, { ...OPTS, requirePermit: true, log: (...a) => logs.push(a.join(' ')) });
  eq('缺 store：compose 仍可填写（Permit 只管提交）', await ports.compose(TASK), 'ok');
  eq('缺 store：submit declined', await ports.submit(TASK), 'declined');
  eq('缺 store：0 次点击提交', wire.clicks(), 0);
  ok('缺 store：日志写明原因', logs.some(l => /缺少有效 Permit/.test(l) && /permit-store-missing/.test(l)), logs.join(' | '));

  // store.check 抛错 → 拒绝，不点击、不继续 consume。
  let consumeCalls = 0;
  const throwsStore = {
    check: () => { throw new Error('boom'); },
    consume: () => { consumeCalls++; return { ok: true, permit: { id: 'p' } }; }
  };
  const throwEnv = gatedPorts(throwsStore);
  eq('store.check 抛错：declined', await composeThenSubmit(throwEnv), 'declined');
  eq('store.check 抛错：0 次点击', throwEnv.wire.clicks(), 0);
  eq('store.check 抛错：不调用 consume', consumeCalls, 0);

  // check 返回形状不对（null / 缺 permit / 非对象）。
  for (const badReturn of [null, {}, { ok: true }, { ok: true, permit: 'x' }, { ok: false, reason: 'nope' }]) {
    let got = null;
    const st = { check: () => badReturn, consume: () => ({ ok: true, permit: { id: 'p' } }) };
    const env = gatedPorts(st);
    got = await composeThenSubmit(env);
    eq(`check 返回 ${JSON.stringify(badReturn)} → declined`, got, 'declined');
    eq(`check 返回 ${JSON.stringify(badReturn)} → 0 点击`, env.wire.clicks(), 0);
  }

  // 有 check 没 consume → 消费失败，不点击。
  const noConsume = { check: () => ({ ok: true, permit: { id: 'p', action: ACTION, taskKey: KEY } }) };
  const noConsumeEnv = gatedPorts(noConsume);
  eq('store 缺 consume：declined', await composeThenSubmit(noConsumeEnv), 'declined');
  eq('store 缺 consume：0 次点击', noConsumeEnv.wire.clicks(), 0);

  // 真实 store 但没有授权文件 → 拒绝，不创建 permit 文件。
  const dir = tempDir('assignment-permit-empty-');
  const file = path.join(dir, 'permits.json');
  const emptyStore = createPermitStore({ file });
  const emptyEnv = gatedPorts(emptyStore);
  eq('无 permit：declined', await composeThenSubmit(emptyEnv), 'declined');
  eq('无 permit：0 次点击', emptyEnv.wire.clicks(), 0);
  eq('无 permit：不创建 permit 文件', fs.existsSync(file), false);
}

console.log('\n[3] 过期 / 已用 / 已撤销 / action 不符 / taskKey 不符 → 拒绝，不消费、0 点击');
{
  async function denyCase(label, makeStore) {
    const { store, file } = makeStore();
    const before = fs.existsSync(file) ? readPermits(file)[0] : undefined;
    const env = gatedPorts(store);
    eq(`${label}：declined`, await composeThenSubmit(env), 'declined');
    eq(`${label}：0 次点击`, env.wire.clicks(), 0);
    eq(`${label}：0 次 send（DOM.setFileInputFiles / 输入除外）`, env.cdp.sends.filter(s => s.method === 'DOM.setFileInputFiles').length, 0);
    const permits = fs.existsSync(file) ? readPermits(file) : [];
    const p = permits[0];
    ok(`${label}：未被再次消费（usedAt/uses 不变）`,
      JSON.stringify({ usedAt: p && p.usedAt, uses: p && p.uses }) === JSON.stringify({ usedAt: before && before.usedAt, uses: before && before.uses }),
      JSON.stringify(p));
  }

  await denyCase('过期', () => {
    const dir = tempDir('assignment-permit-expired-');
    const file = path.join(dir, 'permits.json');
    writePermitFile(file, [{
      id: 'p-expired', action: ACTION, taskKey: KEY, grantedBy: 'human',
      grantedAt: new Date(Date.now() - 120000).toISOString(),
      expiresAt: new Date(Date.now() - 60000).toISOString(),
      usedAt: null, uses: 0, maxUses: 1, revokedAt: null
    }]);
    return { file, store: createPermitStore({ file }) };
  });

  await denyCase('已用（外部先消费）', () => {
    const { file, store } = freshStore();
    store.grant({ action: ACTION, taskKey: KEY, ttlMs: 60000 });
    const c = store.consume({ action: ACTION, taskKey: KEY });
    ok('  外部消费成功', c.ok === true, JSON.stringify(c));
    return { file, store };
  });

  await denyCase('已撤销', () => {
    const { file, store } = freshStore();
    const g = store.grant({ action: ACTION, taskKey: KEY, ttlMs: 60000 });
    const r = store.revoke(g.permit.id);
    ok('  撤销成功', r.ok === true, JSON.stringify(r));
    return { file, store };
  });

  await denyCase('action 不符', () => {
    const { file, store } = freshStore();
    store.grant({ action: ACTIONS.QUIZ_SUBMIT, taskKey: KEY, ttlMs: 60000 });
    return { file, store };
  });

  await denyCase('taskKey 不符', () => {
    const { file, store } = freshStore();
    store.grant({ action: ACTION, taskKey: `u0:assignment:999`, ttlMs: 60000 });
    return { file, store };
  });

  // 伪造 store 返回与请求不符的证据：门自身也要拒绝（不信 bad store）。
  {
    const fake = {
      check: () => ({ ok: true, permit: { id: 'p-bad', action: ACTIONS.QUIZ_SUBMIT, taskKey: KEY, expiresAt: new Date(Date.now() + 60000).toISOString() } }),
      consume: () => ({ ok: true, permit: { id: 'p-bad' } })
    };
    const env = gatedPorts(fake);
    eq('store 返回 action 不符证据：declined', await composeThenSubmit(env), 'declined');
    eq('store 返回 action 不符证据：0 次点击', env.wire.clicks(), 0);

    const fakeKey = {
      check: () => ({ ok: true, permit: { id: 'p-bad2', action: ACTION, taskKey: 'u0:assignment:999', expiresAt: new Date(Date.now() + 60000).toISOString() } }),
      consume: () => ({ ok: true, permit: { id: 'p-bad2' } })
    };
    const env2 = gatedPorts(fakeKey);
    eq('store 返回 taskKey 不符证据：declined', await composeThenSubmit(env2), 'declined');
    eq('store 返回 taskKey 不符证据：0 次点击', env2.wire.clicks(), 0);

    const fakeExpired = {
      check: () => ({ ok: true, permit: { id: 'p-bad3', action: ACTION, taskKey: KEY, expiresAt: new Date(Date.now() - 1000).toISOString() } }),
      consume: () => ({ ok: true, permit: { id: 'p-bad3' } })
    };
    const env3 = gatedPorts(fakeExpired);
    eq('store 返回过期证据：declined', await composeThenSubmit(env3), 'declined');
    eq('store 返回过期证据：0 次点击', env3.wire.clicks(), 0);
  }
}

console.log('\n[4] 消费失败不点击；有效 Permit 放行一次并消费、第二次拒绝；点击异常不重试');
{
  // 消费失败：check 通过但 consume 失败。
  let consumeCalls = 0;
  const consumeFail = {
    check: () => ({ ok: true, permit: { id: 'p1', action: ACTION, taskKey: KEY, expiresAt: new Date(Date.now() + 60000).toISOString() } }),
    consume: () => { consumeCalls++; return { ok: false, reason: 'persist-failed' }; }
  };
  const failEnv = gatedPorts(consumeFail);
  eq('consume 失败：declined', await composeThenSubmit(failEnv), 'declined');
  eq('consume 失败：0 次点击', failEnv.wire.clicks(), 0);
  eq('consume 失败：只尝试消费 1 次', consumeCalls, 1);

  // 消费抛错。
  const consumeThrow = {
    check: () => ({ ok: true, permit: { id: 'p1' } }),
    consume: () => { throw new Error('io-error'); }
  };
  const throwEnv = gatedPorts(consumeThrow);
  eq('consume 抛错：declined', await composeThenSubmit(throwEnv), 'declined');
  eq('consume 抛错：0 次点击', throwEnv.wire.clicks(), 0);

  // 有效 Permit：点击一次、消费一次、日志脱敏（不整对象打印）。
  const v = freshStore();
  grantValid(v.store);
  const logs = [];
  const env = gatedPorts(v.store, { log: (...a) => logs.push(a.join(' ')) });
  eq('有效 Permit：compose ok', await env.ports.compose(TASK), 'ok');
  eq('有效 Permit：submit ok', await env.ports.submit(TASK), 'ok');
  eq('有效 Permit：点击提交 1 次', env.wire.clicks(), 1);
  const used = readPermits(v.file)[0];
  ok('有效 Permit：一次性消费（usedAt 有值 / uses=1）', !!used.usedAt && used.uses === 1, JSON.stringify(used));
  ok('日志记录 Permit 已一次性消费', logs.some(l => /Permit 已核验并一次性消费/.test(l)), logs.join(' | '));
  ok('日志不输出整对象（无 grantedBy/expiresAt/revokedAt 等字段）',
    !logs.some(l => /grantedBy|expiresAt|revokedAt/.test(l)), logs.join(' | '));

  // 同一作业第二次 submit：既有 submitAttempted 机制拒绝，不重复点击。
  eq('第二次 submit → declined', await env.ports.submit(TASK), 'declined');
  eq('第二次 submit 后仍只点击 1 次', env.wire.clicks(), 1);
  eq('第二次 submit 后 permit 仍只消费 1 次（uses=1）', readPermits(v.file)[0].uses, 1);

  // 新端口（同一 store / 同一文件）再次 compose+submit：Permit 已用 → 拒绝且 0 点击。
  const v2 = freshStore();
  grantValid(v2.store);
  const first = gatedPorts(v2.store, { wireMode: 'none' });
  eq('跨调用：第 1 次 compose ok', await first.ports.compose(TASK), 'ok');
  eq('跨调用：第 1 次 submit ok', await first.ports.submit(TASK), 'ok');
  eq('跨调用：第 1 次点击 1 次', first.wire.clicks(), 1);
  const win2 = makePage();
  const wire2 = wireSubmit(win2, 'none');
  const cdp2 = makeCdp(win2);
  const secondPorts = createAssignmentSubmitPorts(cdp2, { ...OPTS, requirePermit: true, permitStore: v2.store });
  eq('跨调用：第 2 次 compose ok（重新填写）', await secondPorts.compose(TASK), 'ok');
  eq('跨调用：第 2 次 submit 因已用 → declined', await secondPorts.submit(TASK), 'declined');
  eq('跨调用：第 2 次 0 次点击', wire2.clicks(), 0);
  eq('跨调用：uses 仍为 1', readPermits(v2.file)[0].uses, 1);

  // 点击异常：Permit 已消费但点击失败 → stalled，不重试、不退回 Permit。
  const v3 = freshStore();
  grantValid(v3.store);
  const win3 = makePage();
  const wire3 = wireSubmit(win3, 'none');
  const cdp3 = makeCdp(win3);
  const ports3 = createAssignmentSubmitPorts(cdp3, { ...OPTS, requirePermit: true, permitStore: v3.store });
  eq('点击异常：compose ok', await ports3.compose(TASK), 'ok');
  let clickEvals = 0;
  const origEv = cdp3.ev;
  cdp3.ev = async (expr) => {
    if (/\.j-submit/.test(expr) && /\.click\s*\(/.test(expr)) {
      clickEvals++;
      if (clickEvals === 1) throw new Error('click-io');
    }
    return origEv(expr);
  };
  eq('点击异常：submit stalled', await ports3.submit(TASK), 'stalled');
  eq('点击异常：实际点击 0 次', wire3.clicks(), 0);
  eq('点击异常：Permit 已消费（uses=1）', readPermits(v3.file)[0].uses, 1);
  eq('点击异常：第二次 submit declined（不重试）', await ports3.submit(TASK), 'declined');
  eq('点击异常：第二次不再尝试点击', clickEvals, 1);
}

console.log('\n[5] Permit 门位置：既有文本/附件/确认层预检之后、点击之前');
{
  // 文本被篡改 → 既有预检拒绝，Permit 不消费、不点击。
  const v1 = freshStore();
  grantValid(v1.store);
  const env1 = gatedPorts(v1.store);
  eq('篡改前 compose ok', await env1.ports.compose(TASK), 'ok');
  env1.win.document.querySelector('pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]').textContent = 'tampered';
  eq('文本不符：submit declined', await env1.ports.submit(TASK), 'declined');
  eq('文本不符：0 次点击', env1.wire.clicks(), 0);
  ok('文本不符：Permit 未消费', !readPermits(v1.file)[0].usedAt && readPermits(v1.file)[0].uses === 0, JSON.stringify(readPermits(v1.file)[0]));

  // 附件回读区被清空 → 既有预检拒绝，Permit 不消费、不点击。
  const tmp = tempDir('assignment-permit-attach-');
  const file = path.join(tmp, 'answer.mp3');
  fs.writeFileSync(file, 'fake-audio-content');
  const v2 = freshStore();
  grantValid(v2.store);
  const env2 = gatedPorts(v2.store);
  eq('附件：compose ok', await env2.ports.compose({ ...TASK, attachment: file }), 'ok');
  env2.win.document.querySelector('div.j-attachment.attachment > div.j-attchInfo.attchinfo').textContent = '';
  eq('附件回读为空：submit declined', await env2.ports.submit(TASK), 'declined');
  eq('附件回读为空：0 次点击', env2.wire.clicks(), 0);
  ok('附件回读为空：Permit 未消费', !readPermits(v2.file)[0].usedAt && readPermits(v2.file)[0].uses === 0, JSON.stringify(readPermits(v2.file)[0]));

  // 附件路径正常 + 有效 Permit → 放行。
  const v3 = freshStore();
  grantValid(v3.store);
  const env3 = gatedPorts(v3.store);
  eq('附件正常：compose ok', await env3.ports.compose({ ...TASK, attachment: file }), 'ok');
  eq('附件正常：submit ok', await env3.ports.submit(TASK), 'ok');
  eq('附件正常：点击 1 次', env3.wire.clicks(), 1);
  eq('附件正常：Permit 已消费', readPermits(v3.file)[0].uses, 1);

  // 确认层路径：Permit 放行后按既有逻辑点确定，不点取消。
  const v4 = freshStore();
  grantValid(v4.store);
  const env4 = gatedPorts(v4.store, { pageOpts: { dialog: true }, wireMode: 'confirm' });
  eq('确认层：compose ok', await env4.ports.compose(TASK), 'ok');
  eq('确认层：submit ok', await env4.ports.submit(TASK), 'ok');
  eq('确认层：确定点击 1 次', env4.wire.confirms(), 1);
  eq('确认层：取消点击 0 次', env4.wire.cancels(), 0);
  eq('确认层：Permit 已消费', readPermits(v4.file)[0].uses, 1);

  // 调用顺序：check → consume → 点击（Permit 必须在点击之前完成）。
  const v5 = freshStore();
  grantValid(v5.store);
  const order = [];
  const spyStore = {
    check: ctx => { order.push('check'); return v5.store.check(ctx); },
    consume: ctx => { order.push('consume'); return v5.store.consume(ctx); }
  };
  const win5 = makePage();
  const wire5 = wireSubmit(win5, 'success');
  win5.document.querySelector('div.bottombtnwrap.j-btnwrap a.j-submit').addEventListener('click', () => order.push('click'));
  const cdp5 = makeCdp(win5);
  const ports5 = createAssignmentSubmitPorts(cdp5, { ...OPTS, requirePermit: true, permitStore: spyStore });
  eq('顺序测试：compose ok', await ports5.compose(TASK), 'ok');
  eq('顺序测试：submit ok', await ports5.submit(TASK), 'ok');
  eq('顺序测试：Permit 检查 → 消费 → 点击', order, ['check', 'consume', 'click']);
  eq('顺序测试：点击 1 次', wire5.clicks(), 1);

  // 源码静态守卫：Permit 门在点击之前；无自动重试循环。
  const src = fs.readFileSync(path.resolve(__dirname, '../../packages/site-icourse163/assignment-submit.mjs'), 'utf8');
  ok('源码只有提交/确认两处明确 click（无重试循环）', (src.match(/b\.click\(\)/g) || []).length === 2);
  ok('源码含 Permit 门与一次性消费', src.includes('requirePermit') && src.includes('consumeAssignmentPermit'));
  ok('源码不把 permit 写入页面（无 permit.*innerHTML/value 赋值）', !/permit[\s\S]{0,80}\.innerHTML\s*=/.test(src) && !/\.value\s*=/.test(src));
}

console.log('\n[6] CLI 参数 fail-closed：非 0 退出且不连浏览器（用法文本已更新）');
{
  const tmp = tempDir('assignment-permit-cli-');
  const textFile = path.join(tmp, 'answer.txt');
  fs.writeFileSync(textFile, 'cli text');
  const permitFile = path.join(tmp, 'permits.json');
  function cli(args) {
    const r = spawnSync(process.execPath, ['bin/mooc.mjs', ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000 });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
  }
  const base = ['assignment', `--hw=${HW}`, `--text-file=${textFile}`, '--live'];
  const cases = [
    ['--require-permit=yes 取非开关值', [...base, '--require-permit=yes'], /不接受取值/],
    ['--permit-file 裸写缺等号', [...base, '--require-permit', '--permit-file'], /--permit-file=<path>/],
    ['--permit-file= 空路径', [...base, '--require-permit', '--permit-file='], /非空/],
    ['只给 --permit-file 不开 --require-permit', [...base, `--permit-file=${permitFile}`], /只在 --require-permit/]
  ];
  for (const [label, args, re] of cases) {
    const r = cli(args);
    ok(`CLI ${label}：非 0 退出`, r.status !== 0 && r.status !== null, `status=${r.status}`);
    eq(`CLI ${label}：退出码为 2（参数错误）`, r.status, 2);
    ok(`CLI ${label}：提示明确`, re.test(r.out), r.out.slice(0, 240));
    ok(`CLI ${label}：没有进入连接/提交阶段`, !/即将执行/.test(r.out) && !/CDP|9222/.test(r.out), r.out.slice(0, 240));
  }

  const help = cli(['help']);
  ok('帮助文本含 assignment 的 --require-permit', /assignment[\s\S]*--require-permit/.test(help.out), help.out.slice(0, 400));
  ok('帮助文本含 assignment 的 --permit-file=<path>', /assignment[\s\S]*--permit-file=<path>/.test(help.out), help.out.slice(0, 400));
}

cleanupAll();

console.log(`\n===== assignment-permit.test: ${pass} passed, ${fail} failed =====`);
if (fail) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
