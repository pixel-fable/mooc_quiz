// ==UserScript==
// @name         DSH 指标悬浮 HUD
// @namespace    http://127.0.0.1/dsh-hud
// @version      1.0.0
// @description  在页面顶部悬浮显示当前 DSH 会话的成功率、连续失败、弯路簇
// @author       local
// @match        http://127.0.0.1:*/*
// @match        *://*.icourse163.org/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  const ENDPOINT = 'http://127.0.0.1:8733/metrics';
  const REFRESH_MS = 4000;

  const bar = document.createElement('div');
  bar.id = 'dsh-hud-bar';
  bar.style.cssText = [
    'position:fixed', 'top:0', 'left:50%', 'transform:translateX(-50%)',
    'z-index:2147483647', 'max-width:96vw', 'overflow:hidden',
    'font:12px/1.5 ui-monospace,Consolas,monospace',
    'background:rgba(17,17,17,.92)', 'color:#e5e5e5',
    'padding:4px 12px', 'border-radius:0 0 10px 10px',
    'box-shadow:0 2px 12px rgba(0,0,0,.45)',
    'display:flex', 'gap:14px', 'align-items:center',
    'pointer-events:auto', 'user-select:none', 'white-space:nowrap'
  ].join(';');
  bar.innerHTML = '<span id="dsh-hud-main">DSH 指标: 连接中…</span>';
  document.documentElement.appendChild(bar);

  const main = () => document.getElementById('dsh-hud-main');
  let collapsed = false;

  function paint(m) {
    if (!m || !m.ok) { main().textContent = 'DSH 指标: 无数据'; return; }
    const rateColor = m.rate >= 20 ? '#f87171' : m.rate >= 10 ? '#fbbf24' : '#4ade80';
    const streakColor = m.currentStreak >= 3 ? '#f87171' : m.currentStreak >= 1 ? '#fbbf24' : '#4ade80';
    const parts = [
      '调用 <b>' + m.total + '</b>',
      '失败 <b style="color:' + rateColor + '">' + m.failed + '</b>',
      '失败率 <b style="color:' + rateColor + '">' + m.rate + '%</b>',
      '连败 <b style="color:' + streakColor + '">' + m.currentStreak + '</b>',
      '最长 <b>' + m.maxStreak + '</b>',
      '弯路簇 <b>' + m.detours + '</b>',
      '速率 <b>' + m.session.slice(-6) + '</b>'
    ];
    const worst = Object.entries(m.byTool || {})
      .map(([k, v]) => ({ k, r: v.calls ? v.fails / v.calls : 0, f: v.fails }))
      .filter(x => x.f > 0).sort((a, b) => b.r - a.r)[0];
    if (worst) parts.push('最差工具 <b style="color:#f87171">' + worst.k + ' ' + Math.round(worst.r * 100) + '%</b>');
    main().innerHTML = 'DSH ' + parts.join(' · ');
  }

  function fetchMetrics() {
    try {
      GM_xmlhttpRequest({
        method: 'GET', url: ENDPOINT, timeout: 8000,
        onload: r => { try { paint(JSON.parse(r.responseText)); } catch (_) { main().textContent = 'DSH 指标: 解析失败'; } },
        onerror: () => { main().textContent = 'DSH 指标: 服务未启动 (node tools/metrics-server.mjs --port=8733)'; },
        ontimeout: () => { main().textContent = 'DSH 指标: 超时'; }
      });
    } catch (_) {
      fetch(ENDPOINT).then(r => r.json()).then(paint).catch(() => { main().textContent = 'DSH 指标: 服务未启动'; });
    }
  }

  // 双击折叠成一个小圆点
  bar.addEventListener('dblclick', () => {
    collapsed = !collapsed;
    bar.style.padding = collapsed ? '2px 6px' : '4px 12px';
    bar.style.opacity = collapsed ? '0.55' : '1';
    if (collapsed) main().textContent = 'DSH';
  });

  fetchMetrics();
  setInterval(fetchMetrics, REFRESH_MS);
})();
