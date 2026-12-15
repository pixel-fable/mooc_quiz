(() => {
  'use strict';

  const root = typeof window !== 'undefined' ? window : globalThis;
  const QA = root.QuizAutomation = root.QuizAutomation || {};
  QA.version = '2.0.0';
  QA.adapters = QA.adapters || {};
  QA.plugins = QA.plugins || {};
  QA.data = QA.data || {};

  const U = QA.util = QA.util || {};
  const NOISE = /[\s\u00a0\u1680\u2000-\u200a\u200b-\u200d\u2028\u2029\u202f\u205f\u3000\ufeff!-\/:-@\[-`{-~\u00b7\u2010-\u2027\u2030-\u205e\u3001-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/g;

  U.clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  U.randomInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  U.randomDelay = range => Array.isArray(range) ? U.randomInt(range[0], range[1]) : Math.max(0, Number(range) || 0);
  U.pick = list => list[Math.floor(Math.random() * list.length)];
  U.now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  U.normalize = value => {
    let text = value == null ? '' : String(value);
    try {
      if (text.normalize) text = text.normalize('NFKC');
    } catch (_) {}
    return text.replace(NOISE, '').toLowerCase();
  };

  U.short = (value, size) => {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return text.length > size ? text.slice(0, size) + '…' : text;
  };

  U.deepMerge = (...sources) => {
    const out = {};
    sources.forEach(source => {
      if (!source || typeof source !== 'object' || Array.isArray(source)) return;
      Object.keys(source).forEach(key => {
        const value = source[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          out[key] = U.deepMerge(out[key] || {}, value);
        } else {
          out[key] = value;
        }
      });
    });
    return out;
  };

  U.visible = el => {
    if (!el || !document.documentElement.contains(el)) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  };

  U.disabled = el => {
    if (!el) return true;
    if (el.disabled === true || (el.hasAttribute && el.hasAttribute('disabled'))) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    if (el.classList && (el.classList.contains('disabled') || el.classList.contains('is-disabled'))) return true;
    const style = window.getComputedStyle(el);
    return !!style && style.pointerEvents === 'none';
  };

  U.textOf = el => {
    if (!el) return '';
    return String(el.innerText || el.value || el.textContent || '').replace(/\s+/g, ' ').trim();
  };

  U.compactText = el => U.textOf(el).replace(/\s+/g, '');

  U.isNextText = text => {
    const value = String(text || '');
    return value.indexOf('下一题') !== -1 || value.indexOf('下一題') !== -1;
  };

  U.isSubmitText = text => {
    const value = String(text || '');
    return ['交卷', '提交', '完成考试', '结束考试', '确认交卷', '提交试卷', '完成答题'].some(word => value.indexOf(word) !== -1);
  };

  U.querySelectorFirst = (selectors, parent) => {
    const scope = parent || document;
    let fallback = null;
    for (let s = 0; s < selectors.length; s++) {
      const list = scope.querySelectorAll(selectors[s]);
      for (let i = 0; i < list.length; i++) {
        if (!fallback) fallback = list[i];
        if (U.visible(list[i])) return list[i];
      }
    }
    return fallback;
  };

  U.toArray = value => Array.prototype.slice.call(value || []);

  class CancelledError extends Error {
    constructor(message) {
      super(message || 'cancelled');
      this.name = 'CancelledError';
    }
  }

  class EventBus {
    constructor() {
      this.listeners = Object.create(null);
    }

    on(name, handler) {
      if (typeof handler !== 'function') return () => {};
      const list = this.listeners[name] || (this.listeners[name] = []);
      list.push(handler);
      return () => this.off(name, handler);
    }

    off(name, handler) {
      const list = this.listeners[name];
      if (!list) return;
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    }

    emit(name, payload) {
      const list = this.listeners[name];
      if (!list || !list.length) return;
      list.slice().forEach(handler => {
        try {
          handler(payload);
        } catch (err) {
          if (typeof console !== 'undefined') console.error('[QuizAutomation] listener error:', name, err);
        }
      });
    }
  }

  class Scheduler {
    constructor() {
      this.timers = new Set();
      this.waiters = new Set();
      this.cancelled = false;
    }

    sleep(ms) {
      if (this.cancelled) return Promise.resolve(false);
      const delay = Math.max(0, Number(ms) || 0);
      return new Promise(resolve => {
        const id = setTimeout(() => {
          this.timers.delete(id);
          this.waiters.delete(resolve);
          resolve(true);
        }, delay);
        this.timers.add(id);
        this.waiters.add(resolve);
      });
    }

    cancel() {
      this.cancelled = true;
      this.timers.forEach(id => clearTimeout(id));
      this.timers.clear();
      this.waiters.forEach(resolve => resolve(false));
      this.waiters.clear();
    }

    reset() {
      this.cancel();
      this.cancelled = false;
    }
  }

  QA.CancelledError = CancelledError;
  QA.EventBus = EventBus;
  QA.Scheduler = Scheduler;

  QA.registerAdapter = (name, factory) => {
    if (!name || typeof factory !== 'function') throw new Error('registerAdapter(name, factory) required');
    QA.adapters[name] = factory;
    return factory;
  };

  QA.registerPlugin = (name, factory) => {
    if (!name || typeof factory !== 'function') throw new Error('registerPlugin(name, factory) required');
    QA.plugins[name] = factory;
    return factory;
  };

  QA.on = (name, handler) => {
    if (!QA._eventBus) QA._eventBus = new EventBus();
    return QA._eventBus.on(name, handler);
  };

  QA.emit = (name, payload) => {
    if (!QA._eventBus) QA._eventBus = new EventBus();
    QA._eventBus.emit(name, payload);
  };

  QA.log = (...args) => {
    if (typeof console !== 'undefined') console.info('[QuizAutomation]', ...args);
  };
})();
