/**
 * packages/site-icourse163/exam.mjs —— 课程考试（仅本次测试账号 opt-in 授权下可用）
 *
 * 2026-12-15 用户最新授权覆盖 ADR-0013 的拒绝：允许对当前测试账号、本课程、本次运行
 * 自动开始/提交考试，但只能走 testrun.exam.start / testrun.exam.submit 一次性授权，
 * 旧的 exam.start / exam.submit 默认拒绝（T3 红线保留）。
 *
 * 本模块只做 IO + 读页面结构；作答内容由上层（AI 独立作答→对题库→兜底）提供。
 * 不重试提交；提交结果不确定停在 uncertain。
 */
import { sleep } from './cdp.mjs';
import { createPopupGuard } from './popup-guard.mjs';
import { TESTRUN_ACTIONS } from '../control/testrun.mjs';

export const EXAM_ID = '1258950546';
export const EXAM_EID = '1233473094';
export const EXAM_URL = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457#/learn/examObject?eid=' + EXAM_EID + '&id=' + EXAM_ID;

export const EXAM_QUESTIONS_EXPR = `JSON.stringify((function () {
  return [].slice.call(document.querySelectorAll('.u-questionItem')).map(function (q, i) {
    var norm = function (s) { return String(s == null ? '' : s).replace(/\\s+/g, ' ').trim(); };
    var radios = [].slice.call(q.querySelectorAll('input[type=radio]')).map(function (r, j) {
      var lab = null;
      try { lab = r.id ? q.querySelector('label[for="' + r.id + '"]') : null; } catch (_) {}
      if (!lab) lab = r.closest('label') || (r.parentElement && r.parentElement.querySelector('label'));
      var lt = lab ? norm(lab.innerText || lab.textContent) : '';
      var lm = lt.match(/^([A-Z])\\s*[.、．:：]?/);
      return { j: j, id: r.id || '', letter: lm ? lm[1] : String.fromCharCode(65 + j), checked: !!r.checked, text: lt.slice(0, 500), labelClass: lab ? String(lab.className || '') : '' };
    });
    var ta = q.querySelector('textarea');
    var inp = q.querySelector('input[type=text]');
    var field = ta || inp;
    return {
      i: i, cls: String(q.className || ''), text: norm(q.innerText || q.textContent).slice(0, 6000),
      radios: radios, isChoice: radios.length > 0,
      blank: field ? { tag: field.tagName, id: field.id || '', value: String(field.value || '').slice(0, 1000) } : null,
      checkedRadioIndex: radios.findIndex(function (r) { return r.checked; })
    };
  });
})())`;

export function examStatusExpr() {
  return `JSON.stringify((function () {
    var t = (document.body && document.body.innerText) || '';
    var norm = function (s) { return String(s || '').replace(/\\s+/g, ' ').trim(); };
    var qs = document.querySelectorAll('.u-questionItem');
    var btn = [].slice.call(document.querySelectorAll('a,button,span,div')).filter(function (e) { return e.getClientRects && e.getClientRects().length && e.children.length === 0 && /^(提交答案|提交|开始考试|我知道了|确定)$/.test(norm(e.innerText || e.textContent)); }).map(function (e) { return { text: norm(e.innerText || e.textContent), cls: String(e.className || '').slice(0, 120) }; });
    return { href: location.href, title: document.title, user: window.webUser ? { id: window.webUser.id, nickName: window.webUser.nickName } : null, body: t.slice(0, 20000), blocks: qs.length, buttons: btn };
  })())`;
}

/** 读取页面：当前账号（live）。 */
export async function liveUserId(cdp) {
  const raw = await cdp.ev(`JSON.stringify(window.webUser ? { id: window.webUser.id, nickName: window.webUser.nickName } : null)`);
  try { const o = typeof raw === 'string' ? JSON.parse(raw) : raw; return o ? String(o.id || '') : ''; } catch (_) { return ''; }
}

export async function readExamStatus(cdp) {
  const raw = await cdp.ev(examStatusExpr());
  let o = {}; try { o = JSON.parse(String(raw)); } catch (_) {}
  return o;
}

/** 读取当前考试页全部题目（只读）。 */
export async function readExamQuestions(cdp) {
  const raw = await cdp.ev(EXAM_QUESTIONS_EXPR);
  let arr = []; try { arr = JSON.parse(String(raw)); } catch (_) { arr = []; }
  return Array.isArray(arr) ? arr : [];
}

/** 考试是否已成功提交（页面文本）。 */
export function judgeSubmittedText(body) {
  const t = String(body || '');
  const hit = ['答案已成功提交', '提交成功', '考试已提交', '已交卷', '考试已完成', '答案已提交'].find(w => t.includes(w));
  return { submitted: !!hit, hit: hit || '' };
}

/**
 * 开始考试（只能在 testrun.exam.start 授权有效时点击；一次机会，不重试）。
 * 成功返回 { ok:true, started:true, blocks }；失败/不确定返回 { ok:false, ... }。
 */
export async function startExam({ cdp, gate, auth, accountId, courseKey, runId, taskKey, log = () => {} }) {
  const pre = await readExamStatus(cdp);
  if (pre.blocks > 0) return { ok: true, alreadyStarted: true, blocks: pre.blocks };
  if (!pre.body || !pre.body.includes('开始考试')) return { ok: false, reason: 'not-on-exam-start-page' };
  const live = await liveUserId(cdp);
  if (String(live) !== String(accountId)) return { ok: false, reason: 'live-account-mismatch', live };

  const out = await auth.act(gate, { action: TESTRUN_ACTIONS.EXAM_START, taskKey, accountId, courseKey, runId, note: 'exam start ' + EXAM_ID }, async () => {
    // 1) 勾选诚信声明（用户已明确授权本次 AI 代答）；2) 等按钮启用；3) 点击开始一次
    const checked = await cdp.ev(`(() => {
      const cb = document.querySelector('input[type=checkbox].j-agree, .j-agree input, input[type=checkbox]');
      if (!cb) return 'NO_CHECKBOX';
      if (!cb.checked) cb.click();
      return cb.checked ? 'CHECKED' : 'CHECK_FAILED';
    })()`);
    if (checked !== 'CHECKED') return { ok: false, stage: 'consent', reason: String(checked) };
    const enabled = await cdp.waitFor(`(() => { const b = document.querySelector('.j-startBtn'); if (!b) return false; const c = String(b.className || ''); return !/u-btn-disabled/.test(c) && !b.disabled; })()`, 6000);
    if (!enabled.ok) return { ok: false, stage: 'enable', reason: 'start-button-still-disabled' };
    const clicked = await cdp.ev(`(() => {
      const b = document.querySelector('.j-startBtn');
      if (!b) return 'NO_BUTTON';
      const c = String(b.className || '');
      if (/u-btn-disabled/.test(c) || b.disabled) return 'STILL_DISABLED';
      b.click(); return 'CLICKED';
    })()`);
    if (clicked !== 'CLICKED') return { ok: false, stage: 'click', reason: String(clicked) };
    return { ok: true, stage: 'clicked' };
  });

  if (!out || out.blocked) {
    log('    考试：自动开始被拒 ' + (out && out.reason ? out.reason : 'unknown'));
    return { ok: false, reason: out && out.reason ? out.reason : 'blocked', blocked: true };
  }
  if (!out.ok) return out;
  log('    考试：testrun.exam.start 授权已用一次，已点「开始考试」（不重试）');
  let wait = await cdp.waitFor('document.querySelectorAll(".u-questionItem").length >= 10', 12000);
  if (!wait.ok) {
    // 平台可能在我们点了「开始考试」后弹一个确认层（非限流文本）。只在此时点一次“确定/确认”，
    // 再等题块；不重新点开始按钮、不重复授权。
    const confirmed = await cdp.ev(`(() => {
      const vis = e => !!(e && e.getClientRects && e.getClientRects().length);
      const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
      const dlgs = [].slice.call(document.querySelectorAll('.u-dialog,.m-dialog,.u-popup,.u-layer,.ux-modal,[class*="dialog"],[class*="modal"]')).filter(vis);
      for (const d of dlgs) {
        if (/(并发限制|请稍后再试|操作过于频繁|请求过于频繁|系统繁忙)/.test(norm(d.innerText || d.textContent))) continue;
        for (const b of [].slice.call(d.querySelectorAll('button,a,span,div,input[type=button],input[type=submit]'))) {
          if (!vis(b) || b.disabled || b.children.length !== 0) continue;
          const t = norm(b.innerText || b.textContent || b.value);
          if (/^(确定|确认|是的|好的|确认开始|开始考试)$/.test(t)) { b.click(); return 'CONFIRMED:' + t; }
        }
      }
      return 'NO_CONFIRM';
    })()`);
    if (String(confirmed).startsWith('CONFIRMED')) {
      log('    考试：开始后出现确认层 → 已点一次「' + String(confirmed).slice(10) + '」');
      wait = await cdp.waitFor('document.querySelectorAll(".u-questionItem").length >= 10', 30000);
    }
  }
  if (!wait.ok) return { ok: false, reason: 'no-questions-after-start', uncertain: true };
  await sleep(800);
  const blocks = await cdp.ev('document.querySelectorAll(".u-questionItem").length');
  return { ok: true, started: true, blocks: Number(blocks) || 0 };
}

/** 取某个选项 label 的中心坐标（先 instant 滚到中间 + 命中测试）。 */
async function labelCenter(cdp, qi, optIndex) {
  return JSON.parse(String(await cdp.ev(`(() => {
    const q = document.querySelectorAll('.u-questionItem')[${qi}];
    if (!q) return JSON.stringify({ err: 'no-question' });
    const el = q.querySelectorAll('label.u-tbl')[${optIndex}] || q.querySelectorAll('li')[${optIndex}] || null;
    if (!el) return JSON.stringify({ err: 'no-option-label' });
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height });
  })()`)));
}

async function mouseClick(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
}

/** 用真实鼠标点选第 qi 题第 optIndex 个 label，并回读 checked。 */
export async function fillExamChoice(cdp, qi, optIndex) {
  const c = await labelCenter(cdp, qi, optIndex);
  if (c.err) return { ok: false, reason: c.err };
  await sleep(300);
  // 再取一次坐标 + 命中测试
  const hit = JSON.parse(String(await cdp.ev(`(() => {
    const q = document.querySelectorAll('.u-questionItem')[${qi}];
    const el = q.querySelectorAll('label.u-tbl')[${optIndex}] || q.querySelectorAll('li')[${optIndex}];
    if (!el) return JSON.stringify({ err: 'no-option-label-2' });
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + Math.min(r.width / 2, 120)), y = Math.round(r.top + r.height / 2);
    const h = document.elementFromPoint(x, y);
    return JSON.stringify({ x: x, y: y, hitOk: !!(h && (h === el || el.contains(h) || h.contains(el))) });
  })()`)));
  if (hit.err) return { ok: false, reason: hit.err };
  if (!hit.hitOk) return { ok: false, reason: 'hit-test-failed', x: hit.x, y: hit.y };
  await mouseClick(cdp, hit.x, hit.y);
  await sleep(250);
  const chk = JSON.parse(String(await cdp.ev(`(() => {
    const q = document.querySelectorAll('.u-questionItem')[${qi}];
    const inputs = [].slice.call(q.querySelectorAll('input[type=radio]'));
    const idx = inputs.findIndex(function (r) { return r.checked; });
    return JSON.stringify({ idx: idx, ok: idx === ${optIndex} });
  })()`)));
  return { ok: chk.ok === true, checkedIndex: chk.idx, wanted: optIndex };
}

/** 真实鼠标聚焦 textarea + Input.insertText，并回读 value。 */
export async function fillExamText(cdp, qi, text) {
  const want = String(text == null ? '' : text);
  const c = JSON.parse(String(await cdp.ev(`(() => {
    const q = document.querySelectorAll('.u-questionItem')[${qi}];
    if (!q) return JSON.stringify({ err: 'no-question' });
    const el = q.querySelector('textarea') || q.querySelector('input[type=text]');
    if (!el) return JSON.stringify({ err: 'no-field' });
    if (el.disabled || el.readOnly) return JSON.stringify({ err: 'field-disabled' });
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.left + 10), y: Math.round(r.top + 8) });
  })()`)));
  if (c.err) return { ok: false, reason: c.err };
  await sleep(300);
  await mouseClick(cdp, c.x, c.y);
  await sleep(150);
  let focused = await cdp.ev(`!!(document.activeElement && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName) && document.activeElement.closest('.u-questionItem') === document.querySelectorAll('.u-questionItem')[${qi}])`);
  if (!focused) return { ok: false, reason: 'not-focused' };
  const before = String(await cdp.ev(`document.activeElement.value`) || '');
  if (before === want) return { ok: true, already: true };
  if (before.length > 0) return { ok: false, reason: 'field-not-empty', before };
  await cdp.send('Input.insertText', { text: want });
  await sleep(150);
  const after = String(await cdp.ev(`(document.querySelectorAll('.u-questionItem')[${qi}].querySelector('textarea') || document.querySelectorAll('.u-questionItem')[${qi}].querySelector('input[type=text]')).value`) || '');
  return { ok: after === want, value: after };
}

/** 只读预检：所有题是否已填/已选。 */
export async function examPrecheck(cdp) {
  const qs = await readExamQuestions(cdp);
  const unfilled = []; const unfilledPick = [];
  for (const q of qs) {
    if (q.isChoice) { if (q.checkedRadioIndex < 0) unfilledPick.push(q.i + 1); }
    else if (!q.blank || !String(q.blank.value || '').trim()) unfilled.push(q.i + 1);
  }
  return { blocks: qs.length, unfilled, unfilledPick, ok: qs.length > 0 && unfilled.length === 0 && unfilledPick.length === 0 };
}

/**
 * 仅提交一次（必须已通过 testrun.exam.submit 授权）。
 * 返回 { ok, submitted?, uncertain?, reason? }；结果不确定不重试。
 */
export async function submitExamOnce({ cdp, gate, auth, accountId, courseKey, runId, taskKey, log = () => {}, popupGuard = null }) {
  const live = await liveUserId(cdp);
  if (String(live) !== String(accountId)) return { ok: false, reason: 'live-account-mismatch' };
  const pre = await examPrecheck(cdp);
  if (!pre.ok) return { ok: false, reason: 'precheck-failed', precheck: pre };
  const pg = popupGuard || createPopupGuard(cdp, { log });
  const settle = await pg.dismissAll({ label: 'exam-submit-before' });
  if (!settle.ok) return { ok: false, reason: 'rate-limit-before-submit', uncertain: false };

  let clickResult = null;
  const out = await auth.act(gate, { action: TESTRUN_ACTIONS.EXAM_SUBMIT, taskKey, accountId, courseKey, runId, note: 'exam submit ' + EXAM_ID }, async () => {
    const clicked = await cdp.ev(`(() => {
      const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
      const el = [].slice.call(document.querySelectorAll('a,button,span,div')).filter(e => e.getClientRects && e.getClientRects().length && e.children.length === 0 && norm(e.innerText || e.textContent) === '提交答案')[0];
      if (!el) return 'NO_SUBMIT_BUTTON';
      el.click(); return 'CLICKED';
    })()`);
    if (clicked !== 'CLICKED') return { ok: false, stage: 'click-submit', reason: String(clicked) };

    // 可能出确认层，也可能直接提交；若出现的是限流弹窗，先按文本识别并关闭（不得当确认）
    for (let i = 0; i < 10; i++) {
      await sleep(400);
      const pd = await pg.dismissOnce();
      if (pd && pd.found) {
        try { await sleep((pg.snapshot().backoffMs[0] ?? 2000)); } catch (_) { await sleep(2000); }
        return { ok: false, stage: 'after-first-click', reason: 'rate-limit-after-submit', uncertain: true };
      }
      const c = JSON.parse(String(await cdp.ev(`(() => {
        const vis = e => !!(e && e.getClientRects && e.getClientRects().length);
        const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
        const dlgs = [].slice.call(document.querySelectorAll('.u-dialog,.m-dialog,.u-popup,.u-layer,.ux-modal,[class*="dialog"],[class*="modal"]')).filter(vis);
        if (!dlgs.length) return JSON.stringify({ state: 'NO_MODAL' });
        // 限流词不在这里点：交给上面 popupGuard；这里只处理确认提交层
        for (const d of dlgs) {
          const t = norm(d.innerText || d.textContent);
          if (/(并发限制|请稍后再试|操作过于频繁|请求过于频繁|系统繁忙)/.test(t)) return JSON.stringify({ state: 'RATE_LIMIT' });
        }
        for (const d of dlgs) {
          const btns = [].slice.call(d.querySelectorAll('button,a,span,div,input[type=button],input[type=submit]')).filter(e => vis(e) && !e.disabled && e.children.length === 0);
          for (const b of btns) {
            const t = norm(b.innerText || b.textContent || b.value);
            if (/^(确定|确认|确认提交|确定提交|确定交卷|提交)$/.test(t)) { b.click(); return JSON.stringify({ state: 'CONFIRMED', btn: t, dlg: norm(d.innerText || d.textContent).slice(0, 200) }); }
          }
        }
        return JSON.stringify({ state: 'MODAL_NO_CONFIRM', text: norm(dlgs[0].innerText || dlgs[0].textContent).slice(0, 300) });
      })()`)));
      if (c.state === 'CONFIRMED') return { ok: true, stage: 'confirmed', confirmBtn: c.btn, dialog: c.dlg };
      if (c.state === 'RATE_LIMIT') { // 下一轮 popupGuard 会处理；稍等
        await sleep(200); continue;
      }
      if (c.state === 'MODAL_NO_CONFIRM') return { ok: false, stage: 'confirm', reason: 'confirm-no-button', text: c.text, uncertain: true };
      if (i >= 2) return { ok: true, stage: 'clicked-no-modal' }; // 1.2s 无弹层 → 视为直接提交
    }
    return { ok: false, stage: 'confirm-timeout', uncertain: true };
  });

  if (out && out.blocked) return { ok: false, reason: out.reason || 'blocked' };
  if (!out || !out.ok) return { ok: false, uncertain: !!(out && out.uncertain), reason: out && out.reason ? out.reason : 'submit-result-unknown', stage: out && out.stage };

  // 点击后回读：轮询成功/异常文本，至多 30s；不重复点击
  let last = null;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const st = await readExamStatus(cdp);
    last = st;
    const j = judgeSubmittedText(st.body);
    const stillExam = st.blocks > 0;
    if (j.submitted && !stillExam) return { ok: true, submitted: true, hit: j.hit, blocks: st.blocks, bodyHead: String(st.body || '').slice(0, 800) };
    if (j.submitted) return { ok: true, submitted: true, hit: j.hit, blocks: st.blocks, bodyHead: String(st.body || '').slice(0, 800) };
    // 若页面已经离开考试/出现“已完成”等也判 submitted
    if (/考试已完成|已完成考试|考试结束|提交成功/.test(String(st.body || ''))) return { ok: true, submitted: true, hit: 'completed-text', blocks: st.blocks, bodyHead: String(st.body || '').slice(0, 800) };
  }
  return { ok: false, uncertain: true, reason: 'submit-unconfirmed', bodyHead: last ? String(last.body || '').slice(0, 800) : '' };
}

export default { EXAM_ID, EXAM_EID, readExamQuestions, startExam, fillExamChoice, fillExamText, examPrecheck, submitExamOnce, judgeSubmittedText };
