/**
 * packages/site-icourse163/legacy-spoc.mjs — 旧版 SPOC 评论/点赞专用适配器
 *
 * 严格分支隔离（架构设计 §2.1）：
 *   - .m-data-lists.j-data-list → legacy-spoc
 *   - article.soft-shell / [data-forum-vote] → new-forum，本适配器拒绝
 *   - 不读取 auto-xxxx 动态类名；只用稳定语义选择器
 *
 * 点赞用 CDP Input.dispatchMouseEvent 的视口坐标；发评用 Input.insertText 真键盘。
 * 这里只做“看页面 / 动一次手 / 回读”，不分配租约、不写互赞账本。
 */
import {
  contentSnippet,
  normalizeForCompare,
  publishAreaFromUrl,
  selectBestAnchorCandidate
} from '../like-exchange/model.mjs';

export const LEGACY_SPOC_SELECTORS = Object.freeze({
  list: '.m-data-lists.j-data-list',
  item: '.m-detailInfoItem',
  content: '.f-richEditorText.j-content',
  author: '.j-name .userInfo a',
  time: '.j-time',
  likeButton: '.j-up',
  likeCount: '.j-num',
  dislikeButton: '.j-down',
  threadReplyButton: '.j-cmtBtn',
  editor: '.ql-editor',
  publishButton: '.j-edit-btn, .editbtn:not(.j-reportBtn)',
  newForumProbe: 'article.soft-shell, [data-forum-vote]'
});

/**
 * 页面内只读快照。整个函数可 toString() 后丢进 CDP Runtime.evaluate，
 * 所以它必须自包含：不引用模块作用域的任何变量。
 */
export function snapshotLegacySpocDocument(doc = document) {
  const clean = value => String(value == null ? '' : value)
    .replace(/[\u200b-\u200f\ufeff\u00a0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const list = doc.querySelector('.m-data-lists.j-data-list');
  const newForum = !!doc.querySelector('article.soft-shell, [data-forum-vote]');
  const kind = list && newForum ? 'ambiguous' : list ? 'legacy-spoc' : newForum ? 'new-forum' : 'unknown';
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  const scrollX = Number(win && win.scrollX) || 0;
  const scrollY = Number(win && win.scrollY) || 0;
  const parseCount = el => {
    if (!el) return null;
    const raw = el.getAttribute && (el.getAttribute('title') || el.getAttribute('data-count') || el.getAttribute('data-num'));
    const candidates = [raw, el.textContent];
    for (const value of candidates) {
      if (value == null) continue;
      const m = String(value).match(/-?\d+/);
      if (m) return parseInt(m[0], 10);
    }
    return null;
  };
  const likedOf = up => {
    if (!up) return false;
    const cls = String(up.className || '');
    const tokens = cls.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.some(t => ['liked', 'uped', 'voted', 'active', 'selected', 'has-voted', 'hasvoted', 'up-active', 'upbtn-on', 'like-active'].includes(t))) return true;
    const attr = name => String((up.getAttribute && up.getAttribute(name)) || '').toLowerCase();
    if (['true', '1', 'yes', 'on', 'liked', 'voted'].includes(attr('aria-pressed'))) return true;
    if (['true', '1', 'yes', 'on', 'liked', 'voted'].includes(attr('aria-checked'))) return true;
    if (['true', '1', 'yes', 'on'].includes(attr('data-liked')) || ['true', '1', 'yes', 'on'].includes(attr('data-voted'))) return true;
    const label = String((up.getAttribute && (up.getAttribute('title') || up.getAttribute('aria-label'))) || up.textContent || '');
    return /已赞|已点赞|已投票|取消赞|取消点赞|unlike|un-vote/i.test(label);
  };
  const uidOf = a => {
    if (!a) return '';
    const href = String(a.getAttribute('href') || a.href || '');
    const m = href.match(/[?&#](?:uid|userId|user_id)=([^&#]+)/i);
    if (!m) return '';
    try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; }
  };
  const items = [];
  if (list && kind === 'legacy-spoc') {
    const nodes = [].slice.call(list.querySelectorAll('.m-detailInfoItem'));
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const contentEl = el.querySelector('.f-richEditorText.j-content');
      const authorEl = el.querySelector('.j-name .userInfo a');
      const timeEl = el.querySelector('.j-time');
      const up = el.querySelector('.j-up');
      const countEl = el.querySelector('.j-num');
      let rect = { left: 0, top: 0, width: 0, height: 0 };
      let upRect = null;
      try { rect = el.getBoundingClientRect() || rect; } catch (_) {}
      try { if (up) upRect = up.getBoundingClientRect(); } catch (_) { upRect = null; }
      const hasUpRect = !!(upRect && (Number(upRect.width) > 0 || Number(upRect.height) > 0));
      const clickX = hasUpRect ? Number(upRect.left) + Number(upRect.width) / 2 : null;
      const clickY = hasUpRect ? Number(upRect.top) + Number(upRect.height) / 2 : null;
      let hitOk = null;
      if (hasUpRect && typeof doc.elementFromPoint === 'function') {
        try {
          const top = doc.elementFromPoint(clickX, clickY);
          hitOk = !!(top && (top === up || (up.contains && up.contains(top)) || (top.contains && top.contains(up))));
        } catch (_) { hitOk = null; }
      }
      const text = contentEl ? clean(contentEl.innerText || contentEl.textContent) : '';
      const textAttr = authorEl ? clean(authorEl.getAttribute && authorEl.getAttribute('title')) : '';
      const textNode = authorEl ? clean(authorEl.textContent) : '';
      items.push({
        index: i,
        uid: uidOf(authorEl),
        moocNickname: textAttr || textNode,
        text,
        publishTimeStr: timeEl ? clean(timeEl.textContent) : '',
        likes: countEl ? parseCount(countEl) : null,
        likeCount: countEl ? parseCount(countEl) : null,
        liked: likedOf(up),
        hasLikeButton: !!up,
        upWidth: hasUpRect ? Number(upRect.width) : 0,
        upHeight: hasUpRect ? Number(upRect.height) : 0,
        docX: Number(rect.left) + scrollX,
        docY: Number(rect.top) + scrollY,
        likeBtnOffsetX: hasUpRect ? Number(upRect.left) - Number(rect.left) : null,
        likeBtnOffsetY: hasUpRect ? Number(upRect.top) - Number(rect.top) : null,
        clickX,
        clickY,
        hitOk
      });
    }
  }
  let url = '';
  try { url = String(doc.location && doc.location.href || ''); } catch (_) { url = ''; }
  let replyTotal = items.length;
  try {
    const info = doc.querySelector('.j-reply-info');
    const m = String((info && info.textContent) || '').match(/\d+/);
    if (m) replyTotal = parseInt(m[0], 10);
  } catch (_) {}
  return {
    kind,
    url,
    hasLegacyList: !!list,
    hasNewForumMarkers: newForum,
    count: items.length,
    replyTotal,
    items
  };
}

function parseEvalResult(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  if (raw.startsWith('EXC:')) throw new Error('legacy-spoc-eval-exception: ' + raw.slice(4, 200));
  try { return JSON.parse(raw); } catch (_) { return null; }
}

const SNAPSHOT_EXPR = `JSON.stringify((${snapshotLegacySpocDocument.toString()})(document))`;

/**
 * 创建旧版 SPOC 适配器。
 * @param {{ev:Function,send:Function}} cdp
 * @param {{pollMs?:number, actionTimeoutMs?:number, scrollMargin?:number, now?:()=>number, sleep?:(ms:number)=>Promise<void>}} [options]
 */
export function createLegacySpocAdapter(cdp, options = {}) {
  if (!cdp || typeof cdp.ev !== 'function' || typeof cdp.send !== 'function') {
    throw new TypeError('createLegacySpocAdapter 需要 cdp.ev / cdp.send');
  }
  const pollMs = Math.max(1, Number(options.pollMs) || 150);
  const actionTimeoutMs = Math.max(1, Number(options.actionTimeoutMs) || 6000);
  const scrollMargin = Number.isFinite(Number(options.scrollMargin)) ? Number(options.scrollMargin) : 250;
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));

  async function snapshot() {
    const out = parseEvalResult(await cdp.ev(SNAPSHOT_EXPR));
    if (!out || typeof out !== 'object' || !Array.isArray(out.items)) {
      throw new Error('legacy-spoc-snapshot-invalid');
    }
    return out;
  }

  function areaOfPage(url) {
    try { return publishAreaFromUrl(url); } catch (_) { return ''; }
  }

  async function ensureOnArea(job) {
    let snap = await snapshot();
    if (snap.kind === 'legacy-spoc' && (!job || !job.publishArea || areaOfPage(snap.url) === job.publishArea)) return snap;
    if (job && job.pageUrl) {
      await cdp.send('Page.navigate', { url: job.pageUrl });
      const deadline = now() + actionTimeoutMs;
      do {
        await sleep(pollMs);
        snap = await snapshot();
        if (snap.kind === 'legacy-spoc' && areaOfPage(snap.url) === job.publishArea) return snap;
      } while (now() < deadline);
    }
    if (snap.kind !== 'legacy-spoc') {
      throw new Error('legacy-spoc-branch-required: detected ' + snap.kind);
    }
    if (job && job.publishArea && areaOfPage(snap.url) !== job.publishArea) {
      throw new Error('page-area-mismatch');
    }
    return snap;
  }

  async function mouseClickAt(x, y) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  /**
   * 点赞：滚到保存的 docY 附近，按复合锚点锁定卡片，校验未赞态后真鼠标点击一次，回读计数。
   * @returns {Promise<{status:'succeeded',numBefore:number|null,numAfter:number|null,alreadyLiked:boolean,score?:number}|{status:'missing',reason:string}|{status:'failed',reason:string}>}
   */
  async function likeMatch({ anchor, job }) {
    if (!anchor) throw new TypeError('likeMatch 需要 anchor');
    let snap;
    try {
      snap = await ensureOnArea(job || { publishArea: anchor.publishArea, pageUrl: null });
    } catch (e) {
      const message = String((e && e.message) || e);
      if (message.startsWith('legacy-spoc-branch-required') || message === 'page-area-mismatch') {
        return { status: 'failed', reason: message };
      }
      return { status: 'failed', reason: 'page-not-ready: ' + message };
    }
    if (snap.kind !== 'legacy-spoc') return { status: 'failed', reason: 'legacy-spoc-branch-required' };
    if (areaOfPage(snap.url) !== anchor.publishArea) return { status: 'failed', reason: 'page-area-mismatch' };
    if (!areaOfPage(snap.url)) return { status: 'failed', reason: 'page-area-invalid' };

    const targetScrollY = Math.max(0, Number(anchor.docY) - scrollMargin);
    await cdp.ev(`window.scrollTo({ left: 0, top: ${Number.isFinite(targetScrollY) ? targetScrollY : 0}, behavior: 'instant' })`);
    await sleep(pollMs);

    let candidate = null;
    let score = 0;
    const deadline = now() + actionTimeoutMs;
    while (true) {
      snap = await snapshot();
      if (snap.kind !== 'legacy-spoc') return { status: 'failed', reason: 'legacy-spoc-branch-required' };
      const best = selectBestAnchorCandidate(anchor, snap.items);
      if (best && best.candidate.hasLikeButton && Number(best.candidate.upWidth) > 0
        && Number(best.candidate.upHeight) > 0 && Number.isFinite(Number(best.candidate.clickX))
        && Number.isFinite(Number(best.candidate.clickY))) {
        candidate = best.candidate;
        score = best.score;
        break;
      }
      if (now() >= deadline) break;
      await sleep(pollMs);
    }
    if (!candidate) return { status: 'missing', reason: 'target-anchor-not-found' };

    const before = Number.isInteger(candidate.likeCount) ? candidate.likeCount : null;
    if (candidate.liked) {
      // 已处于已赞激活态：绝不点第二下（第二下会取消赞）。
      return { status: 'succeeded', numBefore: before, numAfter: before, alreadyLiked: true, score };
    }
    if (before == null) return { status: 'failed', reason: 'like-count-unreadable', score };
    if (candidate.hitOk === false) return { status: 'failed', reason: 'like-button-obscured', score };

    await mouseClickAt(Number(candidate.clickX), Number(candidate.clickY));
    const clickedAt = now();
    let lastCount = before;
    while (true) {
      await sleep(pollMs);
      snap = await snapshot();
      if (snap.kind !== 'legacy-spoc') return { status: 'failed', reason: 'legacy-spoc-branch-required' };
      const best = selectBestAnchorCandidate(anchor, snap.items);
      if (best) {
        const after = Number.isInteger(best.candidate.likeCount) ? best.candidate.likeCount : null;
        if (after != null) lastCount = after;
        if (after != null && after > before) {
          return { status: 'succeeded', numBefore: before, numAfter: after, alreadyLiked: false, score: best.score };
        }
      }
      if (now() - clickedAt >= actionTimeoutMs) break;
    }
    return { status: 'failed', reason: 'like-unconfirmed', score, numBefore: before, numAfter: lastCount };
  }

  async function evaluateMarker(expr) {
    return parseEvalResult(await cdp.ev(expr));
  }

  /** 读取刚标记元素的实时矩形并做命中测试；滚动之后必须重新调用。 */
  async function markedBox(attr) {
    return evaluateMarker(`(() => {
      const el = document.querySelector('[${attr}="1"]');
      if (!el) return JSON.stringify({ ok: false, reason: 'marker-missing' });
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      let hitOk = null;
      if (typeof document.elementFromPoint === 'function') {
        const top = document.elementFromPoint(x, y);
        hitOk = !!(top && (top === el || el.contains(top) || top.contains(el)));
      }
      return JSON.stringify({ ok: true, x, y, w: r.width, h: r.height, hitOk });
    })()`);
  }

  /**
   * 发一条评论并回读新增楼层的复合锚点。只走旧版 SPOC 的 .ql-editor / .j-edit-btn。
   * @returns {Promise<{status:'succeeded',candidate:object,text:string}|{status:'failed',reason:string}>}
   */
  async function publishAndAnchor({ job, text }) {
    if (typeof text !== 'string' || !normalizeForCompare(text)) {
      return { status: 'failed', reason: 'empty-comment-text' };
    }
    let before;
    try {
      before = await ensureOnArea(job);
    } catch (e) {
      return { status: 'failed', reason: String((e && e.message) || e) };
    }
    if (before.kind !== 'legacy-spoc') return { status: 'failed', reason: 'legacy-spoc-branch-required' };
    const beforeCount = before.items.length;
    const beforeReplyTotal = Number.isInteger(before.replyTotal) ? before.replyTotal : null;
    const targetNorm = normalizeForCompare(text);
    const matchingBefore = before.items.filter(it => {
      const t = normalizeForCompare(it.text);
      return t && (t.includes(targetNorm) || targetNorm.includes(t));
    }).length;

    // ① 标记并真鼠标点一下编辑器，确保焦点在 Quill 的可见编辑区。
    const probed = await evaluateMarker(`(() => {
      const el = document.querySelector(${JSON.stringify(LEGACY_SPOC_SELECTORS.editor)});
      if (!el) return JSON.stringify({ ok: false, reason: 'no-editor' });
      const r0 = el.getBoundingClientRect();
      if (!(r0.width > 0) || !(r0.height > 0)) return JSON.stringify({ ok: false, reason: 'no-editor' });
      try {
        const targetTop = Math.max(0, (window.scrollY || 0) + r0.top + r0.height / 2 - (window.innerHeight || 0) / 2);
        window.scrollTo({ left: window.scrollX || 0, top: targetTop, behavior: 'instant' });
      } catch (_) {
        if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      }
      el.setAttribute('data-like-editor', '1');
      return JSON.stringify({ ok: true });
    })()`);
    if (!probed || !probed.ok) return { status: 'failed', reason: 'no-editor' };
    await sleep(pollMs);
    const editorBox = await markedBox('data-like-editor');
    if (!editorBox || !editorBox.ok || !(Number(editorBox.w) > 0) || !(Number(editorBox.h) > 0)) {
      return { status: 'failed', reason: 'no-editor' };
    }
    if (editorBox.hitOk === false) return { status: 'failed', reason: 'editor-obscured' };
    await mouseClickAt(Number(editorBox.x), Number(editorBox.y));
    await sleep(pollMs);

    // ② 聚焦 + Input.insertText，随后回读编辑器正文。
    const focused = await cdp.ev(`(() => {
      const el = document.querySelector('[data-like-editor="1"]') || document.querySelector(${JSON.stringify(LEGACY_SPOC_SELECTORS.editor)});
      if (!el) return 'NO_EDITOR';
      el.focus();
      if (el.isContentEditable && typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      } else if (typeof el.select === 'function') {
        el.select();
      }
      return 'FOCUSED';
    })()`);
    if (focused !== 'FOCUSED') return { status: 'failed', reason: 'editor-focus-failed' };
    await cdp.send('Input.insertText', { text: String(text) });
    await sleep(pollMs);
    const readbackRaw = await cdp.ev(`(() => {
      const el = document.querySelector('[data-like-editor="1"]') || document.querySelector(${JSON.stringify(LEGACY_SPOC_SELECTORS.editor)}) || document.activeElement;
      if (!el) return '';
      const tag = String(el.tagName || '').toUpperCase();
      return (tag === 'TEXTAREA' || tag === 'INPUT') ? (el.value || '') : (el.innerText || el.textContent || '');
    })()`);
    const readback = normalizeForCompare(readbackRaw);
    if (!readback || !readback.includes(targetNorm)) {
      return { status: 'failed', reason: 'comment-fill-mismatch' };
    }

    // ③ 用稳定语义选择器找可见发布按钮（排除举报按钮），并取实时坐标。
    const btn = await evaluateMarker(`(() => {
      const pick = ${JSON.stringify(LEGACY_SPOC_SELECTORS.publishButton)};
      const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
      const all = [].slice.call(document.querySelectorAll(pick));
      for (const el of all) {
        const t = clean(el.innerText || el.textContent);
        if (!t || t.length > 8 || !/发表|发布|回复|提交/.test(t)) continue;
        const r0 = el.getBoundingClientRect();
        if (!(r0.width > 0) || !(r0.height > 0)) continue;
        try {
          const targetTop = Math.max(0, (window.scrollY || 0) + r0.top + r0.height / 2 - (window.innerHeight || 0) / 2);
          window.scrollTo({ left: window.scrollX || 0, top: targetTop, behavior: 'instant' });
        } catch (_) {
          if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
        }
        el.setAttribute('data-like-publish', '1');
        return JSON.stringify({ ok: true, text: t });
      }
      return JSON.stringify({ ok: false, reason: 'no-publish-button' });
    })()`);
    if (!btn || !btn.ok) return { status: 'failed', reason: 'no-publish-button' };
    await sleep(pollMs);
    const btnBox = await markedBox('data-like-publish');
    if (!btnBox || !btnBox.ok || !(Number(btnBox.w) > 0) || !(Number(btnBox.h) > 0)) {
      return { status: 'failed', reason: 'no-publish-button' };
    }
    if (btnBox.hitOk === false) return { status: 'failed', reason: 'publish-button-obscured' };

    await mouseClickAt(Number(btnBox.x), Number(btnBox.y));
    const clickedAt = now();
    let lastSnapshot = null;
    const confirmed = snap2 => {
      if (!snap2 || snap2.kind !== 'legacy-spoc') return null;
      const matching = snap2.items.filter(it => {
        const t = normalizeForCompare(it.text);
        return t && (t.includes(targetNorm) || targetNorm.includes(t));
      });
      // 第一页固定渲染 15 条时，新楼顶掉旧楼，items.length 不变；必须按“出现了新的同文楼层”判断，
      // 不能仅凭 items.length 或总回复数（其他同学同时发帖也会让总数 +1）报成功。
      if (matching.length <= matchingBefore) return null;
      const exact = matching.filter(it => normalizeForCompare(it.text) === targetNorm);
      const c = exact.length ? exact[exact.length - 1] : matching[matching.length - 1];
      if (!c.hasLikeButton || !(Number(c.upWidth) > 0) || !(Number(c.upHeight) > 0)) return null;
      return {
        status: 'succeeded',
        text: c.text,
        snapshot: { url: snap2.url || '', replyTotal: snap2.replyTotal },
        candidate: {
          moocNickname: c.moocNickname,
          moocUid: c.uid || null,
          publishTimeStr: c.publishTimeStr || null,
          contentSnippet: contentSnippet(c.text, 50),
          docX: c.docX,
          docY: c.docY,
          likeBtnOffsetX: c.likeBtnOffsetX == null ? 0 : c.likeBtnOffsetX,
          likeBtnOffsetY: c.likeBtnOffsetY == null ? 0 : c.likeBtnOffsetY,
          initialPlatformLikes: Number.isInteger(c.likeCount) ? c.likeCount : 0,
          platformLikeCountReadable: Number.isInteger(c.likeCount)
        }
      };
    };
    while (true) {
      await sleep(pollMs);
      lastSnapshot = await snapshot();
      const found = confirmed(lastSnapshot);
      if (found) return found;
      if (now() - clickedAt >= actionTimeoutMs) break;
    }
    // 旧版发布成功时，偶尔不会局部刷新列表：重新载入当前任务页再按同文新楼层确认一次。
    const here = String(await cdp.ev('location.href') || '');
    if (/^https?:/i.test(here)) {
      await cdp.send('Page.navigate', { url: here });
      const reloadDeadline = now() + actionTimeoutMs;
      while (now() < reloadDeadline) {
        await sleep(Math.max(pollMs, 300));
        try { lastSnapshot = await snapshot(); } catch (_) { continue; }
        if (lastSnapshot.kind === 'legacy-spoc' && lastSnapshot.items.length > 0) {
          const found = confirmed(lastSnapshot);
          if (found) return found;
        }
      }
    }
    return {
      status: 'failed', reason: 'comment-unconfirmed',
      beforeItems: beforeCount, afterItems: lastSnapshot ? lastSnapshot.items.length : null,
      replyTotalBefore: beforeReplyTotal, replyTotalAfter: lastSnapshot ? lastSnapshot.replyTotal : null
    };
  }

  return { snapshot, ensureOnArea, likeMatch, publishAndAnchor };
}
