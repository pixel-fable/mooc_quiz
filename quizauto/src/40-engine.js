(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  const PRESETS = {
    fast: {
      answerDelay: [150, 300],
      nextDelay: [150, 300],
      multiDelay: [30, 80],
      poll: 80,
      humanize: { stepDelay: [2, 6], pathSteps: [4, 9], hoverPause: [6, 18], hold: [12, 32] }
    },
    balanced: {
      answerDelay: [700, 1400],
      nextDelay: [180, 420],
      multiDelay: [80, 180],
      poll: 120,
      humanize: { stepDelay: [6, 16], pathSteps: [6, 12], hoverPause: [12, 36], hold: [18, 52] }
    },
    stealth: {
      answerDelay: [1800, 3200],
      nextDelay: [700, 1600],
      multiDelay: [180, 360],
      poll: 180,
      humanize: { stepDelay: [10, 28], pathSteps: [8, 16], hoverPause: [20, 70], hold: [25, 80], overshootChance: 0.35 }
    }
  };

  const DEFAULTS = {
    answerDelay: [150, 300],
    nextDelay: [150, 300],
    multiDelay: [30, 80],
    poll: 80,
    nextTimeout: 10000,
    pageTimeout: 15000,
    readyTimeout: 8000,
    maxQuestions: 1000,
    maxRuntimeMs: 2 * 60 * 60 * 1000,
    maxClicks: 6000,
    maxMisses: 15,
    maxSameSignature: 3,
    fuzzyThreshold: 0.72,
    onMiss: 'skip',
    manualTimeoutMs: 0,
    pluginPolicy: {
      allowElevated: false,
      allowedPlugins: [],
      allowStop: true
    },
    stopOnModal: true,
    noSubmit: true,
    dryRun: false,
    hud: true,
    hotkeys: true,
    verbose: true,
    humanize: {}
  };

  class SafetyGuard {
    constructor(engine) {
      this.engine = engine;
      this.reset();
    }

    reset() {
      this.startedAt = Date.now();
      this.questions = 0;
      this.clicks = 0;
      this.misses = 0;
      this.signatures = Object.create(null);
    }

    fail(reason) {
      this.engine.stop(reason);
      return false;
    }

    beforeQuestion(question, options, signature) {
      const config = this.engine.config;
      if (config.maxRuntimeMs && Date.now() - this.startedAt >= config.maxRuntimeMs) {
        return this.fail('达到最大运行时间');
      }
      if (this.questions >= config.maxQuestions) {
        return this.fail('达到最大题目数 ' + config.maxQuestions);
      }
      if (config.stopOnModal) {
        const modal = this.engine.isBlockingModal();
        if (modal) return this.fail('检测到弹窗/对话框，已停止');
      }
      const count = (this.signatures[signature] || 0) + 1;
      this.signatures[signature] = count;
      if (count > config.maxSameSignature) {
        return this.fail('同一页面重复出现 ' + count + ' 次，已防止死循环');
      }
      this.questions++;
      return true;
    }

    click(el) {
      const config = this.engine.config;
      if (config.maxRuntimeMs && Date.now() - this.startedAt >= config.maxRuntimeMs) {
        return this.fail('达到最大运行时间');
      }
      if (this.clicks >= config.maxClicks) {
        return this.fail('达到最大点击次数 ' + config.maxClicks);
      }
      if (config.noSubmit && this.engine.isSubmit(el)) {
        return this.fail('检测到交卷/提交按钮，已阻止点击');
      }
      this.clicks++;
      return true;
    }

    hit() {
      this.misses = 0;
    }

    miss() {
      this.misses++;
      if (this.misses >= this.engine.config.maxMisses) {
        return this.fail('连续 ' + this.misses + ' 题未匹配到答案');
      }
      return true;
    }
  }

  class Engine {
    constructor(options) {
      const opts = options || {};
      this.preset = opts.preset || 'fast';
      this.config = U.deepMerge(
        DEFAULTS,
        PRESETS[this.preset] || {},
        opts.config || {}
      );
      if (opts.hud !== undefined) this.config.hud = !!opts.hud;
      if (opts.dryRun !== undefined) this.config.dryRun = !!opts.dryRun;

      this.adapter = this.resolveAdapter(opts.adapter, opts.adapterOptions);
      this.bank = new QA.QuestionBank(opts.data || {}, {
        fuzzyThreshold: this.config.fuzzyThreshold
      });
      this.provider = this.resolveProvider(opts.provider || 'bank', opts.providerOptions);
      this.resolver = new QA.OptionResolver(this.config.resolver || {});
      this.pluginPolicy = new QA.PluginPolicy(this.config.pluginPolicy);
      this.events = new QA.EventBus();
      this.scheduler = new QA.Scheduler();
      this.guard = new SafetyGuard(this);
      this.hud = this.config.hud ? new QA.Hud(this) : null;
      this.humanizer = new QA.Humanizer(this.config.humanize, {
        sleep: ms => this.sleep(ms),
        isActive: () => this.isAlive()
      });
      this.logs = [];
      this.pauseWaiters = [];
      this.manualContext = null;
      this.manualResolve = null;
      this.manualTimer = null;
      this.state = 'idle';
      this.lastError = null;
      this.stats = {
        step: 0,
        matches: 0,
        misses: 0,
        answers: 0,
        clicks: 0,
        startedAt: 0,
        endedAt: 0,
        lastQuestion: ''
      };

      this.on = this.events.on.bind(this.events);
      this.off = this.events.off.bind(this.events);
      if (Array.isArray(opts.plugins)) opts.plugins.forEach(plugin => this.use(plugin));
      this.keyHandler = event => this.handleKey(event);
    }

    resolveAdapter(spec, adapterOptions) {
      const value = spec || 'legacyExam';
      if (typeof value === 'string') {
        const factory = QA.adapters[value];
        if (!factory) throw new Error('Unknown adapter: ' + value);
        return factory(adapterOptions);
      }
      if (typeof value === 'function') {
        try {
          const instance = new value(adapterOptions);
          if (instance && typeof instance.getQuestion === 'function') return instance;
        } catch (_) {}
        const instance = value(adapterOptions);
        if (instance && typeof instance.getQuestion === 'function') return instance;
        throw new Error('Adapter factory did not return an adapter');
      }
      if (value && typeof value.getQuestion === 'function') return value;
      throw new Error('Invalid adapter');
    }

    resolveProvider(spec, options) {
      if (spec && typeof spec.resolve === 'function') return spec;
      if (spec === 'bank' || spec == null) return new QA.BankProvider(this.bank);
      if (typeof spec === 'string') {
        const factory = QA.providers[spec];
        if (!factory) throw new Error('Unknown answer provider: ' + spec);
        return factory(Object.assign({ bank: this.bank }, options || {}));
      }
      throw new Error('Invalid answer provider');
    }

    isSubmit(el) {
      try {
        if (this.adapter.isSubmit) return !!this.adapter.isSubmit(el);
        return U.isSubmitText(U.textOf(el));
      } catch (_) {
        return U.isSubmitText(U.textOf(el));
      }
    }

    isBlockingModal() {
      try {
        return this.adapter.isBlockingModal ? this.adapter.isBlockingModal() : null;
      } catch (_) {
        return null;
      }
    }

    emit(name, payload) {
      this.events.emit(name, payload);
      QA.emit('engine:' + name, payload);
      if (this.hud) this.hud.update();
    }

    log(message, level) {
      const entry = {
        time: new Date().toISOString(),
        level: level || 'info',
        message: String(message)
      };
      this.logs.push(entry);
      this.emit('log', entry);
      if (this.config.verbose && typeof console !== 'undefined') {
        const fn = console[entry.level] || console.info;
        fn.call(console, '[QuizAutomation]', entry.message);
      }
      return entry;
    }

    isAlive() {
      return this.state === 'running' || this.state === 'paused' || this.state === 'waiting';
    }

    async checkpoint() {
      if (!this.isAlive()) throw new QA.CancelledError();
      while (this.state === 'paused') {
        await new Promise(resolve => this.pauseWaiters.push(resolve));
        if (!this.isAlive()) throw new QA.CancelledError();
      }
    }

    async sleep(ms) {
      if (!this.isAlive()) throw new QA.CancelledError();
      const ok = await this.scheduler.sleep(ms);
      if (!ok || !this.isAlive()) throw new QA.CancelledError();
      await this.checkpoint();
    }

    async sleepRange(range) {
      await this.sleep(U.randomDelay(range));
    }

    async waitForReady() {
      const deadline = Date.now() + this.config.readyTimeout;
      while (this.isAlive()) {
        if (this.config.stopOnModal) {
          const modal = this.isBlockingModal();
          if (modal) {
            this.stop('检测到弹窗/对话框，已停止');
            return null;
          }
        }
        const question = this.adapter.getQuestion();
        if (question) {
          const options = this.adapter.getOptions(question);
          if (options.length) return { question: question, options: options };
        }
        if (Date.now() >= deadline) return null;
        await this.sleep(this.config.poll);
      }
      return null;
    }

    async resolveAnswer(question, options) {
      let result = null;
      try {
        result = await this.provider.resolve({
          engine: this,
          question: question,
          options: options
        });
      } catch (err) {
        this.log('答案 provider 异常：' + (err && err.message ? err.message : err), 'error');
        result = null;
      }

      if (result == null) return null;
      if (result.answers != null) {
        const answers = QA.QuestionBank.parseAnswers(result.answers);
        return answers.length ? {
          answers: answers,
          entry: result.entry || null,
          source: result.source || this.provider.name || 'provider'
        } : null;
      }
      const answers = QA.QuestionBank.parseAnswers(result);
      return answers.length ? { answers: answers, entry: null, source: this.provider.name || 'provider' } : null;
    }

    async waitForManual(question, options) {
      if (!this.isAlive()) return null;
      this.state = 'waiting';
      this.manualContext = { question: question, options: options };
      this.log('等待人工答案：' + U.short(question.text, 50), 'warn');
      this.emit('manualRequired', {
        engine: this,
        question: question,
        options: options
      });

      const result = await new Promise(resolve => {
        this.manualResolve = resolve;
        if (this.config.manualTimeoutMs > 0) {
          this.manualTimer = setTimeout(() => {
            this.manualTimer = null;
            const finish = this.manualResolve;
            this.manualResolve = null;
            if (finish) finish(null);
          }, this.config.manualTimeoutMs);
        }
      });

      if (this.manualTimer) {
        clearTimeout(this.manualTimer);
        this.manualTimer = null;
      }
      if (!result) {
        if (this.state === 'waiting') this.state = 'running';
        if (this.state !== 'stopped') this.stop('等待人工答案超时/取消');
        return null;
      }
      this.state = 'running';
      this.manualContext = null;
      return result;
    }

    submitManualAnswer(answers) {
      if (!this.manualResolve) return false;
      const parsed = QA.QuestionBank.parseAnswers(answers);
      if (!parsed.length) return false;
      const finish = this.manualResolve;
      this.manualResolve = null;
      this.manualContext = null;
      if (this.manualTimer) {
        clearTimeout(this.manualTimer);
        this.manualTimer = null;
      }
      this.state = 'running';
      this.log('人工答案：' + parsed.join(','));
      this.emit('manualAnswer', { engine: this, answers: parsed });
      finish({ answers: parsed, source: 'manual' });
      return true;
    }

    cancelManual() {
      if (this.manualTimer) {
        clearTimeout(this.manualTimer);
        this.manualTimer = null;
      }
      const finish = this.manualResolve;
      this.manualResolve = null;
      this.manualContext = null;
      if (finish) finish(null);
    }

    async waitForNext() {
      const deadline = Date.now() + this.config.nextTimeout;
      while (this.isAlive()) {
        const button = this.adapter.findNext();
        if (button && !U.disabled(button)) {
          if (this.config.noSubmit && this.isSubmit(button)) {
            this.stop('检测到交卷/提交按钮，已阻止点击');
            return null;
          }
          return button;
        }
        if (Date.now() >= deadline) return null;
        await this.sleep(this.config.poll);
      }
      return null;
    }

    async waitForPage(before) {
      const deadline = Date.now() + this.config.pageTimeout;
      while (this.isAlive()) {
        if (before && this.adapter.hasChanged(before)) return true;
        if (Date.now() >= deadline) return false;
        await this.sleep(this.config.poll);
      }
      return false;
    }

    async answer(picked, question) {
      for (let i = 0; i < picked.length; i++) {
        const option = picked[i];
        if (!this.guard.click(option.target)) return false;
        this.emit('beforeAnswer', { engine: this, question: question, option: option });
        const ok = await this.humanizer.click(option.target, option.element);
        if (!ok) {
          this.stop('选项点击失败');
          return false;
        }
        this.stats.clicks++;
        this.stats.answers++;
        this.log('选择：' + U.short(option.text, 50));
        this.emit('answer', { engine: this, question: question, option: option });
        if (i < picked.length - 1) await this.sleepRange(this.config.multiDelay);
      }
      return true;
    }

    async goNext(question, signature) {
      const button = await this.waitForNext();
      if (!button) {
        this.stop('未找到可用的“下一题”按钮，可能已到最后一题');
        return false;
      }
      if (this.config.noSubmit && this.isSubmit(button)) {
        this.stop('检测到交卷/提交按钮，已阻止点击');
        return false;
      }
      if (!this.guard.click(button)) return false;

      const before = this.adapter.snapshot() || {
        url: location.href,
        text: question.text,
        signature: signature
      };
      this.emit('beforeNext', { engine: this, question: question, button: button });
      const ok = await this.humanizer.click(button, button);
      if (!ok) {
        this.stop('“下一题”按钮点击失败');
        return false;
      }
      this.stats.clicks++;
      this.log('下一题');
      this.emit('next', { engine: this, question: question, button: button });

      const changed = await this.waitForPage(before);
      if (!changed) {
        this.stop('点击下一题后页面未变化，已防止死循环');
        return false;
      }
      this.emit('page', { engine: this });
      return true;
    }

    async run() {
      try {
        this.log('启动，预设：' + this.preset + '，provider：' + (this.provider.name || 'custom') + '，题库：' + this.bank.size + ' 题');
        this.emit('start', { engine: this });
        while (this.isAlive()) {
          await this.checkpoint();
          const ready = await this.waitForReady();
          if (!ready) {
            if (this.isAlive()) this.stop('等待题目超时');
            break;
          }

          const question = ready.question;
          const options = ready.options;
          const signature = this.adapter.signature(question, options) || U.normalize(question.text);
          if (!this.guard.beforeQuestion(question, options, signature)) break;

          this.stats.step = this.guard.questions;
          this.stats.lastQuestion = question.text;
          this.emit('question', { engine: this, question: question, options: options, step: this.stats.step });
          this.log('第 ' + this.stats.step + ' 题：' + U.short(question.text, 60));

          let resolution = await this.resolveAnswer(question, options);
          if (!resolution && (this.provider.isManual || this.config.onMiss === 'pause')) {
            resolution = await this.waitForManual(question, options);
            if (!resolution) break;
          }

          if (!resolution) {
            this.stats.misses++;
            if (!this.guard.miss()) break;
            if (this.config.onMiss === 'stop') {
              this.stop('未匹配到答案，按 onMiss=stop 停止');
              break;
            }
            this.log('未匹配，跳过', 'warn');
            this.emit('noMatch', { engine: this, question: question });
            if (!(await this.goNext(question, signature))) break;
            await this.sleepRange(this.config.nextDelay);
            continue;
          }

          this.stats.matches++;
          this.guard.hit();
          this.emit('match', {
            engine: this,
            question: question,
            entry: resolution.entry || null,
            source: resolution.source || 'unknown'
          });

          const picked = this.resolver.pick(options, resolution.answers);
          if (!picked.length) {
            this.stats.misses++;
            if (!this.guard.miss()) break;
            this.log('已得到答案但定位不到选项，跳过：' + resolution.answers.join(','), 'warn');
            this.emit('noOption', {
              engine: this,
              question: question,
              entry: resolution.entry || null,
              answers: resolution.answers,
              misses: this.resolver.misses
            });
            if (!(await this.goNext(question, signature))) break;
            await this.sleepRange(this.config.nextDelay);
            continue;
          }

          if (!(await this.answer(picked, question))) break;
          await this.sleepRange(this.config.answerDelay);
          if (!(await this.goNext(question, signature))) break;
          await this.sleepRange(this.config.nextDelay);
        }
      } catch (err) {
        if (!(err instanceof QA.CancelledError)) {
          this.lastError = err;
          if (typeof console !== 'undefined') console.error('[QuizAutomation] fatal:', err);
          this.log('异常：' + (err && err.message ? err.message : err), 'error');
          this.stop('脚本异常');
        }
      } finally {
        if (this.state !== 'stopped' && this.isAlive()) this.stop('流程结束');
        if (this.hud) this.hud.update();
      }
    }

    start() {
      if (this.state === 'running' || this.state === 'paused') return this;
      if (this.state === 'stopped') {
        this.state = 'idle';
        this.logs = [];
        this.lastError = null;
      }
      this.state = 'running';
      this.cancelManual();
      this.scheduler.reset();
      this.guard.reset();
      this.stats = {
        step: 0,
        matches: 0,
        misses: 0,
        answers: 0,
        clicks: 0,
        startedAt: Date.now(),
        endedAt: 0,
        lastQuestion: ''
      };
      if (this.hud) this.hud.mount();
      if (this.config.hotkeys) window.addEventListener('keydown', this.keyHandler, true);
      this.runPromise = this.run();
      return this;
    }

    pause() {
      if (this.state !== 'running') return false;
      this.state = 'paused';
      this.log('已暂停', 'warn');
      this.emit('pause', { engine: this });
      return true;
    }

    resume() {
      if (this.state !== 'paused') return false;
      this.state = 'running';
      const waiters = this.pauseWaiters.splice(0);
      waiters.forEach(resolve => resolve());
      this.log('继续');
      this.emit('resume', { engine: this });
      return true;
    }

    stop(reason) {
      if (this.state === 'stopped') return this;
      this.state = 'stopped';
      this.stats.endedAt = Date.now();
      this.cancelManual();
      this.scheduler.cancel();
      const waiters = this.pauseWaiters.splice(0);
      waiters.forEach(resolve => resolve());
      if (this.config.hotkeys) window.removeEventListener('keydown', this.keyHandler, true);
      this.log('停止：' + (reason || '手动停止'), 'warn');
      this.emit('stop', { engine: this, reason: reason || '手动停止' });
      if (this.hud) this.hud.update();
      return this;
    }

    handleKey(event) {
      if (!this.config.hotkeys) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        this.stop('Escape 手动停止');
      } else if (event.key === 'F8') {
        event.preventDefault();
        if (this.state === 'paused') this.resume();
        else this.pause();
      }
    }

    use(plugin, options) {
      try {
        if (typeof plugin === 'string') {
          const factory = QA.plugins[plugin];
          if (!factory) throw new Error('Unknown plugin: ' + plugin);
          plugin = factory(this);
        }

        const decision = this.pluginPolicy.inspect(plugin, options || {});
        const scope = this.pluginPolicy.restrict(this, decision);

        if (typeof plugin === 'function') {
          plugin(scope);
          return this;
        }
        if (plugin && typeof plugin.install === 'function') {
          plugin.install(scope);
        }
        if (plugin && plugin.hooks) {
          Object.keys(plugin.hooks).forEach(name => this.on(name, plugin.hooks[name]));
        }
        return this;
      } catch (err) {
        this.log('插件加载失败：' + err.message, 'error');
        throw err;
      }
    }

    setData(data) {
      this.bank = new QA.QuestionBank(data || {}, {
        fuzzyThreshold: this.config.fuzzyThreshold
      });
      if (this.provider && this.provider.name === 'bank') this.provider.bank = this.bank;
      return this;
    }

    status() {
      return {
        state: this.state,
        waiting: this.state === 'waiting',
        manualQuestion: this.manualContext ? this.manualContext.question.text : '',
        preset: this.preset,
        step: this.stats.step,
        matches: this.stats.matches,
        misses: this.stats.misses,
        answers: this.stats.answers,
        clicks: this.stats.clicks,
        lastQuestion: this.stats.lastQuestion,
        elapsedMs: this.stats.startedAt ? Date.now() - this.stats.startedAt : 0,
        bankSize: this.bank.size,
        error: this.lastError ? String(this.lastError.message || this.lastError) : null
      };
    }

    report() {
      return {
        status: this.status(),
        config: this.config,
        mode: this.preset,
        bank: this.bank.stats(),
        logs: this.logs.slice()
      };
    }

    destroy() {
      this.stop('destroy');
      if (this.hud) this.hud.destroy();
      if (QA.current === this) QA.current = null;
      return this;
    }
  }

  QA.Engine = Engine;
  QA.PRESETS = PRESETS;
  QA.DEFAULTS = DEFAULTS;

  QA.create = options => new Engine(options);
  QA.start = options => {
    if (QA.current && typeof QA.current.stop === 'function') {
      QA.current.stop('被新任务替换');
    }
    const engine = new Engine(options);
    QA.current = engine;
    engine.start();
    return engine;
  };
  QA.stop = () => {
    if (QA.current) return QA.current.stop('手动停止');
    return null;
  };
})();
