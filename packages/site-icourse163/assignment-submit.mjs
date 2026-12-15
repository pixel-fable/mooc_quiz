/**
 * packages/site-icourse163/assignment-submit.mjs —— 单元作业提交端口（真机探针版）
 *
 * 真机依据：artifacts/subagent_assignment-probe_20261215.md
 *   - 详情路由 `#/learn/hw?id=<hwId>`
 *   - 答题正文 `pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]`
 *     （题面也复用 .ql-editor 类，必须带 pre.ql-container 前缀 + contenteditable）
 *   - 附件 input `input[type=file].j-upload.realIpt[name=file]`
 *   - 附件回读区 `div.j-attachment.attachment > div.j-attchInfo.attchinfo`
 *   - 提交按钮 `div.bottombtnwrap.j-btnwrap a.u-btn.f-fr.u-btn-default.j-submit`
 *   - 提交后回读 `p.cxinfo.cxinfo3.f-cb.j-aftersubmit > span.f-fl.f-f0.f-fc3`
 *   - 作业详情标题 `h2.j-hwname`、题块 `.u-questionItem`
 *
 * 边界：
 *   - 只有 `task.live === true` 才允许写/上传/提交；缺省 declined。
 *   - 正文走 focus + 选区 + CDP `Input.insertText`（真键盘），并回读比对；
 *     绝不改 innerHTML/value 伪造成功。
 *   - 附件走 CDP `DOM.setFileInputFiles`；先检查本地文件存在且 size>0；
 *     上传后用 j-attchInfo 回读区确认，未确认不提交。
 *   - 点提交前重新回读正文/附件；已提交/回读不符/没有成功 compose 一律 declined。
 *   - 提交后只以 j-aftersubmit 可见且「作业已完成并提交」判成功；不把点击当成功。
 *   - 提交至多尝试一次，不自动重试。
 *   - T2 Permit 门是 opt-in：只有显式 requirePermit=true 才要求 Permit；
 *     默认不要求，缺省行为不变。要求 Permit 时，在所有既有预检通过后、
 *     点击提交前 check 并一次性 consume 一次；缺 store / 无有效 Permit /
 *     过期 / 已用 / 已撤销 / action 或 taskKey 不符 / 消费失败 → declined（不点击）。
 *     Permit 对象不写入页面、不整对象打日志。
 *
 * 步骤词汇（供 runBoundCapability 对接）：
 *   locate  → found | missing
 *   compose → ok | declined | missing | mismatch | stalled
 *   submit  → ok | declined | stalled
 *   verify  → { event: ok|mismatch, value }
 */
import fs from 'node:fs';
import path from 'node:path';

export const ASSIGNMENT_SUBMIT_CAPABILITY_ID = 'assignment.submit';

/** 作业提交 Permit 的动作名（grant / check / consume 三处必须一致）。 */
export const ASSIGNMENT_PERMIT_ACTION = 'assignment.submit';

/**
 * 作业提交 Permit 的任务键（grant / check / consume 三处必须用同一个键）。
 * 形如 `u0:assignment:1258948617`；无 unit 时退回 0，无合法 hwId 时退回 'unknown'。
 */
export function assignmentPermitTaskKey(task) {
  const t = task && typeof task === 'object' ? task : {};
  const unit = t.unit != null && String(t.unit).trim() !== '' ? String(t.unit).trim() : '0';
  const hwId = hwIdOf(t) || 'unknown';
  return `u${unit}:assignment:${hwId}`;
}

/** 只使用探针报告里真机确认过的选择器。 */
export const ASSIGNMENT_SUBMIT_SELECTORS = Object.freeze({
  detailTitle: 'h2.j-hwname',
  questionItem: '.u-questionItem',
  editor: 'pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]',
  attachmentInput: 'input[type=file].j-upload.realIpt[name=file]',
  attachmentButton: 'a.j-upload.showIpt.u-btn.u-btn-default',
  attachmentReadback: 'div.j-attachment.attachment > div.j-attchInfo.attchinfo',
  submitButton: 'div.bottombtnwrap.j-btnwrap a.u-btn.f-fr.u-btn-default.j-submit',
  afterSubmit: 'p.cxinfo.cxinfo3.f-cb.j-aftersubmit',
  afterSubmitText: 'p.cxinfo.cxinfo3.f-cb.j-aftersubmit > span.f-fl.f-f0.f-fc3',
  integrityCheckbox: 'input[type=checkbox].cxcheck.j-cxcheck'
});

const HW_HASH_RE = /#\/learn\/hw\?[^#]*\bid=(\d+)/;
const SUCCESS_TEXT = '作业已完成并提交';

/** 作业详情 hash/URL 里的 hwId；只认已核实路由形状。 */
export function hwIdFromHash(hashOrUrl) {
  const m = HW_HASH_RE.exec(String(hashOrUrl || ''));
  return m ? m[1] : '';
}

/**
 * 正文回读比对用的归一化：换行/空白差异不算差异，内容差异必须算。
 * 不使用 innerText 的排版细节（Quill 会把换行变成 <p>）来放宽判定。
 */
export function normalizeAssignmentText(value) {
  return String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hwIdOf(task) {
  const t = task && typeof task === 'object' ? task : {};
  const raw = t.hwId != null && String(t.hwId).trim() ? t.hwId : t.cid;
  const s = String(raw == null ? '' : raw).trim();
  return /^\d+$/.test(s) ? s : '';
}

/**
 * Permit 证据复核（纯校验，补在 store 判定之上；防止坏 store 给出不符证据）。
 * 只对证据里出现的字段做严格校验：已用/已撤销/动作或任务不符/过期一律拒绝。
 * @returns {{ok:true, permit:object}|{ok:false, reason:string}}
 */
function verifyPermitEvidence(d, { action, taskKey }, { afterConsume = false } = {}) {
  if (!d || typeof d !== 'object') return { ok: false, reason: 'permit-check-invalid' };
  if (d.ok !== true) return { ok: false, reason: String(d.reason || 'permit-denied') };
  if (!d.permit || typeof d.permit !== 'object') return { ok: false, reason: 'permit-evidence-missing' };
  const p = d.permit;
  if (p.action !== undefined && p.action !== action) return { ok: false, reason: 'permit-action-mismatch' };
  if (p.taskKey !== undefined && p.taskKey !== taskKey) return { ok: false, reason: 'permit-task-mismatch' };
  if (p.revokedAt) return { ok: false, reason: 'permit-revoked' };
  if (!afterConsume) {
    if (p.usedAt) return { ok: false, reason: 'permit-already-used' };
    const uses = Number(p.uses) || 0;
    const maxUses = Number.isFinite(Number(p.maxUses)) && Number(p.maxUses) > 0 ? Number(p.maxUses) : 1;
    if (p.uses !== undefined && uses >= maxUses) return { ok: false, reason: 'permit-uses-exhausted' };
  }
  if (p.expiresAt !== undefined) {
    const expiresMs = Date.parse(String(p.expiresAt));
    if (!Number.isFinite(expiresMs)) return { ok: false, reason: 'permit-expiry-invalid' };
    if (expiresMs <= Date.now()) return { ok: false, reason: 'permit-expired' };
  }
  return { ok: true, permit: { ...p } };
}

/** Permit 只读检查；缺 store / 抛错 / 形状不对一律 fail-closed 拒绝（不抛给上层）。 */
function checkAssignmentPermit(store, { action, taskKey }) {
  if (!store || typeof store.check !== 'function') return { ok: false, reason: 'permit-store-missing' };
  let d;
  try {
    d = store.check({ action, taskKey });
  } catch (_) {
    return { ok: false, reason: 'permit-check-error' };
  }
  return verifyPermitEvidence(d, { action, taskKey });
}

/** Permit 一次性消费；失败不抛出、不点击，交给上层按拒绝处理。 */
function consumeAssignmentPermit(store, { action, taskKey }) {
  if (!store || typeof store.consume !== 'function') return { ok: false, reason: 'permit-store-missing' };
  let d;
  try {
    d = store.consume({ action, taskKey });
  } catch (_) {
    return { ok: false, reason: 'permit-consume-error' };
  }
  const v = verifyPermitEvidence(d, { action, taskKey }, { afterConsume: true });
  if (!v.ok && v.reason === 'permit-check-invalid') return { ok: false, reason: 'permit-consume-invalid' };
  return v;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/** 页面内可见性：computed style 非隐藏 + 有 client rects（与真机探针一致）。 */
const VISIBLE_SNIPPET = `const visible = e => {
  if (!e) return false;
  try {
    const cs = window.getComputedStyle ? window.getComputedStyle(e) : null;
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
  } catch (_) {}
  return !!(e.getClientRects && e.getClientRects().length);
};`;

const READ_STATE_EXPR = `JSON.stringify((() => {
  const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
  ${VISIBLE_SNIPPET}
  const editor = document.querySelector('pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]');
  const titleEl = document.querySelector('h2.j-hwname');
  const after = document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit');
  const afterTextEl = document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit > span.f-fl.f-f0.f-fc3');
  const submit = document.querySelector('div.bottombtnwrap.j-btnwrap a.u-btn.f-fr.u-btn-default.j-submit');
  const attach = document.querySelector('div.j-attachment.attachment > div.j-attchInfo.attchinfo');
  const fileInput = document.querySelector('input[type=file].j-upload.realIpt[name=file]');
  const afterText = clean(after && (after.innerText || after.textContent));
  const spanText = clean(afterTextEl && (afterTextEl.innerText || afterTextEl.textContent));
  return {
    href: String(location.href || ''),
    hash: String(location.hash || ''),
    title: clean(titleEl && (titleEl.innerText || titleEl.textContent)),
    hasQuestionItem: !!document.querySelector('.u-questionItem'),
    hasEditor: !!editor,
    editorText: editor ? String(editor.innerText || editor.textContent || '') : '',
    afterSubmitVisible: visible(after),
    afterSubmitText: spanText || afterText,
    submitted: visible(after) && /作业已完成并提交/.test(spanText || afterText),
    hasSubmitButton: !!submit,
    submitText: clean(submit && (submit.innerText || submit.textContent)),
    integrityChecked: (() => { const cb = document.querySelector('input[type=checkbox].cxcheck.j-cxcheck'); return !!(cb && cb.checked); })(),
    attachmentText: clean(attach && (attach.innerText || attach.textContent)),
    hasAttachmentInput: !!fileInput
  };
})())`;

function waitDetailExpr(hwId) {
  return `(() => {
    const m = /#\\/learn\\/hw\\?[^#]*\\bid=(\\d+)/.exec(String(location.hash || ''));
    if (!m || m[1] !== ${JSON.stringify(hwId)}) return false;
    ${VISIBLE_SNIPPET}
    const editor = document.querySelector('pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]');
    const item = document.querySelector('.u-questionItem');
    const after = document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit');
    return !!item && (!!editor || visible(after));
  })()`;
}

const FOCUS_SELECT_EXPR = `(() => {
  const e = document.querySelector('pre.ql-container.ql-snow > div.ql-editor[contenteditable="true"]');
  if (!e) return 'NO_EDITOR';
  if (e.getAttribute('contenteditable') !== 'true') return 'NOT_EDITABLE';
  try { e.focus(); } catch (_) { return 'FOCUS_FAILED'; }
  try {
    const sel = window.getSelection && window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(e);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch (_) {}
  return 'OK';
})()`;

const CLICK_SUBMIT_EXPR = `(() => {
  ${VISIBLE_SNIPPET}
  const b = document.querySelector('div.bottombtnwrap.j-btnwrap a.u-btn.f-fr.u-btn-default.j-submit');
  if (!b) return 'NO_SUBMIT';
  if (!visible(b)) return 'HIDDEN';
  const t = String(b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
  if (!/提交答案/.test(t)) return 'TEXT_MISMATCH';
  b.click();
  return 'OK';
})()`;

const CONFIRM_EXPR = `(() => {
  ${VISIBLE_SNIPPET}
  const dlgs = [].slice.call(document.querySelectorAll('.u-dialog,.m-dialog,.u-popup,.u-layer,[class*="dialog"],[class*="modal"]'))
    .filter(visible);
  if (!dlgs.length) return 'NO_MODAL';
  for (const d of dlgs) {
    const btns = [].slice.call(d.querySelectorAll('button,a,.u-btn,.m-btn,.ux-btn,.ux-modal-btn,[role="button"],input[type="submit"],span,div'))
      .filter(e => visible(e) && !e.disabled && e.children.length === 0);
    for (const b of btns) {
      const t = (b.innerText || b.textContent || b.value || '').replace(/\\s+/g, ' ').trim();
      if (/^(确定|确认|确认提交|确定提交)$/.test(t)) { b.click(); return 'CONFIRMED'; }
    }
  }
  return 'NO_CONFIRM';
})()`;

const WAIT_ATTACHMENT_EXPR = `(() => {
  ${VISIBLE_SNIPPET}
  const el = document.querySelector('div.j-attachment.attachment > div.j-attchInfo.attchinfo');
  if (!el || !visible(el)) return false;
  const txt = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
  return txt.length > 0;
})()`;

const WAIT_SUBMITTED_EXPR = `(() => {
  ${VISIBLE_SNIPPET}
  const p = document.querySelector('p.cxinfo.cxinfo3.f-cb.j-aftersubmit');
  if (!p || !visible(p)) return false;
  return /作业已完成并提交/.test(String(p.innerText || p.textContent || ''));
})()`;

/**
 * 创建作业提交端口。
 * @param {object} cdp 需要 ev / send / waitFor（可由假对象注入测试）
 * @param {object} [opts]
 */
export function createAssignmentSubmitPorts(cdp, {
  log = () => {},
  locateTimeoutMs = 15000,
  uploadTimeoutMs = 15000,
  verifyTimeoutMs = 15000,
  pollMs = 150,
  confirmTries = 4,
  confirmPollMs = 300,
  // opt-in T2 Permit：默认不要求；不传 requirePermit/permitStore 时行为完全不变。
  requirePermit = false,
  permitStore,
  permitAction,
  permitTaskKey,
  // 2026-12-15 本次测试账号运行：平台提交前要求勾选学术诚信声明；旧路径没勾导致
  // 真机提交点击后无提交记录（U2 首次 after-submit-hidden）。显式开启才勾选一次。
  acceptIntegrity = false
} = {}) {
  if (typeof requirePermit !== 'boolean') {
    throw new TypeError(`requirePermit 只接受 boolean（收到 ${JSON.stringify(requirePermit)}）`);
  }
  if (permitAction !== undefined && (typeof permitAction !== 'string' || !permitAction.trim())) {
    throw new TypeError(`permitAction 只接受非空字符串（收到 ${JSON.stringify(permitAction)}）`);
  }
  if (permitTaskKey !== undefined && typeof permitTaskKey !== 'function') {
    throw new TypeError(`permitTaskKey 只接受函数（收到 ${JSON.stringify(typeof permitTaskKey)}）`);
  }
  const permitEnabled = requirePermit === true;
  const integrityAutoAccept = acceptIntegrity === true;
  const permitActionValue = permitAction !== undefined ? permitAction : ASSIGNMENT_PERMIT_ACTION;
  const permitTaskKeyOf = permitTaskKey || assignmentPermitTaskKey;
  const composed = new Map();
  const submitAttempted = new Set();
  let lastState = null;

  async function readState() {
    if (!cdp || typeof cdp.ev !== 'function') return null;
    let raw;
    try {
      raw = await cdp.ev(READ_STATE_EXPR);
    } catch (e) {
      log(`    作业页面读取失败：${String((e && e.message) || e)}`);
      return null;
    }
    let state = raw;
    if (typeof raw === 'string') {
      try {
        state = JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }
    if (!state || typeof state !== 'object') return null;
    lastState = state;
    return state;
  }

  async function waitUntil(expr, timeoutMs, name) {
    if (!cdp) return false;
    if (typeof cdp.waitFor === 'function') {
      try {
        const r = await cdp.waitFor(expr, timeoutMs, pollMs);
        const ok = r && typeof r === 'object' && 'ok' in r ? !!r.ok : !!r;
        if (!ok) log(`    作业等待超时（${name}）`);
        return ok;
      } catch (e) {
        log(`    作业等待失败（${name}）：${String((e && e.message) || e)}`);
        return false;
      }
    }
    const t0 = Date.now();
    while (true) {
      try {
        if (await cdp.ev(expr)) return true;
      } catch (_) {}
      if (Date.now() - t0 >= timeoutMs) {
        log(`    作业等待超时（${name}）`);
        return false;
      }
      await sleep(pollMs);
    }
  }

  async function navigateToDetail(hwId) {
    return cdp.ev(`(() => {
      const target = '#/learn/hw?id=' + ${JSON.stringify(hwId)};
      if (String(location.hash || '') !== target) location.hash = target;
      return String(location.hash || '');
    })()`);
  }

  function unwrapCdpResponse(r) {
    if (!r || typeof r !== 'object') return {};
    if (r.result && typeof r.result === 'object') return r.result;
    return r;
  }

  async function uploadAttachment(attachmentPath) {
    if (!cdp || typeof cdp.send !== 'function') return { ok: false, reason: 'cdp-send-unavailable' };
    const doc = await cdp.send('DOM.getDocument', { depth: 0 });
    if (doc && (doc.timeout || doc.error)) return { ok: false, reason: 'dom-get-document-failed' };
    const docPayload = unwrapCdpResponse(doc);
    const rootId = docPayload && docPayload.root && docPayload.root.nodeId;
    if (!rootId) return { ok: false, reason: 'dom-get-document-failed' };
    const q = await cdp.send('DOM.querySelector', { nodeId: rootId, selector: ASSIGNMENT_SUBMIT_SELECTORS.attachmentInput });
    if (q && (q.timeout || q.error)) return { ok: false, reason: 'file-input-query-failed' };
    const queryPayload = unwrapCdpResponse(q);
    const nodeId = queryPayload && queryPayload.nodeId;
    if (!nodeId) return { ok: false, reason: 'file-input-not-found' };
    const set = await cdp.send('DOM.setFileInputFiles', { nodeId, files: [attachmentPath] });
    if (set && (set.timeout || set.error)) return { ok: false, reason: 'upload-command-failed' };
    const confirmed = await waitUntil(WAIT_ATTACHMENT_EXPR, uploadTimeoutMs, 'attachment-upload');
    if (!confirmed) return { ok: false, reason: 'upload-unconfirmed' };
    return { ok: true };
  }

  async function confirmIfNeeded() {
    let sawModal = false;
    for (let i = 0; i < confirmTries; i++) {
      if (i > 0) await sleep(confirmPollMs);
      const r = await cdp.ev(CONFIRM_EXPR);
      if (r === 'CONFIRMED') return { ok: true, confirmed: true };
      if (r === 'NO_CONFIRM') sawModal = true;
    }
    if (sawModal) return { ok: false, reason: 'confirm-not-found' };
    return { ok: true, confirmed: false };
  }

  return {
    /** 只读读取当前页状态（诊断辅助，不参与四步判定）。 */
    async inspect() {
      if (!cdp || typeof cdp.ev !== 'function') return { ok: false, reason: 'cdp-unavailable' };
      const state = await readState();
      if (!state) return { ok: false, reason: 'page-read-failed' };
      return { ...state, ok: true };
    },

    /** ① 定位：打开作业路由并只读确认是作业详情；不点击任何危险按钮。 */
    async locate(task) {
      const hwId = hwIdOf(task);
      if (!hwId) {
        log('    作业定位：缺少合法 hwId/cid → missing');
        return 'missing';
      }
      if (!cdp || typeof cdp.ev !== 'function') {
        log('    作业定位：CDP 不可用 → missing');
        return 'missing';
      }
      try {
        await navigateToDetail(hwId);
        await waitUntil(waitDetailExpr(hwId), locateTimeoutMs, 'assignment-detail');
        const state = await readState();
        if (!state) return 'missing';
        const hashOk = hwIdFromHash(state.hash) === hwId;
        const detailOk = state.hasQuestionItem && (state.hasEditor || state.afterSubmitVisible);
        if (!hashOk || !detailOk) {
          log(`    作业定位：不是目标作业详情（hash=${hashOk ? 'ok' : 'mismatch'}，detail=${detailOk ? 'ok' : 'missing'}）→ missing`);
          return 'missing';
        }
        log(`    作业定位：hwId=${hwId}${state.submitted ? '（已提交）' : '（未提交）'}`);
        return 'found';
      } catch (e) {
        log(`    作业定位失败：${String((e && e.message) || e)} → missing`);
        return 'missing';
      }
    },

    /**
     * ② 填写：只有 live=true 且已确认未提交才写。
     * 正文写后立即回读比对；附件先查本地文件，再用 DOM.setFileInputFiles 上传并确认回读区。
     * 任何一步不确定都不提交。
     */
    async compose(task) {
      if (!(task && task.live === true)) {
        log('    作业填写：缺少 task.live=true，按 declined 处理（不写入/不上传）');
        return 'declined';
      }
      const hwId = hwIdOf(task);
      if (!hwId) {
        log('    作业填写：缺少合法 hwId/cid → declined');
        return 'declined';
      }
      const textRaw = typeof task.text === 'string' ? task.text : (typeof task.content === 'string' ? task.content : '');
      const text = normalizeAssignmentText(textRaw);
      const attachmentRaw = typeof task.attachment === 'string' ? task.attachment.trim() : '';
      if (!text && !attachmentRaw) {
        log('    作业填写：缺正文/附件内容 → declined');
        return 'declined';
      }
      let attachmentPath = '';
      if (attachmentRaw) {
        try {
          const stat = fs.statSync(attachmentRaw);
          if (!stat.isFile() || stat.size <= 0) {
            log(`    作业填写：附件不是非空文件（${path.basename(attachmentRaw)}）→ declined`);
            return 'declined';
          }
          attachmentPath = path.resolve(attachmentRaw);
        } catch (e) {
          log(`    作业填写：附件不存在或不可读（${attachmentRaw}）→ declined`);
          return 'declined';
        }
      }
      const key = hwId;
      const state = await readState();
      if (!state || hwIdFromHash(state.hash) !== hwId || !(state.hasEditor || state.afterSubmitVisible)) {
        log('    作业填写：不在目标作业详情页 → missing');
        return 'missing';
      }
      if (state.submitted || state.afterSubmitVisible) {
        log('    作业填写：页面已显示「作业已完成并提交」→ declined');
        return 'declined';
      }
      if (attachmentPath && !state.hasAttachmentInput) {
        log('    作业填写：找不到附件 file input → declined');
        return 'declined';
      }
      // 重新填写前作废旧记录，避免提交旧内容。
      composed.delete(key);

      if (text) {
        const selected = await cdp.ev(FOCUS_SELECT_EXPR);
        if (selected !== 'OK') {
          log(`    作业填写：无法聚焦/选中正文编辑器（${selected}）→ ${selected === 'NO_EDITOR' ? 'missing' : 'declined'}`);
          return selected === 'NO_EDITOR' ? 'missing' : 'declined';
        }
        if (typeof cdp.send !== 'function') {
          log('    作业填写：CDP send 不可用，无法真输入 → declined');
          return 'declined';
        }
        try {
          await cdp.send('Input.insertText', { text: textRaw });
        } catch (e) {
          log(`    作业填写：Input.insertText 失败：${String((e && e.message) || e)} → declined`);
          return 'declined';
        }
        const after = await readState();
        const got = normalizeAssignmentText(after && after.editorText);
        if (!after || got !== text) {
          log(`    作业填写：正文回读不符（写入 ${text.length} 字，回读 ${got.length} 字）→ 不提交`);
          return 'mismatch';
        }
      }

      if (attachmentPath) {
        const up = await uploadAttachment(attachmentPath);
        if (!up.ok) {
          if (up.reason === 'cdp-send-unavailable' || up.reason === 'file-input-not-found' || up.reason === 'dom-get-document-failed' || up.reason === 'file-input-query-failed') {
            log(`    作业填写：附件上传未成功（${up.reason}）→ declined（不提交）`);
            return 'declined';
          }
          log(`    作业填写：附件上传后未确认回读区（${up.reason}）→ stalled（不提交）`);
          return 'stalled';
        }
      }

      composed.set(key, {
        hwId,
        text,
        hasText: !!text,
        attachmentPath,
        attachmentName: attachmentPath ? path.basename(attachmentPath) : '',
        at: new Date().toISOString()
      });
      log(`    作业填写完成：正文 ${text.length} 字${attachmentPath ? `，附件 ${path.basename(attachmentPath)}` : ''}（尚未提交）`);
      return 'ok';
    },

    /**
     * ③ 提交：必须 live + 成功 compose + 提交前回读一致；已提交/缺失/不一致 → declined。
     * 点击提交按钮后如需确认层，只点明确的「确定/确认/确认提交/确定提交」。
     * 同一作业至多尝试一次，不自动重试。
     */
    async submit(task) {
      if (!(task && task.live === true)) {
        log('    作业提交：缺少 task.live=true，按 declined 处理（不点击）');
        return 'declined';
      }
      const hwId = hwIdOf(task);
      if (!hwId) {
        log('    作业提交：缺少合法 hwId/cid → declined');
        return 'declined';
      }
      const key = hwId;
      const record = composed.get(key);
      if (!record) {
        log('    作业提交：没有通过回读的填写记录，拒绝点击提交');
        return 'declined';
      }
      if (submitAttempted.has(key)) {
        log('    作业提交：该作业已尝试过提交，不自动重试');
        return 'declined';
      }
      const state = await readState();
      if (!state || hwIdFromHash(state.hash) !== hwId || !state.hasQuestionItem) {
        log('    作业提交：不在目标作业详情页 → declined');
        return 'declined';
      }
      if (state.submitted || state.afterSubmitVisible) {
        log('    作业提交：页面已显示「作业已完成并提交」→ declined（不重复提交）');
        return 'declined';
      }
      if (record.hasText) {
        if (!state.hasEditor || normalizeAssignmentText(state.editorText) !== record.text) {
          log('    作业提交：提交前正文回读与填写记录不符 → declined（不点击）');
          return 'declined';
        }
      }
      if (record.attachmentPath && !state.attachmentText) {
        log('    作业提交：提交前附件回读区为空 → declined（不点击）');
        return 'declined';
      }
      // T2 Permit 门：仅显式 requirePermit=true 启用；在所有既有预检通过后、点击前。
      // 先只读 check（失败不消费），再一次性 consume；任何失败都拒绝且不点击。
      if (permitEnabled) {
        const action = permitActionValue;
        let taskKey = '';
        try {
          taskKey = permitTaskKeyOf(task);
        } catch (_) {
          taskKey = '';
        }
        if (typeof taskKey !== 'string' || !taskKey.trim()) {
          log(`    作业提交：Permit taskKey 无效，拒绝点击提交（action=${action}）`);
          return 'declined';
        }
        taskKey = taskKey.trim();
        const checked = checkAssignmentPermit(permitStore, { action, taskKey });
        if (!checked.ok) {
          log(`    作业提交：缺少有效 Permit（${checked.reason}），拒绝点击提交（action=${action}，taskKey=${taskKey}）`);
          return 'declined';
        }
        const consumed = consumeAssignmentPermit(permitStore, { action, taskKey });
        if (!consumed.ok) {
          log(`    作业提交：Permit 一次性消费失败（${consumed.reason}），拒绝点击提交（action=${action}，taskKey=${taskKey}）`);
          return 'declined';
        }
        log(`    作业提交：Permit 已核验并一次性消费（${consumed.permit && consumed.permit.id ? consumed.permit.id : 'unknown'}；action=${action}，taskKey=${taskKey}）`);
      }
      // 先置位再点击：即使点击后异常也不能再次自动点击。
      if (integrityAutoAccept) {
        const checked = await cdp.ev(`(() => {
          const agree = document.querySelector('input[type=checkbox].cxcheck.j-cxcheck');
          if (!agree) return 'NO_CHECKBOX';
          if (!agree.checked) agree.click();
          return agree.checked ? 'CHECKED' : 'CHECK_FAILED';
        })()`);
        if (checked !== 'CHECKED') {
          log(`    作业提交：学术诚信声明未能勾选（${String(checked)}）→ declined（不点击提交）`);
          return 'declined';
        }
        log('    作业提交：已勾选学术诚信声明（本次测试账号运行 acceptIntegrity）');
      }
      submitAttempted.add(key);
      let clicked;
      try {
        clicked = await cdp.ev(CLICK_SUBMIT_EXPR);
      } catch (e) {
        log(`    作业提交：点击提交按钮异常：${String((e && e.message) || e)} → stalled`);
        return 'stalled';
      }
      if (clicked !== 'OK') {
        log(`    作业提交：提交按钮不可点击（${clicked}）→ declined`);
        return 'declined';
      }
      let confirmation;
      try {
        confirmation = await confirmIfNeeded();
      } catch (e) {
        log(`    作业提交：确认层处理异常：${String((e && e.message) || e)} → stalled`);
        return 'stalled';
      }
      if (!confirmation.ok) {
        log(`    作业提交：确认层未能明确确认（${confirmation.reason}）→ stalled`);
        return 'stalled';
      }
      log(confirmation.confirmed ? '    作业提交：已点击提交并确认' : '    作业提交：已点击提交（未见确认层）');
      return 'ok';
    },

    /** ④ 校验：只认 j-aftersubmit 可见且「作业已完成并提交」；否则 mismatch。 */
    async verify(task) {
      const hwId = hwIdOf(task);
      if (!cdp || typeof cdp.ev !== 'function') {
        return { event: 'mismatch', value: { ok: false, reason: 'cdp-unavailable', hwId } };
      }
      try {
        await waitUntil(WAIT_SUBMITTED_EXPR, verifyTimeoutMs, 'after-submit');
        const state = await readState();
        if (!state) {
          return { event: 'mismatch', value: { ok: false, reason: 'page-read-failed', hwId } };
        }
        const hashOk = !hwId || hwIdFromHash(state.hash) === hwId;
        if (!hashOk) {
          return { event: 'mismatch', value: { ok: false, reason: 'wrong-assignment', hwId } };
        }
        if (state.submitted && state.afterSubmitVisible && /作业已完成并提交/.test(state.afterSubmitText || '')) {
          log('    作业校验：回读到「作业已完成并提交」→ ok');
          return {
            event: 'ok',
            value: {
              ok: true,
              hwId,
              text: state.afterSubmitText || SUCCESS_TEXT,
              source: 'j-aftersubmit',
              checkedAt: new Date().toISOString()
            }
          };
        }
        let reason = 'not-submitted';
        if (!state.afterSubmitVisible) reason = 'after-submit-hidden';
        else if (!/作业已完成并提交/.test(state.afterSubmitText || '')) reason = 'success-text-mismatch';
        log(`    作业校验：未确认「作业已完成并提交」（${reason}）→ mismatch`);
        return {
          event: 'mismatch',
          value: {
            ok: false,
            reason,
            hwId,
            afterSubmitVisible: !!state.afterSubmitVisible,
            afterSubmitText: state.afterSubmitText || ''
          }
        };
      } catch (e) {
        return { event: 'mismatch', value: { ok: false, reason: 'verify-error', hwId, detail: String((e && e.message) || e) } };
      }
    },

    /** 最近一次读取到的页面状态（只读诊断；测试可用来确认 locate 的已提交判断）。 */
    lastState() {
      return lastState;
    }
  };
}

export default { createAssignmentSubmitPorts };
