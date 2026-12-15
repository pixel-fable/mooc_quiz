/*!
 * QuizAutomation v2.0.0
 * Public bundle: example data + setup panel
 * Generated: 2026-12-15T12:51:14.700Z
 * Note: synthetic events keep isTrusted=false. This toolkit improves realism, not trust.
 */
/*!
 * QuizAutomation v2.0.0
 * Reusable browser library: engine + providers + plugin policy + setup panel
 * Generated: 2026-12-15T12:51:14.690Z
 * Note: synthetic events keep isTrusted=false. This toolkit improves realism, not trust.
 */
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

(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  const DEFAULTS = {
    enabled: true,
    dryRun: false,
    stepDelay: [2, 6],
    pathSteps: [4, 9],
    hoverPause: [8, 24],
    hold: [14, 40],
    pointerEvents: true,
    overshootChance: 0.22,
    jitterX: 0.24,
    jitterY: 0.24,
    logger: null
  };

  class Humanizer {
    constructor(options, runtime) {
      this.config = U.deepMerge(DEFAULTS, options || {});
      this.runtime = runtime || {
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        isActive: () => true
      };
      this.mouse = {
        x: Math.round(window.innerWidth / 2),
        y: Math.round(window.innerHeight / 2)
      };
      this.pointerId = U.randomInt(1, 8);
    }

    log(message) {
      if (this.config.logger) this.config.logger(message);
      else if (typeof console !== 'undefined') console.info('[QuizAutomation][Humanizer]', message);
    }

    active() {
      return this.config.enabled && this.runtime.isActive();
    }

    sleep(ms) {
      return this.runtime.sleep(ms);
    }

    pointFor(el) {
      let rect = el.getBoundingClientRect();
      if ((rect.width < 4 || rect.height < 4) && el.closest) {
        const box = el.closest('.option, .q-option, label, button');
        if (box) {
          const boxRect = box.getBoundingClientRect();
          if (boxRect.width >= 4 && boxRect.height >= 4) rect = boxRect;
        }
      }

      let x;
      let y;
      if (rect.width >= 4 && rect.height >= 4) {
        const padX = Math.min(18, rect.width * this.config.jitterX);
        const padY = Math.min(10, rect.height * this.config.jitterY);
        x = rect.left + padX + Math.random() * Math.max(1, rect.width - padX * 2);
        y = rect.top + padY + Math.random() * Math.max(1, rect.height - padY * 2);
      } else {
        x = this.mouse.x + Math.random() * 40 - 20;
        y = this.mouse.y + Math.random() * 30 - 15;
      }

      return {
        x: Math.round(U.clamp(x, 1, Math.max(2, window.innerWidth - 2))),
        y: Math.round(U.clamp(y, 1, Math.max(2, window.innerHeight - 2)))
      };
    }

    trail(from, to) {
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const distance = Math.sqrt(dx * dx + dy * dy);
      const steps = U.randomInt(this.config.pathSteps[0], this.config.pathSteps[1]);
      const bend = (Math.random() - 0.5) * Math.min(100, Math.max(18, distance * 0.22));
      const length = distance || 1;
      const cx = (from.x + to.x) / 2 - (dy / length) * bend;
      const cy = (from.y + to.y) / 2 + (dx / length) * bend;
      const points = [];

      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        points.push({
          x: Math.round(U.clamp(u * u * from.x + 2 * u * t * cx + t * t * to.x, 1, Math.max(2, window.innerWidth - 2))),
          y: Math.round(U.clamp(u * u * from.y + 2 * u * t * cy + t * t * to.y, 1, Math.max(2, window.innerHeight - 2)))
        });
      }

      if (distance > 70 && Math.random() < this.config.overshootChance) {
        const over = {
          x: Math.round(U.clamp(to.x + (dx / length) * U.randomInt(8, 18), 1, Math.max(2, window.innerWidth - 2))),
          y: Math.round(U.clamp(to.y + (dy / length) * U.randomInt(8, 18), 1, Math.max(2, window.innerHeight - 2)))
        };
        points.splice(Math.max(0, points.length - 1), 0, over);
      }

      return points;
    }

    mouseEvent(type, x, y, extra) {
      const init = {
        bubbles: type !== 'mouseenter' && type !== 'mouseleave',
        cancelable: true,
        composed: true,
        view: window,
        detail: type === 'click' ? 1 : 0,
        screenX: Math.round((window.screenX || 0) + x),
        screenY: Math.round((window.screenY || 0) + y),
        clientX: Math.round(x),
        clientY: Math.round(y),
        button: 0,
        buttons: type === 'mousedown' ? 1 : 0
      };
      Object.assign(init, extra || {});
      try {
        return new MouseEvent(type, init);
      } catch (_) {
        const event = document.createEvent('MouseEvents');
        event.initMouseEvent(
          type,
          init.bubbles,
          init.cancelable,
          window,
          init.detail,
          init.screenX,
          init.screenY,
          init.clientX,
          init.clientY,
          false, false, false, false,
          init.button,
          init.relatedTarget || null
        );
        return event;
      }
    }

    pointerEvent(type, x, y, extra) {
      if (!this.config.pointerEvents || typeof PointerEvent === 'undefined') return null;
      const init = {
        bubbles: type !== 'pointerenter' && type !== 'pointerleave',
        cancelable: true,
        composed: true,
        view: window,
        pointerId: this.pointerId,
        pointerType: 'mouse',
        isPrimary: true,
        width: 1,
        height: 1,
        pressure: type === 'pointerdown' ? 0.5 : 0,
        button: 0,
        buttons: type === 'pointerdown' ? 1 : 0,
        screenX: Math.round((window.screenX || 0) + x),
        screenY: Math.round((window.screenY || 0) + y),
        clientX: Math.round(x),
        clientY: Math.round(y)
      };
      Object.assign(init, extra || {});
      try {
        return new PointerEvent(type, init);
      } catch (_) {
        return null;
      }
    }

    fire(el, type, x, y, extra) {
      if (!el) return false;
      try {
        if (type.indexOf('pointer') === 0) {
          const pointer = this.pointerEvent(type, x, y, extra);
          if (!pointer) return false;
          el.dispatchEvent(pointer);
          return true;
        }
        el.dispatchEvent(this.mouseEvent(type, x, y, extra));
        return true;
      } catch (err) {
        if (typeof console !== 'undefined') console.warn('[QuizAutomation] event failed:', type, err);
        return false;
      }
    }

    async click(el, geometryEl) {
      if (!el) return false;
      if (this.config.dryRun) {
        this.log('DRY-RUN click: ' + U.short(U.textOf(el), 50));
        return true;
      }
      if (!this.config.enabled) {
        try { el.click(); return true; } catch (_) { return false; }
      }

      try {
        try {
          (geometryEl || el).scrollIntoView({ block: 'center', inline: 'center' });
        } catch (_) {
          try { (geometryEl || el).scrollIntoView(); } catch (e) {}
        }
        try { el.focus({ preventScroll: true }); } catch (_) {
          try { el.focus(); } catch (e) {}
        }

        const from = { x: this.mouse.x, y: this.mouse.y };
        const to = this.pointFor(geometryEl || el);
        const points = this.trail(from, to);
        const previousHover = document.elementFromPoint(from.x, from.y) || document.body;

        for (let i = 0; i < points.length; i++) {
          if (!this.active()) return false;
          const point = points[i];
          const last = { x: this.mouse.x, y: this.mouse.y };
          const hover = document.elementFromPoint(point.x, point.y) || document.body;
          this.fire(hover, 'pointermove', point.x, point.y, {
            movementX: point.x - last.x,
            movementY: point.y - last.y
          });
          this.fire(hover, 'mousemove', point.x, point.y, {
            movementX: point.x - last.x,
            movementY: point.y - last.y
          });
          this.mouse = point;
          await this.sleep(U.randomDelay(this.config.stepDelay));
        }

        if (!this.active()) return false;
        const hover = document.elementFromPoint(to.x, to.y) ||
          (geometryEl && U.visible(geometryEl) ? geometryEl : el);

        if (previousHover && previousHover !== hover) {
          this.fire(previousHover, 'pointerout', from.x, from.y, { relatedTarget: hover });
          this.fire(previousHover, 'mouseout', from.x, from.y, { relatedTarget: hover });
        }
        this.fire(hover, 'pointerover', to.x, to.y, { relatedTarget: previousHover || null });
        this.fire(hover, 'mouseover', to.x, to.y, { relatedTarget: previousHover || null });
        this.fire(hover, 'pointerenter', to.x, to.y, { bubbles: false, relatedTarget: previousHover || null });
        this.fire(hover, 'mouseenter', to.x, to.y, { bubbles: false, relatedTarget: previousHover || null });
        this.fire(hover, 'pointermove', to.x, to.y, { movementX: to.x - from.x, movementY: to.y - from.y });
        this.fire(hover, 'mousemove', to.x, to.y, { movementX: to.x - from.x, movementY: to.y - from.y });

        await this.sleep(U.randomDelay(this.config.hoverPause));
        if (!this.active()) return false;

        this.fire(el, 'pointerdown', to.x, to.y);
        const down = this.fire(el, 'mousedown', to.x, to.y);
        await this.sleep(U.randomDelay(this.config.hold));
        if (!this.active()) return false;
        this.fire(el, 'pointerup', to.x, to.y);
        const up = this.fire(el, 'mouseup', to.x, to.y);
        const clicked = this.fire(el, 'click', to.x, to.y);
        this.mouse = to;
        return down && up && clicked;
      } catch (err) {
        if (typeof console !== 'undefined') console.error('[QuizAutomation] human click failed:', err);
        return false;
      }
    }

    keyEvent(type, extra) {
      const init = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        key: '',
        code: '',
        keyCode: 0,
        which: 0
      };
      Object.assign(init, extra || {});
      try {
        return new KeyboardEvent(type, init);
      } catch (_) {
        const event = document.createEvent('KeyboardEvent');
        event.initKeyboardEvent(type, true, true, window, init.key, 0, '', false, '');
        return event;
      }
    }

    fireKey(el, type, extra) {
      try {
        el.dispatchEvent(this.keyEvent(type, extra));
        return true;
      } catch (_) {
        return false;
      }
    }

    async type(el, text) {
      if (!el) return false;
      if (this.config.dryRun) {
        this.log('DRY-RUN type: ' + U.short(text, 50));
        return true;
      }
      try {
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(
          el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
          'value'
        );
        let value = String(el.value || '');
        for (let i = 0; i < String(text).length; i++) {
          if (!this.active()) return false;
          const ch = String(text)[i];
          value += ch;
          this.fireKey(el, 'keydown', { key: ch });
          if (setter && setter.set) setter.set.call(el, value);
          else el.value = value;
          try {
            el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: false, data: ch, inputType: 'insertText' }));
          } catch (_) {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
          this.fireKey(el, 'keyup', { key: ch });
          await this.sleep(U.randomInt(18, 55));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      } catch (err) {
        if (typeof console !== 'undefined') console.warn('[QuizAutomation] type failed:', err);
        return false;
      }
    }
  }

  QA.Humanizer = Humanizer;
})();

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

/* ============================================================
   33-video-drive.js — 视频/音频进度驱动

   核心思路（抄自 HomeworkKiller4BJTU 的做法，比开倍速稳）：
     找 <video>/<audio> → 读 duration → currentTime 跳到末尾前 1~2 秒
     → play() → 轮询 currentTime 直到 ended 或接近 duration

   为什么不用 playbackRate=16：
     平台对倍速常有上限校验，也会看 play/timeupdate 的事件序列；
     "直接拖到接近末尾再让它自然播完"更不容易被判异常。
   ============================================================ */
(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');
  const U = QA.util;

  const DEFAULTS = {
    toRatio: 0.98,          // 跳到 duration * 0.98
    tailSeconds: 2,         // 距离结束留几秒
    perVideoTimeoutMs: 60000,
    pollMs: 400,
    muted: true,
    playbackRate: 1,
    playAll: true
  };

  class VideoDrive {
    constructor(options) {
      this.config = U.deepMerge(DEFAULTS, options || {});
      this.logs = [];
      this.state = 'idle';
    }

    log(message) {
      this.logs.push({ t: new Date().toISOString(), message: String(message) });
      console.info('[VideoDrive]', message);
      return this;
    }

    /** 页面上所有媒体元素（含 iframe 内的一层） */
    media() {
      const out = U.toArray(document.querySelectorAll('video, audio')).filter(el => el.getClientRects().length);
      // 同源 iframe 里也找一层
      U.toArray(document.querySelectorAll('iframe')).forEach(fr => {
        try {
          const d = fr.contentDocument;
          if (d) U.toArray(d.querySelectorAll('video, audio')).forEach(el => out.push(el));
        } catch (_) {}
      });
      return out;
    }

    report(el, index) {
      return {
        index: index,
        tag: el.tagName.toLowerCase(),
        duration: Number(el.duration) || 0,
        currentTime: Number(el.currentTime) || 0,
        paused: !!el.paused,
        ended: !!el.ended,
        readyState: el.readyState
      };
    }

    async drive(el, index) {
      const cfg = this.config;
      const d = Number(el.duration);
      if (!Number.isFinite(d) || d <= 0) {
        this.log(`#${index} 没有 duration（可能还没加载），跳过`);
        return { index, ok: false, reason: 'no-duration' };
      }

      // 目标时间：距结尾留 tailSeconds，但至少是 0
      const target = Math.max(0, Math.min(d * cfg.toRatio, d - cfg.tailSeconds));
      const before = Number(el.currentTime) || 0;

      try {
        el.muted = cfg.muted;
        if (cfg.playbackRate && cfg.playbackRate !== 1) el.playbackRate = cfg.playbackRate;
        el.currentTime = target;
        const p = el.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) {
        this.log(`#${index} 设置或播放失败：${e && e.message}`);
      }

      const started = Date.now();
      while (Date.now() - started < cfg.perVideoTimeoutMs) {
        await new Promise(r => setTimeout(r, cfg.pollMs));
        const ct = Number(el.currentTime) || 0;
        if (el.ended || ct >= d - 0.35) {
          this.log(`#${index} 完成：${before.toFixed(1)}s → ${ct.toFixed(1)}s / ${d.toFixed(1)}s`);
          return { index, ok: true, duration: d, from: before, to: ct };
        }
        // 卡住（暂停/加载）就再推一把
        if (el.paused && !el.ended) {
          try { const p2 = el.play(); if (p2 && p2.catch) p2.catch(() => {}); } catch (_) {}
        }
      }
      const ct = Number(el.currentTime) || 0;
      this.log(`#${index} 超时：停在 ${ct.toFixed(1)}s / ${d.toFixed(1)}s`);
      return { index, ok: false, reason: 'timeout', duration: d, to: ct };
    }

    async run() {
      this.state = 'running';
      // 顺手开弹题拦截（模块 34，移植自 ChinaMOOC-Auto / MIT）
      try { if (QA.popupGuard && QA.popupGuard.start) QA.popupGuard.start(); } catch (_) {}
      const list = this.media();
      this.log(`找到 ${list.length} 个媒体元素`);
      const results = [];
      if (!list.length) {
        this.state = 'stopped';
        return { total: 0, results: [] };
      }
      const targets = this.config.playAll ? list : [list[0]];
      for (let i = 0; i < targets.length; i++) {
        results.push(await this.drive(targets[i], i));
      }
      this.state = 'stopped';
      const ok = results.filter(r => r.ok).length;
      this.log(`结束：${ok}/${results.length} 个跑到末尾`);
      return { total: results.length, ok: ok, results: results };
    }

    status() { return { state: this.state, logs: this.logs.slice() }; }
  }

  QA.VideoDrive = VideoDrive;
  QA.startVideo = options => {
    const v = new VideoDrive(options);
    QA.currentVideo = v;
    v.run();
    return v;
  };
})();

/* ============================================================
   34-popup-guard.js —— 视频弹题拦截

   来源：移植自 weiy02/ChinaMOOC-Auto  main.js
        https://github.com/weiy02/ChinaMOOC-Auto/blob/main/main.js
        MIT License, © weiy02
        对应原文件约 4720–4900 行（POPUP_GUARD / installPopupGuard /
        sweepQuizOverlays / hideQuizOverlay / resumeAfterGuard）
   修改：包成 QuizAutomation 模块并暴露 start/stop/status；
        选择器与判定逻辑保持原样，只把日志接到 QA 的 log。

   原理（原作者注释，保留）：
     浮层删了平台会再插，但**暂停只发生在打点那一次**——那次没停，后面就不会再停。
     所以劫持 pause：先压住 1.2 秒，期间冒出浮层就判定是弹题、保持播放；
     没冒出来说明是别的暂停（切清晰度/用户手点），补一次真正的 pause。
   ============================================================ */
(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');

  const GUARD = { active: false, installed: false, prevPause: null, observer: null, sweepTimer: null, lastSweepAt: 0, popupSeenAt: 0, hidden: 0, blocked: 0, resumed: 0 };

  const SWEEP_SELECTOR = '[class*="dialog"],[class*="modal"],[class*="popup"],[class*="layer"],[class*="overlay"],[class*="mask"]';
  const log = m => { try { console.info('[PopupGuard]', m); } catch (_) {} };

  const findVideo = () => document.querySelector('video');

  function hideQuizOverlay(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.__marHidden) return false;
    // 不能收掉包着播放器的节点——那等于把播放器一起收掉
    const v = findVideo();
    if (v && el.contains && el.contains(v)) return false;
    const cls = String(el.className || '');
    if (!/dialog|modal|popup|layer|overlay|mask|quiz|question/i.test(cls)) return false;
    try {
      el.style.setProperty('display', 'none', 'important');
      el.__marHidden = true;
    } catch (_) { return false; }
    // 顺手收掉同级的遮罩/背板：它会把鼠标事件全吃掉，后面要点的按钮就点不动
    const parent = el.parentElement;
    if (parent) {
      const kids = parent.children;
      for (let i = 0; i < kids.length; i++) {
        const sib = kids[i];
        if (!sib || sib === el) continue;
        if (!/mask|overlay|backdrop|shadow|modal/i.test(String(sib.className || ''))) continue;
        try { sib.style.setProperty('display', 'none', 'important'); sib.__marHidden = true; } catch (_) {}
      }
    }
    GUARD.hidden++;
    GUARD.popupSeenAt = Date.now();
    return true;
  }

  function sweepQuizOverlays() {
    if (!GUARD.active) return 0;
    const now = Date.now();
    if (now - GUARD.lastSweepAt < 120) return 0;   // 插入高峰时限流，别把主线程占满
    GUARD.lastSweepAt = now;
    let els;
    try { els = document.querySelectorAll(SWEEP_SELECTOR); } catch (_) { return 0; }
    let n = 0;
    for (let i = 0; i < els.length && n < 6; i++) if (hideQuizOverlay(els[i])) n++;
    return n;
  }

  function scheduleSweep() {
    if (GUARD.sweepTimer) return;
    GUARD.sweepTimer = setTimeout(() => { GUARD.sweepTimer = null; sweepQuizOverlays(); }, 100);
  }

  function resumeAfterGuard() {
    const v = findVideo();
    if (!v || !v.paused) return false;
    try {
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
      GUARD.resumed++;
      return true;
    } catch (_) { return false; }
  }

  function install() {
    if (GUARD.installed) return;
    if (typeof HTMLMediaElement === 'undefined' || !HTMLMediaElement.prototype.pause) return;
    GUARD.prevPause = HTMLMediaElement.prototype.pause;
    GUARD.installed = true;

    HTMLMediaElement.prototype.pause = function () {
      if (!GUARD.active) return GUARD.prevPause.apply(this, arguments);
      if (this.paused) return;                    // 已是暂停态，原生也不做事
      const media = this;
      const prevPause = GUARD.prevPause;
      GUARD.blocked++;
      setTimeout(() => {
        try {
          if (!GUARD.active) { prevPause.call(media); return; }
          // 2.5 秒内见过浮层 → 认定这次暂停是弹题干的，作废
          if (Date.now() - GUARD.popupSeenAt < 2500) return;
          if (media.paused) return;
          prevPause.call(media);                  // 别的暂停，恢复原生行为
        } catch (_) {}                            // 播放器可能已被 SPA 换掉
      }, 1200);
      return undefined;
    };
  }

  function start() {
    install();
    GUARD.active = true;
    GUARD.popupSeenAt = 0;
    if (!GUARD.observer && window.MutationObserver) {
      GUARD.observer = new MutationObserver(records => {
        if (!GUARD.active) return;
        for (let i = 0; i < records.length; i++) {
          const added = records[i].addedNodes;
          for (let j = 0; j < added.length; j++) {
            const node = added[j];
            if (!node || node.nodeType !== 1) continue;
            // 只对「看起来像浮层」的新节点扫描，避免整页变动都触发
            if (!/dialog|modal|popup|layer|overlay|mask|question|quiz/i.test(String(node.className || ''))) continue;
            scheduleSweep();
            return;
          }
        }
      });
      try { GUARD.observer.observe(document.body, { childList: true, subtree: true }); }
      catch (_) { GUARD.observer = null; }
    }
    log('已开启：暂停会被压住，浮层出现即收掉');
    scheduleSweep();                              // 进视频时可能已有残留浮层
    return GUARD;
  }

  function stop() {
    GUARD.active = false;
    if (GUARD.observer) { try { GUARD.observer.disconnect(); } catch (_) {} GUARD.observer = null; }
    if (GUARD.sweepTimer) { clearTimeout(GUARD.sweepTimer); GUARD.sweepTimer = null; }
    if (GUARD.installed && GUARD.prevPause) {
      try { HTMLMediaElement.prototype.pause = GUARD.prevPause; } catch (_) {}
      GUARD.installed = false;
    }
    log('已关闭');
    return GUARD;
  }

  QA.popupGuard = { start, stop, sweep: sweepQuizOverlays, resume: resumeAfterGuard, state: GUARD };
})();

/* ============================================================
   35-quiz-lite.js —— 随堂测验作答（整体移植，自给自足）

   切片来源：weiy02/ChinaMOOC-Auto  main.js 第 22–4295 行（MIT, © weiy02）
      机械切片，逻辑未改一字；起止行号见 _ref/chinaMOOC/ported/quiz-lite.meta.json
      区间已含：CONFIG / PAGE_CONFIG / hasQuestionBlocks / taskState / sleep / realClick
               / 课程UI检测 / spoc* / lq* / completeLessonQuiz / retryQuizRender
   本文件由我们编写：仅外层 IIFE 与末尾门面
   ============================================================ */
(() => {
  'use strict';
  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');
  const U = QA.util;

  /* ---------------- 以下为原样切片（ChinaMOOC-Auto, MIT, © weiy02） ---------------- */
    var CONFIG = {
        COMMENT: '科技改变生活',
        BATCH_COUNT: 10,
        DELAY_AFTER_SUBMIT: 2000,
        DELAY_AFTER_CLICK: 300,
        MAX_ITERATIONS: 200,
        CANCEL_POLL_INTERVAL: 60,
        FIX_MAX_LOOPS: 60,
        FIX_PAGE_WAIT: 2500,
        FIX_LIST_WAIT: 3000,

        // ---- 课堂讨论自动回复 ----
        // 回复正文的长度上限。别人的答复可能是长篇大论，整段照搬既显眼又容易
        // 触发字数限制，超过就从句子边界截断。
        DISCUSS_MAX_LEN: 200,
        // 比这更短的正文不当作“答复”看待（多半是「已删除」「图片」之类的占位）
        DISCUSS_MIN_LEN: 2,
        // 单条讨论最多解析多少个答复，防止楼层上千时卡住
        DISCUSS_MAX_ITEMS: 300,
        // 已回复记录最多留多少条（按讨论标题 + 页面地址去重）
        DISCUSS_HISTORY_MAX: 300,
        // 填入编辑器后到点「发布」之间的等待，给富文本框架留出同步时间
        DISCUSS_FILL_WAIT: 600,

        // ---- 自动学习（新版学习页 #/learn/content?type=detail&id=xxx）----
        LEARN_DOC_PAGE_MS: 1000,        // 文档每页停留 1 秒（用户要求）
        LEARN_NAV_WAIT: 5000,           // 切换内容后的加载等待上限
        LEARN_QUIZ_RESUME_WAIT: 8000,   // 提交视频弹题后，等待视频自动恢复播放的最长时间
        LEARN_QUIZ_VISIT_MS: 2500,      // 非随堂测验（单元测验/作业/考试页）的兜底停留，很短，只为不硬跳
        LEARN_OTHER_VISIT_MS: 10000,    // 富文本等其它内容停留 10 秒后自动跳转（用户要求）
        LEARN_VIDEO_END_MARGIN: 1.5,    // 距视频结尾还剩多少秒视为“已看完”
        LEARN_CONTENT_READY_WAIT: 15000, // 内容加载就绪的最大等待时间（修复“没加载完就跳转”）
        LEARN_IDLE_POLL: 600,           // 视频监控轮询间隔（毫秒）
        LEARN_MAX_PAGE_FLIPS: 600,      // 单个文档最多翻多少页（保险上限）
        LEARN_MAX_ITEMS: 200,           // 单章最多处理多少内容（保险上限）

        // ---- 随堂测验（自动学习）----
        // 小节里那个「测试」就是随堂测验，不限次数、做完可以重做，所以自动学习时
        // 直接作答并提交（MOOC / SPOC 一致）。单元测验、考试是独立页，永远不碰。
        LEARN_AUTO_QUIZ: true,
        // 随堂测验提交后停留多久再跳下一个内容（用户要求 10 秒）
        LEARN_QUIZ_AFTER_MS: 10000,
        // 判定「是不是随堂测验」时最多等多久让题块渲染出来。
        // 刚切到「测试」标签时容器往往还是空的，立刻判会把随堂测验误判成
        // 单元测验/考试而直接跳过（手动点按钮时页面早已加载完，所以不会复现）。
        LEARN_QUIZ_READY_WAIT: 8000,
        // 每次跳转后强制停留多久才开始处理新内容（用户要求 10 秒）。
        // 页面刚切过去时 DOM 往往还是上一份内容，立即判定会误判类型，
        // 甚至把“还没开始的内容”当成已完成而马上跳到下一节。
        LEARN_JUMP_SETTLE_MS: 10000,
        // 落点是「此前已经看完」的视频时，不必等满 10 秒。
        // 平台对已完成视频常常约 5 秒就自动跳到下一集（而且是下一个视频，
        // 中间的文档/测验/讨论直接被跨过去）。这里只留一个确认 DOM 的短窗口，
        // 抢在平台自动跳转之前由脚本自己按内容条顺序前进。
        LEARN_JUMP_SETTLE_FAST_MS: 1500,
        // 连续视频是否跳过（1.14.x 的老行为：视频→视频 直接跳过第二个）。
        // 默认 false：逐个处理才不会漏学；想回到老行为改成 true。
        LEARN_SKIP_CONSECUTIVE_VIDEO: false,

        // ---- 视频播放中的弹题 ----
        // 首选方案：不让弹题打断播放。两层拦截——
        //   1. 劫持 HTMLMediaElement.prototype.pause，弹题那一下暂停不真的执行；
        //   2. MutationObserver 盯着新增节点，浮层一插进来就立刻隐藏掉。
        // 视频因此能一播到底，不会卡在“答题才能继续”。
        // 注意：这是前端拦截，平台若按“弹题通过数”结算进度，可能不计这一段。
        // 出现这种情况把这个开关关掉，就会退回下面的自动作答。
        LEARN_VIDEO_SKIP_POPUP: true,
        // 兜底方案：拦截没成功（浮层反复出现、或它包着播放器没法隐藏）时，
        // 自动选答案并提交。答案优先从课件接口里取，取不到才按顺位猜。
        LEARN_VIDEO_ANSWER_POPUP: true,
        // 拦截成功后的观察窗口：这段时间内视频仍停着，就认定拦截失败，转兜底作答
        LEARN_VIDEO_GUARD_GRACE: 4000,
    };

    var LIST_CONFIG = {
        // 表格特征词：表格内容包含以下任一词，即视作评分列表
        tableHints: /作业列表|你的评分|学生名|学号|提交时间/,

        // 通用列表结构（非表格时兜底）
        itemSelectors: [
            '.j-list .item',
            '.list-item',
            '.evaluate-list .item',
            '[class*="review-list"] [class*="item"]',
            '[class*="homework-list"] [class*="item"]',
            '[class*="evaluate-list"] [class*="item"]',
            '.m-list .item',
        ],
        scoreSelectors: [
            '.score', '.mark', '.fraction', '.grade',
            '[class*="score"]', '[class*="mark"]', '[class*="fraction"]',
        ],
        enterText: /修改互评|继续互评|进入互评|去互评|开始互评|立即互评|互评|评分|查看/,
        backText: /返回|返回列表|回到列表/,
        completedText: /已完成|已评|已提交|修改互评|继续互评/,
    };

    // 页面路由特征。icourse163 是 hash 路由的单页应用，URL 会随导航变化，
    // 因此每次判定都要重新读 location.href，不能只在启动时判定一次。
    var PAGE_CONFIG = {
        // 考试页：只能提交一次、可能有时限，风险最高，优先识别
        examUrl: /examObject|examIndex|examPaper|\/learn\/exam/i,
        // 答题页：测验 / 单元作业客观题 / 考试
        quizUrl: /quizObject|quizIndex|testObject|\/learn\/quiz|\/learn\/test|homeworkObject|\/learn\/homework/i,
    };

    // 答题页的 DOM 特征。比 URL 可靠：icourse163 的 hash 路由把测验、作业、
    // 已交卷的答案解析都挂在 #/learn/content 下，URL 分不出来。
    function hasQuestionBlocks() {
        return document.querySelectorAll(
            '.u-questionItem, .m-choiceQuestion, .m-subjectiveQuestion, .m-fillblankQuestion, .j-questionItem, ' +
            '[class*="questionItem"], [class*="question-item"], [class*="choiceQuestion"], [class*="fillblankQuestion"], ' +
            '[class*="fillblank"], [class*="judgeQuestion"], [class*="objectiveQuestion"], [class*="testItem"]'
        ).length > 0;
    }

    // ===================== 任务状态 =====================
    var taskState = { running: false, cancelled: false };

    function makeCancelError() {
        var e = new Error('已停止');
        e.__cancelled = true;
        return e;
    }

    function sleep(ms) {
        return new Promise(function (resolve, reject) {
            var start = Date.now();
            function tick() {
                if (taskState.cancelled) { reject(makeCancelError()); return; }
                if (Date.now() - start >= ms) { resolve(); return; }
                setTimeout(tick, CONFIG.CANCEL_POLL_INTERVAL);
            }
            tick();
        });
    }

    // 带提前退出的等待：early() 返回 true（如用户点了【下一节】）时立即结束
    function sleepWhile(ms, early) {
        return new Promise(function (resolve, reject) {
            var start = Date.now();
            function tick() {
                if (taskState.cancelled) { reject(makeCancelError()); return; }
                if (Date.now() - start >= ms || (typeof early === 'function' && early())) { resolve(); return; }
                setTimeout(tick, 250);
            }
            tick();
        });
    }

    async function waitFor(fn, timeoutMs, intervalMs) {
        var start = Date.now();
        var iv = intervalMs || 200;
        while (Date.now() - start < timeoutMs) {
            if (taskState.cancelled) throw makeCancelError();
            try { if (fn()) return true; } catch (e) { /* ignore */ }
            await sleep(iv);
        }
        return false;
    }

    // ===================== 基础工具 =====================
    function isVisible(el) {
        if (!el) return false;
        var s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) < 0.05) return false;
        if (el.offsetParent === null && s.position !== 'fixed') return false;
        return true;
    }

    function realClick(el) {
        if (!el) return;
        var types = ['mousedown', 'mouseup', 'click'];
        for (var i = 0; i < types.length; i++) {
            el.dispatchEvent(new MouseEvent(types[i], { bubbles: true, cancelable: true, view: window }));
        }
    }

    function setNativeValue(el, value) {
        if (!el) return;
        var proto = el.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
        var descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        var setter = descriptor ? descriptor.set : null;
        if (setter) setter.call(el, value); else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // ===================== 本地存储 =====================
    // 只有 localStorage 一条来源。读写都要吞掉异常：隐私模式下 localStorage
    // 会直接抛，而存的是开关状态和回复留痕这类非关键数据，不能因为存不下就崩。
    function readStore(key, fallback) {
        try {
            var raw = localStorage.getItem(key);
            if (!raw) return fallback;
            return JSON.parse(raw);
        } catch (e) {
            console.warn('[MOOC助手] 读取本地存储失败', key, e);
            return fallback;
        }
    }

    function writeStore(key, val) {
        try {
            localStorage.setItem(key, JSON.stringify(val));
            return true;
        } catch (e) {
            console.warn('[MOOC助手] 写入本地存储失败', key, e);
            return false;
        }
    }

    // ===================== 解除复制限制 =====================
    // 慕课的课件、字幕、题目普遍禁止选中与复制，手段通常是三类：
    //   1. CSS：在 body 或内容容器上设 user-select: none
    //   2. 事件：在 document/body 上挂 copy / cut / selectstart / contextmenu /
    //      dragstart 的处理器，或直接给 on* 属性赋值并 return false
    //   3. 键盘：拦截 Ctrl/⌘ + C / X / A 并 preventDefault
    // 对应两种反制：
    //   - 注入带 !important 的样式表。样式表里的 !important 优先于元素的行内样式，
    //     所以即便站点用 JS 写 body.style.userSelect = 'none' 也压不过它。
    //   - 在 window 的【捕获阶段】掐断事件传播。捕获阶段 window 早于 document，
    //     所以比站点挂在 document 上的捕获监听还早。
    //     关键是只掐传播、不调 preventDefault —— 浏览器的选中/复制/右键菜单等
    //     默认行为必须保留，否则连正常功能一起取消掉了；而站点挂的拦截逻辑
    //     收不到事件，自然也就拦不住。
    var COPY_UNLOCK = {
        STYLE_ID: 'mar-copy-unlock-style',
        KEY: 'mar.copyUnlock',
        EVENTS: ['copy', 'cut', 'paste', 'selectstart', 'contextmenu', 'dragstart'],
    };

    var copyUnlockBound = false;

    function copyUnlockCss() {
        return [
            'html, body, body * {',
            '  -webkit-user-select: text !important;',
            '  -moz-user-select: text !important;',
            '  -ms-user-select: text !important;',
            '  user-select: text !important;',
            '  -webkit-touch-callout: default !important;',
            '}',
            'img, a { -webkit-user-drag: auto !important; }',
        ].join('\n');
    }

    function copyUnlockHandler(e) {
        e.stopImmediatePropagation();
    }

    // 只拦「复制 / 剪切 / 全选」组合键。不这么收窄的话，在 window 捕获阶段
    // 拦掉全部 keydown 会把站点的搜索框和快捷键一起弄坏。
    function copyUnlockKeydown(e) {
        var k = String(e.key || '').toLowerCase();
        if ((e.ctrlKey || e.metaKey) && (k === 'c' || k === 'x' || k === 'a')) {
            e.stopImmediatePropagation();
        }
    }

    function isCopyUnlockOn() {
        return readStore(COPY_UNLOCK.KEY, false) === true;
    }

    function applyCopyUnlock(on) {
        var existing = document.getElementById(COPY_UNLOCK.STYLE_ID);
        if (on) {
            if (!existing) {
                var style = document.createElement('style');
                style.id = COPY_UNLOCK.STYLE_ID;
                style.textContent = copyUnlockCss();
                (document.head || document.documentElement).appendChild(style);
            }
            if (!copyUnlockBound) {
                for (var i = 0; i < COPY_UNLOCK.EVENTS.length; i++) {
                    window.addEventListener(COPY_UNLOCK.EVENTS[i], copyUnlockHandler, true);
                }
                window.addEventListener('keydown', copyUnlockKeydown, true);
                copyUnlockBound = true;
            }
        } else {
            if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
            if (copyUnlockBound) {
                for (var j = 0; j < COPY_UNLOCK.EVENTS.length; j++) {
                    window.removeEventListener(COPY_UNLOCK.EVENTS[j], copyUnlockHandler, true);
                }
                window.removeEventListener('keydown', copyUnlockKeydown, true);
                copyUnlockBound = false;
            }
        }
        writeStore(COPY_UNLOCK.KEY, !!on);
    }

    function updateCopyUnlockButton() {
        var btn = document.getElementById('mar-copy-unlock');
        if (!btn) return;
        var on = isCopyUnlockOn();
        btn.textContent = '解除复制限制：' + (on ? '开' : '关');
        if (on) btn.classList.add('mar-on'); else btn.classList.remove('mar-on');
    }

    function toggleCopyUnlock() {
        var next = !isCopyUnlockOn();
        applyCopyUnlock(next);
        updateCopyUnlockButton();
        updateStatus(next
            ? '🔓 已解除复制限制：可选中、可右键、Ctrl/⌘+C 可用'
            : '🔒 已恢复页面原本的复制限制');
    }

    // ===================== 视频弹题拦截开关 =====================
    // 默认跟 CONFIG.LEARN_VIDEO_SKIP_POPUP 走；用户手动切过一次，就以本地存的值为准。
    // 之所以要留这个开关：拦截是纯前端动作，如果平台按「弹题通过数」结算学习进度，
    // 关掉它退回「自动作答并提交」才是安全路径。
    var POPUP_SKIP = { KEY: 'mar.popupSkip' };

    function isPopupSkipOn() {
        var v = readStore(POPUP_SKIP.KEY, null);
        if (v === null || v === undefined) return !!CONFIG.LEARN_VIDEO_SKIP_POPUP;
        return !!v;
    }

    function updatePopupSkipButton() {
        var btn = document.getElementById('mar-popup-skip');
        if (!btn) return;
        var on = isPopupSkipOn();
        btn.textContent = '视频弹题拦截：' + (on ? '开' : '关');
        if (on) btn.classList.add('mar-on'); else btn.classList.remove('mar-on');
    }

    function togglePopupSkip() {
        var next = !isPopupSkipOn();
        writeStore(POPUP_SKIP.KEY, next);
        updatePopupSkipButton();
        updateStatus(next
            ? '⏭ 已开启弹题拦截：视频不再被弹题打断，浮层一出现就收掉'
            : '📝 已关闭弹题拦截：弹题正常出现，脚本自动选答案并提交');
    }

    // ===================== 页面类型判定 =====================
    // 互评逻辑在答题页上是危险的：rateCurrentAssignment 会把页面上所有 radio 按
    // “分值最高”分组选中——在测验页那就是错答案，紧接着 submitCurrent 会把它提交。
    // 因此互评只在【明确解析出评分列表、且不在答题路由上】时才允许运行：宁可漏跑，不可误跑。
    function detectPageType() {
        var href = location.href;
        if (PAGE_CONFIG.examUrl.test(href)) return 'exam';
        if (PAGE_CONFIG.quizUrl.test(href)) return 'quiz';
        // URL 分不出来时靠 DOM 兜底：测验、单元作业、已交卷的答案解析都挂在
        // #/learn/content 下，光看 URL 全是同一个路由。
        if (hasQuestionBlocks()) return 'question';
        return 'unknown';
    }

    function assertReviewPage() {
        var type = detectPageType();
        if (type === 'quiz' || type === 'exam' || type === 'question') {
            updateStatus('⚠️ 当前是答题页面，互评功能已禁用（避免把题目选项当成分数选中）');
            return false;
        }
        var list = parseScoreList();
        if (!list || list.items.length === 0) {
            updateStatus('⚠️ 未检测到互评列表，互评功能不在此页面运行');
            return false;
        }
        return true;
    }

    // ===================== 分值解析 =====================
    function parseScoreFromText(text) {
        if (!text) return null;
        var m = text.match(/(\d+(?:\.\d+)?)\s*分/);
        if (m) return parseFloat(m[1]);
        m = text.match(/^(\d+(?:\.\d+)?)$/);
        if (m) return parseFloat(m[1]);
        m = text.match(/(\d+(?:\.\d+)?)/);
        if (m) return parseFloat(m[1]);
        return null;
    }

    function getScoreFromRadio(r) {
        var lbl = r.closest('label');
        if (!lbl && r.id) {
            try { lbl = document.querySelector('label[for="' + CSS.escape(r.id) + '"]'); }
            catch (e) { lbl = null; }
        }
        if (lbl) { var s1 = parseScoreFromText(lbl.textContent); if (s1 !== null && !isNaN(s1)) return s1; }
        if (r.parentElement) { var s2 = parseScoreFromText(r.parentElement.textContent); if (s2 !== null && !isNaN(s2)) return s2; }
        var attrs = ['data-score', 'data-value', 'data-val'];
        for (var i = 0; i < attrs.length; i++) {
            var v = r.getAttribute(attrs[i]);
            if (v) { var n = parseFloat(v); if (!isNaN(n)) return n; }
        }
        if (r.value) { var nv = parseFloat(r.value); if (!isNaN(nv)) return nv; }
        return null;
    }

    function getScoreFromElement(el) {
        if (!el) return null;
        var attrs = ['data-score', 'data-value', 'data-val'];
        for (var i = 0; i < attrs.length; i++) {
            var v = el.getAttribute ? el.getAttribute(attrs[i]) : null;
            if (v) { var n = parseFloat(v); if (!isNaN(n)) return n; }
        }
        if (el.querySelector) {
            var inner = el.querySelector('input');
            if (inner && inner.value) { var ni = parseFloat(inner.value); if (!isNaN(ni)) return ni; }
        }
        var s1 = parseScoreFromText((el.textContent || '').trim());
        if (s1 !== null && !isNaN(s1)) return s1;
        if (el.parentElement) { var s2 = parseScoreFromText(el.parentElement.textContent || ''); if (s2 !== null && !isNaN(s2)) return s2; }
        return null;
    }

    function selectRadio(r) {
        realClick(r);
        if (!r.checked) {
            r.checked = true;
            r.dispatchEvent(new Event('input', { bubbles: true }));
            r.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }

    // ===================== 提交按钮 / 完成判定 =====================
    function getVisibleSubmitButton() {
        var candidates = document.querySelectorAll('.j-submitbtn, .submit-btn, button[class*="submit"]');
        for (var i = 0; i < candidates.length; i++) {
            if (isVisible(candidates[i]) && !candidates[i].disabled) return candidates[i];
        }
        var allBtns = document.querySelectorAll('button, a, div[role="button"]');
        for (var j = 0; j < allBtns.length; j++) {
            if (!isVisible(allBtns[j]) || allBtns[j].disabled) continue;
            var t = (allBtns[j].textContent || '').trim();
            if (t === '提交' || t === '提交互评') return allBtns[j];
        }
        return null;
    }

    function isFinished() {
        if (getVisibleSubmitButton()) return false;
        if (document.querySelectorAll('input[type="radio"]').length > 0) return false;
        return true;
    }

    // ===================== 评分主逻辑 =====================
    async function rateCurrentAssignment() {
        var rated = 0;

        var allRadios = Array.prototype.slice.call(document.querySelectorAll('input[type="radio"]'));
        if (allRadios.length > 0) {
            var groups = new Map();
            allRadios.forEach(function (r) {
                var key = r.name || '__ungrouped__';
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(r);
            });
            var it = groups.values(), g = it.next();
            while (!g.done) {
                var group = g.value, best = null, bestScore = -Infinity;
                for (var i = 0; i < group.length; i++) {
                    var s = getScoreFromRadio(group[i]);
                    if (s !== null && !isNaN(s) && s > bestScore) { bestScore = s; best = group[i]; }
                }
                if (!best && group.length > 0) best = group[group.length - 1];
                if (best) { selectRadio(best); rated++; await sleep(CONFIG.DELAY_AFTER_CLICK); }
                g = it.next();
            }
        }

        if (rated === 0) {
            var areas = Array.prototype.slice.call(document.querySelectorAll('.s'));
            if (areas.length === 0) {
                areas = Array.prototype.slice.call(document.querySelectorAll('[class*="score"], [class*="rating"]'));
            }
            if (areas.length === 0) return { success: false, error: '未找到评分区域，请确认已进入互评页面' };

            for (var a = 0; a < areas.length; a++) {
                var area = areas[a];
                var options = Array.prototype.slice.call(area.querySelectorAll('label, .option, [role="radio"]'));
                if (options.length === 0) {
                    options = Array.prototype.slice.call(area.querySelectorAll('span, div'))
                        .filter(function (el) { return el.children.length === 0 && /\d/.test(el.textContent || ''); });
                }
                options = options.filter(function (el) {
                    return !options.some(function (other) { return other !== el && other.contains(el); });
                });
                var bestOpt = null, bestOptScore = -Infinity;
                for (var k = 0; k < options.length; k++) {
                    var os = getScoreFromElement(options[k]);
                    if (os !== null && !isNaN(os) && os > bestOptScore) { bestOptScore = os; bestOpt = options[k]; }
                }
                if (!bestOpt && options.length > 0) bestOpt = options[options.length - 1];
                if (bestOpt) { realClick(bestOpt); rated++; await sleep(CONFIG.DELAY_AFTER_CLICK); }
            }
        }

        if (rated === 0) return { success: false, error: '未找到任何可评分选项' };

        var textareas = document.querySelectorAll('textarea');
        for (var t = 0; t < textareas.length; t++) {
            if (isVisible(textareas[t])) {
                setNativeValue(textareas[t], CONFIG.COMMENT);
                await sleep(CONFIG.DELAY_AFTER_CLICK);
            }
        }

        var checkboxes = document.querySelectorAll('input[type="checkbox"]');
        for (var c = 0; c < checkboxes.length; c++) {
            var cb = checkboxes[c];
            var labelEl = cb.closest('label') || cb.parentElement;
            var txt = labelEl ? (labelEl.textContent || '').trim() : '';
            if (/可见|公开|visible/i.test(txt) && cb.checked) {
                realClick(cb);
                await sleep(CONFIG.DELAY_AFTER_CLICK);
            }
        }
        return { success: true };
    }

    // ===================== 弹窗处理 =====================
    async function dismissModal() {
        await sleep(500);
        var selectors = ['.u-dialog', '.m-dialog', '.u-popup', '.u-layer', '[class*="dialog"]', '[class*="modal"]'];
        for (var s = 0; s < selectors.length; s++) {
            var modals = document.querySelectorAll(selectors[s]);
            for (var i = 0; i < modals.length; i++) {
                if (!isVisible(modals[i])) continue;
                var btns = modals[i].querySelectorAll('button, a, .u-btn, .m-btn');
                for (var j = 0; j < btns.length; j++) {
                    var t = (btns[j].textContent || '').trim();
                    if (/^(确定|继续|知道了|关闭|好的)$/.test(t)) {
                        realClick(btns[j]);
                        await sleep(800);
                        return true;
                    }
                }
            }
        }
        return false;
    }

    // ===================== 提交 / 跳转 =====================
    async function submitCurrent() {
        var submitBtn = getVisibleSubmitButton();
        if (!submitBtn) return { success: false, error: '未找到可见的提交按钮' };
        realClick(submitBtn);
        await sleep(CONFIG.DELAY_AFTER_SUBMIT);
        await dismissModal();
        return { success: true };
    }

    async function goToNext() {
        var nextBtn = document.querySelector('.j-gotonext');
        if (!nextBtn || !isVisible(nextBtn)) {
            var allBtns = document.querySelectorAll('button, a, div[role="button"]');
            for (var i = 0; i < allBtns.length; i++) {
                if (!isVisible(allBtns[i])) continue;
                if (/下一份|下一题|下一页/.test(allBtns[i].textContent || '')) { nextBtn = allBtns[i]; break; }
            }
        }
        if (nextBtn && isVisible(nextBtn)) {
            realClick(nextBtn);
            await sleep(CONFIG.DELAY_AFTER_SUBMIT);
            return true;
        }
        return false;
    }

    // ===================== 列表解析（支持表格结构） =====================
    function findClickableInRow(row) {
        // 1. 明确可点击元素
        var candidates = row.querySelectorAll('a[href], button, [role="button"], [onclick]');
        for (var i = 0; i < candidates.length; i++) {
            var t = (candidates[i].textContent || '').trim();
            if (/删除|举报|下载|查看答案/.test(t)) continue;
            if (isVisible(candidates[i])) return candidates[i];
        }
        // 2. cursor:pointer 的叶子元素
        var all = row.querySelectorAll('*');
        for (var j = 0; j < all.length; j++) {
            var el = all[j];
            if (el.children.length > 0) continue;
            try {
                var cur = getComputedStyle(el).cursor;
                if (cur === 'pointer' && isVisible(el)) return el;
            } catch (e) { /* ignore */ }
        }
        // 3. 兜底：整行
        return row;
    }

    function parseTableList() {
        var containers = document.querySelectorAll(
            'table, .m-table, .u-table, [class*="table-wrap"], [class*="list-table"], [class*="u-table"]'
        );
        for (var i = 0; i < containers.length; i++) {
            var t = containers[i];
            var head = (t.textContent || '').slice(0, 2000);
            if (!LIST_CONFIG.tableHints.test(head)) continue;

            var rows = t.querySelectorAll('tr, [role="row"], .row');
            if (rows.length < 2) continue;

            var items = [];
            for (var j = 0; j < rows.length; j++) {
                var row = rows[j];
                var rowTxt = (row.textContent || '').trim();

                if (row.querySelector('th, [role="columnheader"]')) continue;
                if (/^作业列表|^你的评分|^学生名/.test(rowTxt)) continue;
                if (rowTxt.length < 2) continue;

                var cells = row.querySelectorAll('td, [role="cell"], .cell, .u-table-cell');
                if (cells.length === 0) continue;

                var score = null;
                var lastText = (cells[cells.length - 1].textContent || '').trim();
                score = parseScoreFromText(lastText);
                if (score === null) {
                    for (var k = cells.length - 1; k >= 0; k--) {
                        var s = parseScoreFromText((cells[k].textContent || '').trim());
                        if (s !== null) { score = s; break; }
                    }
                }

                var completed = score !== null || /已完成|已评/.test(rowTxt);
                var enterBtn = findClickableInRow(row);
                var nameText = (cells[0].textContent || '').trim();

                items.push({
                    el: row,
                    score: score,
                    completed: completed,
                    enterBtn: enterBtn,
                    text: nameText,
                });
            }
            if (items.length > 0) {
                console.log('[MOOC互评] 表格检测到 ' + items.length + ' 条作业');
                return { items: items };
            }
        }
        return null;
    }

    function parseGenericItem(el) {
        var score = null;
        for (var i = 0; i < LIST_CONFIG.scoreSelectors.length; i++) {
            var sEl = el.querySelector(LIST_CONFIG.scoreSelectors[i]);
            if (sEl) {
                var v = parseScoreFromText(sEl.textContent);
                if (v !== null) { score = v; break; }
            }
        }
        var text = el.textContent || '';
        var completed = LIST_CONFIG.completedText.test(text) || score !== null;
        var enterBtn = findClickableInRow(el);
        return { el: el, score: score, completed: completed, enterBtn: enterBtn, text: text };
    }

    function parseScoreList() {
        // 策略 1：表格结构
        var tableResult = parseTableList();
        if (tableResult && tableResult.items.length > 0) return tableResult;

        // 策略 2：通用列表结构
        for (var i = 0; i < LIST_CONFIG.itemSelectors.length; i++) {
            var found = document.querySelectorAll(LIST_CONFIG.itemSelectors[i]);
            if (found.length > 0) {
                var items = Array.prototype.slice.call(found).map(parseGenericItem);
                console.log('[MOOC互评] 通用选择器检测到 ' + items.length + ' 条作业');
                return { items: items };
            }
        }
        return null;
    }

    // ===================== 进入 / 返回 =====================
    async function enterItem(item) {
        if (!item || !item.enterBtn) return false;
        var beforeUrl = location.href;
        var beforeLen = document.body.innerHTML.length;
        realClick(item.enterBtn);
        await waitFor(function () {
            return location.href !== beforeUrl ||
                Math.abs(document.body.innerHTML.length - beforeLen) > 500;
        }, CONFIG.FIX_PAGE_WAIT, 150);
        await sleep(500);
        return true;
    }

    async function returnToList() {
        var allBtns = document.querySelectorAll('button, a, div[role="button"]');
        for (var i = 0; i < allBtns.length; i++) {
            var b = allBtns[i];
            if (!isVisible(b)) continue;
            var t = (b.textContent || '').trim();
            if (LIST_CONFIG.backText.test(t) && t.length < 8) {
                realClick(b);
                await sleep(CONFIG.FIX_PAGE_WAIT);
                return true;
            }
        }
        try {
            history.back();
            await sleep(CONFIG.FIX_PAGE_WAIT);
            return true;
        } catch (e) {
            return false;
        }
    }

    // ===================== 评分修复主逻辑 =====================
    async function scoreFix() {
        if (!assertReviewPage()) return;
        updateStatus('📋 正在检测评分列表...');

        var listData = parseScoreList();
        if (!listData || listData.items.length === 0) {
            updateStatus('❌ 未检测到评分列表，请先进入互评列表页面再运行');
            return;
        }
        updateStatus('检测到 ' + listData.items.length + ' 份作业');

        var completed = listData.items.filter(function (it) { return it.completed && it.score !== null; });

        // 逻辑 1：没有已完成的评分作业
        if (completed.length === 0) {
            updateStatus('✅ 没有已完成的评分作业，无需修复');
            return;
        }

        var maxScore = Math.max.apply(null, completed.map(function (it) { return it.score; }));
        var notMax = completed.filter(function (it) { return it.score < maxScore; });

        if (notMax.length === 0) {
            // 逻辑 2：所有评分一致
            updateStatus('所有评分一致（均 ' + maxScore + ' 分），随机进入一份验证...');
            var pick = completed[Math.floor(Math.random() * completed.length)];
            var ok = await enterAndRate(pick);
            if (!ok) return;
            await returnToList();
            await sleep(CONFIG.FIX_LIST_WAIT);

            var newList = parseScoreList();
            if (!newList) { updateStatus('⚠️ 无法重新读取列表'); return; }
            var newCompleted = newList.items.filter(function (it) { return it.completed && it.score !== null; });

            if (newCompleted.length === 0) { updateStatus('✅ 修复完成（列表已刷新）'); return; }

            var newMax = Math.max.apply(null, newCompleted.map(function (it) { return it.score; }));
            var newNotMax = newCompleted.filter(function (it) { return it.score < newMax; });

            if (newNotMax.length === 0) {
                updateStatus('✅ 修复完成（所有评分均一致）');
            } else {
                updateStatus('⚠️ 验证后发现 ' + newNotMax.length + ' 份不一致，继续修复...');
                await fixNotMaxLoop();
            }
        } else {
            // 逻辑 3：存在不一致
            updateStatus('⚠️ 检测到 ' + notMax.length + ' 份低于最高分（' + maxScore + '），开始修复...');
            var pick2 = notMax[Math.floor(Math.random() * notMax.length)];
            updateStatus('随机进入一份进行评分，作为满分标准...');
            var ok2 = await enterAndRate(pick2);
            if (!ok2) return;
            await returnToList();
            await sleep(CONFIG.FIX_LIST_WAIT);
            await fixNotMaxLoop();
        }
    }

    async function enterAndRate(item) {
        if (!item || !item.enterBtn) {
            updateStatus('❌ 该条目没有可用的进入按钮');
            return false;
        }
        if (!await enterItem(item)) {
            updateStatus('❌ 无法进入作业');
            return false;
        }
        await sleep(1000);

        var r = await rateCurrentAssignment();
        if (!r.success) {
            updateStatus('❌ 评分失败：' + r.error);
            await returnToList();
            return false;
        }
        var s = await submitCurrent();
        if (!s.success) {
            updateStatus('❌ 提交失败：' + s.error);
            await returnToList();
            return false;
        }
        return true;
    }

    async function fixNotMaxLoop() {
        var loop = 0;
        while (loop < CONFIG.FIX_MAX_LOOPS) {
            loop++;
            if (taskState.cancelled) throw makeCancelError();

            var listData = parseScoreList();
            if (!listData || listData.items.length === 0) {
                updateStatus('⚠️ 无法读取列表，停止修复');
                return;
            }
            var completed = listData.items.filter(function (it) { return it.completed && it.score !== null; });
            if (completed.length === 0) { updateStatus('✅ 修复完成（无已完成作业）'); return; }

            var maxScore = Math.max.apply(null, completed.map(function (it) { return it.score; }));
            var notMax = completed.filter(function (it) { return it.score < maxScore; });

            if (notMax.length === 0) {
                updateStatus('✅ 修复完成（共 ' + loop + ' 次修复，所有评分一致）');
                return;
            }

            updateStatus('修复中... 剩余 ' + notMax.length + ' 份 (第 ' + loop + ' 次)');
            var item = notMax[0];

            var ok = await enterAndRate(item);
            if (!ok) { updateStatus('⚠️ 修复中途失败，已停止'); return; }
            await returnToList();
            await sleep(CONFIG.FIX_LIST_WAIT);
        }
        updateStatus('⚠️ 达到安全上限 ' + CONFIG.FIX_MAX_LOOPS + ' 次，停止修复');
    }

    // ===================== 三种互评模式 =====================
    async function oneClickReview() {
        if (!assertReviewPage()) return;
        updateStatus('正在评分当前作业...');
        var r = await rateCurrentAssignment();
        if (!r.success) { updateStatus('评分失败：' + r.error); return; }
        updateStatus('正在提交...');
        var s = await submitCurrent();
        if (!s.success) { updateStatus('提交失败：' + s.error); return; }
        updateStatus('当前作业互评完成 ✓');
    }

    async function batchReview(count) {
        if (!assertReviewPage()) return;
        var success = 0;
        while (success < count) {
            if (isFinished()) { updateStatus('已完成 ' + success + ' 份，无更多作业可评'); return; }
            updateStatus('正在互评第 ' + (success + 1) + '/' + count + ' 份...');
            var r = await rateCurrentAssignment();
            if (!r.success) { updateStatus('第 ' + (success + 1) + ' 份评分失败：' + r.error); return; }
            var s = await submitCurrent();
            if (!s.success) { updateStatus('第 ' + (success + 1) + ' 份提交失败：' + s.error); return; }
            success++;
            if (success >= count) break;
            var moved = await goToNext();
            if (!moved) {
                await sleep(1500);
                if (!getVisibleSubmitButton()) { updateStatus('已完成 ' + success + ' 份（无更多作业）'); return; }
            }
        }
        updateStatus('快速互评完成，共 ' + success + ' 份 ✓');
    }

    async function autoReviewAll() {
        if (!assertReviewPage()) return;
        var count = 0;
        while (count < CONFIG.MAX_ITERATIONS) {
            if (isFinished()) { updateStatus('全部互评已完成，共 ' + count + ' 份 ✓'); return; }
            updateStatus('全自动互评中... 已完成 ' + count + ' 份');
            var r = await rateCurrentAssignment();
            if (!r.success) { updateStatus('第 ' + (count + 1) + ' 份评分失败：' + r.error); return; }
            var s = await submitCurrent();
            if (!s.success) { updateStatus('第 ' + (count + 1) + ' 份提交失败：' + s.error); return; }
            count++;
            var moved = await goToNext();
            if (!moved) {
                await sleep(1500);
                if (!getVisibleSubmitButton()) { updateStatus('全部互评已完成，共 ' + count + ' 份 ✓'); return; }
            }
        }
        updateStatus('已达安全上限 ' + CONFIG.MAX_ITERATIONS + ' 份，停止');
    }

    // ===================== 课堂讨论：自动回复 =====================
    // 从「已经有人回复过的区域」里挑一条现成答复作为回复正文。
    // 两种来源：最新的一条 / 点赞最多的一条，默认最新，可在「设置」里切换。
    //
    // 与互评同一套安全原则：
    //   1. 选不出正文就什么都不做——绝不拿占位文本凑数，也绝不自己编内容
    //   2. 讨论允许重复回复；本地留痕只用于日志追溯，不再用来拦人
    //   3. 只写「回复输入框」，不碰页面上其它可编辑区
    //   4. 提供预览，先让人看见要发出去的是什么，再决定发不发
    var DISCUSS = {
        KEY_SOURCE: 'mar.discuss.source',
        KEY_HISTORY: 'mar.discuss.history',

        SOURCE_LATEST: 'latest',
        SOURCE_LIKED: 'liked',

        // 已回复区域的容器：命中任一且能解析出答复就采用，数组顺序即优先级
        listSelectors: [
            '[class*="reply-list"]', '[class*="replyList"]', '[class*="reply_list"]',
            '[class*="comment-list"]', '[class*="commentList"]', '[class*="comment_list"]',
            '[class*="post-list"]', '[class*="postList"]',
            '[class*="answer-list"]', '[class*="answerList"]',
            '[class*="discuss-list"]', '[class*="discussion-list"]',
            '[class*="forum-list"]', '[class*="reply-area"]', '[class*="replyArea"]',
            '[class*="comment-area"]', '[class*="topic-reply"]',
            '.j-replyList', '.m-replyList', '.j-commentList', '.m-commentList',
            '.j-comment-list', '.reply-list', '.comment-list', '.j-comment-list-wrapper',
            '.replies-wrapper', '[class*="replies"]', '[class*="topic-replies"]',
            // 新版论坛（tailwind 类名，楼层是 <article class="soft-shell p-5">）
            // 动作栏 forum-reply-actions 也含 "forum"，要排掉
            '[class*="forum"]:not([class*="actions"])',
            // 新版 UI（mooc- 前缀，BEM 命名）
            '[class*="mooc-comment"]', '[class*="mooc-discuss"]', '[class*="mooc-reply"]',
            '[class*="mooc-comment__list"]', '[class*="mooc-discuss__list"]', '[class*="mooc-reply__list"]',
            // SPOC（.m-data-lists 下每个直接子 div 是一条回复）
            '.m-data-lists', '[class*="m-data-lists"]',
        ],

        // 容器之内的楼层节点
        itemSelectors: [
            '[class*="reply-item"]', '[class*="replyItem"]',
            '[class*="comment-item"]', '[class*="commentItem"]',
            '[class*="post-item"]', '[class*="postItem"]',
            '[class*="answer-item"]', '[class*="answerItem"]',
            '[class*="discuss-item"]', '[class*="discussion-item"]',
            '[class*="floor"]', '[class*="reply-card"]', '[class*="replyCard"]',
            // 新版论坛：一条回复就是一个 article（软卡片），
            // 动作栏 forum-reply-actions 也在里面，靠 noiseZone 排除
            'article', '.soft-shell',
            '.j-reply-item', '.reply-item', '.j-comment-item', '.reply-container', '.reply-main',
            // 新版 UI
            '[class*="mooc-comment__item"]', '[class*="mooc-discuss__item"]', '[class*="mooc-reply__item"]',
            '[class*="mooc-comment-item"]', '[class*="mooc-discuss-item"]', '[class*="mooc-reply-item"]',
            // SPOC：正文节点本身就是一条回复
            '.f-richEditorText', '[class*="f-richEditorText"]',
            'li', '.item',
        ],

        // 楼层里的正文节点，按顺序优先（越靠前越像“正文”本身）
        contentSelectors: [
            '[class*="reply-content"]', '[class*="replyContent"]',
            '[class*="comment-content"]', '[class*="commentContent"]',
            '[class*="post-content"]', '[class*="postContent"]',
            '[class*="answer-content"]', '[class*="answerContent"]',
            '[class*="reply-text"]', '[class*="comment-text"]', '[class*="post-text"]',
            '[class*="content"]', '[class*="text"]', '[class*="body"]', '[class*="desc"]',
            '.reply-content', '.j-reply-content', '.j-topic-content', '.topic-content',
            '[class*="article-content"]',
            // 新版 UI
            '[class*="mooc-comment__content"]', '[class*="mooc-discuss__content"]', '[class*="mooc-reply__content"]',
            '[class*="mooc-comment__text"]', '[class*="mooc-comment-content"]',
            // SPOC：富文本正文
            '.f-richEditorText', '[class*="f-richEditorText"]',
            'p',
        ],

        // 点赞数所在节点
        likeSelectors: [
            '[class*="like"]', '[class*="praise"]', '[class*="thumb"]',
            '[class*="vote"]', '[class*="agree"]', '[class*="zan"]', '[class*="up-count"]',
            '.j-icon-up', '.u-icon-vote', '.j-num',
            '[class*="mooc-comment__like"]', '[class*="mooc-comment__vote"]', '[class*="mooc-like"]', '[class*="mooc-vote"]',
            // 新版论坛：赞/踩包在 [data-forum-vote] 里，按钮带 aria-label
            '[data-forum-vote]', '[aria-label="赞同"]', '[aria-label="赞"]',
        ],

        // 时间所在节点
        timeSelectors: [
            'time', '[class*="time"]', '[class*="date"]', '[class*="create"]', '[class*="publish"]',
            '.reply-item-info', '[class*="replyInfo"]',
        ],

        // 动作栏 / 元信息区：整块都不是正文。
        // 新版论坛把「昵称 + 时间 + 赞踩 + 评论 + 举报」全塞在
        // <div class="forum-reply-actions"> 里，而它和正文用的是同一套
        // tailwind 类名（text-sm / text-neutral-700），只看类名分不开，
        // 只能按「区块」整体排除。
        noiseZoneSelectors: [
            '[class*="actions"]', '[class*="action-bar"]', '[class*="actionbar"]',
            '[class*="meta"]', '[class*="footer"]', '[class*="toolbar"]',
            '[class*="operat"]', '[data-forum-vote]',
        ],

        // 编辑器所在作用域：先在这些容器里找输入框，找不到才看整页
        editorScopeSelectors: [
            '[class*="reply-editor"]', '[class*="replyEditor"]', '[class*="reply-input"]',
            '[class*="comment-editor"]', '[class*="comment-input"]', '[class*="post-editor"]',
            '[class*="editor"]', '[class*="reply-box"]', '[class*="replyBox"]',
            '[class*="comment-box"]', '[class*="reply-area"]', '[class*="replyArea"]',
            '[class*="discuss"]', '[class*="forum"]', 'form',
            '.j-editor-wrapper', '[class*="editor-textarea"]', '.editor-textarea', '.reply-editor',
            // 新版 UI
            '[class*="mooc-comment"]', '[class*="mooc-discuss"]', '[class*="mooc-reply"]',
            '[class*="mooc-comment__editor"]', '[class*="mooc-comment__input"]', '[class*="mooc-comment__submit"]',
        ],

        // 发布按钮：整串相等才算，避免误点到楼层的「回复」小链接
        submitText: /^(发布|发表|回复|提交|发送|评论|发表回复|发布回复|提交回复|提交答案|发表评论|发布评论|确定)$/,
        // 输入框里的占位提示。看到这类文本要当成“空的”，可以直接覆盖
        placeholderText: /请输入|说点什么|写下|来说两句|回复一下|发表你的|添加回复|写回复|期待你的|分享你的/,
        // 元信息节点（作者名 / 时间 / 点赞条），正文提取时要避开
        metaClass: /name|author|user|avatar|nick|time|date|like|praise|vote|agree|tool|oper|action/i,

        // 作者昵称所在节点。只用来「认出这串字是作者名」，不参与正文拼装。
        authorSelectors: [
            // 新版论坛：昵称是 <a href="/mooc/learn/xxx/forum/personal?tid=..&uid=..">
            // 类名全是 tailwind 的 hover: 样式，只能靠 href 认
            'a[href*="forum/personal"]', 'a[href*="uid="]', '[data-forum-user]',
            '[class*="author"]', '[class*="nick"]', '[class*="avatar"]',
            '[class*="user-name"]', '[class*="userName"]', '[class*="username"]',
            '[class*="user"] [class*="name"]', '[class*="user"]',
            '.f-fl', 'a',
        ],

        // 要从正文里剔掉的元信息片段：昵称 / 时间 / 点赞数 / 楼层号。
        // 特意不含 tool|oper|action——那多是「回复」「举报」按钮，会误伤正文。
        noiseClass: /author|avatar|nick|user-name|username|userName|time|date|like|praise|vote|agree/i,
    };

    function getDiscussSource() {
        var v = readStore(DISCUSS.KEY_SOURCE, DISCUSS.SOURCE_LATEST);
        return (v === DISCUSS.SOURCE_LIKED) ? DISCUSS.SOURCE_LIKED : DISCUSS.SOURCE_LATEST;
    }

    function setDiscussSource(v) {
        writeStore(DISCUSS.KEY_SOURCE, v === DISCUSS.SOURCE_LIKED ? DISCUSS.SOURCE_LIKED : DISCUSS.SOURCE_LATEST);
        updateSourceSeg();
    }

    function sourceLabel(v) {
        return v === DISCUSS.SOURCE_LIKED ? '点赞最多' : '最新答复';
    }

    // ===================== 课堂讨论：解析已回复区域 =====================
    // 多选择器取并集并按数组顺序去重。单个选择器经常只能覆盖一种版式，
    // 全站还有好几套模板，所以是「并集 + 优先级」而不是「命中一个就走」。
    function collectCandidates(scope, selectors, limit) {
        var out = [], seen = [];
        for (var s = 0; s < selectors.length && out.length < limit; s++) {
            var found;
            try { found = scope.querySelectorAll(selectors[s]); } catch (e) { continue; }
            for (var i = 0; i < found.length && out.length < limit; i++) {
                if (seen.indexOf(found[i]) !== -1) continue;
                seen.push(found[i]);
                out.push(found[i]);
            }
        }
        return out;
    }

    // 只保留最外层：楼层里嵌套的子回复会被反复统计，也会让正文串成一大坨
    function keepOutermost(els) {
        return els.filter(function (el) {
            for (var i = 0; i < els.length; i++) {
                if (els[i] !== el && els[i].contains(el)) return false;
            }
            return true;
        });
    }

    function cleanText(s) {
        return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim();
    }

    function isPlaceholderText(t) {
        return !t || DISCUSS.placeholderText.test(t);
    }

    function firstNumberInText(text) {
        var m = String(text || '').match(/\d+/);
        return m ? parseInt(m[0], 10) : null;
    }

    function readAttrNumber(el, attrs) {
        for (var i = 0; i < attrs.length; i++) {
            var v = el.getAttribute ? el.getAttribute(attrs[i]) : null;
            if (!v) continue;
            var n = parseFloat(v);
            if (!isNaN(n)) return n;
        }
        return null;
    }

    // 楼层里的点赞数。取「属性优先、文本兜底、多条取最大」，
    // 认不出来时返回 null（而不是 0），好让上层区分「0 个赞」和「没解析到」。
    function readLikeCount(item) {
        // 新版论坛：赞数就是「赞同」按钮的文本，比按类名猜可靠得多
        var agree = null;
        try { agree = item.querySelector('[aria-label="赞同"], [aria-label="赞"]'); } catch (e) { agree = null; }
        if (agree) {
            var agreeN = firstNumberInText(agree.textContent);
            if (agreeN !== null) return agreeN;
        }
        var els = collectCandidates(item, DISCUSS.likeSelectors, 30);
        var best = null;
        for (var i = 0; i < els.length; i++) {
            var n = readAttrNumber(els[i], ['data-count', 'data-num', 'data-number', 'data-like', 'data-praise', 'data-total']);
            if (n === null) n = readAttrNumber(els[i], ['title', 'aria-label']);
            if (n === null) n = firstNumberInText(els[i].textContent);
            if (n === null || isNaN(n)) continue;
            if (best === null || n > best) best = n;
        }
        return best;
    }

    // 时间只用于排序，解析不出来返回 null，上层会退化成按页面顺序排
    function parseTimeToMs(text) {
        var s = cleanText(text);
        if (!s) return null;
        var now = Date.now(), m;

        m = s.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
        if (m) {
            return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10),
                parseInt(m[4] || 0, 10), parseInt(m[5] || 0, 10), parseInt(m[6] || 0, 10)).getTime();
        }
        m = s.match(/(\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
        if (m) {
            var mo = parseInt(m[1], 10), d = parseInt(m[2], 10);
            if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
                var dt = new Date(new Date().getFullYear(), mo - 1, d,
                    parseInt(m[3] || 0, 10), parseInt(m[4] || 0, 10));
                // 落在未来一年以上说明是去年的贴子，往回拨一年
                if (dt.getTime() > now + 86400000) dt.setFullYear(dt.getFullYear() - 1);
                return dt.getTime();
            }
        }
        m = s.match(/(\d+)\s*(秒|分钟|分|小时|天|周|个月|月)前/);
        if (m) {
            var unit = { '秒': 1000, '分钟': 60000, '分': 60000, '小时': 3600000, '天': 86400000, '周': 604800000, '个月': 2592000000, '月': 2592000000 };
            return now - parseInt(m[1], 10) * (unit[m[2]] || 0);
        }
        if (/刚刚|刚才/.test(s)) return now;
        if (/昨天/.test(s)) return now - 86400000;
        if (/前天/.test(s)) return now - 2 * 86400000;
        return null;
    }

    function readTimeInfo(item) {
        var els = collectCandidates(item, DISCUSS.timeSelectors, 20);
        var firstText = '';
        for (var i = 0; i < els.length; i++) {
            var attr = els[i].getAttribute ? els[i].getAttribute('datetime') : null;
            if (attr) {
                var fromAttr = parseTimeToMs(attr);
                if (fromAttr !== null) return { text: cleanText(els[i].textContent) || attr, ts: fromAttr };
            }
            var t = cleanText(els[i].textContent);
            if (!t) continue;
            if (!firstText) firstText = t;
            var ts = parseTimeToMs(t);
            if (ts !== null) return { text: t, ts: ts };
        }
        // 新版论坛把时间放在 <span class="text-xs text-neutral-400"> 里，
        // 类名里既没有 time 也没有 date，只能按文本形态认。
        var all, k;
        try { all = item.querySelectorAll('span, a, div, p, time, small, em'); } catch (e) { all = []; }
        for (k = 0; k < all.length && k < 80; k++) {
            var tx = cleanText(all[k].textContent);
            if (!tx || tx.length > 30) continue;
            if (!/20\d{2}\s*[年/.-]|\d{1,2}月\d{1,2}日|刚刚|分钟前|小时前|昨天/.test(tx)) continue;
            var tms = parseTimeToMs(tx);
            if (tms !== null) return { text: tx, ts: tms };
        }
        return { text: firstText, ts: null };
    }

    // 正文节点判定：作者名 / 时间 / 点赞条这些元信息不是正文，
    // 误取它们会把「张三 2026-10-11 12」当回复发出去。
    function looksLikeMeta(el) {
        var cls = (typeof el.className === 'string') ? el.className : '';
        if (DISCUSS.metaClass.test(cls)) return true;
        return !!(el.closest && el.closest('time, [class*="time"], [class*="like"], [class*="praise"]'));
    }

    // 节点是否落在动作栏 / 元信息区里（昵称、时间、赞踩、举报都在那里）。
    // root 自己命中这类类名时不算——否则整个楼层被判成动作栏就没得解析了。
    function inNoiseZone(node, root) {
        if (!node || !node.closest) return false;
        for (var i = 0; i < DISCUSS.noiseZoneSelectors.length; i++) {
            var z;
            try { z = node.closest(DISCUSS.noiseZoneSelectors[i]); } catch (e) { continue; }
            if (z && z !== root) return true;
        }
        return false;
    }

    // 去掉动作栏之后的整层文本。新版论坛的 textContent 是
    // 「正文 + 昵称 + 时间 + 0 0 评论(0) 举报」拼起来的，
    // 挨个片段剥容易卡在纯数字上，直接克隆一份把动作栏整块摘掉最干净。
    function textWithoutMeta(el) {
        var clone;
        try { clone = el.cloneNode(true); } catch (e) { return cleanText(el.textContent); }
        var sels = DISCUSS.noiseZoneSelectors.join(',');
        var junk;
        try { junk = clone.querySelectorAll(sels); } catch (e) { junk = []; }
        for (var i = 0; i < junk.length; i++) {
            if (junk[i].parentNode) junk[i].parentNode.removeChild(junk[i]);
        }
        return cleanText(clone.textContent);
    }

    // 楼层里的元信息文本（昵称、头像替代文字、时间、点赞数）。
    // 正文提取后要把这些片段从文本里剥掉——整层兜底时 textContent 是
    // 「昵称 时间 正文」拼在一起的，直接发出去就成了回复别人的昵称。
    function collectMetaTexts(item) {
        var out = [];
        var nodes = [];
        try { nodes = item.querySelectorAll('*'); } catch (e) { return out; }
        for (var i = 0; i < nodes.length; i++) {
            var el = nodes[i];
            var tag = String(el.tagName || '').toUpperCase();
            var cls = (typeof el.className === 'string') ? el.className : '';
            var isMeta = tag === 'TIME' || tag === 'IMG' || tag === 'SVG' || tag === 'I'
                || DISCUSS.noiseClass.test(cls)
                || /^(name|u-name|user-name|username|nick-name)$/i.test(cls)
                || inNoiseZone(el, item);
            if (!isMeta) continue;
            var t = cleanText(el.textContent);
            if (!t || t.length > 30) continue;          // 太长的多半是包裹层，不是元信息
            if (out.indexOf(t) === -1) out.push(t);
        }
        return out;
    }

    // 从文本里剥掉落在开头 / 结尾的元信息片段。
    // 只剥首尾，不动中间——正文里出现「张三」是正常的，删掉反而改错了内容。
    function stripMetaText(text, metas) {
        var t = cleanText(text);
        var pass = 0, changed = true;
        while (changed && pass++ < 10) {
            changed = false;
            for (var i = 0; i < metas.length && t; i++) {
                var m = cleanText(metas[i]);
                if (!m || m.length > 30) continue;
                if (/^\d+$/.test(m)) continue;          // 点赞数 / 楼层号是纯数字，剥了容易误伤正文
                if (t === m) { t = ''; changed = true; break; }
                if (t.indexOf(m) === 0) { t = cleanText(t.slice(m.length)); changed = true; break; }
                if (t.length > m.length && t.slice(t.length - m.length) === m) {
                    t = cleanText(t.slice(0, t.length - m.length));
                    changed = true;
                    break;
                }
            }
        }
        return cleanText(t.replace(/^[：:，,、·•\-\u200b\s]+/, ''));
    }

    // 认作者昵称。只用于「这串字是昵称」的判断和预览展示，不参与正文。
    function readAuthor(item) {
        for (var s = 0; s < DISCUSS.authorSelectors.length; s++) {
            var hit;
            try { hit = item.querySelectorAll(DISCUSS.authorSelectors[s]); } catch (e) { continue; }
            for (var i = 0; i < hit.length; i++) {
                var t = cleanText(hit[i].textContent);
                if (!t || t.length > 30) continue;
                if (/^\d+$/.test(t)) continue;               // 楼层号、纯数字学号
                if (/^\d{4}\s*[-/.年]\s*\d{1,2}/.test(t)) continue; // 日期
                if (isPlaceholderText(t)) continue;
                // 新版的昵称是「312420030212软件2402王千硕」——学号打头，
                // 所以不能一看到数字开头就排除，能读出中文/字母就算昵称
                if (!/[\u4e00-\u9fa5a-zA-Z]/.test(t)) continue;
                return t;
            }
        }
        return '';
    }

    function pickContent(el) {
        var metas = collectMetaTexts(el);
        var author = readAuthor(el);
        var cands = collectCandidates(el, DISCUSS.contentSelectors, 40);
        var viable = [], i, s;

        for (i = 0; i < cands.length; i++) {
            // 动作栏里的 p / span 也是 text-sm、也够长，必须按区块挡掉，
            // 否则命中的就是「昵称 + 时间」那一条
            if (inNoiseZone(cands[i], el)) continue;
            if (looksLikeMeta(cands[i])) continue;
            var raw = cleanText(cands[i].textContent);
            if (!raw || raw.length > 1500) continue;
            if (isPlaceholderText(raw)) continue;
            var t = stripMetaText(raw, metas);
            if (t.length < CONFIG.DISCUSS_MIN_LEN) continue;  // 剥完还没昵称长，就不是正文
            if (isPlaceholderText(t)) continue;
            if (author && t === author) continue;             // 候选就是昵称本身
            viable.push(t);
        }

        if (viable.length > 0) {
            // 取最长的：同一层里可能有摘要、折叠态之类的短副本
            var best = viable[0];
            for (s = 1; s < viable.length; s++) {
                if (viable[s].length > best.length) best = viable[s];
            }
            return { text: best, viaContent: true, author: author };
        }

        // 没有正文型子节点：退到整层文本，但先把动作栏整块摘掉，
        // 再剥首尾元信息——否则发出去的就是一句「张三 2026-10-31 23:48」。
        var selfText = stripMetaText(textWithoutMeta(el), metas);
        if (selfText.length >= CONFIG.DISCUSS_MIN_LEN && selfText.length <= 1500
            && !isPlaceholderText(selfText) && (!author || selfText !== author)) {
            return { text: selfText, viaContent: false, author: author };
        }
        return null;
    }

    // 单条楼层 → 结构化记录。strict 时要求必须命中正文节点（整页兜底模式用，
    // 否则满屏的 li 都会被当成回复）
    function parseReplyItem(el, index, strict) {
        var content = pickContent(el);
        if (!content) return null;
        if (strict && !content.viaContent) return null;
        var time = readTimeInfo(el);
        return {
            el: el,
            index: index,
            text: content.text,
            author: content.author || '',
            likes: readLikeCount(el),
            timeText: time.text,
            ts: time.ts,
            viaContent: content.viaContent,
        };
    }

    function parseReplyItems() {
        var lists = collectCandidates(document, DISCUSS.listSelectors, 40);
        var i, items;
        // 取「解析出的条数最多」的容器，而不是第一个成功的：
        // 新版论坛里 forum-* 的包裹层有很多，先命中的可能只是某条回复的卡片，
        // 只认第一个会漏掉同页其余楼层。
        var best = null;
        for (i = 0; i < lists.length; i++) {
            var raw = keepOutermost(collectCandidates(lists[i], DISCUSS.itemSelectors, CONFIG.DISCUSS_MAX_ITEMS));
            items = [];
            for (var j = 0; j < raw.length; j++) {
                var it = parseReplyItem(raw[j], items.length, false);
                if (it) items.push(it);
            }
            if (items.length > 0 && (!best || items.length > best.items.length)) {
                var cls = typeof lists[i].className === 'string' ? lists[i].className : '';
                best = { items: items, listEl: lists[i], viaList: true, cls: cls };
                if (items.length >= 8) break;   // 已经够多，不必再试后面的容器
            }
        }
        if (best) {
            console.log('[MOOC讨论] 命中容器 ' + best.cls + '，解析到 ' + best.items.length + ' 条答复');
            return best;
        }
        // 容器全没命中：整页兜底，此时必须命中正文节点才算数
        var fallback = keepOutermost(collectCandidates(document, DISCUSS.itemSelectors, CONFIG.DISCUSS_MAX_ITEMS));
        items = [];
        for (i = 0; i < fallback.length; i++) {
            var f = parseReplyItem(fallback[i], items.length, true);
            if (f) items.push(f);
        }
        if (items.length > 0) {
            console.log('[MOOC讨论] 未命中已知容器，整页兜底解析到 ' + items.length + ' 条答复');
        }
        // 最后一招：按“点赞/投票元素”反查楼层。新版 UI 若改了楼层类名，
        // 只要点赞图标还在，就能兜住大部分版式。
        if (items.length === 0) {
            var votes = document.querySelectorAll('[class*="vote"], [class*="like"], [class*="zan"], [class*="praise"], [class*="thumb"], .j-icon-up');
            var seenFloor = [];
            for (i = 0; i < votes.length && items.length < CONFIG.DISCUSS_MAX_ITEMS; i++) {
                if (!isVisible(votes[i])) continue;
                // 先找 article / 明确的楼层节点，最后才退到「任意含 reply 的容器」。
                // 新版论坛的动作栏叫 forum-reply-actions，含 "reply" 也含 "actions"，
                // 按老逻辑会把它当楼层，解析出来的正文就成了「昵称 + 时间」。
                var floor = null;
                if (votes[i].closest) {
                    floor = votes[i].closest('article, li')
                        || votes[i].closest('[class*="reply-item"], [class*="comment-item"], [class*="post-item"], [class*="floor"], [class*="reply-card"]')
                        || votes[i].closest('[class*="reply"], [class*="comment"], [class*="post"], [class*="discuss"]');
                }
                if (!floor || seenFloor.indexOf(floor) !== -1) continue;
                // 命中的是动作栏本身（而不是楼层）就直接跳过
                var floorCls = typeof floor.className === 'string' ? floor.className : '';
                if (/actions|toolbar|meta|footer/i.test(floorCls)) continue;
                var it = parseReplyItem(floor, items.length, true);
                if (it) { seenFloor.push(floor); items.push(it); }
            }
            if (items.length > 0) {
                console.log('[MOOC讨论] 点赞元素反查楼层，解析到 ' + items.length + ' 条答复');
            }
        }
        return { items: items, listEl: null, viaList: false };
    }

    // 按来源挑一条。返回 note 说明是怎么挑的，方便人对着预览判断靠不靠谱。
    function pickSourceReply(items, source) {
        if (!items || items.length === 0) return null;

        function byNewest(a, b) {
            var ta = a.ts === null ? -Infinity : a.ts;
            var tb = b.ts === null ? -Infinity : b.ts;
            if (ta !== tb) return tb - ta;
            return b.index - a.index;
        }

        if (source === DISCUSS.SOURCE_LIKED) {
            var liked = items.filter(function (it) { return it.likes !== null && it.likes > 0; });
            if (liked.length === 0) {
                var fb = items.slice().sort(byNewest)[0];
                return {
                    item: fb,
                    note: '本页没解析到点赞数，已退回「最新答复」'
                };
            }
            liked.sort(function (a, b) {
                if (b.likes !== a.likes) return b.likes - a.likes;
                return byNewest(a, b);
            });
            return { item: liked[0], note: '取自点赞最多的答复（' + liked[0].likes + ' 个赞）' };
        }

        var sorted = items.slice().sort(byNewest);
        var anyTs = sorted.some(function (it) { return it.ts !== null; });
        return {
            item: sorted[0],
            note: anyTs ? '取自时间最新的答复' : '没能解析出楼层时间，按页面顺序取最后一条'
        };
    }

    // 超长就截到句子边界——整段照搬既显眼，又容易撞上站点字数上限
    function clipReplyText(s) {
        var t = cleanText(s);
        var max = CONFIG.DISCUSS_MAX_LEN;
        if (t.length <= max) return t;
        var cut = t.slice(0, max);
        var idx = -1, marks = ['。', '！', '？', '；', '. ', '! ', '? '];
        for (var i = 0; i < marks.length; i++) {
            var p = cut.lastIndexOf(marks[i]);
            if (p > idx) idx = p;
        }
        if (idx > max * 0.4) cut = cut.slice(0, idx + 1);
        return cut;
    }

    // ===================== 课堂讨论：编辑器与发布 =====================
    function isEditable(el) {
        if (!el || !isVisible(el)) return false;
        if (el.disabled || el.readOnly) return false;
        var tag = String(el.tagName || '').toUpperCase();
        if (tag === 'TEXTAREA') return true;
        if (tag === 'INPUT') return String(el.type || '').toLowerCase() === 'text';
        var ce = el.getAttribute ? el.getAttribute('contenteditable') : null;
        return ce !== null && ce !== 'false';
    }

    // 「空的」= 没内容，或只有占位提示。点开编辑区后站点常把提示写进 DOM，
    // 不识别就会以为已经有人写过而跳过。
    function isEmptyEditor(el) {
        var tag = String(el.tagName || '').toUpperCase();
        var v = (tag === 'TEXTAREA' || tag === 'INPUT') ? (el.value || '') : (el.textContent || '');
        v = cleanText(v);
        if (!v) return true;
        return isPlaceholderText(v);
    }

    function findEditorsIn(scope) {
        var out = [];
        var els = scope.querySelectorAll('textarea, input[type="text"], [contenteditable]');
        for (var i = 0; i < els.length; i++) {
            if (isEditable(els[i]) && isEmptyEditor(els[i])) out.push(els[i]);
        }
        return out;
    }

    // 先在「回复区」作用域里找，找不到再看整页。
    // 顺序很重要：页面上可能有搜索框、笔记框等其它可编辑区，
    // 直接全页扫第一个输入框会写错地方。
    function findReplyEditor() {
        // SPOC 的编辑器是 Quill（.ql-editor）。先认它，省得在整页 contenteditable
        // 里摸到搜索框之类的东西
        if (isSpocCourse()) {
            var ql = document.querySelector('.ql-editor');
            if (ql && isEditable(ql) && isEmptyEditor(ql)) return ql;
        }
        var scopes = collectCandidates(document, DISCUSS.editorScopeSelectors, 40);
        var i, found;
        for (i = 0; i < scopes.length; i++) {
            found = findEditorsIn(scopes[i]);
            if (found.length > 0) return found[0];
        }
        found = findEditorsIn(document);
        return found.length > 0 ? found[0] : null;
    }

    function fillEditor(el, value) {
        var tag = String(el.tagName || '').toUpperCase();
        if (tag === 'TEXTAREA' || tag === 'INPUT') {
            setNativeValue(el, value);
            return (el.value || '').indexOf(value) !== -1;
        }
        el.focus();
        // 先全选，再走浏览器原生的 insertText 路径：直接改 textContent
        // 常常被富文本框架忽略，点发布时它读到的还是旧值
        var sel = window.getSelection();
        if (sel) {
            var range = document.createRange();
            range.selectNodeContents(el);
            sel.removeAllRanges();
            sel.addRange(range);
        }
        var ok = false;
        try { ok = document.execCommand('insertText', false, value); } catch (e) { ok = false; }
        if (!ok || cleanText(el.textContent).indexOf(cleanText(value)) === -1) {
            el.textContent = value;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return cleanText(el.textContent).length > 0;
    }

    // 发布按钮。从编辑器往上爬若干层先找（发布按钮多半和输入框同属一个表单），
    // 全页兜底时跳过「落在某个楼层里」的按钮——那通常是楼层自己的「回复」小链接。
    function findSubmitButton(editor, items) {
        // SPOC 的发布按钮是 .j-edit-btn / .editbtn，文字不一定是「发布」
        if (isSpocCourse()) {
            var spocBtn = document.querySelector('.j-edit-btn, .editbtn');
            if (spocBtn && isVisible(spocBtn) && !spocBtn.disabled) return spocBtn;
        }
        var scope = editor, up = 0;
        while (scope && up < 6) {
            var btn = findButtonIn(scope);
            if (btn) return btn;
            scope = scope.parentElement;
            up++;
        }
        var all = document.querySelectorAll('button, a, div[role="button"], input[type="submit"], span[role="button"]');
        for (var i = 0; i < all.length; i++) {
            var el = all[i];
            if (!isVisible(el) || el.disabled) continue;
            var t = cleanText(el.textContent || el.value || '');
            if (!t || t.length > 6) continue;
            if (!DISCUSS.submitText.test(t)) continue;
            if (insideAnyItem(el, items)) continue;
            return el;
        }
        return null;
    }

    function findButtonIn(scope) {
        if (!scope || !scope.querySelectorAll) return null;
        var els = scope.querySelectorAll('button, a, div[role="button"], input[type="submit"], span[role="button"]');
        for (var i = 0; i < els.length; i++) {
            var el = els[i];
            if (!isVisible(el) || el.disabled) continue;
            var t = cleanText(el.textContent || el.value || '');
            if (!t || t.length > 6) continue;
            if (DISCUSS.submitText.test(t)) return el;
        }
        return null;
    }

    function insideAnyItem(el, items) {
        if (!items) return false;
        for (var i = 0; i < items.length; i++) {
            if (items[i].el && items[i].el.contains(el)) return true;
        }
        return false;
    }

    // ===================== 课堂讨论：去重留痕 =====================
    function discussionKey() {
        var t = '';
        var h = document.querySelector('h1, [class*="topic-title"], [class*="discuss-title"], [class*="detail-title"], [class*="title"]');
        if (h) t = cleanText(h.textContent).slice(0, 80);
        if (!t) t = cleanText(document.title).slice(0, 80);
        return t + '|' + location.href;
    }

    function getDiscussHistory() {
        var h = readStore(DISCUSS.KEY_HISTORY, []);
        return (h instanceof Array) ? h : [];
    }

    function alreadyReplied(key) {
        var h = getDiscussHistory();
        for (var i = 0; i < h.length; i++) {
            if (h[i] && h[i].key === key) return h[i].at;
        }
        return null;
    }

    function rememberReplied(key, text) {
        var h = getDiscussHistory();
        h.unshift({ key: key, at: Date.now(), text: String(text || '').slice(0, 60) });
        if (h.length > CONFIG.DISCUSS_HISTORY_MAX) h = h.slice(0, CONFIG.DISCUSS_HISTORY_MAX);
        writeStore(DISCUSS.KEY_HISTORY, h);
    }

    function clearDiscussHistory() {
        writeStore(DISCUSS.KEY_HISTORY, []);
        updateStatus('🧹 已清除回复记录（记录只用于日志追溯，回复本身不受限制）');
    }

    // ===================== 课堂讨论：主流程 =====================
    // 只做「挑内容」这一件事，回复和预览都复用它
    function resolveReplyContent() {
        var parsed = parseReplyItems();
        if (parsed.items.length === 0) {
            return { ok: false, error: '未解析到已回复的内容，请确认当前页面是课堂讨论页且已有人回复' };
        }
        var source = getDiscussSource();
        var picked = pickSourceReply(parsed.items, source);
        if (!picked || !picked.item) {
            return { ok: false, error: '已回复区域里没有可用的正文' };
        }
        return {
            ok: true,
            items: parsed.items,
            item: picked.item,
            note: picked.note,
            source: source,
            viaList: parsed.viaList,
            text: clipReplyText(picked.item.text),
        };
    }

    function previewReply() {
        var r = resolveReplyContent();
        if (!r.ok) { updateStatus('❌ ' + r.error); return; }
        var lines = [];
        lines.push('内容来源：' + sourceLabel(r.source) + '（' + r.note + '）');
        lines.push('楼层总数：' + r.items.length + ' 条'
            + (r.viaList ? '' : '   ⚠️ 未命中已知的回复列表容器，为整页兜底解析结果'));
        lines.push('选中楼层：第 ' + (r.item.index + 1) + ' 条'
            + (r.item.author ? '，作者「' + r.item.author + '」（已从正文剔除）' : '，作者识别不到')
            + (r.item.likes !== null ? '，点赞 ' + r.item.likes : '，点赞数未解析到')
            + (r.item.timeText ? '，时间 ' + r.item.timeText : ''));
        lines.push('');
        lines.push('=== 将要回复的内容 ===');
        lines.push(r.text);
        showTextOverlay('回复预览 · 尚未发布', lines.join('\n'));
        updateStatus('🔎 已预览：' + sourceLabel(r.source) + '，共 ' + r.items.length + ' 条答复可选');
    }

    async function replyDiscussion() {
        var r = resolveReplyContent();
        if (!r.ok) { updateStatus('❌ ' + r.error); return; }

        var key = discussionKey();
        var at = alreadyReplied(key);
        var hist = getDiscussHistory();

        // 讨论是允许重复回复的，本地历史只作「这条以前回过」的留痕，不再用来拦人。
        // 但判定结果要写进日志：万一 key 认错（标题取到别处、URL 带随机参数），
        // 日志里能直接看到「被判成已回复 + 命中的是哪条记录」，不用再猜。
        if (at) {
            logDebug('discuss', '判定结果＝已回复（本地记录命中：' + new Date(at).toLocaleString()
                + '，历史共 ' + hist.length + ' 条）；讨论允许重复回复，本次继续回复');
            updateStatus('ℹ️ 本地记录显示这条讨论回复过，仍继续回复（讨论允许重复回复）');
        } else {
            logDebug('discuss', '判定结果＝未回复（本地历史 ' + hist.length + ' 条，没有这条讨论）；继续回复');
        }

        updateStatus('正在定位回复输入框...');
        // 很多站点的输入框要先点一下才会展开真正的编辑区和「发布」按钮
        var probeEditor = findReplyEditor();
        if (probeEditor) realClick(probeEditor);
        await sleep(CONFIG.DELAY_AFTER_CLICK);

        var editor = findReplyEditor();
        if (!editor) { updateStatus('❌ 未找到可用的回复输入框'); return; }

        updateStatus('正在填入内容（' + sourceLabel(r.source) + '）...');
        var filled = fillEditor(editor, r.text);
        if (!filled) { updateStatus('❌ 内容填入失败，未发布任何内容'); return; }
        await sleep(CONFIG.DISCUSS_FILL_WAIT);

        var btn = findSubmitButton(editor, r.items);
        if (!btn) {
            updateStatus('⚠️ 内容已填入输入框，但没找到发布按钮，请手动点击发布');
            return;
        }

        updateStatus('正在发布回复...');
        realClick(btn);
        await sleep(CONFIG.DELAY_AFTER_SUBMIT);
        await dismissModal();

        rememberReplied(key, r.text);
        logDebug('discuss', '已发布回复（' + (at ? '此前回复过，本次为重复回复' : '首次回复') + '）：'
            + String(r.text).slice(0, 40));
        updateStatus((at ? '✅ 已再次回复（' : '✅ 已回复（') + sourceLabel(r.source) + ' · ' + r.note + '）');
    }

    // 页面是否像讨论页：用于决定面板默认打开哪个选项卡。
    // 判定要偏严。这里只看「回复列表容器」和「多行输入框 / 富文本输入框」，
    // 不把单行 input 算进去——搜索框、筛选框满页都是，算上会几乎永远为真。
    function hasDiscussion() {
        if (collectCandidates(document, DISCUSS.listSelectors, 10).length > 0) return true;
        var els = document.querySelectorAll('textarea, [contenteditable="true"]');
        for (var i = 0; i < els.length; i++) {
            if (isVisible(els[i])) return true;
        }
        return false;
    }

    // 通用文本浮层：回复预览、诊断报告共用。
    // 传了 onSave 就多一个「保存」按钮，文本框可编辑；否则是只读查看。
    function showTextOverlay(title, text, onSave) {
        var old = document.getElementById('mar-probe-overlay');
        if (old && old.parentNode) old.parentNode.removeChild(old);

        var overlay = document.createElement('div');
        overlay.id = 'mar-probe-overlay';
        overlay.innerHTML = [
            '<div id="mar-probe-head">',
            '  <span id="mar-probe-title"></span>',
            '  <span id="mar-probe-actions">',
            onSave ? '    <button id="mar-probe-save" class="mar-btn">保存</button>' : '',
            '    <button id="mar-probe-copy" class="mar-btn">复制</button>',
            '    <button id="mar-probe-close" class="mar-btn">关闭</button>',
            '  </span>',
            '</div>',
            '<textarea id="mar-probe-text" spellcheck="false"></textarea>'
        ].join('');
        document.body.appendChild(overlay);

        // 标题用 textContent 赋值，避免把内容里的尖括号当 HTML 解析
        document.getElementById('mar-probe-title').textContent = title;

        var ta = document.getElementById('mar-probe-text');
        ta.value = text;
        ta.focus();
        ta.select();

        document.getElementById('mar-probe-close').addEventListener('click', function () {
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        });
        document.getElementById('mar-probe-copy').addEventListener('click', function () {
            ta.focus();
            ta.select();
            var ok = false;
            try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
            updateStatus(ok ? '✅ 已复制到剪贴板' : '⚠️ 自动复制失败，请手动全选复制文本框内容');
        });
        if (onSave) {
            document.getElementById('mar-probe-save').addEventListener('click', function () {
                onSave(ta.value);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            });
        }
    }
    // ===================== 状态栏 & 按钮 =====================
    var statusEl = null;
    // ===================== 开发者调试日志 =====================
    // 目的：记录「检测到了什么、走到了哪一步、为什么这样决策」，
    // 便于开发者排查问题（不是给使用者看完成情况）。面板「日志」页签可查看/复制/清空。
    var debugLogs = [];
    var DEBUG_LOG_MAX = 500;      // 内存里最多保留多少条，超出丢最旧
    var DEBUG_LOG_SHOW = 120;     // 面板里最多展示多少条

    // 追加一条调试日志。cat 是分类标签（type/nav/menu/learn/video/doc/quiz/status/err…）
    function logDebug(cat, msg) {
        var t = new Date();
        // 精确到分钟就够了：秒和毫秒在这个场景里没人看，还把每行挤得很长
        var ts = ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2);
        debugLogs.push({ t: ts, cat: cat, msg: String(msg || '') });
        if (debugLogs.length > DEBUG_LOG_MAX) debugLogs.splice(0, debugLogs.length - DEBUG_LOG_MAX);
        try { console.log('[MOOC:' + cat + ']', ts, msg); } catch (e) {}
        refreshLogBox();
    }

    // 把日志渲染进面板（只在日志页签可见时渲染，避免高频操作拖慢页面）
    function escHtml(s) {
        return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // 一条日志的 HTML：行号 + 时间 + 分类 + 正文。
    // 行号是「第几条」，不是「本屏第几条」——滚到中间也能对上弹窗里的位置。
    function logLineHtml(l, no) {
        return '<div class="mar-log-line">'
            + '<span class="mar-log-n">' + no + '</span>'
            + '<span class="mar-log-body"><span class="mar-log-t">' + l.t + '</span>'
            + '[<span class="mar-log-cat">' + l.cat + '</span>] ' + escHtml(l.msg) + '</span>'
            + '</div>';
    }

    function refreshLogBox() {
        var box = document.getElementById('mar-log-box');
        if (!box) return;
        // 日志框外面还套了一层 .mar-log-wrap（放右上角展开键），
        // 所以不能只看 parentElement，要往上找到页签本身
        var pane = box.closest ? box.closest('.mar-pane') : null;
        if (!pane || !pane.classList.contains('mar-active')) {
            // 页签没显示就不重绘面板，但弹窗可能正开着，得跟着刷
            refreshLogOverlay();
            return;
        }
        var frag = [];
        var start = Math.max(0, debugLogs.length - DEBUG_LOG_SHOW);
        for (var i = start; i < debugLogs.length; i++) {
            frag.push(logLineHtml(debugLogs[i], i + 1));
        }
        box.innerHTML = frag.length ? frag.join('') : '<div class="mar-log-empty">（暂无日志）</div>';
        try { box.scrollTop = box.scrollHeight; } catch (e) {}
        refreshLogOverlay();
    }

    // ===================== 日志弹窗（展开查看） =====================
    // 面板里的日志框只有 150px 高、最多 120 条，翻起来很难受。
    // 点日志框右上角那个展开键，弹出居中大窗看全部（最多 DEBUG_LOG_MAX 条）。
    function logOverlayEl() { return document.getElementById('mar-log-overlay'); }

    function refreshLogOverlay() {
        var overlay = logOverlayEl();
        var full = document.getElementById('mar-log-full');
        if (!overlay || !full || overlay.style.display === 'none') return;
        // 用户正往上翻的时候别把他拽回底部；只有原本就在底部才自动跟最新
        var keep = full.scrollTop;
        var atBottom = full.scrollHeight - keep - full.clientHeight <= 24;
        var frag = [];
        for (var i = 0; i < debugLogs.length; i++) frag.push(logLineHtml(debugLogs[i], i + 1));
        full.innerHTML = frag.length ? frag.join('') : '<div class="mar-log-empty">（暂无日志）</div>';
        var title = document.getElementById('mar-log-title');
        if (title) title.textContent = '调试日志 · 共 ' + debugLogs.length + ' 条';
        try { full.scrollTop = atBottom ? full.scrollHeight : keep; } catch (e) {}
    }

    function openLogOverlay() {
        var overlay = logOverlayEl();
        if (!overlay) return;
        overlay.style.display = 'flex';
        var full = document.getElementById('mar-log-full');
        if (full) full.scrollTop = full.scrollHeight;
        refreshLogOverlay();
    }

    function closeLogOverlay() {
        var overlay = logOverlayEl();
        if (overlay) overlay.style.display = 'none';
    }

    function createLogOverlay() {
        if (logOverlayEl()) return;
        var overlay = document.createElement('div');
        overlay.id = 'mar-log-overlay';
        overlay.style.display = 'none';
        overlay.innerHTML = [
            '<div id="mar-log-card">',
            '  <div id="mar-log-head">',
            '    <span id="mar-log-title">调试日志</span>',
            '    <span id="mar-log-head-actions">',
            '      <button id="mar-log-full-copy" class="mar-btn">复制全部</button>',
            '      <button id="mar-log-close" title="关闭">×</button>',
            '    </span>',
            '  </div>',
            '  <div id="mar-log-full" class="mar-log-full"></div>',
            '</div>'
        ].join('');
        document.body.appendChild(overlay);

        // 点遮罩空白处关闭；点卡片内部不关
        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) closeLogOverlay();
        });
        document.getElementById('mar-log-close').addEventListener('click', closeLogOverlay);
        document.getElementById('mar-log-full-copy').addEventListener('click', copyDebugLogs);
        document.addEventListener('keydown', function (e) {
            if ((e.key === 'Escape' || e.key === 'Esc') && overlay.style.display === 'flex') closeLogOverlay();
        });
    }

    function clearDebugLogs() {
        debugLogs = [];
        refreshLogBox();
    }

    // 复制日志到剪贴板（格式：时间 [分类] 消息，每行一条）
    function copyDebugLogs() {
        var text = debugLogs.map(function (l) { return l.t + ' [' + l.cat + '] ' + l.msg; }).join('\n');
        if (!text) { updateStatus('暂无日志可复制'); return; }
        try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.left = '-9999px';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            updateStatus('✅ 已复制 ' + debugLogs.length + ' 条日志');
        } catch (e) {
            showTextOverlay('调试日志', text);
            updateStatus('已用浮层展示日志（复制失败）');
        }
    }

    function updateStatus(msg) {
        if (statusEl) statusEl.textContent = msg;
        logDebug('status', msg);
    }

    // 按选择器收集而不是硬编码 id 列表。原来那份硬编码清单是个持续的坑：
    // 每加一个按钮都得记得往数组里补一条，漏了就变成「运行期间还能点」。
    function setButtonsRunning(isRunning) {
        var btns = document.querySelectorAll('#mooc-auto-review-panel .mar-btn');
        for (var i = 0; i < btns.length; i++) {
            var el = btns[i];
            if (el.id === 'mar-stop') continue;
            // 开关类按钮（解除复制）与任务状态无关，
            // 任务跑着的时候也应该能随时切换
            if (el.classList.contains('mar-toggle')) continue;
            // 日志按钮同理：跑着的时候也需要能复制/清空/展开排查问题
            if (el.id === 'mar-log-copy' || el.id === 'mar-log-clear' || el.id === 'mar-log-expand') continue;
            // 问题反馈是 <a>，本来就不该被任务状态锁住（出问题时正是要反馈）
            if (el.id === 'mar-feedback') continue;
            // 官网链接同理：什么时候都能点，和任务状态无关
            if (el.classList.contains('mar-site')) continue;
            el.disabled = isRunning;
        }
        var stop = document.getElementById('mar-stop');
        if (stop) {
            stop.style.display = isRunning ? 'flex' : 'none';
            stop.disabled = !isRunning;
        }
    }
    function injectStyles() {
        if (document.getElementById('mar-glass-styles')) return;
        var style = document.createElement('style');
        style.id = 'mar-glass-styles';
        style.textContent = [
            '#mooc-auto-review-panel {',
            '  position: fixed !important;',
            '  top: 100px; right: 20px;',
            '  z-index: 2147483647 !important;',
            '  width: 238px;',
            '  border-radius: 14px;',
            '  overflow: hidden;',
            '  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;',
            '  color: #ededed;',
            '  user-select: none;',
            '  background: #18181b;',
            '  border: 1px solid rgba(255, 255, 255, 0.1);',
            '  box-shadow: 0 12px 32px -12px rgba(0, 0, 0, 0.65), 0 2px 8px -2px rgba(0, 0, 0, 0.4);',
            '}',
            '#mar-header {',
            '  display: flex; justify-content: space-between; align-items: center;',
            '  padding: 10px 12px; cursor: move;',
            '  border-bottom: 1px solid rgba(255, 255, 255, 0.07);',
            '}',
            '#mar-title { display: flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 600; color: #ededed; }',
            '#mar-title .mar-dot { width: 6px; height: 6px; border-radius: 50%; background: #3b82f6; }',
            '#mar-head-actions { display: flex; align-items: center; gap: 2px; }',
            '#mar-help, #mar-minimize {',
            '  width: 22px; height: 22px; padding: 0;',
            '  display: flex; align-items: center; justify-content: center;',
            '  border: 0; border-radius: 6px; background: transparent;',
            '  color: #8a8a90; font-family: inherit; font-size: 12px; line-height: 1;',
            '  cursor: pointer; transition: background 0.15s ease, color 0.15s ease;',
            '}',
            '#mar-help:hover, #mar-minimize:hover { background: rgba(255, 255, 255, 0.08); color: #ededed; }',
            // 标题栏的「官网」：和 ?/− 一样高，但它是文字链接，不能套 22px 定宽
            '#mar-head-actions .mar-head-link {',
            '  height: 22px; padding: 0 5px;',
            '  display: flex; align-items: center;',
            '  border-radius: 6px; text-decoration: none;',
            '  color: #8a8a90; font-size: 11px; line-height: 1; letter-spacing: 0.2px;',
            '  transition: background 0.15s ease, color 0.15s ease;',
            '}',
            '#mar-head-actions .mar-head-link:hover { background: rgba(255, 255, 255, 0.08); color: #ededed; }',
            '#mar-tabs { display: flex; gap: 2px; padding: 8px 8px 0; }',
            '.mar-tab {',
            '  flex: 1; padding: 6px 2px; border: 0; border-radius: 6px;',
            '  background: transparent; color: #8a8a90;',
            '  font-family: inherit; font-size: 11.5px; font-weight: 500;',
            '  cursor: pointer; transition: background 0.15s ease, color 0.15s ease;',
            '}',
            '.mar-tab:hover:not(.mar-active) { color: #c4c4c8; background: rgba(255, 255, 255, 0.05); }',
            '.mar-tab.mar-active { color: #ffffff; background: rgba(255, 255, 255, 0.1); }',
            '.mar-pane { display: none; flex-direction: column; gap: 6px; }',
            '.mar-pane.mar-active { display: flex; }',
            '#mar-body { padding: 8px; }',
            '#mar-foot { padding: 0 8px 10px; display: flex; flex-direction: column; gap: 6px; }',
            '.mar-btn {',
            '  display: flex; align-items: center;',
            '  width: 100%; padding: 8px 10px;',
            '  box-sizing: border-box; text-decoration: none;',
            '  border: 1px solid transparent; border-radius: 8px;',
            '  background: rgba(255, 255, 255, 0.055);',
            '  color: #e4e4e7; font-family: inherit;',
            '  font-size: 12px; font-weight: 400; text-align: left;',
            '  cursor: pointer;',
            '  transition: background 0.15s ease, border-color 0.15s ease;',
            '}',
            '.mar-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.1); }',
            '.mar-btn:active:not(:disabled) { background: rgba(255, 255, 255, 0.14); }',
            '.mar-btn:disabled { opacity: 0.34; cursor: not-allowed; }',
            '#mar-fix:not(:disabled) { color: #a78bfa; }',
            '#mar-stop { display: none; }',
            '#mar-stop:not(:disabled) { color: #f87171; background: rgba(248, 113, 113, 0.1); }',
            '#mar-stop:hover:not(:disabled) { background: rgba(248, 113, 113, 0.16); }',
            '#mar-status {',
            '  padding: 6px 2px 0;',
            '  font-size: 11px; line-height: 1.55; color: #8a8a90;',
            '  min-height: 16px; word-break: break-word;',
            '}',
            '.mar-log-box {',
            '  height: 150px; overflow-y: auto;',
            '  padding: 8px; border-radius: 8px;',
            '  background: #0f0f11;',
            '  border: 1px solid rgba(255, 255, 255, 0.07);',
            '  font-family: Menlo, Consolas, "SF Mono", monospace;',
            '  font-size: 10.5px; line-height: 1.5;',
            '  color: #d4d4d8; white-space: pre-wrap; word-break: break-all;',
            '}',
            '.mar-log-line { display: flex; align-items: flex-start; gap: 5px; margin: 1px 0; }',
            '.mar-log-n {',
            '  flex: 0 0 auto; min-width: 22px; text-align: right;',
            '  color: #52525b; user-select: none; font-variant-numeric: tabular-nums;',
            '}',
            '.mar-log-body { flex: 1 1 auto; }',
            '.mar-log-t { color: #6b6b75; margin-right: 4px; }',
            '.mar-log-cat { color: #60a5fa; font-weight: 600; }',
            '.mar-log-empty { color: #6b6b75; padding: 8px 2px; }',
            // 日志弹窗：居中的大窗，内容可滚动、可选中复制
            '#mar-log-overlay {',
            '  position: fixed !important; inset: 0;',
            '  z-index: 2147483647 !important;',
            '  align-items: center; justify-content: center;',
            '  background: rgba(0, 0, 0, 0.6);',
            '  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;',
            '}',
            '#mar-log-card {',
            '  width: min(780px, 92vw); max-height: 84vh;',
            '  display: flex; flex-direction: column; overflow: hidden;',
            '  background: #18181b; color: #ededed;',
            '  border: 1px solid rgba(255, 255, 255, 0.1);',
            '  border-radius: 14px;',
            '  box-shadow: 0 24px 60px -12px rgba(0, 0, 0, 0.7);',
            '}',
            '#mar-log-head {',
            '  display: flex; justify-content: space-between; align-items: center;',
            '  padding: 12px 14px;',
            '  border-bottom: 1px solid rgba(255, 255, 255, 0.07);',
            '  font-size: 13px; font-weight: 600;',
            '}',
            '#mar-log-head-actions { display: flex; align-items: center; gap: 6px; }',
            '#mar-log-full-copy { width: auto; padding: 5px 10px; font-size: 11.5px; }',
            '#mar-log-close {',
            '  width: 24px; height: 24px; padding: 0;',
            '  display: flex; align-items: center; justify-content: center;',
            '  border: 0; border-radius: 6px; background: transparent;',
            '  color: #8a8a90; font-family: inherit; font-size: 16px; line-height: 1;',
            '  cursor: pointer;',
            '}',
            '#mar-log-close:hover { background: rgba(255, 255, 255, 0.08); color: #ededed; }',
            '#mar-log-full {',
            '  padding: 10px 14px 14px; overflow-y: auto;',
            '  font-family: Menlo, Consolas, "SF Mono", monospace;',
            '  font-size: 11.5px; line-height: 1.65; color: #d4d4d8;',
            '  white-space: pre-wrap; word-break: break-all;',
            '  user-select: text;',
            '}',
            '#mar-copy-unlock.mar-on:not(:disabled) { color: #4ade80; background: rgba(74, 222, 128, 0.1); }',
            '#mar-copy-unlock.mar-on:hover:not(:disabled) { background: rgba(74, 222, 128, 0.16); }',
            '.mar-field {',
            '  display: flex; flex-direction: column; gap: 5px;',
            '  padding: 8px 10px; border-radius: 8px;',
            '  background: rgba(255, 255, 255, 0.035);',
            '}',
            '.mar-label { font-size: 11.5px; font-weight: 500; color: #a1a1aa; }',
            '.mar-hint { font-size: 10.5px; line-height: 1.5; color: #6b6b75; }',
            '.mar-seg { display: flex; gap: 2px; padding: 2px; border-radius: 7px; background: rgba(0, 0, 0, 0.35); }',
            '.mar-seg-btn {',
            '  flex: 1; padding: 5px 4px; border: 0; border-radius: 5px;',
            '  background: transparent; color: #8a8a90;',
            '  font-family: inherit; font-size: 11px; font-weight: 500;',
            '  cursor: pointer; transition: background 0.15s ease, color 0.15s ease;',
            '}',
            '.mar-seg-btn:hover:not(.mar-active) { color: #c4c4c8; }',
            '.mar-seg-btn.mar-active { background: rgba(255, 255, 255, 0.12); color: #ffffff; }',
            '#mar-video-rate { width: 100%; height: 16px; margin: 2px 0; appearance: none; -webkit-appearance: none; background: transparent; cursor: pointer; }',
            '#mar-video-rate::-webkit-slider-runnable-track { height: 3px; border-radius: 2px; background: rgba(255, 255, 255, 0.16); }',
            '#mar-video-rate::-webkit-slider-thumb { -webkit-appearance: none; width: 12px; height: 12px; margin-top: -4.5px; border-radius: 50%; background: #3b82f6; }',
            '#mar-video-rate::-moz-range-track { height: 3px; border-radius: 2px; background: rgba(255, 255, 255, 0.16); }',
            '#mar-video-rate::-moz-range-thumb { width: 12px; height: 12px; border: 0; border-radius: 50%; background: #3b82f6; }',
            // 使用说明浮层：单独按钮打开，盖一层暗色遮罩，内容可滚动、可选中复制
            '#mar-help-overlay {',
            '  position: fixed !important; inset: 0;',
            '  z-index: 2147483647 !important;',
            '  display: flex; align-items: center; justify-content: center;',
            '  background: rgba(0, 0, 0, 0.55);',
            '  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;',
            '}',
            '#mar-help-card {',
            '  width: min(520px, 90vw); max-height: 82vh;',
            '  display: flex; flex-direction: column; overflow: hidden;',
            '  background: #18181b; color: #ededed;',
            '  border: 1px solid rgba(255, 255, 255, 0.1);',
            '  border-radius: 14px;',
            '  box-shadow: 0 24px 60px -12px rgba(0, 0, 0, 0.7);',
            '}',
            '#mar-help-head {',
            '  display: flex; justify-content: space-between; align-items: center;',
            '  padding: 14px 16px;',
            '  border-bottom: 1px solid rgba(255, 255, 255, 0.07);',
            '  font-size: 13px; font-weight: 600;',
            '}',
            '#mar-help-close {',
            '  width: 24px; height: 24px; padding: 0;',
            '  display: flex; align-items: center; justify-content: center;',
            '  border: 0; border-radius: 6px; background: transparent;',
            '  color: #8a8a90; font-family: inherit; font-size: 16px; line-height: 1;',
            '  cursor: pointer;',
            '}',
            '#mar-help-close:hover { background: rgba(255, 255, 255, 0.08); color: #ededed; }',
            '#mar-help-body {',
            '  padding: 4px 16px 18px; overflow-y: auto;',
            '  font-size: 12px; line-height: 1.7; color: #c4c4c8;',
            '  user-select: text;',
            '}',
            '#mar-help-body h4 {',
            '  margin: 14px 0 4px; font-size: 12px; font-weight: 600; color: #ffffff;',
            '}',
            '#mar-help-body h4:first-child { margin-top: 10px; }',
            '#mar-help-body ul { margin: 0; padding-left: 17px; }',
            '#mar-help-body li { margin: 2px 0; }',
            '#mar-help-body code {',
            '  padding: 1px 4px; border-radius: 4px;',
            '  background: rgba(255, 255, 255, 0.08); color: #d4d4d8;',
            '  font-family: Menlo, Consolas, monospace; font-size: 11px;',
            '}',
            // 探针结果浮层：只读诊断用，全选复制
            '#mar-probe-overlay {',
            '  position: fixed !important;',
            '  top: 5vh; left: 50%; transform: translateX(-50%);',
            '  width: min(900px, 92vw); height: 90vh;',
            '  z-index: 2147483647 !important;',
            '  display: flex; flex-direction: column;',
            '  border-radius: 14px; overflow: hidden;',
            '  background: rgba(28, 28, 32, 0.97);',
            '  border: 1px solid rgba(255, 255, 255, 0.16);',
            '  box-shadow: 0 24px 60px -12px rgba(0, 0, 0, 0.6);',
            '  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;',
            '  user-select: text;',
            '}',
            '#mar-probe-head {',
            '  display: flex; justify-content: space-between; align-items: center;',
            '  gap: 12px; padding: 10px 14px;',
            '  background: rgba(255, 255, 255, 0.06);',
            '  border-bottom: 1px solid rgba(255, 255, 255, 0.12);',
            '  color: #f2f2f7; font-size: 13px; font-weight: 600;',
            '}',
            '#mar-probe-actions { display: flex; gap: 8px; }',
            '#mar-probe-actions .mar-btn {',
            '  padding: 5px 12px; font-size: 12px; width: auto;',
            '  color: #f2f2f7; background: rgba(255, 255, 255, 0.12);',
            '  border: 1px solid rgba(255, 255, 255, 0.2);',
            '}',
            '#mar-probe-actions .mar-btn::before { display: none; }',
            '#mar-probe-actions .mar-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.22); }',
            '#mar-probe-text {',
            '  flex: 1; width: 100%; resize: none; border: 0; outline: none;',
            '  padding: 12px 14px; margin: 0;',
            '  background: transparent; color: #d7d7dc;',
            '  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;',
            '  font-size: 12px; line-height: 1.5;',
            '  white-space: pre; overflow: auto;',
            '  user-select: text;',
            '}',
        ].join('\n');
        document.head.appendChild(style);
    }

    // ===================== 悬浮窗 UI =====================
    // 选项卡名 → 视图。切选项卡只是换 .mar-pane 的显示，不动任何任务状态，
    // 所以任务跑着的时候切走再切回来不会打断它。
    function switchTab(name) {
        // 名字不存在就直接不动。真要是切到一个拼错的视图名，所有 pane 都不带
        // .mar-active，面板会变成一片空白且看不出原因——不如保持原样。
        if (!document.querySelector('#mooc-auto-review-panel .mar-pane[data-pane="' + name + '"]')) return;
        var tabs = document.querySelectorAll('#mooc-auto-review-panel .mar-tab');
        for (var i = 0; i < tabs.length; i++) {
            var on = tabs[i].getAttribute('data-tab') === name;
            if (on) tabs[i].classList.add('mar-active');
            else tabs[i].classList.remove('mar-active');
        }
        var panes = document.querySelectorAll('#mooc-auto-review-panel .mar-pane');
        for (var j = 0; j < panes.length; j++) {
            var p = panes[j];
            if (p.getAttribute('data-pane') === name) p.classList.add('mar-active');
            else p.classList.remove('mar-active');
        }
    }

    // 把存储里的「内容来源」同步到设置页的高亮，以及讨论页上的那行说明
    function updateSourceSeg() {
        var cur = getDiscussSource();
        var btns = document.querySelectorAll('#mooc-auto-review-panel .mar-seg-btn');
        for (var i = 0; i < btns.length; i++) {
            var on = btns[i].getAttribute('data-source') === cur;
            if (on) btns[i].classList.add('mar-active');
            else btns[i].classList.remove('mar-active');
        }
        var now = document.getElementById('mar-source-now');
        if (now) now.textContent = sourceLabel(cur);
    }

    // 默认打开哪个选项卡，按页面内容定：看着像讨论页就给「讨论」，其余给「互评」。
    // 只在面板创建时判定一次——之后用户手动切到哪就是哪，不跟着 hash 导航乱跳。
    function pickDefaultTab() {
        // 学习是主功能，默认就停在「学习」页签上。
        // 只有当地址明确指向讨论详情（hash 里带 forum/discuss/topic）时，
        // 才自动让位给「讨论」——这是唯一能确定用户此刻在看讨论的可靠信号。
        if (/forumdetail|forum|discuss|discussion|topic/i.test(location.hash || '')) return 'discuss';
        return 'auto';
    }

    // ===================== 使用说明浮层 =====================
    // 面板本身只留按钮，所有解释文案集中到这里：标题栏右上角的「?」打开。
    // 独立挂到 body（不放进面板），避免被面板的 overflow 裁掉。
    var HELP_HTML = [
        '<h4>互评</h4>',
        '<ul>',
        '<li><b>一键互评</b>：处理当前 1 份，按题目真实分值选最高分组合，评语固定「科技改变生活」，答题者不可见。</li>',
        '<li><b>快速互评</b>：连续处理 10 份。<b>全自动互评</b>：循环执行直到没有待评作业。</li>',
        '<li><b>评分修复</b>：已经评过的按同样规则重算并修正分数。</li>',
        '<li>在测验 / 作业 / 考试答题页会自动拒绝执行，避免把题目选项当成分数选中并提交。</li>',
        '</ul>',
        '<h4>课堂讨论</h4>',
        '<ul>',
        '<li><b>预览</b>：只显示将从哪条已有回复里取正文，不发布。<b>一键回复</b>：填进编辑器并发布。</li>',
        '<li>正文只从已有人回复里取，不自己编。</li>',
        '<li><b>讨论允许重复回复</b>：本地留痕只会写进日志（判定为「已回复 / 未回复」），命中历史也照样继续回复。</li>',
        '<li>来源可在「设置」里切换最新答复 / 点赞最多，页面没显示点赞数时自动退回最新一条。</li>',
        '</ul>',
        '<h4>随堂测验</h4>',
        '<ul>',
        '<li>只在小节内容条里那个「测试」标签下生效——它和视频、文档、讨论同级，通常不限次数。</li>',
        '<li>答案来源：MOOC 走课件接口 <code>unit-page</code>，SPOC 走 dwr 的 <code>getLessonUnitLearnVo</code>。</li>',
        '<li>读不到答案就一个选项都不点、也不提交；有题目没匹配上时只填不交，留给你手动补完。</li>',
        '<li>已经答过的会先点「重新答题」再作答。</li>',
        '<li><b>填空题</b>：按题干匹配到题目后，把答案写进空里（支持多个空、以及富文本填空框）。答案字段兼容 <code>correctOptionList</code> / <code>answers</code> / <code>correctAnswer</code>；接口没给答案就不填、也不提交。</li>',
        '<li>单元测验、作业、考试是独立页面，一律不处理。</li>',
        '<li>自动学习走到这里时，会先等最多 8 秒让题块渲染出来再判定，不会因为「刚切过来还空着」就跳过。</li>',
        '</ul>',
        '<h4>自动学习</h4>',
        '<ul>',
        '<li>从当前内容开始，学完一个自动进下一个，直到全部学完；页面刷新后自动续跑。</li>',
        '<li><b>视频</b>：从头播放（可调倍速），播完进下一个内容；落点是<b>此前已看完</b>的视频时不重播，直接前进。</li>',
        '<li><b>文档 / 课件</b>：每页约 1 秒自动翻页。<b>富文本</b>：停留 10 秒后跳转。</li>',
        '<li><b>讨论</b>：自动回复。</li>',
        '<li><b>随堂测验</b>：自动作答并提交，提交后停留 10 秒再进下一个内容。</li>',
        '<li><b>每次跳转后先硬等 10 秒</b>再处理新内容——刚切过去时页面还是上一份内容，立刻判定会认错类型甚至秒跳下一节。等待期间点【下一节】可提前跳过。</li>',
        '<li>这 10 秒里脚本会<b>盯住自己该在哪个内容上</b>：平台的「自动播放下一集」若把页面带走了（已看完的视频约 5 秒后就会跳到下一个视频），脚本立刻切回原内容并重新计时，不会顺着平台跳过中间的文档 / 测验 / 讨论。</li>',
        '<li><b>单元测验 / 作业 / 考试</b>：不进入。</li>',
        '<li><b>视频中弹题</b>：默认<b>直接拦截</b>——不让视频暂停、浮层一冒出来就收掉，视频一路播到底；实在拦不住（浮层包着播放器）时才自动作答并提交，答案优先取课件接口里的正确答案，取不到才退化为顺位作答。<b>设置</b>页签可关掉拦截退回纯自动作答。</li>',
        '<li>右下角<b>【下一节】</b>随时可点，立即跳到下一个内容。</li>',
        '</ul>',
        '<h4>日志与诊断</h4>',
        '<ul>',
        '<li>「日志」页记录检测结果、跳转决策与异常，每条带行号（时间精确到分钟）。点「展开」弹窗看全部日志，可选中复制。</li>',
        '<li>「页面 DOM 诊断」导出当前页面结构快照，用于适配改版后的页面。其中的【讨论正文解析实测】会逐条列出楼层原文、识别到的作者名、以及最终会发出去的正文——讨论回复内容不对时，先看这一段。</li>',
        '</ul>',
        '<h4>设置</h4>',
        '<ul>',
        '<li>讨论内容来源、视频倍速（0.5x ~ 3x）、<b>视频弹题拦截</b>（关掉则退回自动作答）、解除页面复制限制、清除讨论回复记录。</li>',
        '<li><b>问题反馈</b>：点一下直接打开 GitHub 的新建 Issue 页面。反馈时请附上「日志」里相关的几行，以及「页面 DOM 诊断」导出的结构，定位会快很多。</li>',
        '<li><b>官网</b>：打开功能说明、图文教程与更新记录的站点（标题栏右上角也有一个）。</li>',
        '</ul>',
        '<h4>课程类型</h4>',
        '<ul>',
        '<li>自动识别 MOOC 与 SPOC 两套前端并分别适配，两条路径互不影响。</li>',
        '</ul>',
    ].join('');

    function setHelpVisible(show) {
        var o = document.getElementById('mar-help-overlay');
        if (!o) return;
        o.style.display = show ? 'flex' : 'none';
    }

    function createHelpOverlay() {
        if (document.getElementById('mar-help-overlay')) return;
        var wrap = document.createElement('div');
        wrap.id = 'mar-help-overlay';
        wrap.style.display = 'none';
        wrap.innerHTML = [
            '<div id="mar-help-card">',
            '  <div id="mar-help-head">',
            '    <span>使用说明</span>',
            '    <button id="mar-help-close" title="关闭">×</button>',
            '  </div>',
            '  <div id="mar-help-body">' + HELP_HTML + '</div>',
            '</div>',
        ].join('');
        document.body.appendChild(wrap);

        document.getElementById('mar-help-close').addEventListener('click', function () { setHelpVisible(false); });
        // 点遮罩空白处关闭；点卡片内部不关
        wrap.addEventListener('click', function (e) { if (e.target === wrap) setHelpVisible(false); });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && wrap.style.display === 'flex') setHelpVisible(false);
        });

        var helpBtn = document.getElementById('mar-help');
        if (helpBtn) helpBtn.addEventListener('click', function () { setHelpVisible(true); });
    }

    function createFloatingPanel() {
        if (document.getElementById('mooc-auto-review-panel')) return;
        injectStyles();

        var panel = document.createElement('div');
        panel.id = 'mooc-auto-review-panel';
        panel.innerHTML = [
            '<div id="mar-header">',
            '  <span id="mar-title"><span class="mar-dot"></span>MOOC 助手</span>',
            '  <span id="mar-head-actions">',
            '    <a class="mar-head-link mar-site" href="https://weiy02.github.io/ChinaMOOC-Auto/" target="_blank" rel="noopener noreferrer" title="打开官网：功能说明 · 教程 · 更新记录">官网</a>',
            '    <button id="mar-help" title="使用说明">?</button>',
            '    <button id="mar-minimize" title="最小化">−</button>',
            '  </span>',
            '</div>',
            '<div id="mar-main">',
            '  <div id="mar-tabs">',
            '    <button class="mar-tab" data-tab="auto">学习</button>',
            '    <button class="mar-tab" data-tab="review">互评</button>',
            '    <button class="mar-tab" data-tab="discuss">讨论</button>',
            '    <button class="mar-tab" data-tab="log">日志</button>',
            '    <button class="mar-tab" data-tab="settings">设置</button>',
            '  </div>',
            '  <div id="mar-body">',
            '    <div class="mar-pane" data-pane="review">',
            '      <button id="mar-one" class="mar-btn">一键互评（当前 1 份）</button>',
            '      <button id="mar-batch" class="mar-btn">快速互评（连续 10 份）</button>',
            '      <button id="mar-auto" class="mar-btn">全自动互评（直到完成）</button>',
            '      <button id="mar-fix" class="mar-btn">评分修复（列表检测）</button>',
            '    </div>',
            '    <div class="mar-pane" data-pane="discuss">',
            '      <button id="mar-discuss-preview" class="mar-btn">预览将回复的内容</button>',
            '      <button id="mar-discuss-reply" class="mar-btn">一键回复当前讨论</button>',
            '      <div class="mar-field">',
            '        <span class="mar-label">来源：<span id="mar-source-now">最新答复</span></span>',
            '      </div>',
            '    </div>',
            '    <div class="mar-pane" data-pane="auto">',
            '      <button id="mar-learn-start" class="mar-btn">开始自动学习（当前章）</button>',
            '      <button id="mar-lesson-quiz" class="mar-btn">随堂测验：一键完成并提交</button>',
            '      <button id="mar-learn-probe" class="mar-btn">页面 DOM 诊断</button>',
            '    </div>',
            '    <div class="mar-pane" data-pane="log">',
            '      <div style="display:flex;gap:6px;">',
            '        <button id="mar-log-copy" class="mar-btn" style="flex:1;">复制日志</button>',
            '        <button id="mar-log-clear" class="mar-btn" style="flex:1;">清空</button>',
            '        <button id="mar-log-expand" class="mar-btn" style="flex:0 0 46px;" title="弹窗查看全部日志">展开</button>',
            '      </div>',
            '      <div id="mar-log-box" class="mar-log-box">（暂无日志）</div>',
            '    </div>',
            '    <div class="mar-pane" data-pane="settings">',
            '      <div class="mar-field">',
            '        <span class="mar-label">讨论内容来源</span>',
            '        <div class="mar-seg">',
            '          <button class="mar-seg-btn" data-source="latest">最新答复</button>',
            '          <button class="mar-seg-btn" data-source="liked">点赞最多</button>',
            '        </div>',
            '      </div>',
            '      <div class="mar-field">',
            '        <span class="mar-label">视频倍速：<span id="mar-rate-now">1.0x</span></span>',
            '        <input id="mar-video-rate" type="range" min="0.5" max="3" step="0.25" value="1">',
            '      </div>',
            '      <button id="mar-popup-skip" class="mar-btn mar-toggle">视频弹题拦截：开</button>',
            '      <button id="mar-copy-unlock" class="mar-btn mar-toggle">解除复制限制：关</button>',
            '      <button id="mar-discuss-clear" class="mar-btn">清除回复记录</button>',
            '      <a id="mar-feedback" class="mar-btn" href="https://github.com/weiy02/ChinaMOOC-Auto/issues/new" target="_blank" rel="noopener noreferrer" title="在 GitHub 上提交问题">问题反馈</a>',
            '      <a id="mar-site" class="mar-btn mar-site" href="https://weiy02.github.io/ChinaMOOC-Auto/" target="_blank" rel="noopener noreferrer" title="打开官网：功能说明 · 教程 · 更新记录">官网 / 使用教程</a>',
            '    </div>',
            '  </div>',
            '  <div id="mar-foot">',
            '    <button id="mar-stop" class="mar-btn">停止当前操作</button>',
            '    <div id="mar-status">就绪</div>',
            '  </div>',
            '</div>'
        ].join('');
        document.body.appendChild(panel);
        createHelpOverlay();
        createLogOverlay();

        statusEl = document.getElementById('mar-status');

        var tabEls = panel.querySelectorAll('.mar-tab');
        for (var tb = 0; tb < tabEls.length; tb++) {
            (function (btn) {
                btn.addEventListener('click', function () {
                    switchTab(btn.getAttribute('data-tab'));
                });
            })(tabEls[tb]);
        }
        switchTab(pickDefaultTab());

        var minimized = false;
        var mainEl = document.getElementById('mar-main');
        document.getElementById('mar-minimize').addEventListener('click', function () {
            minimized = !minimized;
            mainEl.style.display = minimized ? 'none' : '';
            document.getElementById('mar-minimize').textContent = minimized ? '+' : '−';
        });

        var header = document.getElementById('mar-header');
        var dragging = false, sx = 0, sy = 0, sl = 0, st = 0;
        header.addEventListener('mousedown', function (e) {
            // 标题栏右侧的「?」和「−」是按钮，不要触发拖动
            if (e.target && e.target.closest && e.target.closest('#mar-head-actions')) return;
            if (e.target && (e.target.id === 'mar-minimize' || e.target.id === 'mar-help')) return;
            dragging = true;
            sx = e.clientX; sy = e.clientY;
            var rect = panel.getBoundingClientRect();
            sl = rect.left; st = rect.top;
            e.preventDefault();
        });
        document.addEventListener('mousemove', function (e) {
            if (!dragging) return;
            panel.style.left = (sl + e.clientX - sx) + 'px';
            panel.style.top = (st + e.clientY - sy) + 'px';
            panel.style.right = 'auto';
        });
        document.addEventListener('mouseup', function () { dragging = false; });

        function guard(fn) {
            if (taskState.running) { updateStatus('正在执行中，请先停止或等待完成...'); return; }
            taskState.running = true;
            taskState.cancelled = false;
            setButtonsRunning(true);

            Promise.resolve()
                .then(fn)
                .catch(function (err) {
                    if (err && err.__cancelled) {
                        updateStatus('⏹ 已停止当前操作');
                    } else {
                        logDebug('err', '异常：' + (err && err.message ? err.message : err));
                        console.error('[MOOC互评] 异常', err);
                        updateStatus('发生异常：' + (err && err.message ? err.message : err));
                    }
                })
                .then(function () {
                    taskState.running = false;
                    taskState.cancelled = false;
                    setButtonsRunning(false);
                });
        }

        document.getElementById('mar-one').addEventListener('click', function () { guard(oneClickReview); });
        document.getElementById('mar-batch').addEventListener('click', function () { guard(function () { return batchReview(CONFIG.BATCH_COUNT); }); });
        document.getElementById('mar-auto').addEventListener('click', function () { guard(autoReviewAll); });
        document.getElementById('mar-fix').addEventListener('click', function () { guard(scoreFix); });
        // 复制/弹题拦截这两个开关不进 setButtonsRunning 的列表：它们和任务状态无关，
        // 任务跑着的时候也应该能随时开关。
        document.getElementById('mar-copy-unlock').addEventListener('click', toggleCopyUnlock);
        updateCopyUnlockButton();
        document.getElementById('mar-popup-skip').addEventListener('click', togglePopupSkip);
        updatePopupSkipButton();

        document.getElementById('mar-discuss-preview').addEventListener('click', function () { guard(previewReply); });
        document.getElementById('mar-discuss-reply').addEventListener('click', function () { guard(replyDiscussion); });
        document.getElementById('mar-discuss-clear').addEventListener('click', function () { guard(clearDiscussHistory); });

        document.getElementById('mar-learn-start').addEventListener('click', function () { guard(learnChapter); });
        document.getElementById('mar-lesson-quiz').addEventListener('click', function () { guard(completeLessonQuiz); });
        document.getElementById('mar-learn-probe').addEventListener('click', function () { guard(probeDiscussionDom); });

        // 日志页签：复制 / 清空 / 展开
        var logCopy = document.getElementById('mar-log-copy');
        var logClear = document.getElementById('mar-log-clear');
        if (logCopy) logCopy.addEventListener('click', copyDebugLogs);
        if (logClear) logClear.addEventListener('click', clearDebugLogs);
        var logExpand = document.getElementById('mar-log-expand');
        if (logExpand) logExpand.addEventListener('click', openLogOverlay);
        var logTab = document.querySelector('.mar-tab[data-tab="log"]');
        if (logTab) logTab.addEventListener('click', function () { setTimeout(refreshLogBox, 30); });

        // 视频倍速滑块：拖动即落盘，视频在播的话立即生效
        var rateInput = document.getElementById('mar-video-rate');
        var rateNow = document.getElementById('mar-rate-now');
        if (rateInput && rateNow) {
            rateInput.value = loadVideoRate();
            rateNow.textContent = loadVideoRate().toFixed(2).replace(/\.?0+$/, '') + 'x';
            rateInput.addEventListener('input', function () {
                var r = parseFloat(rateInput.value) || 1;
                saveVideoRate(r);
                rateNow.textContent = r.toFixed(2).replace(/\.?0+$/, '') + 'x';
                applyVideoRate(findVideo());
                updateStatus('视频倍速已设为 ' + r + 'x');
            });
        }

        // 内容来源的分段控件：点一下就切换并落盘，下次打开面板还是这个选择
        var segBtns = panel.querySelectorAll('.mar-seg-btn');
        for (var sb = 0; sb < segBtns.length; sb++) {
            (function (btn) {
                btn.addEventListener('click', function () {
                    setDiscussSource(btn.getAttribute('data-source'));
                    updateStatus('讨论内容来源已切换为：' + sourceLabel(getDiscussSource()));
                });
            })(segBtns[sb]);
        }
        updateSourceSeg();

        document.getElementById('mar-stop').addEventListener('click', function () {
            if (!taskState.running) return;
            taskState.cancelled = true;
            // 停止时立刻撤掉弹题拦截，把播放器的暂停控制权还给页面
            stopPopupGuard();
            // 新版路径路由跳转会整页刷新，光靠内存里的 cancelled 不够，
            // 必须同时清掉 localStorage 里的续跑状态，刷新后才会真正停下来
            learnClearState();
            setFloatVisible(false);
            updateStatus('⏹ 正在停止...');
        });

        // 初始收起停止按钮：面板刚出现时没有任务在跑
        setButtonsRunning(false);
    }

    // ===================== 课程类型：MOOC / SPOC =====================
    // 两类课程共用 www.icourse163.org，但前端是两套东西：
    //
    //            MOOC（新版）                              SPOC
    //   路径      /mooc/learn/{课程}/content/{id}           /spoc/learn/{课程}/…
    //   内容项    [role="tablist"] 里的 [role="tab"]        .unitslist > .f-fl（.current 为当前）
    //   章节小节  header button[aria-expanded]              .up.j-up + .down.j-list 的 .list
    //   题块      LessonQuizUnit 容器 + article             .m-choiceQuestion
    //   提交/重做 文字「提交」/「重新答题」                   .j-submit / .j-replay（文字「重做」）
    //   答案      front-mooc-learn/api/…/unit-page          dwr CourseBean.getLessonUnitLearnVo
    //             → result.quizData.questions               → paper.objectiveQList
    //   讨论      mooc-comment* + contenteditable           .m-data-lists / .f-richEditorText / .ql-editor
    //
    // 原则：所有 SPOC 分支都以 isSpocCourse() 为前提，MOOC 仍走原有代码路径；
    //       SPOC 分支认不出结构时返回 null，由 MOOC 逻辑兜底，不硬点。
    var courseUiCache = { key: '', type: '' };

    function isSpocCourse() {
        return detectCourseUi() === 'spoc';
    }

    function detectCourseUi() {
        var key = (location.pathname || '') + (location.hash || '');
        if (courseUiCache.key === key && courseUiCache.type) return courseUiCache.type;
        var type = computeCourseUi();
        courseUiCache = { key: key, type: type };
        return type;
    }

    function computeCourseUi() {
        var path = location.pathname || '';
        var hash = location.hash || '';
        // 路径最可靠：SPOC 一定挂在 /spoc/ 下，新版 MOOC 挂在 /mooc/ 下
        if (/^\/spoc\//.test(path) || /^\/spoc\//.test(hash)) return 'spoc';
        if (/^\/mooc\//.test(path)) return 'mooc';
        // 老式 /learn/ 路由、互评页等：只认 SPOC 独有的 .up.j-up 下拉，
        // 其余一律按 MOOC 处理——宁可漏判 SPOC，也不能把 MOOC 页面带进 SPOC 分支
        try {
            if (document.querySelector('.up.j-up')) return 'spoc';
        } catch (e) { /* ignore */ }
        return 'mooc';
    }

    function courseUiLabel() {
        return detectCourseUi() === 'spoc' ? 'SPOC' : 'MOOC';
    }

    // —— SPOC 结构选择器 ——
    var SPOC = {
        unitItem: ['.unitslist > .f-fl', '.unitslist > [class*="item"]', '[class*="unitslist"] > .f-fl'],
        quizBlock: ['.m-choiceQuestion', '.j-questionItem'],
        navWait: 2500,
    };

    // 当前小节里的内容项（视频/文档/讨论/测试），按页面顺序
    function spocUnitItems() {
        for (var s = 0; s < SPOC.unitItem.length; s++) {
            var els;
            try { els = document.querySelectorAll(SPOC.unitItem[s]); } catch (e) { continue; }
            var vis = [];
            for (var i = 0; i < els.length; i++) {
                if (isVisible(els[i])) vis.push(els[i]);
            }
            if (vis.length > 0) return vis;
        }
        return [];
    }

    function spocCurrentIndex(items) {
        for (var i = 0; i < items.length; i++) {
            if (items[i].classList && items[i].classList.contains('current')) return i;
        }
        return -1;
    }

    // 当前页面是否在小节内容页（有内容条 / 内容标签栏）。单元测验、作业是独立页，没有这些。
    function spocInLessonPage() {
        try {
            return !!(document.querySelector('.unitslist, .learn-unit-tabs-scroll, [role="tablist"]'));
        } catch (e) { return false; }
    }

    // 等「当前项」移到目标项。SPOC 切内容是 dwr 局部刷新，不换页也不换 hash，
    // 所以只能盯 .current 的移动来判断是否切换成功。
    async function spocWaitCurrent(expectText) {
        var want = cleanText(expectText);
        var t0 = Date.now();
        while (Date.now() - t0 < CONFIG.LEARN_NAV_WAIT) {
            if (taskState.cancelled) throw makeCancelError();
            var items = spocUnitItems();
            var idx = spocCurrentIndex(items);
            if (idx !== -1 && cleanText(items[idx].textContent) === want) return true;
            await sleep(250);
        }
        return false;
    }

    // 展开第 idx 个下拉（0=章节，1=小节），返回按钮与菜单项
    async function spocOpenList(idx) {
        var ups = document.querySelectorAll('.up.j-up');
        if (ups.length <= idx || !isVisible(ups[idx])) return { btn: null, items: [] };
        var btn = ups[idx];
        realClick(btn);
        await sleep(700);
        var lists = document.querySelectorAll('.down.j-list');
        if (lists.length <= idx) return { btn: btn, items: [] };
        var items = lists[idx].querySelectorAll('.list');
        return { btn: btn, items: Array.prototype.slice.call(items) };
    }

    // 下拉按钮的文字形如「4.2.2 依靠人民…」/「第四章 坚持以人民…」，
    // 菜单项的 title 里含同一段编号，用首个词做匹配（和参考脚本一致）
    function spocTitleHead(el) {
        var t = cleanText((el && (el.textContent || (el.getAttribute ? el.getAttribute('title') : ''))) || '');
        var m = t.match(/^\S+/);
        return m ? m[0] : t.slice(0, 10);
    }

    function spocIndexOfList(items, btn) {
        var head = normMatch(spocTitleHead(btn));
        if (!head) return -1;
        for (var i = 0; i < items.length; i++) {
            var raw = (items[i].getAttribute && items[i].getAttribute('title')) || items[i].textContent || '';
            if (normMatch(cleanText(raw)).indexOf(head) !== -1) return i;
        }
        return -1;
    }

    // 切换小节/章节后，点第一个内容项（平台通常已自动选中，已是第一项就不重复点）
    async function spocEnterFirstItem() {
        await sleep(800);
        var items = spocUnitItems();
        if (items.length === 0) return false;
        if (spocCurrentIndex(items) === 0) return true;
        var first = items[0];
        var want = cleanText(first.textContent);
        realClick(first);
        return await spocWaitCurrent(want);
    }

    // SPOC 的“下一项”：同小节下一项 → 下一小节第一项 → 下一章第一项 → 结束
    // 返回 true=已移动 / false=确实到课程末尾 / null=结构没认出来（交给 MOOC 逻辑兜底）
    async function spocGoNext() {
        var items = spocUnitItems();
        if (items.length === 0) { logDebug('nav', 'SPOC：没找到 .unitslist 内容项'); return null; }
        var cur = spocCurrentIndex(items);
        if (cur === -1) { logDebug('nav', 'SPOC：内容项里没有 .current 标记'); return null; }
        logDebug('nav', 'SPOC：当前第 ' + (cur + 1) + '/' + items.length + ' 项＝「' + cleanText(items[cur].textContent).slice(0, 20) + '」');

        // 1) 同小节下一项
        if (cur + 1 < items.length) {
            var next = items[cur + 1];
            var nextText = cleanText(next.textContent);
            realClick(next);
            updateStatus('➡️ SPOC：进入本节下一个内容');
            var moved = await spocWaitCurrent(nextText);
            logDebug('nav', 'SPOC 同小节 →「' + nextText.slice(0, 20) + '」' + (moved ? '成功' : '⚠️ 当前项未变化'));
            return moved;
        }

        // 2) 跨小节
        var sec = await spocOpenList(1);
        if (!sec.btn) { logDebug('nav', 'SPOC：没找到小节下拉按钮'); return null; }
        var secIdx = spocIndexOfList(sec.items, sec.btn);
        logDebug('nav', 'SPOC 小节下拉：' + sec.items.length + ' 项，当前索引=' + secIdx);
        if (secIdx === -1) return null;
        if (secIdx + 1 < sec.items.length) {
            var secText = cleanText(sec.items[secIdx + 1].textContent);
            logDebug('nav', 'SPOC 跨小节目标＝「' + secText.slice(0, 24) + '」');
            realClick(sec.items[secIdx + 1]);
            updateStatus('📚 SPOC：进入下一小节，自动播放第一个内容...');
            await sleep(1200);
            return await spocEnterFirstItem();
        }

        // 3) 跨章节
        var chap = await spocOpenList(0);
        if (!chap.btn) { logDebug('nav', 'SPOC：没找到章节下拉按钮'); return null; }
        var chapIdx = spocIndexOfList(chap.items, chap.btn);
        logDebug('nav', 'SPOC 章节下拉：' + chap.items.length + ' 项，当前索引=' + chapIdx);
        if (chapIdx === -1) return null;
        if (chapIdx + 1 >= chap.items.length) { logDebug('nav', 'SPOC：章节已是最后一个 → 课程学完'); return false; }
        logDebug('nav', 'SPOC 跨章节目标＝「' + cleanText(chap.items[chapIdx + 1].textContent).slice(0, 24) + '」');
        realClick(chap.items[chapIdx + 1]);
        updateStatus('📕 SPOC：进入下一章，自动播放第一个内容...');
        await sleep(1500);
        // 新章节未必自动选中第一节，点第一节兜底
        var sec2 = await spocOpenList(1);
        if (sec2.items.length > 0) {
            realClick(sec2.items[0]);
            await sleep(1200);
        }
        return await spocEnterFirstItem();
    }

    // SPOC 内容类型判定。认不出来返回 null，交给通用判定。
    function spocActiveTabText() {
        var box = document.querySelector('.learn-unit-tabs-scroll');
        var scope = box || document;
        var btns = scope.querySelectorAll('button, [role="tab"]');
        for (var i = 0; i < btns.length; i++) {
            var cls = typeof btns[i].className === 'string' ? btns[i].className : '';
            var active = (btns[i].getAttribute && btns[i].getAttribute('aria-selected') === 'true')
                || /\bcurrent\b/.test(cls) || /text-\[#00cc7e\]/i.test(cls);
            if (!active) continue;
            var t = cleanText(btns[i].textContent || (btns[i].getAttribute && btns[i].getAttribute('aria-label')) || '');
            if (t) return t;
        }
        return '';
    }

    function spocDetectContentType() {
        if (hasVisibleQuestionBlocks()) {
            logDebug('type', 'SPOC：检测到可见题块 → quiz');
            return 'quiz';
        }
        if (document.querySelector('.m-data-lists, .ql-editor, .f-richEditorText')) {
            logDebug('type', 'SPOC：检测到讨论区结构 → discussion');
            return 'discussion';
        }
        if (findVideo()) { logDebug('type', 'SPOC：检测到 video 元素 → video'); return 'video'; }
        if (findDocViewer()) { logDebug('type', 'SPOC：检测到文档查看器 → doc'); return 'doc'; }
        // 最后看标签栏激活项的文字（测试/讨论/视频/课件）
        var tab = spocActiveTabText();
        if (tab) {
            logDebug('type', 'SPOC：标签栏激活项＝「' + tab.slice(0, 12) + '」');
            if (/测试|测验|考试/.test(tab)) return 'quiz';
            if (/讨论/.test(tab)) return 'discussion';
            if (/视频/.test(tab)) return 'video';
            if (/课件|文档|图文|PPT/i.test(tab)) return 'doc';
        }
        logDebug('type', 'SPOC：DOM 特征没认出来，退回通用判定');
        return null;
    }

    // —— SPOC 随堂测验的答案来源：dwr ——
    // 页面里那条 getLessonUnitLearnVo.dwr 请求的返回体带 data.paper.objectiveQList，
    // 每题有 plainTextTitle / type / optionDtos[{id,answer}] / correctAnswer。
    // 脚本是 document-idle 注入的，首屏那条请求早已发完，所以：
    //   ① 先挂 hook 等下一次回调（切换内容必然触发一次）；
    //   ② 还没等到，就把当前内容重新点一次，逼平台再请求一回。
    var SPOC_DWR = { paper: null, hooked: false, patched: false, sawRequest: false };

    function spocHookDwr() {
        if (SPOC_DWR.hooked) return;
        SPOC_DWR.hooked = true;
        try {
            var realOpen = XMLHttpRequest.prototype.open;
            XMLHttpRequest.prototype.open = function (method, url) {
                try {
                    if (typeof url === 'string' && url.indexOf('getLessonUnitLearnVo') !== -1) SPOC_DWR.sawRequest = true;
                } catch (e) { /* ignore */ }
                return realOpen.apply(this, arguments);
            };
            logDebug('quiz', 'SPOC：XHR 已挂钩（仅用于观测 dwr 请求）');
        } catch (e) {
            logDebug('quiz', 'SPOC：XHR 挂钩失败 ' + (e && e.message));
        }
        spocPatchDwrEngine(0);
    }

    // dwr 引擎回调是拿数据最稳的一手：直接给对象，不用解析文本
    function spocPatchDwrEngine(tries) {
        try {
            if (window.dwr && window.dwr.engine && typeof window.dwr.engine._remoteHandleCallback === 'function') {
                if (!SPOC_DWR.patched) {
                    var orig = window.dwr.engine._remoteHandleCallback;
                    window.dwr.engine._remoteHandleCallback = function (id, idx, data) {
                        try {
                            if (data && data.paper && data.paper.objectiveQList && data.paper.objectiveQList.length) {
                                SPOC_DWR.paper = data.paper;
                                logDebug('quiz', 'SPOC：已捕获 dwr paper（' + data.paper.objectiveQList.length + ' 题）');
                            }
                        } catch (e) { /* ignore */ }
                        return orig.apply(this, arguments);
                    };
                    SPOC_DWR.patched = true;
                    logDebug('quiz', 'SPOC：dwr 引擎回调已挂钩');
                }
                return;
            }
        } catch (e) { /* ignore */ }
        if (tries < 20) setTimeout(function () { spocPatchDwrEngine(tries + 1); }, 300);
    }

    async function spocEnsurePaper(timeoutMs) {
        if (SPOC_DWR.paper) return true;
        spocHookDwr();
        await sleep(400);
        if (SPOC_DWR.paper) return true;

        // 重新点当前内容，逼平台再发一次 dwr 请求
        var items = spocUnitItems();
        var cur = spocCurrentIndex(items);
        if (cur !== -1) {
            logDebug('quiz', 'SPOC：重新点击当前内容项以触发 dwr 请求');
            realClick(items[cur]);
        }
        var t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
            if (taskState.cancelled) throw makeCancelError();
            if (SPOC_DWR.paper) return true;
            await sleep(300);
        }
        return !!SPOC_DWR.paper;
    }

    // dwr 里的布尔字段未必真是 boolean：icourse163 常见 "true"/"false" 字符串、1/0 数字，
    // 也可能改用 right / selected 之类的别名。写成 `o.answer === true` 会把正确答案全丢掉，
    // 表现出来就是「题对上了但一个选项都没勾」。
    function lqTruthy(v) {
        if (v === true) return true;
        if (v === false || v === null || v === undefined) return false;
        if (typeof v === 'number') return v !== 0;
        var s = String(v).trim().toLowerCase();
        return s === 'true' || s === 't' || s === 'y' || s === 'yes' || s === '1';
    }

    // 按优先级取第一个有值的字段
    function lqPick(o, keys, dft) {
        if (!o) return dft;
        for (var i = 0; i < keys.length; i++) {
            var v = o[keys[i]];
            if (v !== null && v !== undefined && v !== '') return v;
        }
        return dft;
    }

    // 选项数组的字段名各版式都不同，挨个试
    function lqOptionArray(q) {
        var v = lqPick(q, [
            'optionDtos', 'options', 'optionList', 'optionVoList', 'optionDtoList',
            'questionOptions', 'optionDto', 'items',
        ], null);
        if (v && !Array.isArray(v) && typeof v === 'object') v = [v];
        return Array.isArray(v) ? v : [];
    }

    // "A" / "AB" / "A,B" / "（A）" → [0] / [0,1]
    // SPOC 的 correctAnswer 常常只给选项字母，不给选项 ID。
    function lqLettersToIndexes(raw, count) {
        var out = [];
        var m = String(raw === null || raw === undefined ? '' : raw).toUpperCase().match(/[A-H]/g);
        if (!m) return out;
        for (var i = 0; i < m.length; i++) {
            var idx = m[i].charCodeAt(0) - 65;
            if (idx < 0) continue;
            if (count && idx >= count) continue;
            if (out.indexOf(idx) === -1) out.push(idx);
        }
        return out;
    }

    var LQ_OPT_ID_KEYS = ['id', 'optionId', 'oid', 'optionID'];
    var LQ_OPT_TEXT_KEYS = ['content', 'label', 'title', 'optionContent', 'text', 'optionTitle'];
    var LQ_TITLE_KEYS = [
        'plainTextTitle', 'title', 'content', 'stem', 'questionTitle',
        'contentTitle', 'questionContent', 'name', 'description',
    ];

    function spocParsePaper(paper) {
        var list = paper && (paper.objectiveQList || paper.questionList || paper.questionVoList);
        if (!list || !list.length) return [];
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var q = list[i];
            if (!q) continue;
            var opts = lqOptionArray(q);
            var ids = [], labels = [], letters = [], allLabels = [];
            var j, o, oid, otext;

            for (j = 0; j < opts.length; j++) {
                o = opts[j];
                if (!o) continue;
                otext = lqStripTags(lqPick(o, LQ_OPT_TEXT_KEYS, ''));
                if (cleanText(otext)) allLabels.push(otext);
                var flag = lqPick(o, ['answer', 'isAnswer', 'correct', 'right', 'correctFlag', 'isCorrect'], false);
                if (!lqTruthy(flag)) continue;
                oid = lqPick(o, LQ_OPT_ID_KEYS, null);
                if (oid !== null) ids.push(String(oid));
                letters.push(String.fromCharCode(65 + j));
                if (cleanText(otext)) labels.push(otext);
            }

            var ca = lqPick(q, ['correctAnswer', 'standardAnswer', 'answer', 'rightAnswer', 'key'], '');

            // 兜底一：correctAnswer 是字母形态，按选项下标映射
            if (ids.length === 0 && labels.length === 0 && ca) {
                var idxs = lqLettersToIndexes(lqStripTags(ca), opts.length);
                for (j = 0; j < idxs.length; j++) {
                    letters.push(String.fromCharCode(65 + idxs[j]));
                    var oo = opts[idxs[j]];
                    if (!oo) continue;
                    oid = lqPick(oo, LQ_OPT_ID_KEYS, null);
                    if (oid !== null) ids.push(String(oid));
                    otext = lqStripTags(lqPick(oo, LQ_OPT_TEXT_KEYS, ''));
                    if (cleanText(otext)) labels.push(otext);
                }
            }

            // 兜底二：correctAnswer 直接写的是选项文案（少数课程会这么存）
            if (ids.length === 0 && labels.length === 0 && ca) {
                var flat = lqKey(lqStripTags(ca));
                if (flat) {
                    for (j = 0; j < allLabels.length; j++) {
                        var cand = lqOptKey(allLabels[j]);
                        if (cand && (cand === flat || flat.indexOf(cand) !== -1)) {
                            labels.push(allLabels[j]);
                            oid = lqPick(opts[j], LQ_OPT_ID_KEYS, null);
                            if (oid !== null) ids.push(String(oid));
                        }
                    }
                }
            }

            var blanks = [];
            if (ca && ids.length === 0 && labels.length === 0) {
                var segs = lqStripTags(ca).split('#');
                for (var s = 0; s < segs.length; s++) {
                    var seg = cleanText(segs[s]);
                    if (seg) blanks.push(seg);
                }
            }
            // 有的 SPOC 试卷把填空答案放在 correctOptionList / answers 里
            if (blanks.length === 0 && ids.length === 0 && labels.length === 0) blanks = lqBlankAnswersFrom(q);

            out.push({
                type: lqPick(q, ['type', 'questionType', 'typeId'], ''),
                title: lqStripTags(lqPick(q, LQ_TITLE_KEYS, '')),
                ids: ids,
                labels: labels,
                letters: letters,
                allLabels: allLabels,
                blanks: blanks,
            });
        }
        return out;
    }

    // ===================== 随堂测验：一键完成并提交 =====================
    // 随堂测验（新版 UI 里就那个叫「测试」的 tab，组件名 LessonQuizUnit）和单元测验
    // 是两套不同的东西：
    //   随堂测验 —— 和视频/文档/讨论同一层，嵌在小节里，通常不限次数；
    //   单元测验 —— 左侧目录里单独一个节点，往往只有一次机会。
    // 所以本模块只在明确认出「随堂测验」版式时才动手，而且拿不到答案就一个选项都不点、
    // 也不提交。随堂测验可以重做，但把单元测验/考试的选项乱点一通是收不回来的。
    //
    // 答案来源：站点自己的课件接口（F12 网络面板里搜题面看到的那条 unit-page 请求就是它）
    //   /front-mooc-learn/api/learn/content/unit-page?courseKey=..&termId=..&lessonId=..&unitId=..
    // 返回的 result.quizData.questions 里，每题有 options[{id,label}] 和 correctOptionIds，
    // 把 correctOptionIds 映射回 options[].label 就是正确选项的文案，再拿文案去匹配页面上
    // 每个 label 的文字。
    //
    // 为什么以文案为主、ID 为辅：页面 DOM 里 input 的 id 常被平台加前缀（_102476797525894），
    // 而不同选项的 id 可能互为后缀——比如 102476797525894 正好是 1102476797525894 的结尾，
    // 用 indexOf/includes 比对 ID 会误命中，必须整段相等才算。
    var LESSON_QUIZ = {
        API: '/front-mooc-learn/api/learn/content/unit-page',
        // 随堂测验容器：命中任一即认为是这个版式
        scopeSelectors: [
            '[class*="LessonQuizUnit"]', '[class*="lesson-quiz"]', '[class*="lessonQuiz"]',
            '[class*="LessonQuiz"]', '[class*="quiz-unit"]', '[class*="quizUnit"]',
        ],
        // 单题容器（SPOC 的随堂测验题块是 .m-choiceQuestion）
        // 填空题的容器类名五花八门（m-fillblankQuestion / fillBlankItem / blank-item…），
        // 认不出来就只当成「页面少渲染了一题」，最后卡在「不提交」。这里一并列上。
        blockSelectors: [
            'article', 'fieldset', '.m-choiceQuestion', '.m-fillblankQuestion', '.j-questionItem',
            '[class*="questionItem"]', '[class*="question-item"]', '[class*="questionBlock"]',
            '[class*="fillblank"]', '[class*="fillBlank"]', '[class*="fill-blank"]',
            '[class*="blankItem"]', '[class*="blank-item"]',
        ],
        MAX_BLOCKS: 60,
        SUBMIT_TEXT: /^(提交|提交答案|提交试卷|交卷)$/,
        RE_ANSWER_TEXT: /^(重新答题|重做|再做一次|重新开始)$/,
    };

    // 去标签。接口里的 title/label 都是 HTML 片段（<p>…</p>）
    function lqStripTags(s) {
        return String(s === null || s === undefined ? '' : s)
            .replace(/<[^>]*>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&amp;/gi, '&');
    }

    // 比对用的归一化：只留汉字/字母/数字，去掉标点、空白、题号前缀。
    // 页面上题面常带「1.」「（2分）」「单选题」这类杂讯，接口标题又是 HTML，
    // 两边都不是干净字符串，不归一化基本对不上。
    function lqKey(s) {
        return lqStripTags(s).replace(/[^\u4e00-\u9fffa-zA-Z0-9]/g, '').toLowerCase();
    }

    // 从地址栏凑出接口参数。新版路径路由带 tid/unitId；
    // 缺了就从目录里指向同一课件的链接上补——参数不全接口会报课件不存在。
    function lqContext() {
        var path = location.pathname;
        var search = String(location.search || '').replace(/^\?/, '');
        var hash = location.hash || '';
        var ctx = { courseKey: null, lessonId: null, termId: null, unitId: null, entryMode: 'learn' };
        var m, sp;

        // [我们的微调] 本课路径是 /learn/JSSVC-xxx，没有 /mooc/ 前缀，补一条兜底
        m = path.match(/\/(?:mooc|spoc)\/learn\/([^\/?#]+)/) || path.match(/\/learn\/([^\/?#]+)/);
        if (m) ctx.courseKey = decodeURIComponent(m[1]);

        m = path.match(/\/content\/(\d+)/);
        if (m) ctx.lessonId = m[1];
        if (!ctx.lessonId) { m = hash.match(/[?&]id=(\d+)/); if (m) ctx.lessonId = m[1]; }

        function takeParams(qs) {
            if (!qs) return;
            try { sp = new URLSearchParams(qs); } catch (e) { return; }
            if (!ctx.termId) ctx.termId = sp.get('tid') || sp.get('termId');
            // [我们的微调] 本课 URL 里内容 id 叫 cid，不是 unitId；两种都认
            if (!ctx.unitId) ctx.unitId = sp.get('unitId') || sp.get('cid');
            var em = sp.get('entryMode');
            if (em) ctx.entryMode = em;
        }
        takeParams(search);
        if (hash.indexOf('?') !== -1) takeParams(hash.slice(hash.indexOf('?') + 1));

        if (ctx.lessonId && (!ctx.unitId || !ctx.termId)) {
            var links = document.querySelectorAll('a[href]');
            for (var i = 0; i < links.length; i++) {
                var href = links[i].getAttribute('href') || '';
                if (href.indexOf(String(ctx.lessonId)) === -1) continue;
                try {
                    takeParams(new URL(href, location.href).search.replace(/^\?/, ''));
                } catch (e) { /* 相对地址解析失败就跳过 */ }
                if (ctx.unitId && ctx.termId) break;
            }
        }
        return ctx;
    }

    function lqScope() {
        var hits = collectCandidates(document, LESSON_QUIZ.scopeSelectors, 20);
        var hasInput = 'input[type="radio"], input[type="checkbox"], input[type="text"], textarea';
        for (var i = 0; i < hits.length; i++) {
            if (!isVisible(hits[i])) continue;
            if (hits[i].querySelector(hasInput)) return hits[i];
        }
        return null;
    }

    // 同一题可能同时命中多个容器（比如 .m-choiceQuestion 里还套着 article），
    // 只保留最内层——最内层刚好是「一题的范围」，外层可能罩着好几题。
    // 不去重的话同一题会被当成两个题块，第二个必然匹配不上，于是永远不提交。
    function lqKeepInnermost(list) {
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var hasInner = false;
            for (var j = 0; j < list.length; j++) {
                if (j !== i && list[i] !== list[j] && list[i].contains(list[j])) { hasInner = true; break; }
            }
            if (!hasInner) out.push(list[i]);
        }
        return out;
    }

    // 页面上的题目区块。优先 article/fieldset；没有就从选项输入框往上爬，
    // 爬到「同一题的所有选项」那个容器为止。
    // 填空题没有单选/多选，只有输入框——所以最后还要单独捞一遍「纯填空块」，
    // 否则一整套题里只要有一道填空，题块数就会比接口少一题，最终卡在「不提交」。
    function lqBlocks(scope) {
        var root = scope || document;
        var out = [];
        // 文本类 input 也要算：平台经常不写 type 属性（默认就是 text），
        // 只认 input[type="text"] 会把填空框一个都匹配不到。
        var inputSel = 'input[type="radio"], input[type="checkbox"], input[type="text"], textarea, input:not([type])';
        var shapeSel = 'input[type="radio"], input[type="checkbox"]';
        var cands = collectCandidates(root, LESSON_QUIZ.blockSelectors, LESSON_QUIZ.MAX_BLOCKS * 4);
        var i;

        for (i = 0; i < cands.length && out.length < LESSON_QUIZ.MAX_BLOCKS; i++) {
            var el = cands[i];
            if (!isVisible(el)) continue;
            if (el.closest && el.closest('#mooc-auto-review-panel, #mar-probe-overlay, #mar-help-overlay, #mar-log-overlay')) continue;
            // 富文本只认「像填空」的那种，且不能在讨论/评论区里（否则回复框会算成一道题）
            if (!el.querySelector(inputSel) && !lqHasBlankEditor(el)) continue;
            // 讨论/评论区的富文本编辑器不是题块
            if (lqLooksLikeCommentBox(el)) continue;
            // 老版单元测验/作业的题块，明确不碰
            if (el.querySelector('.u-questionItem')) continue;
            if (out.indexOf(el) === -1) out.push(el);
        }
        if (out.length > 0) return lqKeepInnermost(withBlankBlocks(out, root));

        var inputs = root.querySelectorAll(shapeSel);
        var seen = [];

        // 兜底一：按 name 分组。单选/多选的同题选项一定共用一个 name，
        // 这比「往上爬到含 2 个 input 的祖先」可靠得多——SPOC 的选项常常平铺在
        // 一个 .j-list 里，往上爬会把整页的题并成一题（题干糊成一大坨，必然匹配不上）。
        var byName = {}, order = [];
        for (i = 0; i < inputs.length; i++) {
            var nm = inputs[i].getAttribute && inputs[i].getAttribute('name');
            if (!nm) continue;
            if (!byName[nm]) { byName[nm] = []; order.push(nm); }
            byName[nm].push(inputs[i]);
        }
        for (var n = 0; n < order.length && out.length < LESSON_QUIZ.MAX_BLOCKS; n++) {
            var group = byName[order[n]];
            if (group.length < 2) continue;
            var wrapEl = lqCommonAncestor(group);
            if (!wrapEl || seen.indexOf(wrapEl) !== -1) continue;
            if (!isVisible(wrapEl)) continue;
            if (wrapEl.querySelector('.u-questionItem')) continue;
            // 这个祖先里若混进了别的 name，说明分组太粗，宁可不认
            if (lqDistinctNames(wrapEl, shapeSel) > 1) continue;
            seen.push(wrapEl);
            out.push(wrapEl);
        }
        if (out.length > 0) return lqKeepInnermost(withBlankBlocks(out, root));

        // 兜底二：从输入框往上爬，爬到「同一题的所有选项」那个容器为止
        for (i = 0; i < inputs.length && out.length < LESSON_QUIZ.MAX_BLOCKS; i++) {
            if (!isVisible(inputs[i])) continue;
            var node = inputs[i].parentElement, hops = 0;
            while (node && hops < 8) {
                if (node.querySelectorAll(shapeSel).length >= 2) break;
                node = node.parentElement;
                hops++;
            }
            if (!node || seen.indexOf(node) !== -1) continue;
            if (node.querySelector('.u-questionItem')) continue;
            seen.push(node);
            out.push(node);
        }
        return lqKeepInnermost(withBlankBlocks(out, root));
    }

    // 把「纯填空块」并进已有题块列表。
    // 只并进还没被覆盖、也不包含已有题块的那些（避免把整卷当成一题）。
    function withBlankBlocks(blocks, root) {
        var out = blocks.slice();
        var blanks = lqBlankBlocks(root || document);
        for (var i = 0; i < blanks.length; i++) {
            var b = blanks[i];
            if (out.indexOf(b) !== -1) continue;
            var covered = false;
            for (var j = 0; j < out.length; j++) {
                if (out[j] === b) { covered = true; break; }
                // 已经算过一题的容器里，别再塞一个更小的分割
                if (out[j].contains(b)) { covered = true; break; }
                // b 罩住了已有题块：说明 b 是整个卷子/整节，不是一题
                if (b.contains(out[j])) { covered = true; break; }
            }
            if (!covered) out.push(b);
        }
        return out;
    }

    // 一组节点的最近公共祖先
    function lqCommonAncestor(nodes) {
        if (!nodes || !nodes.length) return null;
        var node = nodes[0].parentElement;
        while (node) {
            var all = true;
            for (var i = 0; i < nodes.length; i++) {
                if (!node.contains(nodes[i])) { all = false; break; }
            }
            if (all) return node;
            node = node.parentElement;
        }
        return null;
    }

    function lqDistinctNames(el, sel) {
        var list = el.querySelectorAll(sel);
        var names = [];
        for (var i = 0; i < list.length; i++) {
            var nm = list[i].getAttribute && list[i].getAttribute('name');
            if (nm && names.indexOf(nm) === -1) names.push(nm);
        }
        return names.length;
    }

    // 题干：把选项整个摘掉，剩下的才是题面。
    // 删节点删不干净的地方（选项是裸 <li>、没有 label 也没 class），
    // 再按选项文案做一次字符串减法——不然后半截选项混进题干，
    // 归一化后和接口标题差几千字，匹配必然失败。
    function lqBlockText(block) {
        var clone = block.cloneNode(true);
        var drop = clone.querySelectorAll(
            'label, input, textarea, button, select, option, ' +
            '[class*="option"], [class*="Option"], [class*="answer"], [class*="Answer"]'
        );
        for (var i = drop.length - 1; i >= 0; i--) {
            if (drop[i].parentNode) drop[i].parentNode.removeChild(drop[i]);
        }
        var text = cleanText(clone.textContent || '');

        var opts = lqOptions(block);
        for (var j = 0; j < opts.length; j++) {
            var t = cleanText(opts[j].text);
            if (!t || t.length < 2) continue;
            var at = text.indexOf(t);
            if (at !== -1) text = cleanText(text.slice(0, at) + ' ' + text.slice(at + t.length));
        }
        return text;
    }

    function lqOptionText(el) {
        if (!el) return '';
        var clone = el.cloneNode(true);
        var ins = clone.querySelectorAll('input');
        for (var i = 0; i < ins.length; i++) {
            if (ins[i].parentNode) ins[i].parentNode.removeChild(ins[i]);
        }
        return cleanText(clone.textContent || '');
    }

    function lqOptions(block) {
        var out = [];
        var seen = [];
        var i;

        function add(el, input, text) {
            if (!el || !input) return;
            if (seen.indexOf(el) !== -1) return;
            seen.push(el);
            out.push({ el: el, input: input, text: text });
        }

        var labels = block.querySelectorAll('label');
        for (i = 0; i < labels.length; i++) {
            var lb = labels[i];
            // 只判 label 可见，不判 input：SPOC 常把原生 radio 设成 opacity:0 盖一层假图标，
            // 按 input 判会把整题的选项全丢掉。
            if (!isVisible(lb)) continue;
            var input = lb.querySelector('input');
            if (!input) {
                var forId = lb.getAttribute('for');
                if (forId) {
                    try { input = block.querySelector('[id="' + CSS.escape(forId) + '"]') || document.getElementById(forId); }
                    catch (e) { input = document.getElementById(forId); }
                }
            }
            if (!input) continue;
            add(lb, input, lqOptionText(lb));
        }
        if (out.length > 0) return out;

        // 有的版式把 input 放在 label 外面（或者干脆没有 label）
        var inputs = block.querySelectorAll('input[type="radio"], input[type="checkbox"]');
        for (i = 0; i < inputs.length; i++) {
            var inp = inputs[i];
            if (inp.disabled) continue;
            var wrap = lqWrapOfInput(inp);
            if (!wrap || !isVisible(wrap)) continue;
            var txt = lqOptionText(wrap);
            // 文字可能在兄弟节点里（input + span 并排）
            if (!cleanText(txt) && wrap.nextElementSibling) txt = lqOptionText(wrap.nextElementSibling);
            if (!cleanText(txt) && wrap.parentElement) txt = lqOptionText(wrap.parentElement);
            add(wrap, inp, txt);
        }
        return out;
    }

    // 「这一个选项」的容器：从 input 往上走，取第一个只包含它自己一个选择型 input 的祖先。
    // 直接 closest('li') 会把「一题 = 一个 li、四个选项都在里面」的版式拼成一坨文案。
    function lqWrapOfInput(inp) {
        var sel = 'input[type="radio"], input[type="checkbox"]';
        var node = inp.parentElement, hops = 0;
        while (node && hops < 4) {
            if (node.querySelectorAll(sel).length <= 1) return node;
            node = node.parentElement;
            hops++;
        }
        return (inp.closest && inp.closest('label, li, dd, .option, [class*="option"], [class*="Option"]'))
            || inp.parentElement;
    }

    // 选项文案比对用的归一化：先剥掉开头的选项字母/序号（A. / （A） / 1、）再归一化。
    // 接口 label 常常不带字母，页面却渲染成「A、xxx」，不剥前缀就永远差一点。
    function lqOptKey(s) {
        var t = lqStripTags(s);
        t = t.replace(/^[\s\(（\[【]*[A-Ha-h][\s\)）\]】\.、,，:：．]*/, '');
        t = t.replace(/^[\s\(（\[【]*\d{1,2}[\s\)）\]】\.、,，:：．]+/, '');
        return lqKey(t);
    }

    // 选项自带的字母前缀（页面上「A、」「B.」的那种）
    function lqOptionLeadLetter(text) {
        var m = cleanText(text).match(/^[\s\(（\[【]*([A-Ha-h])(?=[\s\)）\]】\.、,，:：．]|$)/);
        return m ? m[1].toUpperCase() : '';
    }

    // input 上所有可能是「平台选项 ID」的数字段。要求整段比对：
    // 见模块开头那条后缀陷阱，这里绝不能退化成 includes。
    function lqIdTokens(input) {
        if (!input) return [];
        var vals = [input.id, input.name, input.value];
        var attrs = ['data-option-id', 'data-optionid', 'data-id', 'data-value'];
        for (var i = 0; i < attrs.length; i++) {
            var v = input.getAttribute ? input.getAttribute(attrs[i]) : null;
            if (v) vals.push(v);
        }
        var out = [];
        for (var j = 0; j < vals.length; j++) {
            var parts = String(vals[j] === null || vals[j] === undefined ? '' : vals[j]).split(/[^0-9]+/);
            for (var k = 0; k < parts.length; k++) {
                if (parts[k] && parts[k].length >= 6 && out.indexOf(parts[k]) === -1) out.push(parts[k]);
            }
        }
        return out;
    }

    // ===================== 填空题 =====================
    // 随堂测验里除了单选/多选/判断，还有填空题：没有选项、只有输入框，
    // 答案在接口的 correctOptionList / answers / correctAnswer 里。
    // 老版本只认 correctAnswer，遇到新版接口就是「答案取不到 → 整卷不提交」。

    var LQ_BLANK_SEL = 'textarea, input, [contenteditable="true"]';

    // 这个输入框能不能填（排除单选/多选/隐藏/按钮类）
    function lqIsFillable(el) {
        if (!el || !isVisible(el)) return false;
        if (el.disabled || el.readOnly) return false;
        var tag = el.tagName;
        if (tag === 'TEXTAREA') return true;
        if (tag === 'INPUT') {
            var ty = String((el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase();
            if (ty === 'radio' || ty === 'checkbox' || ty === 'hidden' || ty === 'file' ||
                ty === 'submit' || ty === 'button' || ty === 'reset' || ty === 'image') return false;
            return true;
        }
        if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) {
            // 富文本编辑器只在「像填空」的容器里认，否则会把讨论区回复框当成题目
            if (lqLooksLikeCommentBox(el)) return false;
            return lqIsBlankish(el);
        }
        return false;
    }

    function lqIsBlankish(el) {
        var host = null;
        try {
            host = el.closest && el.closest('[class*="blank"], [class*="Blank"], [class*="fill"], [class*="Fill"], [class*="question"], [class*="Question"], article');
        } catch (e) { host = null; }
        if (host) return true;
        var ph = (el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('data-placeholder'))) || '';
        return /填空|答案|请填|请输入/.test(ph);
    }

    // 讨论区 / 评论区的富文本不是题目，别把回复框当填空框填了
    function lqLooksLikeCommentBox(node) {
        if (!node || !node.closest) return false;
        try {
            return !!node.closest('[class*="comment"], [class*="Comment"], [class*="forum"], [class*="Forum"], ' +
                '[class*="discuss"], [class*="Discuss"], [class*="reply"], [class*="Reply"]');
        } catch (e) { return false; }
    }

    function lqBlankFields(block) {
        var out = [];
        if (!block) return out;
        var raw;
        try { raw = block.querySelectorAll(LQ_BLANK_SEL); } catch (e) { return out; }
        for (var i = 0; i < raw.length; i++) {
            if (!lqIsFillable(raw[i])) continue;
            if (out.indexOf(raw[i]) === -1) out.push(raw[i]);
        }
        return out;
    }

    // 题块里有没有「能填的富文本空」——讨论区的回复框不算
    function lqHasBlankEditor(el) {
        if (!el) return false;
        var eds;
        try { eds = el.querySelectorAll('[contenteditable="true"]'); } catch (e) { return false; }
        for (var i = 0; i < eds.length; i++) {
            if (lqIsFillable(eds[i])) return true;
        }
        return false;
    }

    function lqFieldValue(el) {
        if (!el) return '';
        if (typeof el.value === 'string') return el.value;
        return el.textContent || '';
    }

    // 写入一个填空框。原生 input 走 setNativeValue（React/Vue 能收到变更），
    // contenteditable 只能改 textContent 再补发 input/change 事件。
    function lqSetBlank(el, text) {
        if (!el) return;
        var val = String(text === null || text === undefined ? '' : text);
        if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) {
            try { el.focus(); } catch (e) {}
            el.textContent = val;
            try {
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            } catch (e) { /* jsdom 之类环境不发事件也无所谓 */ }
            return;
        }
        // [我们的微调] 实测：只 setNativeValue + change 时 Vue 模型不更新，
        // entry() 会误报 filled:N 成功，但提交上去是空答案（Unit7/SpotDictation 都栽过）。
        // 补：先 focus → 原型 setter → input×2 → change → blur，由 lqApplyAnswer 回读校验。
        try { el.focus(); } catch (e) {}
        setNativeValue(el, val);
        try {
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        } catch (e) {}
        try { el.blur(); } catch (e) {}
    }

    function lqSameText(a, b) {
        if (lqKey(a) === lqKey(b)) return true;
        return cleanText(a) === cleanText(b);
    }

    function isFillBlankQuestion(q) {
        if (!q) return false;
        var t = String(q.type === null || q.type === undefined ? '' : q.type);
        return t === '3' || /COMPLETION|FILLBLANK|FILL_BLANK|BLANK/i.test(t) || !!(q.blanks && q.blanks.length);
    }

    // 一个填空框属于哪一题：优先题目容器，其次往上爬到一个「只含这一处输入、
    // 且有题干文字」的祖先。爬过头会把整卷当成一题，所以带长度与数量上限。
    function lqBlankHost(field, root) {
        if (!field) return null;
        var host = null;
        try {
            host = field.closest('article, fieldset, .m-fillblankQuestion, .m-choiceQuestion, ' +
                '[class*="fillblank"], [class*="fillBlank"], [class*="fill-blank"], ' +
                '[class*="blankItem"], [class*="blank-item"], [class*="question"], [class*="Question"], li');
        } catch (e) { host = null; }
        if (host && host !== root && host !== document.body) {
            var ht = cleanText(host.textContent || '');
            // 容器太大（超过 600 字）说明爬到了整卷/整节，退回逐框爬
            if (ht.length >= 4 && ht.length <= 600) return host;
        }
        var node = field.parentElement, hops = 0;
        while (node && hops < 6 && node !== root) {
            if (node.querySelectorAll(LQ_BLANK_SEL).length > 1) break;
            if (cleanText(node.textContent || '').length >= 4) return node;
            node = node.parentElement;
            hops++;
        }
        return null;
    }

    // 当前页面/容器像不像「答题环境」。用来给填空识别兜底：
    // 讨论区也有输入框，但没有这些字样，别在那上面瞎填。
    function lqQuizEnvOk(root) {
        if (root && root !== document) return true;
        try {
            if (contentKindFromTab(currentContentTab()) === 'quiz') return true;
        } catch (e) { /* ignore */ }
        if (PAGE_CONFIG.quizUrl.test(location.href)) return true;
        var head = cleanText((document.body ? document.body.textContent : '') || '').slice(0, 4000);
        return /随堂测验|单选题|多选题|判断题|填空题|请选择|提交答案|作答/.test(head);
    }

    // 只有输入框、没有选项的「填空题块」
    function lqBlankBlocks(root) {
        var rootEl = root || document;
        if (!lqQuizEnvOk(rootEl)) return [];
        var out = [];
        var fields = [];
        var raw;
        try { raw = rootEl.querySelectorAll(LQ_BLANK_SEL); } catch (e) { return out; }
        for (var i = 0; i < raw.length; i++) {
            if (!lqIsFillable(raw[i])) continue;
            if (lqLooksLikeCommentBox(raw[i])) continue;
            fields.push(raw[i]);
        }
        for (var j = 0; j < fields.length && out.length < LESSON_QUIZ.MAX_BLOCKS; j++) {
            var host = lqBlankHost(fields[j], rootEl);
            if (!host) continue;
            if (lqLooksLikeCommentBox(host)) continue;
            // 容器里有单选/多选 → 那是选择题，交给上面的逻辑，不重复算一题
            if (host.querySelector('input[type="radio"], input[type="checkbox"]')) continue;
            if (out.indexOf(host) === -1) out.push(host);
        }
        return out;
    }

    // 填空题答案的字段名，按可靠度排：新版 MOOC 给 correctOptionList，
    // 老版给 correctAnswer（「答案#解析」），SPOC 的 dwr 给 answers / answerList。
    var LQ_BLANK_KEYS = ['correctOptionList', 'correctAnswers', 'answerList', 'answers',
        'blankAnswers', 'blankList', 'standardAnswer', 'correctAnswer', 'answer'];

    function lqPushBlank(out, v, depth) {
        if (v === null || v === undefined || depth > 3) return;
        if (Object.prototype.toString.call(v) === '[object Array]') {
            for (var i = 0; i < v.length; i++) lqPushBlank(out, v[i], depth + 1);
            return;
        }
        if (typeof v === 'object') {
            lqPushBlank(out, lqPick(v, ['label', 'text', 'content', 'answer', 'value', 'title', 'blank'], ''), depth + 1);
            return;
        }
        var s = cleanText(lqStripTags(String(v)));
        if (!s) return;
        // 多空用 # 分段；但「答案#解析」里的解析段不该当成第二个空
        var segs = s.split('#');
        for (var j = 0; j < segs.length; j++) {
            var seg = cleanText(segs[j]);
            if (!seg) continue;
            if (/^[【\[\(（]?\s*(解析|分析|说明|点评|答案)/.test(seg)) continue;
            out.push(seg);
        }
    }

    function lqBlankAnswersFrom(q) {
        for (var i = 0; i < LQ_BLANK_KEYS.length; i++) {
            var out = [];
            lqPushBlank(out, q[LQ_BLANK_KEYS[i]], 0);
            if (out.length) return out;
        }
        return [];
    }

    function lqParseApiQuestion(q) {
        if (!q) return null;
        var opts = q.options || q.optionList || [];
        var rawIds = q.correctOptionIds || q.correctOptionId || [];
        if (typeof rawIds === 'string') rawIds = rawIds.split(/[,\s]+/);
        var ids = [], labels = [], letters = [], allLabels = [], i, j;

        for (i = 0; i < opts.length; i++) {
            var t = lqStripTags(lqPick(opts[i], LQ_OPT_TEXT_KEYS, ''));
            if (cleanText(t)) allLabels.push(t);
        }

        if (rawIds && rawIds.length) {
            for (i = 0; i < rawIds.length; i++) {
                if (rawIds[i] !== null && rawIds[i] !== undefined && rawIds[i] !== '') ids.push(String(rawIds[i]));
            }
        }
        for (i = 0; i < ids.length; i++) {
            for (j = 0; j < opts.length; j++) {
                if (String(opts[j].id) === ids[i]) {
                    labels.push(lqStripTags(lqPick(opts[j], LQ_OPT_TEXT_KEYS, '')));
                    letters.push(String.fromCharCode(65 + j));
                    break;
                }
            }
        }
        // 有的接口不给 correctOptionIds，只在选项上打 answer 标记
        if (labels.length === 0) {
            for (i = 0; i < opts.length; i++) {
                var o = opts[i];
                if (!o) continue;
                var flag = lqPick(o, ['answer', 'isAnswer', 'correct', 'right', 'correctFlag', 'isCorrect'], false);
                if (!lqTruthy(flag)) continue;
                labels.push(lqStripTags(lqPick(o, LQ_OPT_TEXT_KEYS, '')));
                letters.push(String.fromCharCode(65 + i));
                if (o.id) ids.push(String(o.id));
            }
        }
        // 填空题：新版接口给 correctOptionList（数组），老版给 correctAnswer（「答案#解析」）。
        // 只认老字段的话，新版页面的填空题永远是「没答案」，整卷就不交了。
        var blanks = lqBlankAnswersFrom(q);
        return {
            type: q.type,
            title: lqStripTags(q.title || q.plainTextTitle || ''),
            ids: ids,
            labels: labels,
            letters: letters,
            allLabels: allLabels,
            blanks: blanks,
            fillBlankType: q.fillBlankType,
        };
    }

    // 答案获取：MOOC 走课件接口；SPOC 两份来源都试，按「和页面题块对得上几题」择优。
    // 之前是「接口只要 ok 就收下」，但 SPOC 下这个接口经常能返回、返回的却是
    // 整个单元的题或另一份试卷，于是界面表现成「答案和题目全对不上」，
    // 真正对的 dwr paper 反而永远轮不到。
    async function lqFetchQuestions(ctx, blocks) {
        var apiRes = await lqFetchFromApi(ctx);
        if (!isSpocCourse()) return apiRes;

        var apiScore = (apiRes.ok && blocks && blocks.length) ? lqMatchScore(apiRes.questions, blocks) : -1;
        if (apiRes.ok && blocks && blocks.length && apiScore >= blocks.length) {
            logDebug('quiz', 'SPOC：课件接口 ' + apiScore + '/' + blocks.length + ' 题全对上，直接采用');
            return apiRes;
        }

        logDebug('quiz', 'SPOC：改试 dwr paper（课件接口＝'
            + (apiRes.ok ? '对上 ' + apiScore + '/' + blocks.length + ' 题' : '失败：' + apiRes.error) + '）');
        var got = await spocEnsurePaper(12000);
        if (got && SPOC_DWR.paper) {
            var qs = spocParsePaper(SPOC_DWR.paper);
            if (qs.length) {
                var dwrScore = (blocks && blocks.length) ? lqMatchScore(qs, blocks) : qs.length;
                logDebug('quiz', 'SPOC：dwr paper 解析到 ' + qs.length + ' 题，与页面对上 '
                    + dwrScore + '/' + (blocks ? blocks.length : 0) + ' 题');
                if (!apiRes.ok || dwrScore >= apiScore) return { ok: true, questions: qs, source: 'dwr' };
            } else {
                logDebug('quiz', 'SPOC：dwr paper 里没解析出 objectiveQList 题目');
            }
        }

        if (apiRes.ok) return apiRes;
        return {
            ok: false,
            error: 'SPOC 没拿到可用的试题数据：课件接口失败（' + apiRes.error
                + '），dwr paper 也没捕获到。请手动切到别的「测试」再切回来，或刷新页面后重试',
        };
    }

    async function lqFetchFromApi(ctx) {
        if (!ctx || !ctx.courseKey || !ctx.lessonId) {
            return { ok: false, error: '地址栏里解析不到 courseKey / lessonId' };
        }
        var qs = [
            'courseKey=' + encodeURIComponent(ctx.courseKey),
            'lessonId=' + encodeURIComponent(ctx.lessonId),
            'entryMode=' + encodeURIComponent(ctx.entryMode || 'learn'),
        ];
        if (ctx.termId) qs.push('termId=' + encodeURIComponent(ctx.termId));
        if (ctx.unitId) qs.push('unitId=' + encodeURIComponent(ctx.unitId));
        var url = LESSON_QUIZ.API + '?' + qs.join('&');
        logDebug('quiz', '请求答案接口：' + url);

        var json = null;
        try {
            var res = await fetch(url, { credentials: 'include', headers: { 'Accept': 'application/json' } });
            if (!res.ok) return { ok: false, error: '接口 HTTP ' + res.status };
            json = await res.json();
        } catch (e) {
            return { ok: false, error: '接口请求失败：' + (e && e.message ? e.message : e) };
        }

        var quiz = json && json.result && json.result.quizData;
        var list = quiz && (quiz.questions || quiz.questionList || quiz.questionVoList);
        if (!list || !list.length) {
            logDebug('quiz', '接口没给 quizData.questions；result 的键＝'
                + (json && json.result ? Object.keys(json.result).join(',') : '（无 result）'));
            return { ok: false, error: '接口里没有 quizData.questions（当前内容可能不是随堂测验）' };
        }
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var q = lqParseApiQuestion(list[i]);
            if (q) out.push(q);
        }
        if (out.length === 0) return { ok: false, error: '接口返回了题目但没解析出答案' };
        return { ok: true, questions: out };
    }

    // 页面上这一题的题面 → 接口里的哪一题。优先精确相等，其次互相包含
    // （页面多题号/分值、或者文本被截断都会导致两边长度不同）。
    // 都失败时再用「选项集合重合度」反查——题干是图片、公式或者富文本时，
    // 文字提取出来跟接口标题完全不像，但选项是一模一样的。
    function lqMatchQuestion(questions, text, used, block) {
        var key = lqKey(text);
        var best = null, bestScore = 0;
        if (key) {
            for (var i = 0; i < questions.length; i++) {
                var q = questions[i];
                if (used.indexOf(q) !== -1) continue;
                var k = lqKey(q.title);
                if (!k) continue;
                var score = 0;
                if (k === key) score = 100000 + k.length;
                else if (key.indexOf(k) !== -1) score = 50000 + k.length;
                else if (k.indexOf(key) !== -1) score = 40000 + key.length;
                else if (k.length >= 10 || key.length >= 10) {
                    // 两边都有增删时用五字滑窗覆盖率兜底，命中率够高才认
                    var ratio = lqCoverage(k, key);
                    if (ratio >= 0.85) score = 10000 + Math.round(ratio * 100);
                }
                if (score > bestScore) { bestScore = score; best = q; }
            }
        }
        if (best) return best;
        return lqMatchByOptions(questions, block, used);
    }

    // 靠选项集合反查题目：只认「选项数 ≥3 且重合率 ≥0.8 且唯一最优」的情况。
    // 判断题（只有两项、且各题选项都叫「正确/错误」）刻意不参与，避免张冠李戴。
    function lqMatchByOptions(questions, block, used) {
        if (!block) return null;
        var pageOpts = [];
        var rawOpts = lqOptions(block);
        for (var a = 0; a < rawOpts.length; a++) {
            var t = lqOptKey(rawOpts[a].text);
            if (t) pageOpts.push(t);
        }
        if (pageOpts.length < 3) return null;

        var best = null, bestHit = 0, tie = false;
        for (var i = 0; i < questions.length; i++) {
            var q = questions[i];
            if (used.indexOf(q) !== -1) continue;
            var apiOpts = q.allLabels || [];
            if (apiOpts.length !== pageOpts.length) continue;
            var hit = 0;
            for (var j = 0; j < pageOpts.length; j++) {
                for (var k = 0; k < apiOpts.length; k++) {
                    var ak = lqOptKey(apiOpts[k]);
                    if (!ak) continue;
                    if (ak === pageOpts[j] || ak.indexOf(pageOpts[j]) !== -1 || pageOpts[j].indexOf(ak) !== -1) { hit++; break; }
                }
            }
            var rate = hit / pageOpts.length;
            if (rate < 0.8) continue;
            if (hit > bestHit) { bestHit = hit; best = q; tie = false; }
            else if (hit === bestHit) tie = true;
        }
        if (!best || tie) return null;
        logDebug('quiz', '题干对不上，按选项集合反查命中 →「' + cleanText(best.title).slice(0, 24) + '」');
        return best;
    }

    // 「答案题」和「页面题块」整体能对上多少题，用来在两份答案源之间择优
    function lqMatchScore(questions, blocks) {
        if (!questions || !questions.length || !blocks || !blocks.length) return 0;
        var used = [], hit = 0;
        for (var i = 0; i < blocks.length; i++) {
            var q = lqMatchQuestion(questions, lqBlockText(blocks[i]), used, blocks[i]);
            if (q) { used.push(q); hit++; }
        }
        return hit;
    }

    // 该题应该勾哪几个选项（返回选项下标）。三级策略，前一级没结果才走下一级：
    //   ① 平台选项 ID 整段比对（最可靠，但页面往往不暴露 ID）；
    //   ② 正确选项文案比对（剥掉「A、」前缀后做包含关系打分）；
    //   ③ 字母/顺序兜底（接口只给 correctAnswer="A" 时，按可见顺序 + 选项自带字母定位）。
    function lqCorrectIndexes(block, q) {
        var opts = lqOptions(block);
        var picked = [];
        var i, j, k;

        if (opts.length === 0) return picked;

        if (q.ids && q.ids.length) {
            for (i = 0; i < opts.length; i++) {
                var tokens = lqIdTokens(opts[i].input);
                for (j = 0; j < q.ids.length; j++) {
                    if (tokens.indexOf(q.ids[j]) !== -1) { picked.push(i); break; }
                }
            }
        }

        if (picked.length === 0 && q.labels && q.labels.length) {
            for (k = 0; k < q.labels.length; k++) {
                var target = lqOptKey(q.labels[k]);
                if (!target) continue;
                var best = -1, bestScore = 0;
                for (i = 0; i < opts.length; i++) {
                    if (picked.indexOf(i) !== -1) continue;
                    var t = lqOptKey(opts[i].text);
                    if (!t) continue;
                    var score = 0;
                    if (t === target) score = 1000 + t.length;
                    else if (t.indexOf(target) !== -1) score = 500 + target.length;
                    else if (target.indexOf(t) !== -1 && t.length >= 2) score = 300 + t.length;
                    // 长文案被截断（页面上「…」）时用覆盖率兜底
                    else if (t.length >= 8 && target.length >= 8) {
                        var ratio = lqCoverage(t, target);
                        if (ratio >= 0.8) score = 100 + Math.round(ratio * 100);
                    }
                    if (score > bestScore) { bestScore = score; best = i; }
                }
                if (best !== -1) picked.push(best);
            }
        }

        if (picked.length === 0 && q.letters && q.letters.length) {
            for (k = 0; k < q.letters.length; k++) {
                var want = String(q.letters[k]).toUpperCase();
                var byLetter = -1;
                for (i = 0; i < opts.length; i++) {
                    if (picked.indexOf(i) !== -1) continue;
                    if (lqOptionLeadLetter(opts[i].text) === want) { byLetter = i; break; }
                }
                var orderIdx = want.charCodeAt(0) - 65;
                var byOrder = (orderIdx >= 0 && orderIdx < opts.length) ? orderIdx : -1;
                // 选项自带字母与顺序对不上时以顺序为准（平台偶尔会把选项重排）
                var hit = byOrder !== -1 ? byOrder : byLetter;
                if (hit !== -1 && picked.indexOf(hit) === -1) picked.push(hit);
            }
        }

        picked.sort(function (a, b) { return a - b; });
        return picked;
    }

    // 短串的 5 字滑窗在长串里的覆盖率，用于截断文案的比对
    function lqCoverage(shorter, longer) {
        if (!shorter || !longer) return 0;
        if (shorter.length > longer.length) { var tmp = shorter; shorter = longer; longer = tmp; }
        var hit = 0, total = 0;
        for (var s = 0; s + 5 <= shorter.length; s += 5) {
            total++;
            if (longer.indexOf(shorter.substr(s, 5)) !== -1) hit++;
        }
        return total ? hit / total : 0;
    }

    async function lqApplyAnswer(block, q) {
        var i;

        // —— 填空题 ——
        // 判据以「页面结构」为准：这一块里有可填的输入框、且一个选项都没有，
        // 那它就是填空题（接口 type 有时不标准，光看 type 会漏）。
        var fields = lqBlankFields(block);
        var optCount = lqOptions(block).length;

        if (fields.length > 0 && optCount === 0) {
            var blanks = q.blanks || [];
            if (blanks.length === 0) {
                return {
                    ok: false,
                    reason: '填空题：接口没给出答案（type=' + q.type + '，'
                        + (isFillBlankQuestion(q) ? '识别为填空但没有答案字段' : '未识别为填空') + '）',
                };
            }
            // 空数与答案数一致时逐空填；不一致就只填第一空，剩下的留给人补
            var use = (fields.length === blanks.length) ? blanks : [blanks[0]];
            var got = 0;
            for (i = 0; i < fields.length && i < use.length; i++) {
                lqSetBlank(fields[i], use[i]);
                await sleep(150);
                if (lqSameText(lqFieldValue(fields[i]), use[i])) got++;
            }
            var allOk = (got === fields.length && fields.length === use.length);
            return {
                ok: allOk,
                reason: '填空 ' + got + '/' + fields.length + ' 空'
                    + (allOk ? '' : '（答案 ' + blanks.length + ' 个 vs 空 ' + fields.length + ' 个）'),
            };
        }

        var idxs = lqCorrectIndexes(block, q);
        if (idxs.length === 0) {
            // 区分「答案对不上选项」和「根本没找到选项元素」——两者修法完全不同
            var probe = lqOptions(block);
            return {
                ok: false,
                reason: probe.length === 0
                    ? '没找到选项元素（不是 input/label 结构）'
                    : '未匹配到选项（答案＝' + lqDescribeAnswer(q) + '；页面选项 ' + probe.length + ' 个）',
            };
        }

        for (i = 0; i < idxs.length; i++) {
            var opts = lqOptions(block);   // 每次重新查：点一下平台就会重渲染
            var opt = opts[idxs[i]];
            if (!opt) continue;
            if (!opt.input.checked) {
                try { opt.input.click(); } catch (e) { realClick(opt.input); }
                if (!opt.input.checked) selectRadio(opt.input);
                await sleep(CONFIG.DELAY_AFTER_CLICK);
            }
        }

        var after = lqOptions(block);
        var hit = 0;
        for (i = 0; i < idxs.length; i++) {
            if (after[idxs[i]] && after[idxs[i]].input.checked) hit++;
        }
        return { ok: hit === idxs.length, reason: '选项 ' + hit + '/' + idxs.length };
    }

    function lqFindSubmit(scope) {
        // SPOC 的提交按钮是 .j-submit（不一定是 button，可能是 div/a）。
        // 只在 SPOC 下走这条捷径，MOOC 仍用原来的按钮遍历，行为不变。
        if (isSpocCourse()) {
            var spocBtn = document.querySelector('.j-submit');
            if (spocBtn && isVisible(spocBtn) && !spocBtn.disabled
                && LESSON_QUIZ.SUBMIT_TEXT.test(cleanText(spocBtn.textContent || ''))) {
                return spocBtn;
            }
        }
        var roots = scope ? [scope, document] : [document];
        for (var r = 0; r < roots.length; r++) {
            var els = roots[r].querySelectorAll('button, [role="button"], input[type="submit"], a');
            for (var i = 0; i < els.length; i++) {
                var el = els[i];
                if (!isVisible(el) || el.disabled) continue;
                if (el.closest && el.closest('#mooc-auto-review-panel, #mar-probe-overlay, #mar-help-overlay, #mar-log-overlay, #mar-float-next')) continue;
                var t = cleanText(el.textContent || el.value || '');
                if (LESSON_QUIZ.SUBMIT_TEXT.test(t)) return el;
            }
        }
        return null;
    }

    function lqFindReAnswer() {
        var els = document.querySelectorAll('button, a, [role="button"], .j-replay');
        for (var i = 0; i < els.length; i++) {
            var el = els[i];
            if (!isVisible(el) || el.disabled) continue;
            if (LESSON_QUIZ.RE_ANSWER_TEXT.test(cleanText(el.textContent || ''))) return el;
        }
        return null;
    }

    // 提交后可能弹「确定要提交吗」。只点确定/确认类按钮，取消/关闭一律不碰。
    function lqConfirmButton() {
        var dlgs = collectCandidates(document, [
            '[class*="dialog"]', '[class*="Dialog"]', '[class*="modal"]', '[class*="Modal"]',
            '[class*="popup"]', '[class*="layer"]',
        ], 30);
        for (var d = 0; d < dlgs.length; d++) {
            var dlg = dlgs[d];
            if (!isVisible(dlg)) continue;
            if (dlg.clientWidth < 160 || dlg.clientHeight < 80) continue;
            if (dlg.closest && dlg.closest('#mooc-auto-review-panel, #mar-probe-overlay, #mar-help-overlay, #mar-log-overlay')) continue;
            var btns = dlg.querySelectorAll('button, [role="button"], a, input[type="submit"]');
            for (var b = 0; b < btns.length; b++) {
                if (!isVisible(btns[b]) || btns[b].disabled) continue;
                var t = cleanText(btns[b].textContent || btns[b].value || '');
                if (/^(确定|确认|确认提交|确定提交|继续|是的|好的|提交)$/.test(t)) return btns[b];
            }
        }
        return null;
    }

    // 提交后弹窗里的成绩文案（解析不出来就返回空，不影响流程）
    function lqReadResult() {
        var els = collectCandidates(document, [
            '[class*="dialog"]', '[class*="Dialog"]', '[class*="modal"]', '[class*="Modal"]',
            '[class*="result"]', '[class*="Result"]',
        ], 20);
        for (var i = 0; i < els.length; i++) {
            var el = els[i];
            if (!isVisible(el) || el.clientWidth < 160) continue;
            if (el.closest && el.closest('#mooc-auto-review-panel, #mar-probe-overlay, #mar-help-overlay, #mar-log-overlay')) continue;
            var t = cleanText(el.textContent || '');
            if (!t || t.length > 300) continue;
            if (/正确率|答对|答错|得分|本次得分|共\s*\d+\s*题/.test(t)) return t.slice(0, 120);
        }
        return '';
    }

    // 作答结果的统一描述，自动学习的状态栏和日志都用它
    function lqResultText(r) {
        switch (r && r.reason) {
            case 'ok': return '已提交';
            case 'exam': return '这是考试页，不作答';
            case 'not-lesson-page': return '不是小节里的随堂测验';
            case 'no-blocks': return '没找到题目';
            case 'no-answer': return '读不到正确答案';
            case 'no-answer-all': return '答案与题目全对不上';
            case 'partial': return '有题目没匹配上';
            case 'no-submit-btn': return '没找到提交按钮';
            default: return (r && r.reason) || '未作答';
        }
    }

    // 答案的可读摘要（日志用）：type / ids / letters / labels 都在一行里
    function lqDescribeAnswer(q) {
        if (!q) return '（空）';
        var parts = ['type=' + (q.type === '' || q.type === undefined ? '?' : q.type)];
        if (q.ids && q.ids.length) parts.push('ids[' + q.ids.join(',') + ']');
        if (q.letters && q.letters.length) parts.push('letters[' + q.letters.join(',') + ']');
        if (q.labels && q.labels.length) {
            parts.push('labels[' + q.labels.map(function (s) { return cleanText(s).slice(0, 18); }).join(' | ') + ']');
        }
        if (q.blanks && q.blanks.length) parts.push('blanks[' + q.blanks.join(' | ').slice(0, 60) + ']');
        return parts.join(' ');
    }

    // 匹配失败时的对照表：页面这一题长什么样、答案里那几题长什么样。
    // 只在「没填满」时打一条，不刷屏；拿日志就能判断是题干对不上还是选项对不上。
    function lqDumpMatch(questions, blocks) {
        try {
            var lines = [];
            var maxB = Math.min(blocks.length, 12);
            for (var i = 0; i < maxB; i++) {
                var opts = lqOptions(blocks[i]);
                var names = [];
                for (var o = 0; o < opts.length; o++) names.push(cleanText(opts[o].text).slice(0, 14) || '(空)');
                var blanks = lqBlankFields(blocks[i]).length;
                lines.push('页面' + (i + 1) + '「' + lqBlockText(blocks[i]).slice(0, 34) + '」选项×' + opts.length
                    + (blanks ? ' 填空框×' + blanks : '')
                    + '[' + names.join(' / ') + ']');
            }
            var maxQ = Math.min(questions.length, 12);
            for (var j = 0; j < maxQ; j++) {
                lines.push('答案' + (j + 1) + '「' + cleanText(questions[j].title).slice(0, 34) + '」'
                    + lqDescribeAnswer(questions[j]));
            }
            logDebug('quiz', '对照诊断（页面 ' + blocks.length + ' 题 / 答案 ' + questions.length + ' 题）：'
                + lines.join(' ⏎ '));
        } catch (e) { /* 诊断失败不影响主流程 */ }
    }

    async function completeLessonQuiz() {
        if (PAGE_CONFIG.examUrl.test(location.href)) {
            updateStatus('⚠️ 这是考试页，本功能不处理（考试通常只有一次机会，请手动作答）');
            return { ok: false, submitted: false, reason: 'exam' };
        }
        // MOOC 的单元测验/作业是独立路由，也没有随堂测验的容器。
        // 光凭「页面上有题」就作答等于替人交测验，这里直接拦住。
        if (!isSpocCourse() && PAGE_CONFIG.quizUrl.test(location.href) && !lqScope()) {
            updateStatus('⚠️ 这更像单元测验/作业页（不是小节里的随堂测验），本功能不动手，避免消耗答题机会');
            return { ok: false, submitted: false, reason: 'not-lesson-page' };
        }
        // SPOC 下只在「小节内容页的测试标签」动手。单元测验/作业是独立页，
        // 没有内容条和内容标签栏——在那种页面上作答等于替人考试，直接拒绝。
        if (isSpocCourse() && !spocInLessonPage()) {
            updateStatus('⚠️ SPOC：这不像小节内容页（可能是单元测验/作业/考试），本功能只处理随堂测验');
            return { ok: false, submitted: false, reason: 'not-lesson-page' };
        }

        var scope = lqScope();
        var blocks = lqBlocks(scope);
        if (blocks.length === 0) {
            updateStatus('⚠️ 没检测到随堂测验题目：请先进入小节里的「测试」标签再点我');
            return { ok: false, submitted: false, reason: 'no-blocks' };
        }
        logDebug('quiz', '检测到随堂测验：容器' + (scope ? '命中' : '未命中（整页兜底）') + '，题块 ' + blocks.length + ' 个');

        // 之前提交过、现在停在结果页：先点「重新答题」回到作答态
        var re = lqFindReAnswer();
        if (re) {
            updateStatus('↻ 检测到已答过，先点「重新答题」...');
            realClick(re);
            await sleep(1500);
            scope = lqScope();
            blocks = lqBlocks(scope);
            if (blocks.length === 0) {
                updateStatus('❌ 重新答题后没找到题目区块，已停止（未提交）');
                return { ok: false, submitted: false, reason: 'no-blocks' };
            }
        }

        updateStatus('🔎 正在从课件接口读取本次随堂测验的答案...');
        var res = await lqFetchQuestions(lqContext(), blocks);
        if (!res.ok) {
            updateStatus('❌ 读不到正确答案：' + res.error + '（一个选项都没点，也没提交）');
            return { ok: false, submitted: false, reason: 'no-answer' };
        }
        logDebug('quiz', '答案源「' + (res.source || 'api') + '」返回 ' + res.questions.length
            + ' 道题，页面题块 ' + blocks.length + ' 个');

        var used = [], filled = 0, missing = [];
        for (var i = 0; i < blocks.length; i++) {
            if (taskState.cancelled) throw makeCancelError();
            var block = blocks[i];
            var text = lqBlockText(block);
            var q = lqMatchQuestion(res.questions, text, used, block);
            if (!q) {
                missing.push(text.slice(0, 24) || ('第 ' + (i + 1) + ' 题'));
                logDebug('quiz', '第 ' + (i + 1) + ' 题没匹配上答案：' + text.slice(0, 40));
                continue;
            }
            used.push(q);
            var r = await lqApplyAnswer(block, q);
            if (r.ok) filled++;
            else {
                missing.push(text.slice(0, 24) || ('第 ' + (i + 1) + ' 题'));
                logDebug('quiz', '第 ' + (i + 1) + ' 题作答不完整：' + r.reason
                    + '（答案=' + lqDescribeAnswer(q) + '）');
            }
            updateStatus('📝 作答中 ' + (i + 1) + '/' + blocks.length + ' 题（已填 ' + filled + '）...');
            await sleep(250);
        }

        // 没全填上就吐一份「页面题块 vs 答案」的对照，方便回传排查
        if (filled < blocks.length) lqDumpMatch(res.questions, blocks);

        if (filled === 0) {
            updateStatus('❌ 一题都没能作答（答案和页面题目对不上），已停止，未提交；日志里有对照明细');
            return { ok: false, submitted: false, reason: 'no-answer-all' };
        }
        // 少答一题就提交等于交白卷。宁可留几道让人补，也不替他赌。
        if (missing.length > 0 || res.questions.length > blocks.length) {
            var why = missing.length > 0
                ? ('有 ' + missing.length + ' 题没匹配上答案（' + missing.join(' / ') + '）')
                : ('接口有 ' + res.questions.length + ' 题、页面只渲染了 ' + blocks.length + ' 题，可能分页显示');
            // 题数对不上时，把「没被任何题块匹配到的答案」列出来——是填空题没认出来、
            // 还是真分页，看这一行就能分清
            if (res.questions.length > blocks.length) {
                var left = [];
                for (var k = 0; k < res.questions.length; k++) {
                    if (used.indexOf(res.questions[k]) === -1) left.push(cleanText(res.questions[k].title).slice(0, 22));
                }
                if (left.length) logDebug('quiz', '没被页面接住的答案：' + left.join(' / '));
            }
            updateStatus('⚠️ 已填 ' + filled + ' 题，但' + why + '；请手动补完再点提交（为免交白卷，未自动提交）');
            return { ok: true, submitted: false, reason: 'partial', filled: filled, missing: missing.length };
        }

        var submit = lqFindSubmit(scope);
        if (!submit) {
            updateStatus('⚠️ ' + filled + ' 题已全部作答，但没找到「提交」按钮，请手动提交');
            return { ok: true, submitted: false, reason: 'no-submit-btn', filled: filled };
        }
        updateStatus('🚀 ' + filled + ' 题已全部作答，正在提交...');
        realClick(submit);
        await sleep(1200);
        for (var c = 0; c < 3; c++) {
            var okBtn = lqConfirmButton();
            if (!okBtn) break;
            logDebug('quiz', '提交确认弹窗，点击「' + cleanText(okBtn.textContent) + '」');
            realClick(okBtn);
            await sleep(1500);
        }
        await sleep(800);
        var result = lqReadResult();
        if (result) logDebug('quiz', '提交结果：' + result);
        updateStatus('✅ 随堂测验已提交（' + filled + ' 题）' + (result ? '：' + result : ''));
        return { ok: true, submitted: true, reason: 'ok', filled: filled, result: result || '' };
    }

    // 当前页面是不是「小节里的随堂测验」——只有它允许自动作答。
    // 判据（从严到宽）：
    //   ① 考试页一律不是；
    //   ② 命中随堂测验容器（LessonQuizUnit 等）→ 是，最可靠；
    //   ③ URL 明确是单元测验/作业，又没看到随堂测验容器 → 不是；
    //   ④ 必须落在学习内容页（/content/{id} 或老 hash 路由）且有可见题块。
    // 单元测验、作业、考试都是独立页面，靠 ③④ 挡掉。
    function isLessonQuizPage() {
        if (PAGE_CONFIG.examUrl.test(location.href)) return false;
        // ① 最高优先级：真的有随堂测验容器 + 题块，就是随堂测验。
        // 这里必须和「随堂测验：一键完成并提交」用同一套判据（lqScope + lqBlocks），
        // 否则会出现「手动点按钮能作答、自动学习却判成非随堂测验而跳过」。
        var scope = lqScope();
        if (scope && lqBlocks(scope).length > 0) return true;
        // ② SPOC：小节内容页里的题块
        if (isSpocCourse()) return spocInLessonPage() && hasVisibleQuestionBlocks();
        // ③ MOOC：独立路由的单元测验/作业一律不碰
        if (PAGE_CONFIG.quizUrl.test(location.href)) return false;
        if (!inLessonContentPage()) return false;
        return hasVisibleQuestionBlocks();
    }

    // 自动学习走到测验内容时，页面可能刚切过来、题块还没渲染。
    // 此时立刻判会得出「非随堂测验」而直接跳过，所以要给一段等待窗口。
    async function waitLessonQuizReady(timeout) {
        var t0 = Date.now();
        while (Date.now() - t0 < timeout) {
            if (taskState.cancelled) return false;
            if (isLessonQuizPage()) {
                logDebug('quiz', '随堂测验就绪（' + (Date.now() - t0) + 'ms）');
                return true;
            }
            await sleep(500);
        }
        logDebug('quiz', '等了 ' + timeout + 'ms 仍未识别到随堂测验容器/题块');
        return isLessonQuizPage();
    }

    // 内容白页时催一次重载：把当前标签再点一下，等对应元素出现。
    // 平台偶尔会「标签切了、内容区没回填」（请求失败或 SPA 状态没刷新），
    // 重发一次通常就好了；比默默按「加载失败」跳到下一个内容强。
    async function nudgeCurrentContent(kind) {
        var tab = currentContentTab();
        if (!tab) return false;
        logDebug('load', '内容没渲染出来，重新点击当前标签催一次（类型=' + kind + '）');
        updateStatus('🔄 内容没渲染出来，正在重新加载...');
        realClick(tab);
        await sleep(600);
        realClick(tab);
        var t0 = Date.now();
        while (Date.now() - t0 < 8000) {
            if (taskState.cancelled) return false;
            if (kind === 'video' && findVideo()) return true;
            if (kind === 'doc' && findDocViewer()) return true;
            if (kind === 'discussion' && looksLikeDiscussionPage()) return true;
            await sleep(400);
        }
        logDebug('load', '催了一次仍然没渲染出来（类型=' + kind + '）');
        return false;
    }

    // 题块迟迟不出现时的自救：干等是最没用的策略（日志里那 15s + 8s 就是这么白等的）。
    // 三种情况各有一条路，按代价从小到大试：
    //   ① 页面停在「已提交/查看解析」的结果态 → 点「重做/重新答题」回到作答态；
    //   ② SPA 点了标签但内容区没回填（XHR 丢包、状态没刷新）→ 把当前标签再点一次；
    //   ③ 标签已是选中态、再点被平台忽略 → 切到隔壁标签再切回来，逼它真发一次请求。
    // 全部失败才返回 false，由上层按「单元测验/作业」跳过，并打一份现场摘要。
    async function retryQuizRender(rounds) {
        var tab = currentContentTab();
        if (!tab) { logDebug('quiz', '自救失败：找不到当前内容标签'); return false; }
        // 标签文字先记下来：后面点「重做/开始答题」可能让标签栏重渲染，旧节点会失效
        var tabText = cleanText(tab.textContent || '');

        // 课件本身坏了（unitId/lessonId 不匹配）就没什么可救的，别白等几十秒
        var bodyHead = cleanText(document.body ? document.body.textContent : '').slice(0, 3000);
        if (/课件不存在|课件加载失败|内容不存在|资源不存在|unitId[\s\S]{0,20}不匹配|lessonId[\s\S]{0,20}不匹配/.test(bodyHead)) {
            logDebug('quiz', '自救放弃：页面提示课件不存在/加载失败，重试没有意义');
            return false;
        }

        // ① 结果态：有「重做」按钮就直接回到作答态
        var replay = lqFindReAnswer();
        if (replay) {
            logDebug('quiz', '自救①：页面停在结果态（有「' + cleanText(replay.textContent).slice(0, 8) + '」），先点它回到作答态');
            updateStatus('🔄 检测到已作答的测验，先点「重新答题」...');
            realClick(replay);
            if (await waitLessonQuizReady(8000)) return true;
        }

        // ④ 还没开始作答的测验：内容标签里给了「开始答题」这类入口，点进去再等题块。
        //    只在小节内容标签里这么干（tab 类型=quiz 才会走到这里），且地址不在单元测验路由上；
        //    按钮文字走白名单，「查看解析/查看答案」这类一律不碰。
        if (!PAGE_CONFIG.quizUrl.test(location.href)) {
            var entry = quizEntryButton();
            if (entry) {
                var entryText = cleanText(entry.textContent || '').slice(0, 8);
                logDebug('quiz', '自救④：检测到测验入口「' + entryText + '」，点进去再等题块');
                updateStatus('🔄 点开测验入口「' + entryText + '」...');
                realClick(entry);
                if (await waitLessonQuizReady(8000)) return true;
            }
        }

        var prevTab = null;
        var tabs = contentTabs();
        var myIdx = tabs.indexOf(tab);
        if (myIdx > 0) prevTab = tabs[myIdx - 1];

        for (var r = 0; r < rounds; r++) {
            if (taskState.cancelled) return false;

            // ② 重新点当前标签
            logDebug('quiz', '自救②：重新点击当前内容标签（第 ' + (r + 1) + ' 次）');
            updateStatus('🔄 测验内容没渲染出来，重新加载当前内容（第 ' + (r + 1) + ' 次）...');
            tab = findContentTabByText(tabText) || currentContentTab() || tab;
            realClick(tab);
            await sleep(700);
            realClick(tab);
            if (await waitLessonQuizReady(6000)) {
                logDebug('quiz', '自救②成功：重渲染后题块已出现');
                return true;
            }

            // ③ 切到隔壁再切回来（只做一次，代价最大）
            if (r === 0 && prevTab) {
                logDebug('quiz', '自救③：切到相邻内容再切回来，逼平台重新请求本课件');
                updateStatus('🔄 切走再切回，强制平台重新加载测验...');
                var prevText = cleanText(prevTab.textContent || '');
                var p = findContentTabByText(prevText) || prevTab;
                realClick(p);
                await sleep(1500);
                var back = findContentTabByText(tabText);
                if (back) {
                    realClick(back);
                    if (await waitLessonQuizReady(8000)) {
                        logDebug('quiz', '自救③成功：切回后题块已出现');
                        return true;
                    }
                }
            }
        }

        logDebug('quiz', '自救全部失败。现场摘要：' + quizGiveUpDigest());
        return false;
    }

    // 「还没开始作答」的测验入口按钮。只认开始/继续类文字，
    // 「查看解析 / 查看答案 / 查看成绩」是结果态，点进去也答不了题，所以不碰。
  /* ---------------- 门面（我们写的） ---------------- */
  const __api = {};
  __api.hasQuestionBlocks = hasQuestionBlocks;
  __api.makeCancelError = makeCancelError;
  __api.sleep = sleep;
  __api.sleepWhile = sleepWhile;
  __api.waitFor = waitFor;
  __api.isVisible = isVisible;
  __api.realClick = realClick;
  __api.setNativeValue = setNativeValue;
  __api.readStore = readStore;
  __api.writeStore = writeStore;
  __api.copyUnlockCss = copyUnlockCss;
  __api.copyUnlockHandler = copyUnlockHandler;
  __api.copyUnlockKeydown = copyUnlockKeydown;
  __api.isCopyUnlockOn = isCopyUnlockOn;
  __api.applyCopyUnlock = applyCopyUnlock;
  __api.updateCopyUnlockButton = updateCopyUnlockButton;
  __api.toggleCopyUnlock = toggleCopyUnlock;
  __api.isPopupSkipOn = isPopupSkipOn;
  __api.updatePopupSkipButton = updatePopupSkipButton;
  __api.togglePopupSkip = togglePopupSkip;
  __api.detectPageType = detectPageType;
  __api.assertReviewPage = assertReviewPage;
  __api.parseScoreFromText = parseScoreFromText;
  __api.getScoreFromRadio = getScoreFromRadio;
  __api.getScoreFromElement = getScoreFromElement;
  __api.selectRadio = selectRadio;
  __api.getVisibleSubmitButton = getVisibleSubmitButton;
  __api.isFinished = isFinished;
  __api.rateCurrentAssignment = rateCurrentAssignment;
  __api.dismissModal = dismissModal;
  __api.submitCurrent = submitCurrent;
  __api.goToNext = goToNext;
  __api.findClickableInRow = findClickableInRow;
  __api.parseTableList = parseTableList;
  __api.parseGenericItem = parseGenericItem;
  __api.parseScoreList = parseScoreList;
  __api.enterItem = enterItem;
  __api.returnToList = returnToList;
  __api.scoreFix = scoreFix;
  __api.enterAndRate = enterAndRate;
  __api.fixNotMaxLoop = fixNotMaxLoop;
  __api.oneClickReview = oneClickReview;
  __api.batchReview = batchReview;
  __api.autoReviewAll = autoReviewAll;
  __api.getDiscussSource = getDiscussSource;
  __api.setDiscussSource = setDiscussSource;
  __api.sourceLabel = sourceLabel;
  __api.collectCandidates = collectCandidates;
  __api.keepOutermost = keepOutermost;
  __api.cleanText = cleanText;
  __api.isPlaceholderText = isPlaceholderText;
  __api.firstNumberInText = firstNumberInText;
  __api.readAttrNumber = readAttrNumber;
  __api.readLikeCount = readLikeCount;
  __api.parseTimeToMs = parseTimeToMs;
  __api.readTimeInfo = readTimeInfo;
  __api.looksLikeMeta = looksLikeMeta;
  __api.inNoiseZone = inNoiseZone;
  __api.textWithoutMeta = textWithoutMeta;
  __api.collectMetaTexts = collectMetaTexts;
  __api.stripMetaText = stripMetaText;
  __api.readAuthor = readAuthor;
  __api.pickContent = pickContent;
  __api.parseReplyItem = parseReplyItem;
  __api.parseReplyItems = parseReplyItems;
  __api.pickSourceReply = pickSourceReply;
  __api.clipReplyText = clipReplyText;
  __api.isEditable = isEditable;
  __api.isEmptyEditor = isEmptyEditor;
  __api.findEditorsIn = findEditorsIn;
  __api.findReplyEditor = findReplyEditor;
  __api.fillEditor = fillEditor;
  __api.findSubmitButton = findSubmitButton;
  __api.findButtonIn = findButtonIn;
  __api.insideAnyItem = insideAnyItem;
  __api.discussionKey = discussionKey;
  __api.getDiscussHistory = getDiscussHistory;
  __api.alreadyReplied = alreadyReplied;
  __api.rememberReplied = rememberReplied;
  __api.clearDiscussHistory = clearDiscussHistory;
  __api.resolveReplyContent = resolveReplyContent;
  __api.previewReply = previewReply;
  __api.replyDiscussion = replyDiscussion;
  __api.hasDiscussion = hasDiscussion;
  __api.showTextOverlay = showTextOverlay;
  __api.logDebug = logDebug;
  __api.escHtml = escHtml;
  __api.logLineHtml = logLineHtml;
  __api.refreshLogBox = refreshLogBox;
  __api.logOverlayEl = logOverlayEl;
  __api.refreshLogOverlay = refreshLogOverlay;
  __api.openLogOverlay = openLogOverlay;
  __api.closeLogOverlay = closeLogOverlay;
  __api.createLogOverlay = createLogOverlay;
  __api.clearDebugLogs = clearDebugLogs;
  __api.copyDebugLogs = copyDebugLogs;
  __api.updateStatus = updateStatus;
  __api.setButtonsRunning = setButtonsRunning;
  __api.injectStyles = injectStyles;
  __api.switchTab = switchTab;
  __api.updateSourceSeg = updateSourceSeg;
  __api.pickDefaultTab = pickDefaultTab;
  __api.setHelpVisible = setHelpVisible;
  __api.createHelpOverlay = createHelpOverlay;
  __api.createFloatingPanel = createFloatingPanel;
  __api.isSpocCourse = isSpocCourse;
  __api.detectCourseUi = detectCourseUi;
  __api.computeCourseUi = computeCourseUi;
  __api.courseUiLabel = courseUiLabel;
  __api.spocUnitItems = spocUnitItems;
  __api.spocCurrentIndex = spocCurrentIndex;
  __api.spocInLessonPage = spocInLessonPage;
  __api.spocWaitCurrent = spocWaitCurrent;
  __api.spocOpenList = spocOpenList;
  __api.spocTitleHead = spocTitleHead;
  __api.spocIndexOfList = spocIndexOfList;
  __api.spocEnterFirstItem = spocEnterFirstItem;
  __api.spocGoNext = spocGoNext;
  __api.spocActiveTabText = spocActiveTabText;
  __api.spocDetectContentType = spocDetectContentType;
  __api.spocHookDwr = spocHookDwr;
  __api.spocPatchDwrEngine = spocPatchDwrEngine;
  __api.spocEnsurePaper = spocEnsurePaper;
  __api.lqTruthy = lqTruthy;
  __api.lqPick = lqPick;
  __api.lqOptionArray = lqOptionArray;
  __api.lqLettersToIndexes = lqLettersToIndexes;
  __api.spocParsePaper = spocParsePaper;
  __api.lqStripTags = lqStripTags;
  __api.lqKey = lqKey;
  __api.lqContext = lqContext;
  __api.lqScope = lqScope;
  __api.lqKeepInnermost = lqKeepInnermost;
  __api.lqBlocks = lqBlocks;
  __api.withBlankBlocks = withBlankBlocks;
  __api.lqCommonAncestor = lqCommonAncestor;
  __api.lqDistinctNames = lqDistinctNames;
  __api.lqBlockText = lqBlockText;
  __api.lqOptionText = lqOptionText;
  __api.lqOptions = lqOptions;
  __api.lqWrapOfInput = lqWrapOfInput;
  __api.lqOptKey = lqOptKey;
  __api.lqOptionLeadLetter = lqOptionLeadLetter;
  __api.lqIdTokens = lqIdTokens;
  __api.lqIsFillable = lqIsFillable;
  __api.lqIsBlankish = lqIsBlankish;
  __api.lqLooksLikeCommentBox = lqLooksLikeCommentBox;
  __api.lqBlankFields = lqBlankFields;
  __api.lqHasBlankEditor = lqHasBlankEditor;
  __api.lqFieldValue = lqFieldValue;
  __api.lqSetBlank = lqSetBlank;
  __api.lqSameText = lqSameText;
  __api.isFillBlankQuestion = isFillBlankQuestion;
  __api.lqBlankHost = lqBlankHost;
  __api.lqQuizEnvOk = lqQuizEnvOk;
  __api.lqBlankBlocks = lqBlankBlocks;
  __api.lqPushBlank = lqPushBlank;
  __api.lqBlankAnswersFrom = lqBlankAnswersFrom;
  __api.lqParseApiQuestion = lqParseApiQuestion;
  __api.lqFetchQuestions = lqFetchQuestions;
  __api.lqFetchFromApi = lqFetchFromApi;
  __api.lqMatchQuestion = lqMatchQuestion;
  __api.lqMatchByOptions = lqMatchByOptions;
  __api.lqMatchScore = lqMatchScore;
  __api.lqCorrectIndexes = lqCorrectIndexes;
  __api.lqCoverage = lqCoverage;
  __api.lqApplyAnswer = lqApplyAnswer;
  __api.lqFindSubmit = lqFindSubmit;
  __api.lqFindReAnswer = lqFindReAnswer;
  __api.lqConfirmButton = lqConfirmButton;
  __api.lqReadResult = lqReadResult;
  __api.lqResultText = lqResultText;
  __api.lqDescribeAnswer = lqDescribeAnswer;
  __api.lqDumpMatch = lqDumpMatch;
  __api.completeLessonQuiz = completeLessonQuiz;
  __api.isLessonQuizPage = isLessonQuizPage;
  __api.waitLessonQuizReady = waitLessonQuizReady;
  __api.nudgeCurrentContent = nudgeCurrentContent;
  __api.retryQuizRender = retryQuizRender;
  __api.cancel = () => { taskState.cancelled = true; };
  __api.reset = () => { taskState.cancelled = false; taskState.running = true; };
  __api.entry = completeLessonQuiz;
  __api.state = taskState;
  QA.QuizLite = __api;
  QA.currentQuizLite = __api;
})();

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

/* ============================================================
   37-safe-click.js —— 可操作性校验 + 精确点击
   
   短板来源（用户批评点）：之前直接算坐标就点，从不验证"这个点到底命中谁"，
   于是「并发限制」弹窗以 ux-modal-fadeOut 常驻时，所有点击都被吞掉而我毫不知情。

   参照 GitHub 成熟实现（思路借鉴，未复制代码）：
     - Playwright 的 actionability checks：
       visible → stable → receives events → enabled；
       其中 "receives events" 就是用 elementFromPoint 做命中测试，被遮挡则等待/重试
       https://playwright.dev/docs/actionability
     - Puppeteer 的 ElementHandle.click 会先 scrollIntoViewIfNeeded 再校验

   本模块提供的保证：
       click(el) 只有在「命中测试通过」时才真正派发事件；
       不通过就用 dismissBlockers() 清障并重试，最多 N 次；
       每次都把"这一下点到了谁"记进 log，绝不再静默失败。
   ============================================================ */
(() => {
  'use strict';
  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core not loaded');

  const LOG = [];
  const log = (m, d) => {
    const line = { t: Date.now(), msg: String(m), detail: d };
    LOG.push(line);
    if (LOG.length > 300) LOG.shift();
    try { console.info('[SafeClick]', m, d || ''); } catch (_) {}
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  /** 命中测试：这个坐标到底命中谁 */
  function hitTest(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      el,
      tag: el.tagName,
      cls: (el.className || '').toString().slice(0, 60),
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      modal: !!(el.closest && el.closest('.ux-modal, [class*="modal"], [class*="mask"], [class*="overlay"]'))
    };
  }

  /** 目标中心点是否真的能被目标（或其后代/祖先）接收 */
  function isClickable(target, hit) {
    if (!target || !hit || !hit.el) return false;
    return target === hit.el || target.contains(hit.el) || hit.el.contains(target);
  }

  /** 清障：优先点真正的「确定」，其次把模态整个摘掉 */
  async function dismissBlockers(maxRounds) {
    const rounds = maxRounds || 3;
    let acted = 0;
    for (let i = 0; i < rounds; i++) {
      // 1) 有真正的确定按钮就点它（叶子节点，命中最稳）
      const okBtn = document.querySelector('.ux-modal-btn, .ux-modal-ok, .u-btn, button');
      const btns = [].slice.call(document.querySelectorAll('.ux-modal-btn, .ux-modal-ok, .u-btn, button'))
        .filter(b => b.getClientRects().length && b.children.length === 0 &&
          /^(确定|好的|知道了|关闭|OK)$/i.test((b.innerText || '').trim()));
      if (btns.length) {
        const b = btns[0];
        const r = b.getBoundingClientRect();
        const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
        const hit = hitTest(x, y);
        if (hit && isClickable(b, hit)) {
          b.click();
          log('点了弹窗确定按钮', { text: (b.innerText || '').trim() });
          acted++;
          await sleep(350);
          continue;
        }
      }
      // 2) 兜底：把这个模态彻底移出命中层
      const modals = [].slice.call(document.querySelectorAll('.ux-modal'))
        .filter(m => m.getClientRects().length > 0 || getComputedStyle(m).display !== 'none');
      if (modals.length) {
        modals.forEach(m => {
          try {
            m.style.setProperty('display', 'none', 'important');
            m.style.setProperty('pointer-events', 'none', 'important');
          } catch (_) {}
        });
        log('强制隐藏模态', { count: modals.length, text: (modals[0].innerText || '').replace(/\s+/g, ' ').slice(0, 40) });
        acted++;
        await sleep(250);
        continue;
      }
      break;
    }
    return acted;
  }

  /**
   * 精确点击：校验 → 清障 → 重试 → 派发 → 复核
   * @param {Element} target
   * @param {object} opts { retries=4, verify=fn, useRealMouse=false }
   */
  async function click(target, opts) {
    const o = Object.assign({ retries: 4, verify: null }, opts || {});
    if (!target) { log('目标为空'); return false; }

    for (let i = 0; i < o.retries; i++) {
      try { target.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
      await sleep(250);

      const r = target.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) { log('目标无尺寸', { rect: [r.width, r.height] }); return false; }
      const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
      const hit = hitTest(x, y);

      if (isClickable(target, hit)) {
        target.click();
        log('点击成功（命中校验通过）', { x, y, hit: hit && hit.tag + '.' + hit.cls });
        if (o.verify) {
          const ok = await o.verify();
          log(ok ? '状态复核通过' : '状态复核未通过', { ok });
          if (ok) return true;
        } else {
          return true;
        }
        await sleep(300);
        continue;
      }

      log('被遮挡，准备清障', { 目标: (target.innerText || '').slice(0, 20), 命中: hit && (hit.tag + '.' + hit.cls), 命中文字: hit && hit.text, modal: hit && hit.modal });
      const acted = await dismissBlockers(3);
      if (!acted) { log('清障无动作，放弃'); return false; }
      await sleep(300);
    }
    log('重试次数用尽');
    return false;
  }

  /** 按文字找叶子元素并安全点击 */
  async function clickText(text, opts) {
    const o = Object.assign({ exact: true, maxLen: 40 }, opts || {});
    const cands = [].slice.call(document.querySelectorAll('a,button,span,div,li,h3,h4,label'))
      .filter(e => {
        if (!e.getClientRects().length) return false;
        if (e.children.length > 0) return false;
        const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > o.maxLen) return false;
        return o.exact ? t === text : t.indexOf(text) !== -1;
      });
    if (!cands.length) { log('找不到文字目标：' + text); return false; }
    return click(cands[0], opts);
  }

  QA.safeClick = {
    click: click,
    clickText: clickText,
    hitTest: hitTest,
    dismissBlockers: dismissBlockers,
    logs: () => LOG.slice(),
    clearLogs: () => { LOG.length = 0; }
  };
  QA.currentSafeClick = QA.safeClick;
  log('注册完成');
})();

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

(() => {
  'use strict';

  const QA = window.QuizAutomation;
  const U = QA.util;

  class PluginPolicy {
    constructor(options) {
      this.config = U.deepMerge({
        allowElevated: false,
        allowedPlugins: [],
        allowStop: true
      }, options || {});
    }

    inspect(plugin, options) {
      const opts = options || {};
      const name = (plugin && plugin.name) || (typeof plugin === 'string' ? plugin : 'anonymous');
      const allowed = this.config.allowedPlugins || [];
      if (allowed.length && allowed.indexOf(name) === -1) {
        throw new Error('pluginPolicy: plugin "' + name + '" is not in allowedPlugins');
      }

      const capabilities = (plugin && plugin.capabilities) || opts.capabilities || ['events'];
      const wantsElevated = !!(opts.elevated || (plugin && plugin.elevated) || capabilities.indexOf('core') !== -1);
      if (wantsElevated && !this.config.allowElevated) {
        throw new Error('pluginPolicy: plugin "' + name + '" requested elevated access but allowElevated=false');
      }

      return {
        name: name,
        elevated: wantsElevated,
        capabilities: wantsElevated ? ['core'] : ['events']
      };
    }

    restrict(engine, decision) {
      if (decision.elevated) return engine;
      const policy = this;

      return new Proxy({}, {
        get(target, prop) {
          if (prop === 'config') return Object.freeze(Object.assign({}, engine.config));
          if (prop === 'on' || prop === 'off') return engine[prop].bind(engine);
          if (prop === 'status') return () => engine.status();
          if (prop === 'report') return () => engine.report();
          if (prop === 'log') return (...args) => engine.log(args.join(' '));
          if (prop === 'stop') {
            if (!policy.config.allowStop) throw new Error('pluginPolicy: stop is disabled for plugins');
            return reason => engine.stop(reason || 'plugin stop');
          }
          throw new Error('pluginPolicy: "' + String(prop) + '" is not available in events-only mode');
        },
        set() {
          throw new Error('pluginPolicy: plugins may not mutate engine in events-only mode');
        },
        defineProperty() {
          throw new Error('pluginPolicy: plugins may not define engine properties in events-only mode');
        },
        deleteProperty() {
          throw new Error('pluginPolicy: plugins may not delete engine properties in events-only mode');
        }
      });
    }
  }

  QA.PluginPolicy = PluginPolicy;
})();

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

(() => {
  'use strict';

  const QA = window.QuizAutomation = window.QuizAutomation || {};
  QA.data = QA.data || {};

  QA.data.example = {
    '示例单选题：2 + 2 等于多少？': 'A',
    '示例多选题：以下哪些是浏览器端技术？': 'ABD',
    '示例判断题：合成事件的 isTrusted 可以被 JS 伪造。': 'N',
    '示例单选题：以下哪个是 DOM 选择器？': 'B',
    '示例多选题：以下哪些属于安全机制？': 'ABC',
    '示例判断题：插件默认运行在可信上下文，不是沙箱。': 'Y'
  };

  QA.data.exampleMeta = {
    count: 6,
    note: '公开仓库演示数据，不是真实题库',
    source: 'example'
  };
})();

(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core is not loaded');

  QA.bootstrapPublic = options => {
    QA.openSetup(options || {});
    return QA.current;
  };

  if (window.QUIZ_AUTOMATION_AUTOSTART !== false) {
    QA.openSetup();
  }
})();

