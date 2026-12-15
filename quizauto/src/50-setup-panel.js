(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;
  const MAX_BYTES = 5 * 1024 * 1024;
  const MAX_ENTRIES = 5000;

  class SetupPanel {
    constructor(options) {
      this.options = options || {};
      this.host = null;
      this.shadow = null;
      this.timer = null;
      this.lastBank = null;
      this.lastData = null;
    }

    open() {
      if (this.host) {
        this.host.style.display = '';
        return this;
      }
      if (!document.body) {
        document.addEventListener('DOMContentLoaded', () => this.open(), { once: true });
        return this;
      }

      const host = document.createElement('div');
      host.setAttribute('data-quiz-automation-setup', '');
      host.style.cssText = 'position:fixed;left:16px;top:16px;z-index:2147483646;';
      const shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : null;
      if (!shadow) return this;

      const example = QA.data && QA.data.example ? JSON.stringify(QA.data.example, null, 2) : '';
      shadow.innerHTML = `
        <style>
          :host { all: initial; }
          .panel {
            width: 560px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px);
            overflow: auto; box-sizing: border-box;
            font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            color: #172033; background: #fff; border: 1px solid #d8e0ec;
            border-radius: 14px; box-shadow: 0 16px 50px rgba(0,0,0,.22);
          }
          .head { display:flex; align-items:center; gap:8px; padding:13px 16px; border-bottom:1px solid #e8edf5; }
          .head b { font-size:14px; }
          .head .close { margin-left:auto; border:0; background:transparent; font-size:20px; cursor:pointer; color:#667085; }
          .body { padding:14px 16px; }
          .row { display:flex; gap:9px; align-items:center; margin:9px 0; }
          .row label { width:78px; color:#475467; flex:none; }
          select, textarea, input[type=text] { box-sizing:border-box; border:1px solid #cfd8e6; border-radius:8px; padding:8px 10px; font:inherit; color:#172033; background:#fff; }
          textarea { width:100%; min-height:220px; resize:vertical; font:12px/1.5 ui-monospace, Consolas, monospace; }
          .actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; }
          button { border:1px solid #cfd8e6; border-radius:8px; padding:8px 12px; background:#fff; font:inherit; font-weight:600; cursor:pointer; }
          button.primary { background:#1d4ed8; border-color:#1d4ed8; color:#fff; }
          button.danger { color:#b42318; }
          button:disabled { opacity:.45; cursor:default; }
          .status { margin-top:10px; padding:9px 10px; border-radius:8px; background:#f5f7fb; color:#475467; white-space:pre-wrap; }
          .status.ok { background:#ecfdf3; color:#027a48; }
          .status.err { background:#fef3f2; color:#b42318; }
          .hint { color:#667085; font-size:12px; margin-top:8px; }
          .manual { display:flex; gap:8px; margin-top:10px; }
          .manual input { flex:1; }
          .hidden { display:none; }
        </style>
        <div class="panel">
          <div class="head"><b>QuizAutomation · 题库</b><span class="hint">本地解析，不上传</span><button class="close" title="关闭">×</button></div>
          <div class="body">
            <div class="row"><label>模式</label>
              <select class="mode">
                <option value="skip">全自动（未匹配跳过）</option>
                <option value="strict">严格（未匹配暂停）</option>
                <option value="manual">人工/外部答案</option>
              </select>
              <label style="width:auto;margin-left:8px">节奏</label>
              <select class="preset">
                <option value="fast">fast</option>
                <option value="balanced">balanced</option>
                <option value="stealth">stealth</option>
              </select>
            </div>
            <div class="row"><label>题库 JSON</label><input type="file" class="file" accept=".json,.txt,application/json,text/plain"></div>
            <textarea class="data" spellcheck="false" placeholder='{"题干": "A"}'></textarea>
            <div class="actions">
              <button class="validate">校验题库</button>
              <button class="load-example">载入示例</button>
              <button class="start primary">开始全自动</button>
              <button class="stop danger">停止</button>
            </div>
            <div class="manual hidden"><input type="text" class="answer" placeholder="人工答案，如 A 或 ABD"><button class="submit">提交答案</button></div>
            <div class="status">等待题库。</div>
            <div class="hint">支持对象或数组；多选写 ABD；判断题写 Y/N。数据只在当前页面内存中。</div>
          </div>
        </div>`;

      this.host = host;
      this.shadow = shadow;
      this.panel = shadow.querySelector('.panel');
      this.mode = shadow.querySelector('.mode');
      this.preset = shadow.querySelector('.preset');
      this.file = shadow.querySelector('.file');
      this.data = shadow.querySelector('.data');
      this.statusEl = shadow.querySelector('.status');
      this.manualEl = shadow.querySelector('.manual');
      this.answerEl = shadow.querySelector('.answer');
      this.startBtn = shadow.querySelector('.start');
      this.stopBtn = shadow.querySelector('.stop');
      this.validateBtn = shadow.querySelector('.validate');
      this.exampleBtn = shadow.querySelector('.load-example');
      this.submitBtn = shadow.querySelector('.submit');

      if (example) this.data.value = example;
      shadow.querySelector('.close').addEventListener('click', () => this.close());
      this.validateBtn.addEventListener('click', () => this.validate());
      this.exampleBtn.addEventListener('click', () => {
        if (example) {
          this.data.value = example;
          this.setStatus('已载入示例题库。', 'ok');
        }
      });
      this.startBtn.addEventListener('click', () => this.start());
      this.stopBtn.addEventListener('click', () => {
        if (QA.current) QA.current.stop('SetupPanel stop');
        this.setStatus('已停止。');
      });
      this.submitBtn.addEventListener('click', () => this.submitManual());
      this.answerEl.addEventListener('keydown', event => {
        if (event.key === 'Enter') this.submitManual();
      });
      this.file.addEventListener('change', () => this.readFile());

      document.body.appendChild(host);
      this.timer = setInterval(() => this.refresh(), 500);
      this.refresh();
      return this;
    }

    close() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      this.shadow = null;
    }

    setStatus(text, kind) {
      this.statusEl.textContent = text;
      this.statusEl.className = 'status' + (kind ? ' ' + kind : '');
    }

    readFile() {
      const file = this.file.files && this.file.files[0];
      if (!file) return;
      if (file.size > MAX_BYTES) {
        this.setStatus('文件超过 5 MB 限制。', 'err');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        this.data.value = String(reader.result || '');
        this.validate();
      };
      reader.onerror = () => this.setStatus('文件读取失败。', 'err');
      reader.readAsText(file, 'utf-8');
    }

    parse() {
      const text = String(this.data.value || '').trim();
      if (!text) throw new Error('题库为空');
      if (text.length > MAX_BYTES) throw new Error('题库超过 5 MB 限制');
      let data;
      try {
        data = JSON.parse(text);
      } catch (err) {
        throw new Error('JSON 解析失败：' + err.message);
      }
      if (!data || typeof data !== 'object') throw new Error('题库必须是对象或数组');

      const check = value => {
        if (!value || typeof value !== 'object') return;
        Object.keys(value).forEach(key => {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            throw new Error('题库包含禁止的键：' + key);
          }
          check(value[key]);
        });
      };
      check(data);

      const bank = new QA.QuestionBank(data, { fuzzyThreshold: 0.72 });
      if (!bank.size) throw new Error('没有解析到有效题目');
      if (bank.size > MAX_ENTRIES) throw new Error('题目数量超过 ' + MAX_ENTRIES);
      return { data: data, bank: bank };
    }

    validate() {
      try {
        const parsed = this.parse();
        this.lastData = parsed.data;
        this.lastBank = parsed.bank;
        const stats = parsed.bank.stats();
        this.setStatus('解析成功：' + stats.size + ' 题，多选 ' + stats.multi + ' 题。\n可以开始全自动。', 'ok');
        return parsed;
      } catch (err) {
        this.lastData = null;
        this.lastBank = null;
        this.setStatus(err.message, 'err');
        return null;
      }
    }

    start() {
      const mode = this.mode.value;
      let parsed;
      if (mode === 'manual' && !String(this.data.value || '').trim()) {
        parsed = { data: {}, bank: new QA.QuestionBank({}) };
      } else {
        parsed = this.validate();
      }
      if (!parsed) return;
      if (QA.current) QA.current.stop('SetupPanel restart');
      const config = {
        onMiss: mode === 'skip' ? 'skip' : 'pause',
        noSubmit: true,
        hud: true
      };
      if (mode === 'manual') {
        config.onMiss = 'pause';
        config.manualTimeoutMs = 0;
      }

      const engine = QA.start({
        preset: this.preset.value,
        adapter: 'legacyExam',
        data: parsed.data,
        provider: mode === 'manual' ? 'manual' : 'bank',
        hud: true,
        config: config
      });
      this.engine = engine;
      this.setStatus('已启动。模式：' + mode + '，题库：' + parsed.bank.size + ' 题。', 'ok');
      this.refresh();
    }

    submitManual() {
      if (!QA.current || QA.current.state !== 'waiting') {
        this.setStatus('当前没有等待人工答案的题目。', 'err');
        return;
      }
      const value = String(this.answerEl.value || '').trim();
      if (!value) return;
      if (QA.current.submitManualAnswer(value)) {
        this.answerEl.value = '';
        this.setStatus('已提交人工答案：' + value, 'ok');
      } else {
        this.setStatus('答案格式无效，请输入 A、ABD 或 Y/N。', 'err');
      }
    }

    refresh() {
      if (!this.host) return;
      const engine = QA.current;
      const waiting = !!(engine && engine.state === 'waiting');
      this.manualEl.classList.toggle('hidden', !waiting);
      this.startBtn.disabled = false;
      this.stopBtn.disabled = !engine || engine.state === 'stopped';
      if (waiting) {
        this.setStatus('等待人工答案：' + U.short(engine.status().manualQuestion, 80), 'ok');
      }
    }
  }

  QA.SetupPanel = SetupPanel;
  QA.openSetup = options => {
    if (!QA._setupPanel) QA._setupPanel = new SetupPanel(options);
    return QA._setupPanel.open();
  };
  QA.closeSetup = () => {
    if (QA._setupPanel) QA._setupPanel.close();
    QA._setupPanel = null;
  };
})();
