/* ============================================================
   32-mooc-runner.js — 中国大学MOOC（icourse163）整卷批处理 runner

   为什么需要它（两个真实缺口，不是选择器问题）：
     1) 引擎是「逐题翻页」模型：每轮只处理 1 题，靠 adapter.findNext() 翻页。
        而 MOOC 的 Unit Review 是**整卷 20 题同页渲染**，没有「下一题」按钮。
        实测依据：captures/capture_171047.html、capture_164053.html 都是 20 个
        .u-questionItem 同页；latest.json 的整页文本以「提交答案」结尾，无「下一题」。
     2) 引擎只支持「点选项」。MOOC 有填空（Unit 3/6/9 各 10 题、Unit 7 12 题、
        Unit 10 14 题），必须往 textarea 里写字。

   所以这里不继承 Engine，而是**复用它的零件**（QuestionBank / OptionResolver /
   Humanizer / EventBus）另起一个整卷循环。对原框架零改动。

   依赖的 DOM 契约（全部来自真实抓包）：
     题目容器        .u-questionItem
     题号            .position
     题型标签        .qacate  （span.dan=单选 / span.pan=判断或填空）
     题干            .j-richTxt
     选项            .j-choicebox ul.choices li，字母在 .optionPos，input.u-tbi
     判断符号        A=对 → .u-icon-correct，B=错 → .u-icon-wrong
     填空输入        .inputArea textarea.j-textarea.inputtxt
     提交按钮        a.j-submitBtn（文案「提交答案」）
   ============================================================ */
(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');
  const U = QA.util;

  const DIALOG_WORDS = ['并发限制', '请稍后再试', '操作过于频繁', '请求过于频繁', '系统繁忙'];
  const OK_WORDS = ['确定', '知道了', '好', 'OK', '取消'];

  const DEFAULTS = {
    answerDelay: [700, 1400],
    stepDelay: [150, 320],
    fillDelay: [180, 420],
    maxQuestions: 200,
    maxRuntimeMs: 30 * 60 * 1000,
    requireAllMatched: false,
    stopBeforeSubmit: true,
    maxDialogs: 60,
    slowFactor: 1.7,
    maxDelayMs: 3000,
    humanize: {}
  };

  const SEL = {
    item: '.u-questionItem',
    pos: '.position',
    cate: '.qacate',
    stem: '.j-richTxt',
    choices: '.j-choicebox ul.choices li',
    optionPos: '.optionPos',
    input: 'input.u-tbi',
    blank: 'textarea.inputtxt, textarea.j-textarea, .inputArea textarea, .inputArea input[type=text]',
    submit: 'a.j-submitBtn, .j-submitBtn'
  };

  const TYPE_WORDS = {
    blank: '\u586b\u7a7a',    // 填空
    judge: '\u5224\u65ad',    // 判断
    choice: '\u5355\u9009'    // 单选
  };

  class MoocRunner {
    constructor(options) {
      const opts = options || {};
      this.config = U.deepMerge(DEFAULTS, opts.config || {});
      this.bank = new QA.QuestionBank(opts.data || {}, {
        fuzzyThreshold: this.config.fuzzyThreshold || 0.72
      });
      // byNumber: {"1":"C","2":"T"} —— 给按题号组织的题库用（本项目 answer_bank.json 就是）
      this.byNumber = opts.byNumber || null;
      this.resolver = new QA.OptionResolver(this.config.resolver || {});
      this.events = new QA.EventBus();
      this.scheduler = new QA.Scheduler();
      this.humanizer = new QA.Humanizer(this.config.humanize, {
        sleep: ms => this.sleep(ms),
        isActive: () => this.isAlive()
      });
      this.state = 'idle';
      this.stats = { total: 0, matched: 0, filled: 0, missed: 0, clicks: 0, dialogs: 0, verified: 0, startedAt: 0, endedAt: 0 };
      this.misses = [];
      this.rate = this.loadRate();
      this.opTimes = [];
      this.cleanSteps = 0;
      this.logs = [];
      this.on = this.events.on.bind(this.events);
      this.off = this.events.off.bind(this.events);
    }

    /* ---------------- 状态 ---------------- */

    isAlive() {
      return this.state === 'running' || this.state === 'paused';
    }

    log(message, level) {
      const entry = { time: new Date().toISOString(), level: level || 'info', message: String(message) };
      this.logs.push(entry);
      this.events.emit('log', entry);
      if (level === 'error') console.error('[MoocRunner]', entry.message);
      else if (level === 'warn') console.warn('[MoocRunner]', entry.message);
      else console.info('[MoocRunner]', entry.message);
      return entry;
    }

    emit(name, payload) { this.events.emit(name, payload); }

    async sleep(ms) {
      if (!this.isAlive()) throw new QA.CancelledError();
      const ok = await this.scheduler.sleep(ms);
      if (!ok || !this.isAlive()) throw new QA.CancelledError();
      while (this.state === 'paused') {
        await new Promise(r => setTimeout(r, 120));
        if (!this.isAlive()) throw new QA.CancelledError();
      }
    }

    /* ---------------- 读页面 ---------------- */

    listQuestions() {
      const nodes = U.toArray(document.querySelectorAll(SEL.item));
      return nodes.map((el, i) => this.describe(el, i));
    }

    describe(el, index) {
      const posEl = el.querySelector(SEL.pos);
      const no = parseInt(U.textOf(posEl), 10);
      const cateEl = el.querySelector(SEL.cate);
      const cate = U.textOf(cateEl);
      const stemEl = el.querySelector(SEL.stem);

      let type = 'choice';
      if (el.querySelector(SEL.blank)) type = 'blank';
      else if (cate.indexOf(TYPE_WORDS.blank) !== -1) type = 'blank';
      else if (cate.indexOf(TYPE_WORDS.judge) !== -1) type = 'judge';
      else if (cate.indexOf(TYPE_WORDS.choice) !== -1) type = 'choice';
      else type = el.querySelectorAll(SEL.choices).length === 2 ? 'judge' : 'choice';

      return {
        id: String(Number.isFinite(no) ? no : index + 1),
        no: Number.isFinite(no) ? no : index + 1,
        index: index,
        type: type,
        cate: cate,
        text: U.textOf(stemEl),
        element: el,
        titleEl: stemEl
      };
    }

    optionsOf(question) {
      const el = question.element;
      const lis = U.toArray(el.querySelectorAll(SEL.choices));
      return lis.map((li, index) => {
        const posEl = li.querySelector(SEL.optionPos);
        const m = posEl ? U.textOf(posEl).match(/[A-H]/) : null;
        const letter = m ? m[0] : String.fromCharCode(65 + index);
        const input = li.querySelector(SEL.input) || li.querySelector('input');
        const label = li.querySelector('label') || li;
        const iconCorrect = !!li.querySelector('.u-icon-correct');
        const iconWrong = !!li.querySelector('.u-icon-wrong');

        // 判断题：把语义写进 text，这样题库里存 'T'/'F' 也能精确命中；
        // 选择题：把字母写进 value，题库里存 'C' 能靠 value === target 得 1 分。
        let text = U.textOf(li);
        if (question.type === 'judge') {
          if (iconCorrect) text = 'T';
          else if (iconWrong) text = 'F';
          else text = letter === 'A' ? 'T' : 'F';
        }

        return {
          id: letter,
          index: index,
          element: li,
          target: input || label,
          input: input,
          letter: letter,
          text: text,
          value: letter,
          selected: !!(input && input.checked),
          disabled: U.disabled(li) || !!(input && input.disabled)
        };
      });
    }

    blankInput(question) {
      return question.element.querySelector(SEL.blank);
    }

    findSubmit() {
      const list = U.toArray(document.querySelectorAll(SEL.submit)).filter(U.visible);
      return list.length ? list[0] : null;
    }

    /** 页面上是否挂着「并发限制 / 请稍后再试」这类遮挡弹窗 */
    blockingDialog() {
      const t = U.textOf(document.body) || '';
      return DIALOG_WORDS.find(w => t.indexOf(w) !== -1) || '';
    }

    /** 关掉遮挡弹窗：逐个点「确定」，最多 3 轮 */
    async dismissDialog() {
      let clicked = 0;
      for (let round = 0; round < 3; round++) {
        const btns = U.toArray(document.querySelectorAll('.ux-modal-btn, .ux-modal-ok, .u-btn, button, a, span, div'))
          .filter(el => el.getClientRects().length && el.children.length === 0)
          .filter(el => OK_WORDS.indexOf(U.textOf(el)) !== -1);
        if (!btns.length) break;
        try { btns[0].click(); clicked++; } catch (_) {}
        await this.sleep(600);
        if (!this.blockingDialog()) break;
      }
      return clicked;
    }

    /* ---- 速率控制：不猜延迟，直接量"每 10 秒最多做几次操作" ---- */
    loadRate() {
      try {
        const v = Number(localStorage.getItem('mq_rate_v1'));
        if (v >= 1 && v <= 80) return v;
      } catch (_) {}
      return 3;   // 实测：每题约 3.1 秒，和人做题同节奏；22 会立刻触发限流
    }
    saveRate() { try { localStorage.setItem('mq_rate_v1', String(this.rate)); } catch (_) {} }

    /** 滑动窗口限速：把操作速率压在已知安全值以下 */
    async waitSlot() {
      const WINDOW = 10000;
      for (let guard = 0; guard < 200; guard++) {
        const now = Date.now();
        this.opTimes = this.opTimes.filter(t => now - t < WINDOW);
        if (this.opTimes.length < this.rate) break;
        const wait = WINDOW - (now - this.opTimes[0]) + 60;
        if (wait > 0) await this.sleep(wait);
      }
      this.opTimes.push(Date.now());
    }

    /** 撞到限流：乘性退避，并把学到的安全值存起来 */
    slowdown() {
      this.rate = Math.max(6, Math.floor(this.rate * 0.7));
      this.saveRate();
      this.log('撞到限流，安全速率下调为 ' + this.rate + ' 次/10秒（已记住）', 'warn');
    }

    /** 连续干净跑一段，就试着往上探一点，找边界但不越界 */
    onCleanStep() {
      if (this.config.rateLock) return;
      this.cleanSteps = (this.cleanSteps || 0) + 1;
      if (this.cleanSteps % 12 === 0 && this.rate < 80) {
        this.rate += 1;
        this.saveRate();
        this.log('连续干净 ' + this.cleanSteps + ' 步，速率上探到 ' + this.rate + ' 次/10秒', 'info');
      }
    }

    /** 每步之前调用：有弹窗就关掉 + 降速 + 等一会儿 */
    async guardDialog() {
      const hit = this.blockingDialog();
      if (!hit) return false;
      this.stats.dialogs = (this.stats.dialogs || 0) + 1;
      this.log('检测到限流「' + hit + '」（第 ' + this.stats.dialogs + ' 次），自动关闭并降速', 'warn');
      await this.dismissDialog();
      this.slowdown();
      await this.sleep(1200);
      return true;
    }

    /* ---------------- 取答案 ---------------- */

    answerOf(question) {
      // ① 题干文本命中（题库按文本组织时）
      if (this.bank.size) {
        const entry = this.bank.match(question.text);
        if (entry && entry.answers.length) return { answers: entry.answers, source: 'text' };
      }
      // ② 题号命中（本项目 answer_bank.json 按位置组织）
      if (this.byNumber) {
        const key = String(question.no);
        let raw = this.byNumber[key];
        if (raw == null) raw = this.byNumber[key + ''] ;
        if (raw != null) {
          const answers = QA.QuestionBank.parseAnswers(raw);
          if (answers.length) return { answers: answers, source: 'number' };
        }
      }
      // ③ 外部题库兜底（预取阶段填充）
      if (this.remoteAnswers) {
        const rv = this.remoteAnswers[String(question.no)];
        if (rv && rv.length) return { answers: rv, source: 'remote' };
      }
      return null;
    }

    /* ---------------- 作答 ---------------- */

    /**
     * 往受控输入框写值。
     *
     * 为什么不能直接 `el.value = v`：
     *   React / Vue 会在实例上定义 value 的 getter/setter 做双向绑定，
     *   直接赋值会被框架的 setter 拦住，改完立刻被组件状态覆盖回去。
     *   必须拿到**原型上**的原生 setter 用 .call() 写，再派发 input 事件。
     */
    setNativeValue(el, value) {
      const proto = (typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement)
        ? HTMLTextAreaElement.prototype
        : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (descriptor && descriptor.set) descriptor.set.call(el, value);
      else el.value = value;
    }

    async fillBlank(question, text) {
      await this.waitSlot();
      const input = this.blankInput(question);
      if (!input) return false;
      try { input.scrollIntoView({ block: 'center' }); } catch (_) {}

      const value = String(text);
      this.setNativeValue(input, '');
      try { input.focus(); } catch (_) {}

      // ① 优先复用 Humanizer.type()
      if (this.humanizer && typeof this.humanizer.type === 'function') {
        await this.humanizer.type(input, value);
      } else {
        this.setNativeValue(input, value);
        try {
          input.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
        } catch (_) {
          try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
        }
      }

      // ② 关键补丁：Humanizer.type 只发 change，不发 blur。
      //    很多组件把"提交值"绑在 blur 上，不 blur 就永远读不到。
      //    另外要**等一下再验**——写完立刻读是假阳性（U7 那次 40 分就是这么来的）。
      ['change', 'blur'].forEach(name => {
        try { input.dispatchEvent(new Event(name, { bubbles: true })); } catch (_) {}
      });
      await this.sleep(Math.max(260, U.randomDelay(this.config.fillDelay)));
      if (String(input.value) === value) return true;

      // ③ 还不行：用 execCommand('insertText') 走真实编辑事务（Vue/React 都会认）
      try {
        input.focus();
        this.setNativeValue(input, '');
        input.select && input.select();
        const ok = document.execCommand && document.execCommand('insertText', false, value);
        if (ok) {
          ['change', 'blur'].forEach(name => {
            try { input.dispatchEvent(new Event(name, { bubbles: true })); } catch (_) {}
          });
        }
      } catch (_) {}

      await this.sleep(Math.max(260, U.randomDelay(this.config.fillDelay)));
      return String(input.value) === value;
    }

    /** 终局复验：跑完后重新读一遍全卷，这才是能拿去提交的数字 */
    verifyAll(questions) {
      const out = { total: questions.length, blanksOk: 0, blanksBad: [], picksOk: 0, picksBad: [] };
      questions.forEach(q => {
        const got = this.answerOf(q);
        if (!got) return;
        if (q.type === 'blank') {
          const input = this.blankInput(q);
          const want = got.answers.join(' ');
          const now = input ? String(input.value) : '';
          if (input && now === want) out.blanksOk++;
          else out.blanksBad.push({ no: q.no, want: want, got: now });
        } else {
          const opts = this.optionsOf(q);
          const want = got.answers
            .map(a => (q.type === 'judge' ? (String(a).toUpperCase() === 'T' ? 'A' : 'B') : String(a).toUpperCase()))
            .sort().join('');
          const now = opts.filter(o => o.selected).map(o => o.letter).sort().join('');
          if (now && now === want) out.picksOk++;
          else out.picksBad.push({ no: q.no, want: want, got: now });
        }
      });
      return out;
    }

    async clickOption(option) {
      if (!option || !option.target) return false;
      await this.waitSlot();
      const ok = await this.humanizer.click(option.target, option.element);
      if (!ok) return false;
      await this.sleep(U.randomDelay([40, 110]));
      return true;
    }

    /* ---------------- 主循环 ---------------- */

    async run() {
      this.state = 'running';
      this.stats.startedAt = Date.now();
      const startedAt = Date.now();
      try {
        const questions = this.listQuestions();
        // 可选：本地题库没命中的题，先问一遍外部题库（见 36-qbank-lookup.js）
        if (this.lookup && this.lookup.askMany) {
          try {
            const missing = questions.filter(q => !this.answerOf(q));
            if (missing.length) {
              this.log('本地缺 ' + missing.length + ' 题，向外部队列查询…');
              const got = await this.lookup.askMany(missing, q => this.optionsOf(q));
              const n = Object.keys(got).length;
              if (n) { this.remoteAnswers = got; this.log('外部补到 ' + n + ' 题'); }
              else this.log('外部也没查到', 'warn');
            }
          } catch (e) { this.log('外部查询异常：' + e.message, 'warn'); }
        }
        if (!questions.length) {
          this.log('页面上没有 .u-questionItem，确认是否在答题页', 'error');
          this.state = 'stopped';
          return this;
        }
        this.stats.total = questions.length;
        this.emit('start', { runner: this, total: questions.length });
        this.log('整卷模式：共 ' + questions.length + ' 题；题库 ' + this.bank.size + ' 条' +
          (this.byNumber ? '（按题号 ' + Object.keys(this.byNumber).length + ' 条）' : ''));

        for (let i = 0; i < questions.length; i++) {
          if (!this.isAlive()) break;
          if (this.stats.total > this.config.maxQuestions) { this.log('达到最大题目数', 'warn'); break; }
          if (Date.now() - startedAt > this.config.maxRuntimeMs) { this.log('达到最大运行时间', 'warn'); break; }

          // 每步先看有没有「并发限制」弹窗——不处理的话它会一直挂着，还得人手点
          await this.guardDialog();

          const q = questions[i];
          this.emit('question', { runner: this, question: q, step: i + 1 });

          const got = this.answerOf(q);
          if (!got) {
            this.stats.missed++;
            this.misses.push({ no: q.no, text: U.short(q.text, 40) });
            this.emit('noMatch', { runner: this, question: q });
            this.log('第 ' + q.no + ' 题未匹配到答案，跳过：' + U.short(q.text, 40), 'warn');
            continue;
          }
          this.stats.matched++;

          if (q.type === 'blank') {
            const text = got.answers.join(' ');
            const ok = await this.fillBlank(q, text);
            if (ok) this.stats.filled++;
            this.emit('answer', { runner: this, question: q, text: text, ok: ok, source: got.source });
            this.log('第 ' + q.no + ' 题 填空 → ' + text + (ok ? '' : '（回读不符）'), ok ? 'info' : 'warn');
          } else {
            const options = this.optionsOf(q);
            const picked = this.resolver.pick(options, got.answers);
            if (!picked.length) {
              this.stats.missed++;
              this.misses.push({ no: q.no, text: U.short(q.text, 40), answers: got.answers.join(',') });
              this.emit('noOption', { runner: this, question: q, answers: got.answers });
              this.log('第 ' + q.no + ' 题 有答案 [' + got.answers.join(',') + '] 但定位不到选项', 'warn');
              continue;
            }
            for (let k = 0; k < picked.length; k++) {
              if (!(await this.clickOption(picked[k]))) {
                this.log('第 ' + q.no + ' 题选项点击失败', 'warn');
                break;
              }
              this.stats.clicks++;
            }
            this.emit('answer', {
              runner: this, question: q, source: got.source,
              picked: picked.map(o => o.letter).join('')
            });
            this.log('第 ' + q.no + ' 题 选择 → ' + picked.map(o => o.letter).join(''));
          }
          this.onCleanStep();
          await this.sleep(U.randomDelay(this.config.stepDelay));
        }

        // 终局复验：这才是能拿去提交的数字
        const v = this.verifyAll(questions);
        this.stats.verified = v.blanksOk + v.picksOk;
        this.stats.blanksBad = v.blanksBad;
        this.stats.picksBad = v.picksBad;
        this.emit('verify', { runner: this, verify: v });
        this.log('终局复验：填空 ' + v.blanksOk + '/' + (v.blanksOk + v.blanksBad.length) +
          '，选择/判断 ' + v.picksOk + '/' + (v.picksOk + v.picksBad.length));
        if (v.blanksBad.length) {
          v.blanksBad.forEach(b => this.log('  第 ' + b.no + ' 题 填空没写进去：期望「' + b.want + '」实际「' + b.got + '」', 'error'));
        }
        if (v.blanksBad.length || v.picksBad.length) {
          this.log('⚠ 有题目未落实，**不要提交**', 'error');
        }

        if (this.config.stopBeforeSubmit && this.findSubmit()) {
          this.log('已填完。提交按钮已存在但**不会点击**——请自己核对后提交。', 'warn');
        }
      } catch (err) {
        if (!(err instanceof QA.CancelledError)) {
          this.log('异常：' + (err && err.message ? err.message : err), 'error');
        }
      } finally {
        this.state = 'stopped';
        this.stats.endedAt = Date.now();
        this.emit('stop', { runner: this, stats: this.status() });
        this.log('结束：命中 ' + this.stats.matched + '，填空成功 ' + this.stats.filled +
          '，未匹配 ' + this.stats.missed);
      }
      return this;
    }

    start() { this.scheduler.reset(); this.run(); return this; }
    pause() { if (this.state === 'running') { this.state = 'paused'; this.log('已暂停', 'warn'); } return this; }
    resume() { if (this.state === 'paused') { this.state = 'running'; this.log('继续'); } return this; }
    stop(reason) { this.state = 'stopped'; this.scheduler.cancel(); this.log('停止：' + (reason || '手动')); return this; }

    status() {
      return {
        state: this.state,
        total: this.stats.total,
        matched: this.stats.matched,
        filled: this.stats.filled,
        missed: this.stats.missed,
        clicks: this.stats.clicks,
        misses: this.misses.slice(),
        elapsedMs: this.stats.startedAt ? (this.stats.endedAt || Date.now()) - this.stats.startedAt : 0
      };
    }

    report() { return { status: this.status(), config: this.config, logs: this.logs.slice() }; }
  }

  QA.MoocRunner = MoocRunner;
  QA.startMooc = options => {
    if (QA.currentMooc && typeof QA.currentMooc.stop === 'function') QA.currentMooc.stop('被新任务替换');
    const runner = new MoocRunner(options);
    QA.currentMooc = runner;
    runner.start();
    return runner;
  };
})();
