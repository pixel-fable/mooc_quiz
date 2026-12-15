(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  class Hud {
    constructor(engine) {
      this.engine = engine;
      this.host = null;
      this.shadow = null;
      this.mounted = false;
    }

    mount() {
      if (this.mounted) return;
      if (!document.body) {
        document.addEventListener('DOMContentLoaded', () => this.mount(), { once: true });
        return;
      }

      const host = document.createElement('div');
      host.setAttribute('data-quiz-automation-hud', '');
      host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;pointer-events:none;';
      const shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : null;
      if (!shadow) return;

      shadow.innerHTML = `
        <style>
          :host { all: initial; }
          .panel {
            width: 280px;
            pointer-events: auto;
            font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            color: #e8eef8;
            background: rgba(12, 18, 30, .94);
            border: 1px solid rgba(120, 170, 255, .28);
            border-radius: 12px;
            box-shadow: 0 12px 40px rgba(0, 0, 0, .35);
            overflow: hidden;
          }
          .head {
            display: flex;
            align-items: center;
            gap: 7px;
            padding: 9px 11px;
            background: rgba(255, 255, 255, .04);
            font-weight: 700;
            font-size: 12px;
          }
          .dot { width: 8px; height: 8px; border-radius: 50%; background: #5ee08b; box-shadow: 0 0 10px #5ee08b; }
          .panel.paused .dot { background: #ffc857; box-shadow: 0 0 10px #ffc857; }
          .panel.waiting .dot { background: #4c8dff; box-shadow: 0 0 10px #4c8dff; }
          .panel.stopped .dot { background: #ff6b6b; box-shadow: 0 0 10px #ff6b6b; }
          .preset { margin-left: auto; opacity: .6; font-weight: 500; }
          .q { padding: 8px 11px 0; color: #b8c7dd; min-height: 32px; max-height: 54px; overflow: hidden; }
          .stats { padding: 6px 11px 8px; color: #8fa3bf; font-variant-numeric: tabular-nums; }
          .bar { height: 3px; background: rgba(255,255,255,.08); }
          .bar > i { display:block; height: 100%; width: 0; background: linear-gradient(90deg,#4c8dff,#5ee08b); transition: width .25s linear; }
          .actions { display: flex; gap: 8px; padding: 9px 11px; border-top: 1px solid rgba(255,255,255,.07); }
          button {
            flex: 1; border: 0; border-radius: 7px; padding: 7px 8px; cursor: pointer;
            font: inherit; font-weight: 600; color: #e8eef8; background: rgba(255,255,255,.09);
          }
          button:hover { background: rgba(255,255,255,.16); }
          button.stop { color: #ffd7d7; background: rgba(255, 90, 90, .18); }
          button:disabled { opacity: .4; cursor: default; }
        </style>
        <div class="panel">
          <div class="head"><span class="dot"></span><span>Quiz Automation</span><span class="preset"></span></div>
          <div class="q">等待开始…</div>
          <div class="stats">0 题 · 0 命中 · 0 跳过</div>
          <div class="bar"><i></i></div>
          <div class="actions">
            <button data-action="pause">暂停</button>
            <button data-action="stop" class="stop">停止</button>
          </div>
        </div>`;

      this.host = host;
      this.shadow = shadow;
      this.panel = shadow.querySelector('.panel');
      this.qEl = shadow.querySelector('.q');
      this.statsEl = shadow.querySelector('.stats');
      this.presetEl = shadow.querySelector('.preset');
      this.barEl = shadow.querySelector('.bar > i');
      this.pauseBtn = shadow.querySelector('[data-action="pause"]');
      this.stopBtn = shadow.querySelector('[data-action="stop"]');

      this.pauseBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (this.engine.state === 'paused') this.engine.resume();
        else this.engine.pause();
      });
      this.stopBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.engine.stop('HUD stop button');
      });

      document.body.appendChild(host);
      this.mounted = true;
      this.update();
    }

    update() {
      if (!this.mounted) return;
      const engine = this.engine;
      const status = engine.status();
      const total = engine.config.maxQuestions || 1;
      this.panel.classList.toggle('paused', status.state === 'paused');
      this.panel.classList.toggle('waiting', status.state === 'waiting');
      this.panel.classList.toggle('stopped', status.state === 'stopped');
      this.presetEl.textContent = engine.preset || '';
      this.qEl.textContent = status.state === 'waiting'
        ? '等待答案：' + U.short(status.manualQuestion || status.lastQuestion, 58)
        : status.lastQuestion ? U.short(status.lastQuestion, 72) : '等待题目…';
      this.statsEl.textContent = status.state === 'waiting'
        ? '在控制台执行 submitManualAnswer(\'A\') 继续'
        : status.step + ' 题 · ' + status.matches + ' 命中 · ' + status.misses + ' 跳过 · ' + status.clicks + ' 点击';
      this.barEl.style.width = Math.min(100, (status.step / total) * 100) + '%';
      this.pauseBtn.textContent = status.state === 'paused' ? '继续' : '暂停';
      this.pauseBtn.disabled = status.state === 'stopped' || status.state === 'waiting';
      this.stopBtn.disabled = status.state === 'stopped';
    }

    destroy() {
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      this.shadow = null;
      this.mounted = false;
    }
  }

  QA.Hud = Hud;
})();
