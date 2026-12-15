(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  class QuestionBank {
    constructor(data, options) {
      this.options = U.deepMerge({
        fuzzyThreshold: 0.72,
        minContainRatio: 0.3,
        minFuzzyRatio: 0.45
      }, options || {});
      this.entries = [];
      this.byNorm = new Map();
      if (data) this.load(data);
    }

    static parseAnswers(raw) {
      const out = [];
      const add = value => {
        const text = String(value).trim();
        if (text) out.push(text);
      };
      const walk = value => {
        if (value == null || value === false) return;
        if (Array.isArray(value)) {
          value.forEach(walk);
          return;
        }
        if (typeof value === 'object') {
          const keys = ['answer', 'answers', 'correct', 'correctAnswer', 'correctAnswers', 'value', 'text', 'label', 'option', 'options'];
          const found = keys.find(key => value[key] != null);
          if (found) {
            walk(value[found]);
            return;
          }
          Object.keys(value).forEach(key => {
            if (value[key] === true) add(key);
          });
          return;
        }

        const text = String(value).trim();
        const compact = text.replace(/[|,，、\s]+/g, '').toUpperCase();
        if (/^[A-D]{2,4}$/.test(compact)) {
          compact.split('').forEach(add);
          return;
        }
        if (/^[YN]$/.test(compact)) {
          add(compact);
          return;
        }
        add(text);
      };
      walk(raw);
      return Array.from(new Set(out));
    }

    load(data) {
      this.entries = [];
      this.byNorm = new Map();

      if (Array.isArray(data)) {
        data.forEach((item, index) => {
          if (!item || typeof item !== 'object') return;
          const question = item.question || item.title || item.q || item.text;
          const answer = item.answer != null ? item.answer : item.answers != null ? item.answers : item.correct;
          if (question != null && answer != null) {
            this.add(question, answer, item.id || index);
          }
        });
      } else if (data && typeof data === 'object') {
        Object.keys(data).forEach(key => this.add(key, data[key], key));
      }

      return this;
    }

    add(question, answer, id) {
      const key = String(question == null ? '' : question).trim();
      const normalized = U.normalize(key);
      if (!key || !normalized) return false;
      const entry = {
        id: id == null ? key : id,
        key: key,
        normalized: normalized,
        answers: QuestionBank.parseAnswers(answer)
      };
      this.entries.push(entry);
      if (!this.byNorm.has(normalized)) this.byNorm.set(normalized, entry);
      return true;
    }

    set(question, answer) {
      return this.add(question, answer, question);
    }

    get size() {
      return this.entries.length;
    }

    stats() {
      return {
        size: this.entries.length,
        uniqueNormalized: this.byNorm.size,
        multi: this.entries.filter(entry => entry.answers.length > 1).length
      };
    }

    dice(a, b) {
      if (!a || !b) return 0;
      if (a === b) return 1;
      const aa = Array.from(a);
      const bb = Array.from(b);
      if (aa.length < 2 || bb.length < 2) return 0;
      const map = new Map();
      for (let i = 0; i < aa.length - 1; i++) {
        const gram = aa[i] + aa[i + 1];
        map.set(gram, (map.get(gram) || 0) + 1);
      }
      let hits = 0;
      for (let i = 0; i < bb.length - 1; i++) {
        const gram = bb[i] + bb[i + 1];
        const count = map.get(gram) || 0;
        if (count > 0) {
          hits++;
          map.set(gram, count - 1);
        }
      }
      return (2 * hits) / (aa.length + bb.length - 2);
    }

    match(text) {
      const normalized = U.normalize(text);
      if (!normalized) return null;

      const exact = this.byNorm.get(normalized);
      if (exact) return exact;

      let best = null;
      let bestScore = 0;
      for (let i = 0; i < this.entries.length; i++) {
        const entry = this.entries[i];
        const min = Math.min(entry.normalized.length, normalized.length);
        const max = Math.max(entry.normalized.length, normalized.length);
        if (min < 2 || min / max < this.options.minContainRatio) continue;

        let score = 0;
        if (normalized.includes(entry.normalized) || entry.normalized.includes(normalized)) {
          score = 1 + min / max;
        } else if (min / max >= this.options.minFuzzyRatio) {
          score = this.dice(entry.normalized, normalized);
        }

        if (score > bestScore) {
          bestScore = score;
          best = entry;
        }
      }

      return bestScore >= this.options.fuzzyThreshold ? best : null;
    }
  }

  QA.QuestionBank = QuestionBank;
})();
