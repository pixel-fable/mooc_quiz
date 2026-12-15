(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  const DEFAULTS = {
    question: ['.question'],
    title: [
      '.content',
      '.title',
      '.q-title'
    ],
    options: ['.options'],
    option: [
      '.option',
      '.q-option'
    ],
    type: ['.type'],
    toolbar: ['.toolbar'],
    next: [
      '.next-btn',
      '.btn',
      'button',
      'a',
      '[role="button"]'
    ],
    submitWords: ['交卷', '提交', '完成考试', '结束考试', '确认交卷', '提交试卷'],
    modal: [
      '.modal',
      '.dialog',
      '[role="dialog"]',
      '.el-dialog',
      '.ant-modal',
      '.layui-layer'
    ]
  };

  class LegacyExamAdapter {
    constructor(options) {
      this.name = 'legacyExam';
      this.config = U.deepMerge(DEFAULTS, options || {});
      this.cache = null;
    }

    questionRoot() {
      const list = document.querySelectorAll(this.config.question.join(','));
      for (let i = 0; i < list.length; i++) {
        if (U.visible(list[i])) return list[i];
      }
      return list[0] || null;
    }

    getQuestion() {
      const root = this.questionRoot();
      if (!root) return null;
      const titleEl = U.querySelectorFirst(this.config.title, root) ||
        U.querySelectorFirst(this.config.title, document);
      if (!titleEl) return null;
      const text = U.textOf(titleEl);
      if (!text) return null;
      const typeEl = U.querySelectorFirst(this.config.type, root);
      return {
        id: root.getAttribute('data-id') || root.getAttribute('data-question-id') || '',
        text: text,
        type: typeEl ? U.textOf(typeEl) : '',
        element: root,
        titleEl: titleEl,
        title: text
      };
    }

    optionsRoot(question) {
      const root = question && question.element ? question.element : document;
      return U.querySelectorFirst(this.config.options, root) || root;
    }

    getOptions(question) {
      const root = this.optionsRoot(question);
      let elements = [];
      for (let i = 0; i < this.config.option.length; i++) {
        const list = U.toArray(root.querySelectorAll(this.config.option[i])).filter(U.visible);
        if (list.length) {
          elements = list;
          break;
        }
      }

      return elements.map((el, index) => {
        const input = el.querySelector('input[type="radio"],input[type="checkbox"]') || el.querySelector('input');
        const label = el.tagName === 'LABEL' ? el : el.querySelector('label');
        let target = input || label || el;
        if (label && input && (label.contains(input) || (label.htmlFor && document.getElementById(label.htmlFor) === input))) {
          target = label;
        }
        let text = U.textOf(el);
        if (!text && input) text = String(input.value || '');
        return {
          id: el.getAttribute('data-id') || input && input.value || String(index),
          index: index,
          element: el,
          target: target,
          input: input,
          text: text,
          value: input ? input.value : '',
          selected: !!(input && input.checked) ||
            el.getAttribute('aria-selected') === 'true' ||
            el.classList.contains('selected') ||
            el.classList.contains('active'),
          disabled: U.disabled(el) || !!(input && input.disabled)
        };
      });
    }

    signature(question, options) {
      const q = question || this.getQuestion();
      if (!q) return '';
      const list = options || this.getOptions(q);
      return U.normalize(q.text) + '#' + list.map(option => U.normalize(option.text) + ':' + U.normalize(option.value)).join('|');
    }

    snapshot() {
      const question = this.getQuestion();
      if (!question) return null;
      const options = this.getOptions(question);
      return {
        url: location.href,
        text: question.text,
        titleEl: question.titleEl,
        signature: this.signature(question, options),
        optionEls: options.map(option => option.element)
      };
    }

    hasChanged(before) {
      if (!before) return false;
      if (before.url && before.url !== location.href) return true;
      if (before.titleEl && !document.documentElement.contains(before.titleEl)) return true;

      const current = this.getQuestion();
      if (!current) return false;
      if (current.titleEl !== before.titleEl) return true;
      if (U.normalize(current.text) !== U.normalize(before.text)) return true;
      if (this.signature(current) !== before.signature) return true;
      if (before.optionEls && before.optionEls.some(el => !document.documentElement.contains(el))) return true;
      return false;
    }

    findNext() {
      const direct = U.toArray(document.querySelectorAll('.next-btn')).filter(U.visible);
      const ready = direct.find(el => !U.disabled(el));
      if (ready) return ready;

      const toolbars = U.toArray(document.querySelectorAll(this.config.toolbar.join(','))).filter(U.visible);
      for (let t = 0; t < toolbars.length; t++) {
        const nodes = U.toArray(toolbars[t].querySelectorAll(this.config.next.join(','))).filter(U.visible);
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const text = U.compactText(el);
          if (!text || text.length > 40 || !U.isNextText(text)) continue;
          if (U.isSubmitText(text)) continue;
          const target = el.closest('.btn,button,a,[role="button"]') || el;
          if (!U.disabled(target)) return target;
        }
      }

      const nodes = U.toArray(document.querySelectorAll('button,a,[role="button"],input[type="button"],input[type="submit"],.btn')).filter(U.visible);
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const text = U.compactText(el);
        if (!text || text.length > 40 || !U.isNextText(text)) continue;
        if (U.isSubmitText(text)) continue;
        const target = el.closest('button,a,[role="button"],.next-btn,.btn') || el;
        if (!U.disabled(target)) return target;
      }

      return direct[0] || null;
    }

    isSubmit(el) {
      const text = U.textOf(el);
      return U.isSubmitText(text) || this.config.submitWords.some(word => text.indexOf(word) !== -1);
    }

    isBlockingModal() {
      const selectors = this.config.modal.join(',');
      const list = document.querySelectorAll(selectors);
      for (let i = 0; i < list.length; i++) {
        if (!U.visible(list[i])) continue;
        if (list[i].closest('[data-quiz-automation-hud]')) continue;
        return list[i];
      }
      return null;
    }

    describe() {
      return {
        name: this.name,
        question: this.config.question,
        title: this.config.title,
        options: this.config.options,
        option: this.config.option
      };
    }
  }

  QA.LegacyExamAdapter = LegacyExamAdapter;
  QA.registerAdapter('legacyExam', options => new LegacyExamAdapter(options));
})();
