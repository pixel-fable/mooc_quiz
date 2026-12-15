/* ============================================================
   37-safe-click.js —— 可操作性校验 + 精确点击
   
   短板来源（用户批评点）：之前直接算坐标就点，从不验证"这个点到底命中谁"，
   于是「并发限制」弹窗以 ux-modal-fadeOut 常驻时，所有点击都被吞掉而我毫不知情。

   参照 GitHub 成熟实现（思路借鉴，未复制代码）：
     - Playwright 的 actionability checks：
       visible → stable → receives events → enabled；
       其中 "receives events" 就是用 elementFromPoint 做命中测试，被遮挡则等待/重试
       https://playwright.dev/docs/actionability
     - Puppeteer 的 ElementHandle.click 会先 scrollIntoViewIfNeeded 再校验

   本模块提供的保证：
       click(el) 只有在「命中测试通过」时才真正派发事件；
       不通过就用 dismissBlockers() 清障并重试，最多 N 次；
       每次都把"这一下点到了谁"记进 log，绝不再静默失败。
   ============================================================ */
(() => {
  'use strict';
  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');

  const LOG = [];
  const log = (m, d) => {
    const line = { t: Date.now(), msg: String(m), detail: d };
    LOG.push(line);
    if (LOG.length > 300) LOG.shift();
    try { console.info('[SafeClick]', m, d || ''); } catch (_) {}
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  /** 命中测试：这个坐标到底命中谁 */
  function hitTest(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      el,
      tag: el.tagName,
      cls: (el.className || '').toString().slice(0, 60),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      modal: !!(el.closest && el.closest('.ux-modal, [class*="modal"], [class*="mask"], [class*="overlay"]'))
    };
  }

  /** 目标中心点是否真的能被目标（或其后代/祖先）接收 */
  function isClickable(target, hit) {
    if (!target || !hit || !hit.el) return false;
    return target === hit.el || target.contains(hit.el) || hit.el.contains(target);
  }

  /** 清障：优先点真正的「确定」，其次把模态整个摘掉 */
  async function dismissBlockers(maxRounds) {
    const rounds = maxRounds || 3;
    let acted = 0;
    for (let i = 0; i < rounds; i++) {
      // 1) 有真正的确定按钮就点它（叶子节点，命中最稳）
      const okBtn = document.querySelector('.ux-modal-btn, .ux-modal-ok, .u-btn, button');
      const btns = [].slice.call(document.querySelectorAll('.ux-modal-btn, .ux-modal-ok, .u-btn, button'))
        .filter(b => b.getClientRects().length && b.children.length === 0 &&
          /^(确定|好的|知道了|关闭|OK)$/i.test((b.innerText || '').trim()));
      if (btns.length) {
        const b = btns[0];
        const r = b.getBoundingClientRect();
        const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
        const hit = hitTest(x, y);
        if (hit && isClickable(b, hit)) {
          b.click();
          log('点了弹窗确定按钮', { text: (b.innerText || '').trim() });
          acted++;
          await sleep(350);
          continue;
        }
      }
      // 2) 兜底：把这个模态彻底移出命中层
      const modals = [].slice.call(document.querySelectorAll('.ux-modal'))
        .filter(m => m.getClientRects().length > 0 || getComputedStyle(m).display !== 'none');
      if (modals.length) {
        modals.forEach(m => {
          try {
            m.style.setProperty('display', 'none', 'important');
            m.style.setProperty('pointer-events', 'none', 'important');
          } catch (_) {}
        });
        log('强制隐藏模态', { count: modals.length, text: (modals[0].innerText || '').replace(/\s+/g, ' ').slice(0, 40) });
        acted++;
        await sleep(250);
        continue;
      }
      break;
    }
    return acted;
  }

  /**
   * 精确点击：校验 → 清障 → 重试 → 派发 → 复核
   * @param {Element} target
   * @param {object} opts { retries=4, verify=fn, useRealMouse=false }
   */
  async function click(target, opts) {
    const o = Object.assign({ retries: 4, verify: null }, opts || {});
    if (!target) { log('目标为空'); return false; }

    for (let i = 0; i < o.retries; i++) {
      try { target.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
      await sleep(250);

      const r = target.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) { log('目标无尺寸', { rect: [r.width, r.height] }); return false; }
      const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      const hit = hitTest(x, y);

      if (isClickable(target, hit)) {
        target.click();
        log('点击成功（命中校验通过）', { x, y, hit: hit && hit.tag + '.' + hit.cls });
        if (o.verify) {
          const ok = await o.verify();
          log(ok ? '状态复核通过' : '状态复核未通过', { ok });
          if (ok) return true;
        } else {
          return true;
        }
        await sleep(300);
        continue;
      }

      log('被遮挡，准备清障', { 目标: (target.innerText || '').slice(0, 20), 命中: hit && (hit.tag + '.' + hit.cls), 命中文字: hit && hit.text, modal: hit && hit.modal });
      const acted = await dismissBlockers(3);
      if (!acted) { log('清障无动作，放弃'); return false; }
      await sleep(300);
    }
    log('重试次数用尽');
    return false;
  }

  /** 按文字找叶子元素并安全点击 */
  async function clickText(text, opts) {
    const o = Object.assign({ exact: true, maxLen: 40 }, opts || {});
    const cands = [].slice.call(document.querySelectorAll('a,button,span,div,li,h3,h4,label'))
      .filter(e => {
        if (!e.getClientRects().length) return false;
        if (e.children.length > 0) return false;
        const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > o.maxLen) return false;
        return o.exact ? t === text : t.indexOf(text) !== -1;
      });
    if (!cands.length) { log('找不到文字目标：' + text); return false; }
    return click(cands[0], opts);
  }

  QA.safeClick = {
    click: click,
    clickText: clickText,
    hitTest: hitTest,
    dismissBlockers: dismissBlockers,
    logs: () => LOG.slice(),
    clearLogs: () => { LOG.length = 0; }
  };
  QA.currentSafeClick = QA.safeClick;
  log('注册完成');
})();
