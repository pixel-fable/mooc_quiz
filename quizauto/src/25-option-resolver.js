(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  class OptionResolver {
    constructor(options) {
      this.options = U.deepMerge({
        threshold: 0.8,
        letterIndex: { a: 0, b: 1, c: 2, d: 3 },
        judgmentIndex: { y: 0, n: 1 }
      }, options || {});
      this.misses = [];
    }

    score(option, answer, index) {
      const text = U.normalize(option.text);
      const target = U.normalize(answer);
      if (!text || !target) return 0;
      const value = U.normalize(option.value == null ? '' : option.value);

      if (text === target || (value && value === target)) return 1;
      if (text.indexOf(target) === 0 && (/^[a-z0-9]{1,2}$/i.test(target) || target.length >= 2)) return 0.95;
      if (text.includes(target)) return 0.88;

      if (Object.prototype.hasOwnProperty.call(this.options.judgmentIndex, target)) {
        if (index === this.options.judgmentIndex[target]) return 0.9;
      }

      if (Object.prototype.hasOwnProperty.call(this.options.letterIndex, target)) {
        if (index === this.options.letterIndex[target]) return 0.85;
      }

      return 0;
    }

    pick(options, answers) {
      const used = new Set();
      const picked = [];
      const misses = [];

      answers.forEach(answer => {
        let bestIndex = -1;
        let bestScore = 0;
        options.forEach((option, index) => {
          if (used.has(index) || option.disabled) return;
          const score = this.score(option, answer, index);
          if (score > bestScore) {
            bestScore = score;
            bestIndex = index;
          }
        });

        if (bestIndex >= 0 && bestScore >= this.options.threshold) {
          used.add(bestIndex);
          picked.push(options[bestIndex]);
        } else {
          misses.push({ answer: answer, bestScore: bestScore });
        }
      });

      this.misses = misses;
      return picked;
    }
  }

  QA.OptionResolver = OptionResolver;
})();
