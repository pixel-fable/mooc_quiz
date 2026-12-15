/* ============================================================
   36-qbank-lookup.js —— 题库兜底查询层（独立实现）

   灵感来源（只借鉴思路，未复制代码）：
     GinsMooc 的 `select_questions` —— 本地题库没命中时，拿题干实时查一次外部服务。

   为什么这层重要：它和"哪个平台"无关。
     任何考试站点都遵循同一条链：
       本地题库(题干) → 本地题库(题号) → 外部题库服务 → 人工/AI
     换平台只需要换最后那一跳的 endpoint，前面的链不用动。

   设计约束：
     1. 只依赖 QA.QuestionBank.parseAnswers / QA.util.normalize（框架已有）
     2. 端点可配置多个，按顺序试；任何一个成功即停
     3. 有超时、有缓存、有"命中率统计"——避免每次都重复请求
     4. 结果的 answers 统一成字符串数组，与 bank 同构
   ============================================================ */
(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');
  const U = QA.util;

  const DEFAULTS = {
    timeoutMs: 8000,
    cacheSize: 500,
    minTextLen: 4,          // 题干太短不查（噪声）
    headers: {},
    verbose: true
  };

  class QbankLookup {
    /**
     * @param {object} opts
     *   opts.endpoints: [{ name, url, headers?, body?(ctx) }]  外部题库服务，按顺序试
     */
    constructor(opts) {
      this.config = U.deepMerge(DEFAULTS, (opts && opts.config) || {});
      this.endpoints = (opts && opts.endpoints) || [];
      this.cache = new Map();     // normalized question -> answers[]
      this.stats = { asked: 0, hit: 0, miss: 0, error: 0 };
    }

    log(m) { if (this.config.verbose) { try { console.info('[QbankLookup]', m); } catch (_) {} } }

    key(question) { return U.normalize(question && question.text); }

    /** 本地缓存命中 */
    fromCache(question) {
      const k = this.key(question);
      return k && this.cache.has(k) ? this.cache.get(k) : null;
    }

    putCache(question, answers) {
      const k = this.key(question);
      if (!k) return;
      if (this.cache.size >= this.config.cacheSize) {
        const first = this.cache.keys().next().value;
        this.cache.delete(first);
      }
      this.cache.set(k, answers);
    }

    /** 单个端点查询；失败返回 null，不抛 */
    async queryEndpoint(ep, question, options) {
      if (!ep || !ep.url) return null;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = setTimeout(() => { if (controller) controller.abort(); }, this.config.timeoutMs);
      try {
        const payload = ep.body ? ep.body({ question, options })
          : {
            question: question.text,
            type: question.type || '',
            options: (options || []).map(o => ({ text: o.text, value: o.value, index: o.index }))
          };
        const res = await fetch(ep.url, {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, this.config.headers, ep.headers || {}),
          body: JSON.stringify(payload),
          signal: controller ? controller.signal : undefined
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        // 兼容多种返回形态：{answers|answer|value|correct|data}
        const raw = data.answers != null ? data.answers
          : data.answer != null ? data.answer
            : data.value != null ? data.value
              : data.correct != null ? data.correct
                : (data.data && (data.data.answers != null ? data.data.answers : data.data.answer));
        const answers = QA.QuestionBank.parseAnswers(raw);
        return answers.length ? answers : null;
      } catch (e) {
        this.log('端点 ' + (ep.name || ep.url) + ' 失败：' + (e && e.message));
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    /**
     * 对外唯一入口：给一道题，按 endpoint 顺序问一遍。
     * @returns {Promise<{answers:string[], source:string}|null>}
     */
    async ask(question, options) {
      if (!question || !question.text) return null;
      if (U.normalize(question.text).length < this.config.minTextLen) return null;

      const cached = this.fromCache(question);
      if (cached) return { answers: cached, source: 'cache' };

      if (!this.endpoints.length) return null;
      this.stats.asked++;
      for (let i = 0; i < this.endpoints.length; i++) {
        const ep = this.endpoints[i];
        const answers = await this.queryEndpoint(ep, question, options);
        if (answers && answers.length) {
          this.stats.hit++;
          this.putCache(question, answers);
          this.log('命中「' + (ep.name || ep.url) + '」：' + answers.join(','));
          return { answers: answers, source: 'remote:' + (ep.name || i) };
        }
      }
      this.stats.miss++;
      return null;
    }

    /** 批量预取：给一批题，返回 {题号: 答案}，只含命中的 */
    async askMany(questions, optionsOf) {
      const out = {};
      for (const q of questions) {
        const opts = optionsOf ? optionsOf(q) : null;
        const r = await this.ask(q, opts);
        if (r) out[String(q.no != null ? q.no : q.id)] = r.answers;
        // 端点之间留点间隔，避免自己把对方打到限流
        await new Promise(res => setTimeout(res, 120));
      }
      return out;
    }

    report() { return { endpoints: this.endpoints.length, cache: this.cache.size, stats: Object.assign({}, this.stats) }; }
  }

  QA.QbankLookup = QbankLookup;
  QA.createLookup = opts => {
    const lk = new QbankLookup(opts);
    QA.currentLookup = lk;
    return lk;
  };
})();
