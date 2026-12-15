/*!
 * Headless port of jiyeguang25/mooc-peer-review-helper v3.5.0
 * Copyright (c) 2026 极夜光 (jiyeguang25)
 * Source: https://github.com/jiyeguang25/mooc-peer-review-helper
 * License: MIT (see NOTICE.md)
 *
 * Changes for mooc_quiz: no floating panel / UI; expose window.__moocReviewHelper
 * with runReview({ mode, peerCount, selfCount, comment, goBack }).
 * The workflow, score selection, submit confirmation and stop rules are ported
 * from the upstream helper; this file is injected from the Node review port.
 */
(function () {
  'use strict';

  const CONFIG = {
    submitWait: 10000,
    maxLoop: 300,
    minDelay: 1500,
    maxDelay: 3200
  };
  const state = {
    running: false,
    done: 0,
    noProgress: 0,
    lastResult: null
  };

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function waitFor(fn, timeout) {
    const t0 = Date.now();
    return new Promise((resolve) => {
      (function tick() {
        let v;
        try { v = fn(); } catch (e) { v = null; }
        if (v) return resolve(v);
        if (Date.now() - t0 > timeout) return resolve(null);
        setTimeout(tick, 250);
      })();
    });
  }

  function isVisible(el) {
    if (!el) return false;
    let p = el;
    while (p && p !== document.body) {
      const cs = getComputedStyle(p);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      p = p.parentElement;
    }
    return el.offsetWidth > 0 && el.offsetHeight > 0;
  }

  function isPanelEl() { return false; }

  function selectMaxScoreViaRadio() {
    const radios = Array.from(document.querySelectorAll("input[type='radio']"))
      .filter((el) => !isPanelEl(el) && !el.disabled &&
        el.value !== '' && !isNaN(parseFloat(el.value)));
    if (!radios.length) return 0;

    const groups = new Map();
    radios.forEach((radio) => {
      const host = radio.closest('div,li,tr,section') || radio.parentElement;
      const key = radio.name ? 'name:' + radio.name : host;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(radio);
    });

    let clicked = 0;
    groups.forEach((list) => {
      if (!list.length) return;
      const best = list.reduce((a, b) =>
        parseFloat(b.value) > parseFloat(a.value) ? b : a);
      if (!best.checked) { best.checked = true; best.click(); }
      clicked++;
    });
    return clicked;
  }

  function selectMaxScoreViaNumeric() {
    const out = [];
    document.querySelectorAll('li, span, a, button, div, label, td').forEach((el) => {
      if (isPanelEl(el) || el.childElementCount > 0) return;
      const t = (el.textContent || '').trim();
      if (!/^\d{1,3}(\.\d+)?$/.test(t)) return;
      const v = parseFloat(t);
      if (v < 0 || v > 100) return;
      const cs = getComputedStyle(el);
      if (el.tagName !== 'A' && el.tagName !== 'BUTTON' && el.tagName !== 'LI' && el.tagName !== 'LABEL' &&
        cs.cursor !== 'pointer' && !el.hasAttribute('onclick')) return;
      out.push({ el, v });
    });

    const groups = new Map();
    out.forEach((o) => {
      const p = o.el.parentElement;
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(o);
    });
    let clicked = 0;
    groups.forEach((list) => {
      const max = list.reduce((a, b) => (b.v > a.v ? b : a));
      try { max.el.click(); clicked++; } catch (e) { /* ignore */ }
    });
    return clicked;
  }

  function selectMaxScore() {
    const viaRadio = selectMaxScoreViaRadio();
    if (viaRadio) return viaRadio;
    return selectMaxScoreViaNumeric();
  }

  function fillComments(text) {
    const els = Array.from(
      document.querySelectorAll("textarea.j-textarea.inputtxt, textarea.inputtxt, textarea, [contenteditable='true']")
    ).filter((el) => !isPanelEl(el));
    let n = 0;
    els.forEach((el) => {
      if (el.tagName === 'TEXTAREA') {
        el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        el.textContent = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      n++;
    });
    return n;
  }

  function findSubmitBtn() {
    return document.querySelector('a.j-submitbtn') ||
      document.querySelector('.j-submitbtn') ||
      Array.from(document.querySelectorAll('a,button')).find((el) => {
        if (isPanelEl(el)) return false;
        const t = (el.textContent || '').trim();
        return /^提交批阅$|^提交评分$|^提交$|^确认提交$|^提交作业$/.test(t);
      }) || null;
  }

  function clickSubmit() {
    const btn = findSubmitBtn();
    if (!btn) return false;
    try { btn.click(); return true; } catch (e) { return false; }
  }

  function findNextControl() {
    const bySel = Array.from(document.querySelectorAll('a.j-gotonext, .j-gotonext'))
      .find((el) => !isPanelEl(el) && isVisible(el));
    if (bySel) return bySel;
    return Array.from(document.querySelectorAll('a,button')).find((el) => {
      if (isPanelEl(el) || !isVisible(el)) return false;
      return /下一份|下一条|下一页|继续批阅|继续评分|继续评估|下一个/.test((el.textContent || '').trim());
    }) || null;
  }

  function answerKey() {
    let s = '';
    document.querySelectorAll('.j-answer').forEach((el) => {
      s += (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160) + '|';
    });
    return s.slice(0, 600);
  }

  function isReviewFinished() {
    const bodyText = document.body ? document.body.innerText : '';
    return /批阅完成|已全部批阅|没有更多|暂无待批|把机会留给其他小伙伴/.test(bodyText);
  }

  function submittedSuccessfully(mode) {
    const text = document.body.innerText || '';
    const selfOk = /恭喜你完成自评|完成自评|自评.{0,6}(成功|完成)/.test(text);
    const peerOk = /恭喜你[^。]{0,20}提交|已经提交了?.{0,6}(评分|作业)|提交成功/.test(text);
    const formGone = !findSubmitBtn() || (document.querySelectorAll('.j-answer').length === 0);
    const ok = mode === 'self' ? (selfOk || peerOk || formGone) : (peerOk || selfOk);
    const finished = mode === 'self' ? (selfOk || formGone) : isReviewFinished();
    return { ok: ok || finished, next: mode === 'peer' && !!findNextControl(), finished };
  }

  function goBackToList() {
    const candidates = Array.from(document.querySelectorAll('a,button,div'));
    const target = candidates.find((el) =>
      !isPanelEl(el) && isVisible(el) && el.childElementCount === 0 &&
      /返回.*互评列表|返回.*列表/.test((el.textContent || '').trim()));
    if (target) {
      try { target.click(); return true; } catch (e) { return false; }
    }
    return false;
  }

  function onListPage() {
    const t = document.body ? document.body.innerText : '';
    return /继续进行互评|你的评分|作业 列表/.test(t) &&
      document.querySelectorAll('.j-answer').length === 0;
  }

  async function ensureOnList() {
    if (onListPage()) {
      await sleep(800);
      return true;
    }
    goBackToList();
    const back = await waitFor(() => onListPage() ? true : null, 8000);
    if (!back) return false;
    await sleep(2500);
    return true;
  }

  async function enterEval(selector, matchText, label, retries) {
    retries = retries || 3;
    await sleep(600);
    for (let attempt = 0; attempt < retries; attempt++) {
      const btns = Array.from(document.querySelectorAll(selector))
        .filter((el) => isVisible(el) && !isPanelEl(el));
      let btn = btns[0];
      if (matchText) {
        btn = btns.find((el) => matchText.test((el.textContent || '').trim())) || btn;
      }
      if (!btn) {
        await waitFor(() => Array.from(document.querySelectorAll(selector))
          .some((el) => isVisible(el) && !isPanelEl(el)) ? true : null, 1500);
        const appeared = Array.from(document.querySelectorAll(selector))
          .find((el) => isVisible(el) && !isPanelEl(el));
        if (!appeared) continue;
        btn = appeared;
      }
      try { btn.click(); } catch (e) { /* retry below */ }
      const entered = await waitFor(() => {
        const ans = document.querySelectorAll('.j-answer').length > 0;
        const radios = Array.from(document.querySelectorAll("input[type='radio']"))
          .some((r) => !isPanelEl(r) && !isNaN(parseFloat(r.value)));
        return (ans || radios) ? true : null;
      }, 12000);
      if (entered) return true;
      await sleep(800);
    }
    return false;
  }

  function enterPeerEval() {
    return enterEval('a.j-evabtn, .j-evabtn', /继续进行互评|继续互评|开始互评/, '互评', 3);
  }

  function enterSelfEval() {
    return enterEval('a.j-selfevabtn, .j-selfevabtn', /点击自评|自评/, '自评', 3);
  }

  async function reviewOne(fillOnly, mode, comment) {
    mode = mode || 'peer';
    selectMaxScore();
    fillComments(comment || '优秀，完成度很高。');

    if (fillOnly) return true;

    const keyBefore = answerKey();
    let ok = clickSubmit();
    if (!ok) {
      await sleep(2000);
      ok = clickSubmit();
    }
    if (!ok) return false;

    const confirmation = await waitFor(() => {
      const s = submittedSuccessfully(mode);
      if (s.ok || s.next) return s;
      return null;
    }, CONFIG.submitWait);
    if (!confirmation) return false;
    if (confirmation.finished) {
      state.running = false;
      return true;
    }
    if (mode === 'self') return true;

    const next = findNextControl();
    if (next) {
      try { next.click(); } catch (e) { /* wait below */ }
    }
    const loaded = await waitFor(() => {
      const k = answerKey();
      return k && k !== keyBefore ? k : null;
    }, CONFIG.submitWait);
    if (!loaded) {
      await waitFor(() => {
        const k = answerKey();
        return k ? k : null;
      }, 5000);
    }
    return true;
  }

  async function runBatch(count, mode, fillOnly, comment) {
    let done = 0;
    let noProgress = 0;
    for (let i = 0; i < count && state.running; i++) {
      if (i >= CONFIG.maxLoop) break;
      let ok = false;
      try { ok = await reviewOne(fillOnly, mode, comment); } catch (e) { ok = false; }
      if (!ok) {
        noProgress++;
        if (noProgress >= 3) break;
        await sleep(1500);
        continue;
      }
      noProgress = 0;
      done++;
      if (i < count - 1 && state.running) {
        await sleep(CONFIG.minDelay + Math.random() * (CONFIG.maxDelay - CONFIG.minDelay));
      }
    }
    return done;
  }

  function detectPage() {
    const list = onListPage();
    const hasAnswers = document.querySelectorAll('.j-answer').length > 0;
    const hasRadios = Array.from(document.querySelectorAll("input[type='radio']"))
      .some((r) => !isNaN(parseFloat(r.value)));
    return { list, eval: hasAnswers || hasRadios, finished: isReviewFinished() };
  }

  async function runReview(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const mode = o.mode === 'self' ? 'self' : (o.mode === 'both' ? 'both' : 'peer');
    const peerCount = Math.max(0, Number.isFinite(Number(o.peerCount)) ? Math.trunc(Number(o.peerCount)) : 5);
    const selfCount = Math.max(0, Number.isFinite(Number(o.selfCount)) ? Math.trunc(Number(o.selfCount)) : 1);
    const comment = typeof o.comment === 'string' && o.comment.trim() ? o.comment : '优秀，完成度很高。';
    const fillOnly = o.fillOnly === true;
    const goBack = o.goBack !== false;
    const result = {
      ok: false, mode, peer: 0, self: 0,
      requested: { peer: peerCount, self: selfCount },
      finished: false, error: null
    };
    state.running = true;
    state.noProgress = 0;
    try {
      if (mode === 'peer' || mode === 'both') {
        if (peerCount > 0) {
          if (!(await ensureOnList())) throw new Error('not-on-review-list');
          if (!(await enterPeerEval())) throw new Error('enter-peer-failed');
          result.peer = await runBatch(peerCount, 'peer', fillOnly, comment);
        }
      }
      if (mode === 'self' || mode === 'both') {
        if (selfCount > 0) {
          if (!(await ensureOnList())) throw new Error('not-on-review-list');
          if (!(await enterSelfEval())) throw new Error('enter-self-failed');
          result.self = await runBatch(selfCount, 'self', fillOnly, comment);
        }
      }
      if (goBack) await ensureOnList();
      result.finished = isReviewFinished();
      const peerOk = mode === 'self' || peerCount === 0 || result.peer >= peerCount;
      const selfOk = mode === 'peer' || selfCount === 0 || result.self >= selfCount;
      result.ok = peerOk && selfOk;
      result.done = result.peer + result.self;
      state.lastResult = result;
      return result;
    } catch (e) {
      result.error = String((e && e.message) || e);
      result.done = result.peer + result.self;
      state.lastResult = result;
      return result;
    } finally {
      state.running = false;
    }
  }

  window.__moocReviewHelper = {
    version: '3.5.0-headless',
    detectPage,
    onListPage,
    isReviewFinished,
    selectMaxScore,
    fillComments,
    findSubmitBtn,
    runReview,
    state
  };
})();
