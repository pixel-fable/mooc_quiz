/**
 * packages/site-icourse163/popup-guard.mjs —— 新框架「过快/并发限制」弹窗自动关闭
 *
 * 背景（2026-12-15 用户授权：最重要的是自动关闭“并发限制 / 请稍后再试”这个过快的弹窗）：
 *   - 旧驱动 quizauto/src/32-mooc-runner.js 有 DIALOG_WORDS 自动关闭；
 *   - 新框架此前只在 verify/诊断里收集 .ux-modal 文本，没有主动关闭。
 *
 * 设计边界：
 *   1. 只按**可见文本**识别限流词，不按某一个类名猜；候选根节点只是找按钮的容器。
 *   2. 关闭按钮按：`.ux-modal-btn` / `.ux-modal_close`（含 ux-modal-close 等）→ 叶子按钮文案
 *      （确定 / 我知道了 / 知道了 / 好的 / 关闭 / OK）→ 其它经典按钮类。只点可见叶子，绝不点外层 DIV 中心。
 *   3. 支持多个叠层：一次只点最内层一个，sleep 后重新扫描，直到没有或达到 maxRounds。
 *   4. 关闭后必须**退避**（backoffMs，递增），退避后才允许下一次真实动作。
 *   5. 只做“识别→关闭→退避”，返回结构从不把限流当成功；调用方（ports.submit）在点击提交之后
 *      遇到限流弹窗会返回 declined/unknown，绝不把“关闭了弹窗”当提交确认。
 *   6. 统计 detections / closes / texts 可供调用方写证据。
 */
import { sleep as defaultSleep } from './cdp.mjs';

export const RATE_LIMIT_WORDS = Object.freeze(['并发限制', '请稍后再试', '操作过于频繁', '请求过于频繁', '系统繁忙']);

/** 读取限流弹窗（只读）。返回 JSON 字符串：{ found, count, word, text, hasButton, buttonText, buttonClass } */
export function popupProbeExpr(words = RATE_LIMIT_WORDS) {
  return `(() => {
    const words = ${JSON.stringify(Array.from(words))};
    const norm = s => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
    const vis = e => { try {
      if (!e || !e.getClientRects) return false;
      const r = e.getClientRects(); if (!r || !r.length) return false;
      const cs = getComputedStyle(e);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && Number(cs.opacity || 1) > 0;
    } catch (_) { return false; } };
    const ROOTSEL = '.ux-modal,.ux-modal_content,.ux-modal_main,.ux-modal-wrap,.u-dialog,.m-dialog,.u-popup,[class*="modal"],[class*="dialog"]';
    const rootList = [].slice.call(document.querySelectorAll(ROOTSEL)).filter(vis);
    const hits = rootList.filter(el => { const t = norm(el.innerText || el.textContent); return words.some(w => t.indexOf(w) >= 0); });
    if (!hits.length) return JSON.stringify({ found: false, count: 0 });
    // 同一个弹窗会有 .ux-modal / .ux-modal_content 多个命中：先归并到最外层弹窗容器
    // （按钮常在 .ux-modal_content 的兄弟 .ux-modal_content_ft 里，不能只搜内容区）。
    const scopes = [];
    for (const el of hits) {
      let s = el; let p = s.parentElement;
      while (p && p.matches && p.matches(ROOTSEL)) { s = p; p = p.parentElement; }
      if (scopes.indexOf(s) < 0) scopes.push(s);
    }
    const seen = new Set(); const modals = [];
    for (const el of scopes) {
      const t = norm(el.innerText || el.textContent);
      const word = words.find(w => t.indexOf(w) >= 0) || '';
      const key = (word || '') + '|' + t.slice(0, 120);
      if (seen.has(key)) continue; seen.add(key);
      const BTN = '.ux-modal-btn,.ux-modal_close,.ux-modal-close,.ux-modal-closeBtn,button,a,.ux-btn,.u-btn,[role="button"],input[type="button"],input[type="submit"],span,div';
      const cands = [].slice.call(el.querySelectorAll(BTN)).filter(b => vis(b) && !b.disabled && b.children.length === 0);
      const txt = b => norm(b.innerText || b.textContent || b.value || '');
      let pick = cands.find(b => /ux-modal_close|ux-modal-close|ux-modal_closeBtn/i.test(String(b.className || '')));
      if (!pick) pick = cands.find(b => /ux-modal-btn|ux-btn|u-btn|btn/i.test(String(b.className || '')) && /^(确定|我知道了|知道了|好的|关闭|OK)$/i.test(txt(b)));
      if (!pick) pick = cands.find(b => /^(确定|我知道了|知道了|好的|关闭|OK)$/i.test(txt(b)));
      modals.push({ text: t.slice(0, 200), word, hasButton: !!pick, buttonText: pick ? txt(pick).slice(0, 40) : '', buttonClass: pick ? String(pick.className || '').slice(0, 100) : '' });
    }
    return JSON.stringify({ found: modals.length > 0, count: modals.length, modals: modals.slice(0, 12) });
  })()`;
}

/** 点掉最内层第一个限流弹窗的关闭按钮（只点叶子，绝不点外层）。返回 { clicked, buttonText, buttonClass, word } */
export function popupClickExpr(words = RATE_LIMIT_WORDS) {
  return `(() => {
    const words = ${JSON.stringify(Array.from(words))};
    const norm = s => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
    const vis = e => { try {
      if (!e || !e.getClientRects) return false;
      const r = e.getClientRects(); if (!r || !r.length) return false;
      const cs = getComputedStyle(e);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && Number(cs.opacity || 1) > 0;
    } catch (_) { return false; } };
    const ROOTSEL = '.ux-modal,.ux-modal_content,.ux-modal_main,.ux-modal-wrap,.u-dialog,.m-dialog,.u-popup,[class*="modal"],[class*="dialog"]';
    const rootList = [].slice.call(document.querySelectorAll(ROOTSEL)).filter(vis);
    const hits = rootList.filter(el => { const t = norm(el.innerText || el.textContent); return words.some(w => t.indexOf(w) >= 0); });
    if (!hits.length) return JSON.stringify({ clicked: false, reason: 'no-popup' });
    let el = hits[0]; let pp = el.parentElement;
    while (pp && pp.matches && pp.matches(ROOTSEL)) { el = pp; pp = pp.parentElement; }
    const t = norm(el.innerText || el.textContent);
    const word = words.find(w => t.indexOf(w) >= 0) || '';
    const BTN = '.ux-modal-btn,.ux-modal_close,.ux-modal-close,.ux-modal-closeBtn,button,a,.ux-btn,.u-btn,[role="button"],input[type="button"],input[type="submit"],span,div';
    const cands = [].slice.call(el.querySelectorAll(BTN)).filter(b => vis(b) && !b.disabled && b.children.length === 0);
    const txt = b => norm(b.innerText || b.textContent || b.value || '');
    let pick = cands.find(b => /ux-modal_close|ux-modal-close|ux-modal_closeBtn/i.test(String(b.className || '')));
    if (!pick) pick = cands.find(b => /ux-modal-btn|ux-btn|u-btn|btn/i.test(String(b.className || '')) && /^(确定|我知道了|知道了|好的|关闭|OK)$/i.test(txt(b)));
    if (!pick) pick = cands.find(b => /^(确定|我知道了|知道了|好的|关闭|OK)$/i.test(txt(b)));
    if (!pick) return JSON.stringify({ clicked: false, reason: 'no-close-button', word });
    const btnText = txt(pick).slice(0, 40);
    const btnClass = String(pick.className || '').slice(0, 100);
    pick.click();
    return JSON.stringify({ clicked: true, word, buttonText: btnText, buttonClass: btnClass, text: t.slice(0, 200) });
  })()`;
}

function parseJson(v) {
  if (typeof v !== 'string') return null;
  try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch (_) { return null; }
}

/**
 * @param {{ev:Function}} cdp
 * @param {{words?:string[], backoffMs?:number[], maxRounds?:number, sleep?:Function, log?:Function, now?:Function}} [opts]
 */
export function createPopupGuard(cdp, {
  words = RATE_LIMIT_WORDS,
  backoffMs = [2000, 4000, 8000, 16000],
  maxRounds = 6,
  sleep = defaultSleep,
  log = () => {},
  now = () => Date.now()
} = {}) {
  const wordList = Array.from(new Set((Array.isArray(words) ? words : []).map(String).filter(Boolean)));
  if (!wordList.length) throw new Error('popup-guard: words 不能为空');
  const backoffs = (Array.isArray(backoffMs) ? backoffMs : []).map(n => Math.max(0, Number(n) || 0));
  const stats = { detections: 0, closes: 0, rounds: 0, texts: {}, lastDetectionAt: null, lastCloseAt: null, lastWord: '', lastButtonText: '', lastButtonClass: '' };
  let busy = false;

  async function probe() {
    let raw;
    try { raw = await cdp.ev(popupProbeExpr(wordList)); } catch (_) { raw = null; }
    const o = parseJson(raw);
    return o && o.found === true ? o : { found: false, count: 0 };
  }

  /** 只扫描并（如找到）点掉一个最内层弹窗；不 sleep。 */
  async function dismissOnce() {
    const p = await probe();
    if (!p.found) return { found: false, clicked: false };
    const first = Array.isArray(p.modals) && p.modals[0] ? p.modals[0] : { word: '', text: '' };
    stats.detections++;
    stats.lastDetectionAt = new Date(now()).toISOString();
    stats.lastWord = String(first.word || '');
    stats.texts[stats.lastWord] = (stats.texts[stats.lastWord] || 0) + 1;
    let raw;
    try { raw = await cdp.ev(popupClickExpr(wordList)); } catch (_) { raw = null; }
    const c = parseJson(raw);
    if (!c || c.clicked !== true) {
      log(`    限流弹窗「${stats.lastWord}」找到但没点到关闭按钮（${c && c.reason ? c.reason : 'click-expr-error'}）`);
      return { found: true, clicked: false, word: stats.lastWord, text: first.text || '', count: p.count || 1 };
    }
    stats.closes++;
    stats.lastCloseAt = new Date(now()).toISOString();
    stats.lastButtonText = String(c.buttonText || '');
    stats.lastButtonClass = String(c.buttonClass || '');
    log(`    限流弹窗「${stats.lastWord}」→ 已点关闭（${stats.lastButtonClass || 'button'}「${stats.lastButtonText || ''}」）`);
    return { found: true, clicked: true, word: stats.lastWord, text: String(c.text || first.text || ''), buttonText: stats.lastButtonText, buttonClass: stats.lastButtonClass, count: p.count || 1 };
  }

  /**
   * 识别→关闭→退避，直到没有限流弹窗或达到 maxRounds。
   * @returns {Promise<{ok:boolean, throttled:boolean, closed:number, reason?:string, waitedMs:number}>}
   *   ok=true 且 throttled=false：本来就没有弹窗；
   *   ok=true 且 throttled=true：关过并已退避，可以继续下一步（不表示任务成功）；
   *   ok=false：关不掉/仍有限流 → 调用方应停止并交人工。
   */
  async function dismissAll({ label = '' } = {}) {
    if (busy) return { ok: false, throttled: false, closed: 0, reason: 'guard-busy', waitedMs: 0 };
    busy = true;
    stats.rounds++;
    let closed = 0; let waitedMs = 0; let throttled = false;
    try {
      for (let r = 0; r < Math.max(1, maxRounds); r++) {
        const d = await dismissOnce();
        if (!d.found) {
          return { ok: true, throttled, closed, waitedMs, ...(throttled ? { word: stats.lastWord } : {}) };
        }
        throttled = true;
        if (!d.clicked) return { ok: false, throttled: true, closed, reason: 'popup-close-not-found', word: d.word, waitedMs };
        closed++;
        const ms = backoffs.length ? backoffs[Math.min(r, backoffs.length - 1)] : 0;
        if (ms > 0) { waitedMs += ms; await sleep(ms); }
      }
      const left = await probe();
      if (left.found) {
        log(`    ${label || 'step'}：限流弹窗关闭 ${closed} 次后仍然存在（${left.count} 层）→ 停止，不把限流当成功`);
        return { ok: false, throttled: true, closed, reason: 'rate-limit-persist', word: stats.lastWord, waitedMs };
      }
      return { ok: true, throttled: true, closed, waitedMs, word: stats.lastWord };
    } finally { busy = false; }
  }

  function snapshot() {
    return { ...stats, texts: { ...stats.texts }, words: wordList.slice(), backoffMs: backoffs.slice(), maxRounds };
  }

  return { probe, dismissOnce, dismissAll, stats, snapshot, words: wordList };
}

export default { RATE_LIMIT_WORDS, popupProbeExpr, popupClickExpr, createPopupGuard };
