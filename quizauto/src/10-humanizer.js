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
