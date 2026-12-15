/* ============================================================
   34-popup-guard.js —— 视频弹题拦截

   来源：移植自 weiy02/ChinaMOOC-Auto  main.js
        https://github.com/weiy02/ChinaMOOC-Auto/blob/main/main.js
        MIT License, © weiy02
        对应原文件约 4720–4900 行（POPUP_GUARD / installPopupGuard /
        sweepQuizOverlays / hideQuizOverlay / resumeAfterGuard）
   修改：包成 QuizAutomation 模块并暴露 start/stop/status；
        选择器与判定逻辑保持原样，只把日志接到 QA 的 log。

   原理（原作者注释，保留）：
     浮层删了平台会再插，但**暂停只发生在打点那一次**——那次没停，后面就不会再停。
     所以劫持 pause：先压住 1.2 秒，期间冒出浮层就判定是弹题、保持播放；
     没冒出来说明是别的暂停（切清晰度/用户手点），补一次真正的 pause。
   ============================================================ */
(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');

  const GUARD = { active: false, installed: false, prevPause: null, observer: null, sweepTimer: null, lastSweepAt: 0, popupSeenAt: 0, hidden: 0, blocked: 0, resumed: 0 };

  const SWEEP_SELECTOR = '[class*="dialog"],[class*="modal"],[class*="popup"],[class*="layer"],[class*="overlay"],[class*="mask"]';
  const log = m => { try { console.info('[PopupGuard]', m); } catch (_) {} };

  const findVideo = () => document.querySelector('video');

  function hideQuizOverlay(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.__marHidden) return false;
    // 不能收掉包着播放器的节点——那等于把播放器一起收掉
    const v = findVideo();
    if (v && el.contains && el.contains(v)) return false;
    const cls = String(el.className || '');
    if (!/dialog|modal|popup|layer|overlay|mask|quiz|question/i.test(cls)) return false;
    try {
      el.style.setProperty('display', 'none', 'important');
      el.__marHidden = true;
    } catch (_) { return false; }
    // 顺手收掉同级的遮罩/背板：它会把鼠标事件全吃掉，后面要点的按钮就点不动
    const parent = el.parentElement;
    if (parent) {
      const kids = parent.children;
      for (let i = 0; i < kids.length; i++) {
        const sib = kids[i];
        if (!sib || sib === el) continue;
        if (!/mask|overlay|backdrop|shadow|modal/i.test(String(sib.className || ''))) continue;
        try { sib.style.setProperty('display', 'none', 'important'); sib.__marHidden = true; } catch (_) {}
      }
    }
    GUARD.hidden++;
    GUARD.popupSeenAt = Date.now();
    return true;
  }

  function sweepQuizOverlays() {
    if (!GUARD.active) return 0;
    const now = Date.now();
    if (now - GUARD.lastSweepAt < 120) return 0;   // 插入高峰时限流，别把主线程占满
    GUARD.lastSweepAt = now;
    let els;
    try { els = document.querySelectorAll(SWEEP_SELECTOR); } catch (_) { return 0; }
    let n = 0;
    for (let i = 0; i < els.length && n < 6; i++) if (hideQuizOverlay(els[i])) n++;
    return n;
  }

  function scheduleSweep() {
    if (GUARD.sweepTimer) return;
    GUARD.sweepTimer = setTimeout(() => { GUARD.sweepTimer = null; sweepQuizOverlays(); }, 100);
  }

  function resumeAfterGuard() {
    const v = findVideo();
    if (!v || !v.paused) return false;
    try {
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
      GUARD.resumed++;
      return true;
    } catch (_) { return false; }
  }

  function install() {
    if (GUARD.installed) return;
    if (typeof HTMLMediaElement === 'undefined' || !HTMLMediaElement.prototype.pause) return;
    GUARD.prevPause = HTMLMediaElement.prototype.pause;
    GUARD.installed = true;

    HTMLMediaElement.prototype.pause = function () {
      if (!GUARD.active) return GUARD.prevPause.apply(this, arguments);
      if (this.paused) return;                    // 已是暂停态，原生也不做事
      const media = this;
      const prevPause = GUARD.prevPause;
      GUARD.blocked++;
      setTimeout(() => {
        try {
          if (!GUARD.active) { prevPause.call(media); return; }
          // 2.5 秒内见过浮层 → 认定这次暂停是弹题干的，作废
          if (Date.now() - GUARD.popupSeenAt < 2500) return;
          if (media.paused) return;
          prevPause.call(media);                  // 别的暂停，恢复原生行为
        } catch (_) {}                            // 播放器可能已被 SPA 换掉
      }, 1200);
      return undefined;
    };
  }

  function start() {
    install();
    GUARD.active = true;
    GUARD.popupSeenAt = 0;
    if (!GUARD.observer && window.MutationObserver) {
      GUARD.observer = new MutationObserver(records => {
        if (!GUARD.active) return;
        for (let i = 0; i < records.length; i++) {
          const added = records[i].addedNodes;
          for (let j = 0; j < added.length; j++) {
            const node = added[j];
            if (!node || node.nodeType !== 1) continue;
            // 只对「看起来像浮层」的新节点扫描，避免整页变动都触发
            if (!/dialog|modal|popup|layer|overlay|mask|question|quiz/i.test(String(node.className || ''))) continue;
            scheduleSweep();
            return;
          }
        }
      });
      try { GUARD.observer.observe(document.body, { childList: true, subtree: true }); }
      catch (_) { GUARD.observer = null; }
    }
    log('已开启：暂停会被压住，浮层出现即收掉');
    scheduleSweep();                              // 进视频时可能已有残留浮层
    return GUARD;
  }

  function stop() {
    GUARD.active = false;
    if (GUARD.observer) { try { GUARD.observer.disconnect(); } catch (_) {} GUARD.observer = null; }
    if (GUARD.sweepTimer) { clearTimeout(GUARD.sweepTimer); GUARD.sweepTimer = null; }
    if (GUARD.installed && GUARD.prevPause) {
      try { HTMLMediaElement.prototype.pause = GUARD.prevPause; } catch (_) {}
      GUARD.installed = false;
    }
    log('已关闭');
    return GUARD;
  }

  QA.popupGuard = { start, stop, sweep: sweepQuizOverlays, resume: resumeAfterGuard, state: GUARD };
})();
