/**
 * tests/assignment-submit.test.mjs —— Phase 3G 作业提交端口（离线：假 CDP + happy-dom）
 *
 * 守住：
 *   1. 只用探针报告里真机确认的选择器；
 *   2. locate 只导航到 #/learn/hw?id= 并只读确认作业详情/已提交态；
 *   3. 缺 live / 缺内容 / 附件不存在或为空 → 不写不传不点；
 *   4. 正文走 Input.insertText，写后回读；回读不符 → mismatch 且不提交；
 *   5. 附件走 DOM.setFileInputFiles，回读区未确认不提交；
 *   6. 已提交 / 没有成功的 compose / 提交前回读不符 → declined 且不点；
 *   7. 提交后只认 j-aftersubmit 可见 +「作业已完成并提交」，点击本身不算成功；
 *   8. 提交至多点击一次，不自动重试；
 *   9. binding 走 locate→compose→submit→verify，social.review/social.reply 不受影响；
 *  10. CLI 无 --live / 缺参数 / 附件为空 → 非 0 退出且不连浏览器。
 *
 * 跑（cwd=quizauto）：node tests/assignment-submit.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Window } from 'happy-dom';
import {
  createAssignmentSubmitPorts,
  normalizeAssignmentText,
  hwIdFromHash,
  ASSIGNMENT_SUBMIT_SELECTORS,
  ASSIGNMENT_SUBMIT_CAPABILITY_ID
} from '../../packages/site-icourse163/assignment-submit.mjs';
import {
  createIcourse163Bindings,
  runBoundCapability
} from '../../packages/capabilities/index.mjs';
import { resolveAssignmentInputs } from '../../bin/mooc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const SRC_PATH = path.resolve(__dirname, '../../packages/site-icourse163/assignment-submit.mjs');
const HW = '1258948617';
const PAGE_URL = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';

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

/** happy-dom 的 getClientRects 不按 display:none 过滤；补上与浏览器一致的可见性。 */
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

/** 假 CDP：ev 在 happy-dom 里执行页面表达式；send 模拟 Input.insertText / DOM.*。 */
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

/** 给页面提交按钮挂行为：none | success | confirm（确认层）。 */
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

console.log('\n[1] 选择器 / 纯函数 / 静态守卫');
{
  eq('能力 id', ASSIGNMENT_SUBMIT_CAPABILITY_ID, 'assignment.submit');
  eq('正文框选择器', ASSIGNMENT_SUBMIT_SELECTORS.editor, 'pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]');
  eq('附件 file input', ASSIGNMENT_SUBMIT_SELECTORS.attachmentInput, 'input[type=file].j-upload.realIpt[name=file]');
  eq('附件回读区', ASSIGNMENT_SUBMIT_SELECTORS.attachmentReadback, 'div.j-attachment.attachment > div.j-attchInfo.attchinfo');
  eq('提交按钮', ASSIGNMENT_SUBMIT_SELECTORS.submitButton, 'div.bottombtnwrap.j-btnwrap a.u-btn.f-fr.u-btn-default.j-submit');
  eq('提交后回读 p', ASSIGNMENT_SUBMIT_SELECTORS.afterSubmit, 'p.cxinfo.cxinfo3.f-cb.j-aftersubmit');
  eq('提交后回读 span', ASSIGNMENT_SUBMIT_SELECTORS.afterSubmitText, 'p.cxinfo.cxinfo3.f-cb.j-aftersubmit > span.f-fl.f-f0.f-fc3');
  eq('作业标题', ASSIGNMENT_SUBMIT_SELECTORS.detailTitle, 'h2.j-hwname');
  eq('题块', ASSIGNMENT_SUBMIT_SELECTORS.questionItem, '.u-questionItem');

  eq('hwId 从 hash 提取', hwIdFromHash('#/learn/hw?id=1258948617'), '1258948617');
  eq('非作业路由不提取', hwIdFromHash('#/learn/quiz?id=1'), '');
  eq('归一化折叠排版空白', normalizeAssignmentText(' a  b\r\n c '), 'a b c');
  ok('归一化保留文本差异', normalizeAssignmentText('abc') !== normalizeAssignmentText('abd'));

  const src = fs.readFileSync(SRC_PATH, 'utf8');
  ok('源码使用 Input.insertText 真输入', src.includes("'Input.insertText'"));
  ok('源码使用 DOM.setFileInputFiles 上传', src.includes("'DOM.setFileInputFiles'"));
  ok('源码不靠 innerHTML 赋值伪造正文', !/\.innerHTML\s*=/.test(src));
  ok('源码不靠 .value 赋值伪造正文', !/\.value\s*=/.test(src));
  ok('源码不调用 execCommand', !/execCommand/.test(src));
  ok('源码不含开始测验', !/开始测验|j-startBtn/.test(src));
  ok('源码不把页面 .click 用于输入', !/b\.click\s*\(\)[\s\S]{0,30}Input\.insertText/.test(src));
}

console.log('\n[2] locate：打开作业路由、只读确认、不点危险按钮');
{
  const win = makePage({ hash: '#/learn/content' });
  const { cdp, ports } = portsFor(win);
  const r = await ports.locate({ ...TASK, hwId: undefined, cid: HW });
  eq('用 cid 打开作业详情 → found', r, 'found');
  eq('路由已切到 #/learn/hw?id=', win.location.hash, `#/learn/hw?id=${HW}`);
  eq('CDP 调用不含点击/输入/上传', clickExprs(cdp).length, 0);
  ok('CDP 调用不含 Input.insertText', !cdp.calls.some(e => /Input\.insertText/.test(e)));
  eq('locate 不发送任何 CDP send', cdp.sends.length, 0);

  const win2 = makePage({ hash: '#/learn/content' });
  win2.document.body.innerHTML = '<div>不是作业页</div>';
  const p2 = portsFor(win2, null, { locateTimeoutMs: 20 }).ports;
  eq('页面不是作业详情 → missing', await p2.locate(TASK), 'missing');

  const win3 = makePage({ submitted: true });
  const p3 = portsFor(win3);
  eq('已提交作业仍可定位 → found', await p3.ports.locate(TASK), 'found');
  eq('已提交回读：submitted=true', (await p3.ports.inspect()).submitted, true);

  const badPort = createAssignmentSubmitPorts({ ev: async () => 'x' }, OPTS);
  eq('缺合法 hwId → missing 且不调用页面', await badPort.locate({ live: true }), 'missing');
}

console.log('\n[3] compose 守卫：缺 live / 缺内容 / 附件缺失都不写不传');
{
  const win = makePage();
  const noLive = portsFor(win);
  eq('缺 live → declined', await noLive.ports.compose({ ...TASK, live: false }), 'declined');
  eq('缺 live 时 0 次 CDP 调用', noLive.cdp.calls.length, 0);
  eq('缺 live 时 0 次 send', noLive.cdp.sends.length, 0);

  const noContent = portsFor(makePage());
  eq('正文和附件都缺 → declined', await noContent.ports.compose({ ...TASK, text: '' }), 'declined');
  eq('缺内容时 0 次 CDP 调用', noContent.cdp.calls.length, 0);

  const tmp = tempDir('assignment-submit-');
  const missing = path.join(tmp, 'does-not-exist.mp3');
  const missingAttachment = portsFor(makePage());
  eq('附件文件不存在 → declined', await missingAttachment.ports.compose({ ...TASK, attachment: missing }), 'declined');
  eq('附件缺失时 0 次 CDP 调用', missingAttachment.cdp.calls.length, 0);
  ok('附件缺失时没有调用上传命令', !missingAttachment.cdp.sends.some(s => s.method === 'DOM.setFileInputFiles'));

  const empty = path.join(tmp, 'empty.txt');
  fs.writeFileSync(empty, '');
  const emptyAttachment = portsFor(makePage());
  eq('附件 size=0 → declined', await emptyAttachment.ports.compose({ ...TASK, attachment: empty }), 'declined');
  eq('附件为空时 0 次 CDP 调用', emptyAttachment.cdp.calls.length, 0);

  const submitted = portsFor(makePage({ submitted: true }));
  eq('页面已提交 → compose declined', await submitted.ports.compose(TASK), 'declined');
  ok('已提交时不调用 Input.insertText', !submitted.cdp.sends.some(s => s.method === 'Input.insertText'));

  const wrong = portsFor(makePage({ hwId: '999' }));
  eq('不在目标作业详情 → missing', await wrong.ports.compose(TASK), 'missing');
  eq('不在目标页时 0 次 send', wrong.cdp.sends.length, 0);
}

console.log('\n[4] 正文：focus + 选区 + Input.insertText，回读比对');
{
  const win = makePage();
  const { cdp, ports } = portsFor(win);
  eq('正文写入成功 → ok', await ports.compose(TASK), 'ok');
  const insert = cdp.sends.find(s => s.method === 'Input.insertText');
  ok('调用 Input.insertText', !!insert);
  eq('insertText 文本 = 原文', insert && insert.params.text, TASK.text);
  eq('编辑器回读文本', win.document.querySelector('pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]').textContent, TASK.text);
  ok('写入前调用了聚焦/选区表达式', cdp.calls.some(e => /\.focus\(\)/.test(e) && /selectNodeContents/.test(e)));

  const win2 = makePage();
  const mismatch = portsFor(win2, {
    onInsertText: (editor, text) => { if (editor) editor.textContent = text + '（被截断）'; }
  });
  eq('正文回读不符 → mismatch', await mismatch.ports.compose(TASK), 'mismatch');
  eq('回读不符时不点击提交', clickExprs(mismatch.cdp).length, 0);
  eq('回读不符时不进入 submit', mismatch.cdp.sends.filter(s => s.method === 'DOM.setFileInputFiles').length, 0);
}

console.log('\n[5] 附件：本地检查 + DOM.setFileInputFiles + 回读区确认');
{
  const tmp = tempDir('assignment-submit-attach-');
  const file = path.join(tmp, 'answer.mp3');
  fs.writeFileSync(file, 'fake-audio-content');
  const win = makePage();
  const { cdp, ports } = portsFor(win);
  eq('正文 + 附件写填成功 → ok', await ports.compose({ ...TASK, attachment: file }), 'ok');
  const setFiles = cdp.sends.find(s => s.method === 'DOM.setFileInputFiles');
  ok('调用 DOM.setFileInputFiles', !!setFiles);
  eq('上传的是解析后的绝对路径', setFiles && setFiles.params.files, [path.resolve(file)]);
  ok('附件回读区出现文件信息',
    /answer\.mp3/.test(win.document.querySelector('div.j-attachment.attachment > div.j-attchInfo.attchinfo').textContent));

  // 仅上传附件（无正文）也允许；但不得伪造正文。
  const attachOnly = portsFor(makePage());
  eq('仅附件也可 compose → ok', await attachOnly.ports.compose({ ...TASK, text: '', attachment: file }), 'ok');
  eq('仅附件时不调用 Input.insertText', attachOnly.cdp.sends.filter(s => s.method === 'Input.insertText').length, 0);

  // compose 成功后，附件回读区被清空 → submit 必须拒绝（点击前重新确认）。
  const gateWin = makePage();
  const gate = portsFor(gateWin);
  eq('附件场景 compose ok', await gate.ports.compose({ ...TASK, attachment: file }), 'ok');
  gateWin.document.querySelector('div.j-attachment.attachment > div.j-attchInfo.attchinfo').textContent = '';
  eq('提交前附件回读区为空 → declined', await gate.ports.submit(TASK), 'declined');
  eq('附件回读为空时不点击提交', submitClickExprs(gate.cdp).length, 0);

  // 上传后回读区始终为空 → stalled，且不点击提交。
  const failWin = makePage();
  const fail = portsFor(failWin, { onSetFiles: () => {} }, { uploadTimeoutMs: 20 });
  eq('上传后无法确认 → stalled', await fail.ports.compose({ ...TASK, attachment: file }), 'stalled');
  eq('上传未确认时不点击提交', clickExprs(fail.cdp).length, 0);
}

console.log('\n[6] submit：必须已有成功 compose / 未提交 / 回读一致；不重试');
{
  const noCompose = portsFor(makePage());
  eq('未 compose 直接 submit → declined', await noCompose.ports.submit(TASK), 'declined');
  eq('未 compose 时 0 次点击', clickExprs(noCompose.cdp).length, 0);

  const noLive = portsFor(makePage());
  eq('submit 缺 live → declined', await noLive.ports.submit({ ...TASK, live: false }), 'declined');
  eq('submit 缺 live 时 0 次 CDP 调用', noLive.cdp.calls.length, 0);

  // compose 后正文被篡改 → submit 拒绝。
  const tamperedWin = makePage();
  const tampered = portsFor(tamperedWin);
  eq('篡改测试 compose ok', await tampered.ports.compose(TASK), 'ok');
  tamperedWin.document.querySelector('pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]').textContent = 'tampered';
  eq('提交前正文回读不符 → declined', await tampered.ports.submit(TASK), 'declined');
  eq('正文不符时 0 次点击', clickExprs(tampered.cdp).length, 0);

  // compose 后页面变成已提交 → submit 拒绝，不重复点。
  const becameWin = makePage();
  const became = portsFor(becameWin);
  eq('变成已提交前 compose ok', await became.ports.compose(TASK), 'ok');
  becameWin.document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit').style.display = 'block';
  eq('页面已提交 → submit declined', await became.ports.submit(TASK), 'declined');
  eq('已提交时不点击提交', clickExprs(became.cdp).length, 0);

  // 正常点击一次；第二次 submit 不再点击（不重试）。
  const win = makePage();
  const wire = wireSubmit(win, 'none');
  const { cdp, ports } = portsFor(win);
  eq('正常 compose ok', await ports.compose(TASK), 'ok');
  eq('首次 submit ok', await ports.submit(TASK), 'ok');
  eq('提交按钮被点击 1 次', wire.clicks(), 1);
  eq('第二次 submit → declined（不重试）', await ports.submit(TASK), 'declined');
  eq('提交按钮仍只点击 1 次', wire.clicks(), 1);
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  eq('源码只有提交/确认两处明确 click（无重试循环）', (src.match(/b\.click\(\)/g) || []).length, 2);
  ok('源码没有重试 submit 的循环', !/while[\s\S]{0,200}j-submit[\s\S]{0,200}\.click\(/.test(src) && !/for[\s\S]{0,200}j-submit[\s\S]{0,200}\.click\(/.test(src));
}

console.log('\n[7] 确认层：只点明确的确定，不点取消');
{
  const win = makePage({ dialog: true });
  const wire = wireSubmit(win, 'confirm');
  const { cdp, ports } = portsFor(win);
  eq('带确认层：locate found', await ports.locate(TASK), 'found');
  eq('带确认层：compose ok', await ports.compose(TASK), 'ok');
  eq('带确认层：submit ok', await ports.submit(TASK), 'ok');
  eq('确认按钮点击 1 次', wire.confirms(), 1);
  eq('取消按钮点击 0 次', wire.cancels(), 0);
  eq('确认后 verify ok', (await ports.verify(TASK)).event, 'ok');
  ok('点击确认层后 after-submit 可见', win.document.querySelector('p.j-aftersubmit').style.display !== 'none');
}

console.log('\n[8] verify：只认 j-aftersubmit 可见 +「作业已完成并提交」');
{
  const okWin = makePage({ submitted: true });
  const okPorts = portsFor(okWin);
  const r = await okPorts.ports.verify(TASK);
  eq('已提交回读 → ok', r.event, 'ok');
  eq('verify value.ok=true', r.value && r.value.ok, true);
  eq('verify value 文本', r.value && r.value.text, '作业已完成并提交');

  const hiddenWin = makePage();
  const hidden = portsFor(hiddenWin);
  const r2 = await hidden.ports.verify(TASK);
  eq('隐藏/无回读 → mismatch', r2.event, 'mismatch');
  ok('mismatch 原因明确', ['after-submit-hidden', 'not-submitted', 'success-text-mismatch'].includes(r2.value && r2.value.reason), r2.value && r2.value.reason);

  const wrongTextWin = makePage();
  wrongTextWin.document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit').style.display = 'block';
  wrongTextWin.document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit > span').textContent = '提交成功';
  const wrongText = portsFor(wrongTextWin);
  const r3 = await wrongText.ports.verify(TASK);
  eq('文本不是平台原文 → mismatch', r3.event, 'mismatch');
  eq('文本不符原因', r3.value && r3.value.reason, 'success-text-mismatch');

  // 点过提交按钮但回读没有成功 → 不能判 ok。
  const clickWin = makePage();
  const wire = wireSubmit(clickWin, 'none');
  const clicked = portsFor(clickWin);
  await clicked.ports.locate(TASK);
  await clicked.ports.compose(TASK);
  await clicked.ports.submit(TASK);
  eq('点击了但无成功回读 → verify mismatch', (await clicked.ports.verify(TASK)).event, 'mismatch');
  eq('提交确实点击 1 次', wire.clicks(), 1);
}

console.log('\n[9] binding：locate→compose→submit→verify，不破坏 social.review/reply');
{
  // 正常全流程。
  const win = makePage();
  const wire = wireSubmit(win, 'success');
  const cdp = makeCdp(win);
  const ports = createAssignmentSubmitPorts(cdp, OPTS);
  const r = await runBoundCapability({
    binding: { capabilityId: 'assignment.submit', site: 'icourse163', ports },
    task: TASK,
    policy: {},
    onEvent: () => {}
  });
  eq('binding 结果 done', r.state, 'done');
  eq('binding 工序顺序', r.history.map(h => `${h.from}:${h.event}`), [
    'locate:found', 'compose:ok', 'submit:ok', 'verify:ok'
  ]);
  eq('binding value.ok', r.value && r.value.ok, true);
  eq('binding 只点击提交 1 次', wire.clicks(), 1);

  // 缺 live：compose 拒绝 → awaiting-human，不 submit/verify。
  const noLiveWin = makePage();
  const noLive = portsFor(noLiveWin);
  const r2 = await runBoundCapability({
    binding: { capabilityId: 'assignment.submit', site: 'icourse163', ports: noLive.ports },
    task: { ...TASK, live: false },
    policy: {}
  });
  eq('binding 缺 live → awaiting-human', r2.state, 'awaiting-human');
  eq('binding 缺 live 工序只到 compose', r2.history.map(h => h.from), ['locate', 'compose']);
  eq('binding 缺 live 时 0 次点击', clickExprs(noLive.cdp).length, 0);

  // 点击后没有成功回读 → failed（不把点击当成功）。
  const failWin = makePage();
  const failWire = wireSubmit(failWin, 'none');
  const failPorts = portsFor(failWin);
  const r3 = await runBoundCapability({
    binding: { capabilityId: 'assignment.submit', site: 'icourse163', ports: failPorts.ports },
    task: TASK,
    policy: {}
  });
  eq('binding 提交后回读失败 → failed', r3.state, 'failed');
  eq('binding 失败工序含 verify:mismatch', r3.history.map(h => `${h.from}:${h.event}`), [
    'locate:found', 'compose:ok', 'submit:ok', 'verify:mismatch'
  ]);
  eq('binding 失败仍只点击 1 次', failWire.clicks(), 1);

  // 绑定装配：传 assignmentPorts 才新增一条，不动 social.review/social.reply。
  const fakePorts = { locate: async () => 'found' };
  const withoutAssignment = createIcourse163Bindings({ ports: fakePorts, reviewPorts: fakePorts, discussPorts: fakePorts });
  const withAssignment = createIcourse163Bindings({ ports: fakePorts, reviewPorts: fakePorts, discussPorts: fakePorts, assignmentPorts: fakePorts });
  ok('不传 assignmentPorts 时绑定不变', !withoutAssignment.some(b => b.capabilityId === 'assignment.submit'));
  ok('传入 assignmentPorts 时新增 assignment.submit', withAssignment.some(b => b.capabilityId === 'assignment.submit'));
  ok('social.review 仍存在', withAssignment.some(b => b.capabilityId === 'social.review'));
  ok('social.reply 仍存在', withAssignment.some(b => b.capabilityId === 'social.reply'));
}

console.log('\n[10] CLI：无 --live / 缺参数 / 附件为空 → 非 0 且不连浏览器');
{
  const tmp = tempDir('assignment-submit-cli-');
  const textFile = path.join(tmp, 'answer.txt');
  fs.writeFileSync(textFile, 'cli text');
  const missingAttachment = path.join(tmp, 'missing.mp3');
  function cli(args) {
    const r = spawnSync(process.execPath, ['bin/mooc.mjs', ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000 });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
  }
  const noLive = cli(['assignment', `--hw=${HW}`, `--text-file=${textFile}`]);
  ok('无 --live：非 0 退出', noLive.status !== 0 && noLive.status !== null, `status=${noLive.status}`);
  ok('无 --live：提示明确', /--live/.test(noLive.out) && /未执行/.test(noLive.out), noLive.out.slice(0, 200));

  const noHw = cli(['assignment', `--text-file=${textFile}`, '--live']);
  ok('缺 --hw：非 0 退出', noHw.status !== 0 && noHw.status !== null, `status=${noHw.status}`);
  ok('缺 --hw：提示明确', /--hw=<hwId>/.test(noHw.out), noHw.out.slice(0, 200));

  const noText = cli(['assignment', `--hw=${HW}`, '--live']);
  ok('缺正文：非 0 退出', noText.status !== 0 && noText.status !== null, `status=${noText.status}`);
  ok('缺正文：提示明确', /--text-file|--text=/.test(noText.out), noText.out.slice(0, 200));

  const noAttachment = cli(['assignment', `--hw=${HW}`, `--text=${TASK.text}`, `--attachment=${missingAttachment}`, '--live']);
  ok('附件不存在：非 0 退出', noAttachment.status !== 0 && noAttachment.status !== null, `status=${noAttachment.status}`);
  ok('附件不存在：提示明确', /附件不存在或为空/.test(noAttachment.out), noAttachment.out.slice(0, 200));
}

console.log('\n[11] assignment 输入解析：允许仅附件（音频/文档作业），两者都空拒绝');
{
  const tmp = tempDir('assignment-input-');
  const mp3 = path.join(tmp, 'role-play.mp3');
  const zip = path.join(tmp, 'role-play.zip');
  const doc = path.join(tmp, 'answer.docx');
  fs.writeFileSync(mp3, 'not-real-audio-but-nonempty');
  fs.writeFileSync(zip, 'zip-content');
  fs.writeFileSync(doc, 'doc-content');

  const onlyMp3 = resolveAssignmentInputs({ attachmentArg: mp3 });
  eq('仅 mp3 附件 → ok', onlyMp3.ok, true);
  eq('仅 mp3 附件 → 正文为空（不编造）', onlyMp3.text, '');
  eq('仅 mp3 附件 → 附件路径解析为绝对路径', onlyMp3.attachment, path.resolve(mp3));

  const onlyZip = resolveAssignmentInputs({ attachmentArg: zip });
  eq('仅 zip 附件 → ok', onlyZip.ok, true);
  const onlyDoc = resolveAssignmentInputs({ attachmentArg: doc });
  eq('仅 docx 附件 → ok', onlyDoc.ok, true);
  eq('仅 docx 附件 → 不凭空写正文', onlyDoc.text, '');

  const textOnly = resolveAssignmentInputs({ textInline: 'translation text' });
  eq('仅正文 → ok', textOnly.ok, true);
  eq('仅正文 → 无 attachment 字段', textOnly.attachment, undefined);

  const both = resolveAssignmentInputs({ textInline: 'essay', attachmentArg: doc });
  eq('正文 + docx 附件 → ok', both.ok, true);
  eq('正文 + docx 附件 → 正文保留', both.text, 'essay');

  const empty = resolveAssignmentInputs({});
  eq('正文和附件都空 → 拒绝', empty.ok, false);
  ok('正文和附件都空 → 错误提示含 --text/--attachment', /--text|--attachment/.test(String(empty.error)), String(empty.error));

  const noFile = resolveAssignmentInputs({ attachmentArg: path.join(tmp, 'missing.mp3') });
  eq('附件不存在 → 拒绝', noFile.ok, false);
  ok('附件不存在 → 错误提示含附件不存在', /附件不存在或为空/.test(String(noFile.error)), String(noFile.error));
}

console.log('\n[12] 作业诚信声明：acceptIntegrity=true 才自动勾选一次（2026-12-15 真机 U2 首次失败回归）');
{
  const addCheckbox = w => w.document.body.insertAdjacentHTML('beforeend',
    '<p class="cxinfo f-cb"><input type="checkbox" class="f-fl cxcheck j-cxcheck" id="agree2"><span>依照学术诚信条款，我保证此回答为本人原创。</span></p>');
  const wireOnlyIfChecked = w => { const cb = w.document.getElementById('agree2'); const after = w.document.querySelector('.j-aftersubmit'); w.document.querySelector('a.j-submit').addEventListener('click', () => { if (cb.checked) after.style.display = 'block'; }); };
  const win = makePage(); addCheckbox(win); wireOnlyIfChecked(win);
  const cdp = makeCdp(win);
  const ports = createAssignmentSubmitPorts(cdp, { ...OPTS, acceptIntegrity: true });
  const r = await runBoundCapability({ binding: { capabilityId: 'assignment.submit', site: 'icourse163', ports }, task: TASK, policy: {} });
  eq('acceptIntegrity 全流程 done', r.state, 'done');
  eq('诚信 checkbox 被勾选', win.document.getElementById('agree2').checked, true);
  eq('勾选表达式只发一次', cdp.calls.filter(e => /j-cxcheck/.test(e) && /\.click\s*\(/.test(e)).length, 1);

  const win2 = makePage(); addCheckbox(win2); wireOnlyIfChecked(win2);
  const ports2 = createAssignmentSubmitPorts(makeCdp(win2), OPTS);
  const r2 = await runBoundCapability({ binding: { capabilityId: 'assignment.submit', site: 'icourse163', ports: ports2 }, task: TASK, policy: {} });
  eq('未开 acceptIntegrity → 未勾声明时不确认成功（复现 U2 首次 failed）', r2.state, 'failed');
}

cleanupAll();

console.log(`\n===== assignment-submit.test: ${pass} passed, ${fail} failed =====`);
if (fail) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
