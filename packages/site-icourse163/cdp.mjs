/**
 * packages/site-icourse163/cdp.mjs —— 浏览器原语（只做 IO，不做决策）
 *
 * 从 run_lesson_quizzes.mjs 抽出来的，行为保持一致。
 * 这里只提供：连接、求值、等待、点击、读列表、注入 dist、取答案、填涂。
 * **任何流程判断都不在这里**（在 ports.mjs / core）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import site from './site.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
export const DIST = path.join(ROOT, 'quizauto', 'dist', 'quiz-automation.js');
export const BASE = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * 连上课程标签
 * @param {{urlRe?: RegExp, base?: string, cdpBase?: string, targetId?: string|null}} [opts]
 */
export async function connect({ urlRe = /learn\/JSSVC/, base, cdpBase = 'http://127.0.0.1:9222', targetId = null } = {}) {
  const list = await (await fetch(String(cdpBase).replace(/\/$/, '') + '/json/list')).json();
  const pages = list.filter(t => t.type === 'page');
  const tab = targetId
    ? pages.find(t => t.id === targetId)
    : (pages.find(t => urlRe.test(t.url)) || pages.find(t => /icourse163/.test(t.url)));
  if (!tab) throw new Error('找不到课程标签：先打开课程页，或 PUT /json/new?<url>' + (targetId ? `（targetId=${targetId}）` : ''));

  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });

  let msgId = 0;
  const pending = new Map();
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });

  const send = (method, params = {}, timeout = 60000) => new Promise(res => {
    const id = ++msgId;
    const t = setTimeout(() => res({ timeout: true }), timeout);
    pending.set(id, x => { clearTimeout(t); res(x); });
    ws.send(JSON.stringify({ id, method, params }));
  });

  /** 求值；aw=true 时等待 Promise */
  const ev = async (expr, aw) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: !!aw });
    const d = r.result && r.result.exceptionDetails;
    if (d) return 'EXC:' + String((d.exception && d.exception.description) || d.text).split('\n')[0];
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  /** 轮询等待条件成立 */
  const waitFor = async (expr, timeoutMs = 15000, pollMs = 150) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await ev(expr)) return { ok: true, ms: Date.now() - t0 };
      await sleep(pollMs);
    }
    return { ok: false, ms: Date.now() - t0 };
  };

  /** 按可见文本点（叶子节点） */
  const clickText = (re, maxLen = 60) => ev(`(() => {
    const els = [].slice.call(document.querySelectorAll('a,span,div,li,h3,h4'))
      .filter(e => e.getClientRects().length)
      .filter(e => { const t = (e.innerText||'').replace(/\\s+/g,' ').trim();
        return new RegExp(${JSON.stringify(re)}).test(t) && t.length <= ${maxLen} && e.children.length === 0; });
    if (!els.length) return 'NOT_FOUND';
    els[0].click(); return 'OK';
  })()`);

  /** 课件列表行 */
  const rows = async () => {
    const raw = await ev(`JSON.stringify([].slice.call(document.querySelectorAll('[data-cid]')).map(e => ({
      cid: e.getAttribute('data-cid'),
      t: (e.getAttribute('title') || e.innerText || '').replace(/\\s+/g,' ').trim().slice(0, 40),
      learned: /(^|\\s)learned(\\s|$)/.test(e.className || '')
    })))`);
    try { return JSON.parse(String(raw || '[]')); } catch (_) { return []; }
  };

  /** 注入 dist（一次即可，SPA 内跳转后仍在） */
  let injected = false;
  const ensureDist = async () => {
    if (injected) {
      const still = await ev('typeof QuizAutomation !== "undefined" && !!QuizAutomation.QuizLite');
      if (still) return false;
    }
    const src = fs.readFileSync(DIST, 'utf8');
    await ev(src);
    injected = true;
    return true;
  };

  /** 走平台接口取答案（随堂测验） */
  const fetchAnswers = async () => {
    const raw = await ev(`(async () => { try {
      const r = await QuizAutomation.QuizLite.lqFetchFromApi(QuizAutomation.QuizLite.lqContext());
      return JSON.stringify(r);
    } catch (e) { return JSON.stringify({ok:false,err:e.message}); } })()`, true);
    let r = {};
    try { r = JSON.parse(String(raw)); } catch (_) {}
    if (!r.ok) return { ok: false, error: r.error || r.err || 'unknown' };
    return {
      ok: true,
      items: (r.questions || []).map(q => {
        const letters = Array.isArray(q.letters) ? q.letters.filter(Boolean) : [];
        const ans = q.answers || q.blanks || [];
        const first = Array.isArray(ans) && ans.length ? ans[0] : '';
        const text = typeof first === 'string' ? first : (first && (first.label || first.text) || '');
        return {
          kind: letters.length ? 'choice' : 'blank',
          letter: letters[0] || '',
          letters,                                       // ← 完整数组，多选题靠它
          text: String(text).split(',')[0].trim(),
          labels: q.labels || []
        };
      })
    };
  };

  /** 回读某题块的状态 */
  const blockInfo = async () => {
    const raw = await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.u-questionItem')).map((b,i) => ({
      i,
      hasBlank: !!b.querySelector('textarea, input[type=text]'),
      radios: b.querySelectorAll('input[type=radio]').length,
      checks: b.querySelectorAll('input[type=checkbox]').length,
      stems: (b.querySelector('.j-richTxt') || {}).innerText || '',
      // 判断题的真身：A=对 用 u-icon-correct，B=错 用 u-icon-wrong（32-mooc-runner.js:21 的老约定）
      icons: [].slice.call(b.querySelectorAll('li')).map(li =>
        /u-icon-correct/.test(li.innerHTML) ? 'correct'
        : (/u-icon-wrong/.test(li.innerHTML) ? 'wrong' : '')
      )
    })))`);
    try { return JSON.parse(String(raw || '[]')); } catch (_) { return []; }
  };

  /** 页面文本里的扣分证据 */
  const evidence = async () => {
    const txt = String(await ev('(document.body.innerText||"")') || '');
    return {
      missFill: txt.split('你没有填写答案').length - 1,
      missPick: (txt.split('你未选择答案').length - 1) + (txt.split('你没有选择').length - 1),
      hasResult: txt.includes('正确答案'),
      raw: txt
    };
  };

  /**
   * 只读页面身份（IL-07）：URL + title。读不出来返回空 URL，由调用方按身份未核验 fail-closed。
   */
  const pageIdentity = async () => {
    const raw = await ev(`JSON.stringify({ url: (location && location.href) || '', title: (document && document.title) || '' })`);
    try {
      const p = JSON.parse(String(raw || '{}'));
      return {
        url: typeof p.url === 'string' ? p.url : '',
        title: typeof p.title === 'string' ? p.title : ''
      };
    } catch (_) {
      return { url: '', title: '' };
    }
  };

  /**
   * 只读验证码/滑块状态（IL-03）：只识别、不点击、不求解。
   * 返回 { present, slider, selectors, text }；识别异常按未检测到处理（不会点击任何东西）。
   */
  const captchaState = async () => {
    const cfg = (site && site.captcha) || { selectors: [], slider: [], texts: [] };
    const raw = await ev(`(() => {
      const vis = e => !!(e && e.getClientRects && e.getClientRects().length);
      const seen = [];
      for (const s of ${JSON.stringify(cfg.selectors || [])}) {
        let hit = false;
        try {
          for (const el of [].slice.call(document.querySelectorAll(s))) { if (vis(el)) { hit = true; break; } }
        } catch (_) {}
        if (hit) seen.push(s);
      }
      let slider = false;
      for (const s of ${JSON.stringify(cfg.slider || [])}) {
        try {
          if ([].slice.call(document.querySelectorAll(s)).some(vis)) { slider = true; break; }
        } catch (_) {}
      }
      let textHit = '';
      if (!seen.length && !slider) {
        const texts = ${JSON.stringify(cfg.texts || [])};
        const nodes = [].slice.call(document.querySelectorAll('body *')).filter(e => vis(e) && e.children.length === 0).slice(0, 400);
        for (const e of nodes) {
          const t = (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!t || t.length > 30) continue;
          for (const needle of texts) {
            if (t.indexOf(needle) >= 0) { textHit = needle; break; }
          }
          if (textHit) break;
        }
      }
      return JSON.stringify({ present: seen.length > 0 || slider || !!textHit, slider, selectors: seen.slice(0, 5), text: textHit });
    })()`);
    try {
      const s = JSON.parse(String(raw || '{}'));
      return {
        present: s.present === true,
        slider: s.slider === true,
        selectors: Array.isArray(s.selectors) ? s.selectors.slice(0, 5) : [],
        text: typeof s.text === 'string' ? s.text : ''
      };
    } catch (_) {
      return { present: false, slider: false, selectors: [], text: '' };
    }
  };

  return {
    ws, send, ev, waitFor, clickText, rows, ensureDist, fetchAnswers, blockInfo, evidence,
    pageIdentity, captchaState, base: base || BASE, close: () => ws.close()
  };
}
