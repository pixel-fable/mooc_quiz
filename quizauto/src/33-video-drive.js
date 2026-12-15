/* ============================================================
   33-video-drive.js — 视频/音频进度驱动

   核心思路（抄自 HomeworkKiller4BJTU 的做法，比开倍速稳）：
     找 <video>/<audio> → 读 duration → currentTime 跳到末尾前 1~2 秒
     → play() → 轮询 currentTime 直到 ended 或接近 duration

   为什么不用 playbackRate=16：
     平台对倍速常有上限校验，也会看 play/timeupdate 的事件序列；
     "直接拖到接近末尾再让它自然播完"更不容易被判异常。
   ============================================================ */
(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');
  const U = QA.util;

  const DEFAULTS = {
    toRatio: 0.98,          // 跳到 duration * 0.98
    tailSeconds: 2,         // 距离结束留几秒
    perVideoTimeoutMs: 60000,
    pollMs: 400,
    muted: true,
    playbackRate: 1,
    playAll: true
  };

  class VideoDrive {
    constructor(options) {
      this.config = U.deepMerge(DEFAULTS, options || {});
      this.logs = [];
      this.state = 'idle';
    }

    log(message) {
      this.logs.push({ t: new Date().toISOString(), message: String(message) });
      console.info('[VideoDrive]', message);
      return this;
    }

    /** 页面上所有媒体元素（含 iframe 内的一层） */
    media() {
      const out = U.toArray(document.querySelectorAll('video, audio')).filter(el => el.getClientRects().length);
      // 同源 iframe 里也找一层
      U.toArray(document.querySelectorAll('iframe')).forEach(fr => {
        try {
          const d = fr.contentDocument;
          if (d) U.toArray(d.querySelectorAll('video, audio')).forEach(el => out.push(el));
        } catch (_) {}
      });
      return out;
    }

    report(el, index) {
      return {
        index: index,
        tag: el.tagName.toLowerCase(),
        duration: Number(el.duration) || 0,
        currentTime: Number(el.currentTime) || 0,
        paused: !!el.paused,
        ended: !!el.ended,
        readyState: el.readyState
      };
    }

    async drive(el, index) {
      const cfg = this.config;
      const d = Number(el.duration);
      if (!Number.isFinite(d) || d <= 0) {
        this.log(`#${index} 没有 duration（可能还没加载），跳过`);
        return { index, ok: false, reason: 'no-duration' };
      }

      // 目标时间：距结尾留 tailSeconds，但至少是 0
      const target = Math.max(0, Math.min(d * cfg.toRatio, d - cfg.tailSeconds));
      const before = Number(el.currentTime) || 0;

      try {
        el.muted = cfg.muted;
        if (cfg.playbackRate && cfg.playbackRate !== 1) el.playbackRate = cfg.playbackRate;
        el.currentTime = target;
        const p = el.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) {
        this.log(`#${index} 设置或播放失败：${e && e.message}`);
      }

      const started = Date.now();
      while (Date.now() - started < cfg.perVideoTimeoutMs) {
        await new Promise(r => setTimeout(r, cfg.pollMs));
        const ct = Number(el.currentTime) || 0;
        if (el.ended || ct >= d - 0.35) {
          this.log(`#${index} 完成：${before.toFixed(1)}s → ${ct.toFixed(1)}s / ${d.toFixed(1)}s`);
          return { index, ok: true, duration: d, from: before, to: ct };
        }
        // 卡住（暂停/加载）就再推一把
        if (el.paused && !el.ended) {
          try { const p2 = el.play(); if (p2 && p2.catch) p2.catch(() => {}); } catch (_) {}
        }
      }
      const ct = Number(el.currentTime) || 0;
      this.log(`#${index} 超时：停在 ${ct.toFixed(1)}s / ${d.toFixed(1)}s`);
      return { index, ok: false, reason: 'timeout', duration: d, to: ct };
    }

    async run() {
      this.state = 'running';
      // 顺手开弹题拦截（模块 34，移植自 ChinaMOOC-Auto / MIT）
      try { if (QA.popupGuard && QA.popupGuard.start) QA.popupGuard.start(); } catch (_) {}
      const list = this.media();
      this.log(`找到 ${list.length} 个媒体元素`);
      const results = [];
      if (!list.length) {
        this.state = 'stopped';
        return { total: 0, results: [] };
      }
      const targets = this.config.playAll ? list : [list[0]];
      for (let i = 0; i < targets.length; i++) {
        results.push(await this.drive(targets[i], i));
      }
      this.state = 'stopped';
      const ok = results.filter(r => r.ok).length;
      this.log(`结束：${ok}/${results.length} 个跑到末尾`);
      return { total: results.length, ok: ok, results: results };
    }

    status() { return { state: this.state, logs: this.logs.slice() }; }
  }

  QA.VideoDrive = VideoDrive;
  QA.startVideo = options => {
    const v = new VideoDrive(options);
    QA.currentVideo = v;
    v.run();
    return v;
  };
})();
