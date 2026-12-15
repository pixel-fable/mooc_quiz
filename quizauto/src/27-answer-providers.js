(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  class BankProvider {
    constructor(bank) {
      this.name = 'bank';
      this.bank = bank;
      this.isManual = false;
    }

    async resolve(ctx) {
      const entry = this.bank.match(ctx.question.text);
      return entry ? { answers: entry.answers, entry: entry, source: 'bank' } : null;
    }
  }

  class ManualProvider {
    constructor() {
      this.name = 'manual';
      this.isManual = true;
    }

    async resolve() {
      return null;
    }
  }

  class NoneProvider {
    constructor() {
      this.name = 'none';
      this.isManual = false;
    }

    async resolve() {
      return null;
    }
  }

  class RemoteProvider {
    constructor(options) {
      const opts = options || {};
      this.name = 'remote';
      this.isManual = false;
      this.endpoint = opts.endpoint || '';
      this.timeout = opts.timeout || 8000;
      this.headers = opts.headers || {};
      this.fetchImpl = opts.fetch || (typeof fetch === 'function' ? fetch : null);
    }

    async resolve(ctx) {
      if (!this.endpoint || !this.fetchImpl) return null;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = setTimeout(() => {
        if (controller) controller.abort();
      }, this.timeout);

      try {
        const response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, this.headers),
          body: JSON.stringify({
            question: ctx.question.text,
            type: ctx.question.type || '',
            options: ctx.options.map(option => ({
              text: option.text,
              value: option.value,
              index: option.index
            }))
          }),
          signal: controller ? controller.signal : undefined
        });
        if (!response || !response.ok) return null;
        const data = await response.json();
        const raw = data.answers != null ? data.answers : data.answer != null ? data.answer : data.value;
        const answers = QA.QuestionBank.parseAnswers(raw);
        return answers.length ? { answers: answers, source: 'remote', raw: data } : null;
      } catch (err) {
        if (typeof console !== 'undefined') console.warn('[QuizAutomation] remote provider failed:', err);
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  QA.BankProvider = BankProvider;
  QA.ManualProvider = ManualProvider;
  QA.NoneProvider = NoneProvider;
  QA.RemoteProvider = RemoteProvider;

  QA.providers = QA.providers || {};
  QA.providers.bank = options => new BankProvider(options && options.bank);
  QA.providers.manual = () => new ManualProvider();
  QA.providers.none = () => new NoneProvider();
  QA.providers.remote = options => new RemoteProvider(options);
})();
