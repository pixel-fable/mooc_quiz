/**
 * auto_quiz.mjs — 中国大学MOOC「大学英语口语」全自动答题驱动
 *
 * 设计要点
 * ---------
 * 1) 走 CDP（Chrome DevTools Protocol），不用 UIA。
 *    UIA 那套要对付虚拟化渲染、元素数量漂移、抢焦点；DOM 一次拿到就是全量。
 * 2) 用独立的自动化配置目录，不碰日常浏览器。
 *    Edge 136+ 已禁止在默认配置上开 --remote-debugging-port（实测 Edge 159 确认），
 *    所以这里用 mooc_quiz/.edge-profile，登录态由 --sync-profile 一次性导入，
 *    或 --login 手动登一次，之后长期复用。
 * 3) 默认只填不交（dry-run）。单元测验不自动提交（ADR-0002 / IL-02）；
 *    --submit 会在启动浏览器/导航之前被硬拒绝（ADR-0007 §8）。
 *    理由：提交不可撤销、每单元只有 2 次机会，一个填错就白费一次。
 * 4) 全程节流。平台有「并发限制」弹窗，脚本会识别、关掉、退避重试。
 *
 * DOM 依据（真实抓包，见 captures/）
 *   容器        .u-questionItem（.m-choiceQuestion / .m-FillBlank）
 *   题号        .position
 *   题型        .qacate > span.dan(单选) / span.pan(填空或判断)
 *   题干        .j-richTxt
 *   选项        .j-choicebox ul.choices li，字母在 .optionPos，input.u-tbi[type=radio]
 *   判断符号    A → .u-icon-correct，B → .u-icon-wrong
 *   填空        .inputArea textarea.j-textarea.inputtxt
 *   提交        a.j-submitBtn（文案「提交答案」）
 *   成绩        .j-totalScore（"70.00/100.00"）；填空每题另有 .j-score
 *
 * 用法
 *    node auto_quiz.mjs --login              # 第一次：开窗手动登录，profile 保存下来
 *    node auto_quiz.mjs                      # 预演：填 + 校验，不提交
 *    node auto_quiz.mjs --only 6,10          # 只处理指定单元（仍只填不交）
 *    node auto_quiz.mjs --mock http://127.0.0.1:8899   # 离线自测（只填不交）
 *    # --submit 已禁用：单元测验不自动提交，启动前即拒绝（--mock 也一样）
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ACTIONS, createSafetyGate } from './packages/safety/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ------------------------------------------------------------------ 配置 */

const COURSE = {
  base: 'https://www.icourse163.org',
  learn: 'JSSVC-1207554802',
  tid: '1488569457',
};

/**
 * 本项目早就有专用的 CDP 配置目录（见 00-新对话入口.md / make_cdp_profile.ps1），
 * 登录态在 D:\EdgeCDP\Data 里。默认就用它，别再另造一个 .edge-profile——
 * 那个新目录是空配置，必然是未登录状态。
 */
const PROJECT_CDP_PROFILE = 'D:\\EdgeCDP\\Data';

const DEFAULTS = {
  port: 9222,
  profile: fs.existsSync(PROJECT_CDP_PROFILE) ? PROJECT_CDP_PROFILE : path.join(__dirname, '.edge-profile'),
  bank: path.join(__dirname, 'answer_bank.json'),
  stems: path.join(__dirname, 'bank_stems.json'),
  log: path.join(__dirname, 'auto_quiz_log.json'),
  pace: 320,        // 每题间隔(ms)
  readyTimeout: 45000,
  submitTimeout: 60000,
};

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

/* -------------------------------------------------------------- CLI 解析 */

function parseArgs(argv) {
  const o = { ...DEFAULTS, submit: false, headless: false, login: false, launch: false, learn: false, syncProfile: false, only: null, mock: null };
  const map = {
    '--port': (v) => (o.port = Number(v)),
    '--profile': (v) => (o.profile = path.resolve(v)),
    '--bank': (v) => (o.bank = path.resolve(v)),
    '--stems': (v) => (o.stems = path.resolve(v)),
    '--log': (v) => (o.log = path.resolve(v)),
    '--pace': (v) => (o.pace = Number(v)),
    '--mock': (v) => (o.mock = v.replace(/\/+$/, '')),
    '--only': (v) => (o.only = v.split(',').map((s) => s.trim()).filter(Boolean)),
    '--verbose': () => (o.verbose = true),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--submit') o.submit = true;
    else if (a === '--headless') o.headless = true;
    else if (a === '--login') o.login = true;
    else if (a === '--launch') o.launch = true;
    else if (a === '--learn') o.learn = true;
    else if (a === '--sync-profile') o.syncProfile = true;
    else if (map[a]) map[a](argv[++i]);
  }
  return o;
}

const OPT = parseArgs(process.argv.slice(2));

/* ------------------------------------------------------------------ 工具 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toTimeString().slice(0, 8);
function log(...a) { console.log(`[${ts()}]`, ...a); }
function vlog(...a) { if (OPT.verbose) log(...a); }

function quizUrl(qid) {
  if (OPT.mock) return `${OPT.mock}/#/learn/quiz?id=${qid}`;
  return `${COURSE.base}/learn/${COURSE.learn}?tid=${COURSE.tid}#/learn/quiz?id=${qid}`;
}

/* -------------------------------------------------------------- CDP 客户端 */

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('websocket open timeout')), 15000);
      this.ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
      this.ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error('websocket error')); });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers.get(msg.method) || []) {
          try { h(msg.params); } catch { /* 回调异常不影响主流程 */ }
        }
      }
    });
  }

  send(method, params = {}, timeoutMs = 60000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // delete() 返回 true 说明这条还没被应答，才轮到超时 reject
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('page exception: ' + (d.exception?.description || d.text));
    }
    return r.result?.value;
  }

  close() { try { this.ws?.close(); } catch { /* ignore */ } }
}

/* ---------------------------------------------------------------- Edge 管理 */

function findEdge() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('找不到 msedge.exe，请手动确认安装路径');
}

async function portUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

async function waitPort(port, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await portUp(port)) return true;
    await sleep(400);
  }
  return false;
}

async function launchEdge({ port, profile, headless }) {
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    'about:blank',
  ];
  // 注意：本机实测 Edge 159 的 --headless=new 会在启动 2 秒内崩溃（STATUS_BREAKPOINT），
  // 有头模式则稳定。所以默认有头；--headless 保留给别的机器用。
  if (headless) args.unshift('--headless=new');
  log(`启动 Edge（profile=${profile}${headless ? '，headless' : '，有头'}）`);
  const child = spawn(findEdge(), args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

/** 从日常 Edge 配置里导入登录态到自动化配置 */
function syncProfile(destProfile) {
  const srcRoot = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data');
  if (!fs.existsSync(srcRoot)) {
    log('找不到日常 Edge 配置目录，跳过导入：' + srcRoot);
    return false;
  }
  const destRoot = destProfile;
  fs.mkdirSync(destRoot, { recursive: true });

  // Local State 里放的是 Cookie 加密密钥，必须一起复制，否则 Cookie 解不开
  const files = [
    ['Local State', path.join(destRoot, 'Local State')],
    ['Default\\Preferences', path.join(destRoot, 'Default', 'Preferences')],
    ['Default\\Network\\Cookies', path.join(destRoot, 'Default', 'Network', 'Cookies')],
    ['Default\\Cookies', path.join(destRoot, 'Default', 'Cookies')],
  ];
  let copied = 0;
  for (const [rel, dst] of files) {
    const src = path.join(srcRoot, rel);
    if (!fs.existsSync(src)) continue;
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      copied++;
      vlog('  已复制 ' + rel);
    } catch (e) {
      log('  复制失败 ' + rel + '：' + e.message);
    }
  }

  // localStorage 里常有登录令牌
  const srcLS = path.join(srcRoot, 'Default', 'Local Storage', 'leveldb');
  const dstLS = path.join(destRoot, 'Default', 'Local Storage', 'leveldb');
  if (fs.existsSync(srcLS)) {
    try {
      fs.mkdirSync(dstLS, { recursive: true });
      for (const f of fs.readdirSync(srcLS)) {
        try { fs.copyFileSync(path.join(srcLS, f), path.join(dstLS, f)); copied++; } catch { /* 锁文件跳过 */ }
      }
    } catch (e) {
      log('  localStorage 复制失败：' + e.message);
    }
  }
  log(`登录态导入完成，共 ${copied} 个文件`);
  return copied > 0;
}

/** 找到可用的 page target 并连上 */
async function attach(port, preferUrl) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pages = list.filter((t) => t.type === 'page');
  if (!pages.length) throw new Error('没有可用的页面标签');

  const score = (t) => {
    let s = 0;
    if (preferUrl && t.url.includes(preferUrl)) s += 10;
    if (t.url.startsWith('http')) s += 3;
    if (/icourse163|\/\/127\.0\.0\.1|localhost/.test(t.url)) s += 2;
    if (t.url === 'about:blank') s -= 1;
    return s;
  };
  pages.sort((a, b) => score(b) - score(a));
  const target = pages[0];
  vlog('连接页面：' + target.url);

  const cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.connect();
  // 握手用短超时：浏览器半死时（进程在、但不响应协议）能快速失败，
  // 而不是干等 60 秒。
  await cdp.send('Page.enable', {}, 15000);
  await cdp.send('Runtime.enable', {}, 15000);
  return cdp;
}

/* ------------------------------------------------------- 注入页面内的助手 */

const INPAGE = String.raw`
(function () {
  if (window.__MQ && window.__MQ.__v === 3) return 'ok';
  const MQ = {
    __v: 3,
    sleep: function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); },
    norm: function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); },

    items: function () {
      return [].slice.call(document.querySelectorAll('.u-questionItem'));
    },

    typeOf: function (el) {
      if (el.querySelector('textarea.inputtxt, input.inputtxt, .j-textarea')) return 'blank';
      const cate = el.querySelector('.qacate');
      const t = cate ? this.norm(cate.textContent) : '';
      if (t.indexOf('\u5224\u65ad') >= 0) return 'judge';
      if (t.indexOf('\u5355\u9009') >= 0) return 'choice';
      if (t.indexOf('\u586b\u7a7a') >= 0) return 'blank';
      const n = el.querySelectorAll('ul.choices li').length;
      if (n === 2) return 'judge';
      if (n > 2) return 'choice';
      return 'blank';
    },

    options: function (el) {
      const self = this;
      return [].slice.call(el.querySelectorAll('ul.choices li')).map(function (li) {
        const pos = li.querySelector('.optionPos');
        const m = pos ? self.norm(pos.textContent).match(/[A-H]/) : null;
        const inp = li.querySelector('input[type=radio], input[type=checkbox]');
        return {
          el: li,
          letter: m ? m[0] : '',
          checked: !!(inp && inp.checked),
          input: inp,
          correctIcon: !!li.querySelector('.u-icon-correct'),
          wrongIcon: !!li.querySelector('.u-icon-wrong')
        };
      }).filter(function (o) { return o.letter; });
    },

    inputOf: function (el) {
      return el.querySelector('textarea.inputtxt')
        || el.querySelector('textarea')
        || el.querySelector('input[type=text]')
        || el.querySelector('input:not([type=radio]):not([type=checkbox]):not([type=hidden])');
    },

    /* ---- 可见性 / 禁用判定：抄自 quiz_auto_runner.js 的 visible()/disabled() ---- */
    visible: function (el) {
      if (!el || !document.documentElement.contains(el)) return false;
      const s = window.getComputedStyle(el);
      if (!s || s.display === 'none' || s.visibility === 'hidden') return false;
      if (parseFloat(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    },

    disabled: function (el) {
      if (!el) return true;
      if (el.disabled === true) return true;
      if (el.hasAttribute && el.hasAttribute('disabled')) return true;
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
      if (el.classList && (el.classList.contains('disabled') || el.classList.contains('is-disabled'))) return true;
      const s = window.getComputedStyle(el);
      return !!s && s.pointerEvents === 'none';
    },

    /** 重新查一次某一题某字母是否被选中（不依赖缓存的 target 对象） */
    isChecked: function (el, letter) {
      const self = this;
      const o = this.options(el).filter(function (x) { return x.letter === letter; })[0];
      return !!(o && o.checked);
    },

    /**
     * 合成一整条鼠标事件链，必要时再点一次。
     * 为什么需要：有些前端框架把选中逻辑绑在 mousedown/mouseup 上，
     * 单靠 el.click() 不会触发。这是 fill() 的第二道回退。
     * 坐标取元素上偏左上的一点，并通过 elementFromPoint 找真正在最上层的节点。
     */
    clickHard: function (el) {
      if (!el) return false;
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + Math.min(12, Math.max(1, r.width * 0.3)) + Math.random() * Math.max(1, r.width * 0.3));
      const y = Math.round(r.top + Math.min(8, Math.max(1, r.height * 0.3)) + Math.random() * Math.max(1, r.height * 0.3));

      const mk = function (type, buttons) {
        const init = {
          bubbles: true, cancelable: true, composed: true, view: window,
          detail: type === 'click' ? 1 : 0,
          clientX: x, clientY: y, screenX: x, screenY: y,
          button: 0, buttons: buttons
        };
        try { return new MouseEvent(type, init); }
        catch (e) {
          const ev = document.createEvent('MouseEvents');
          ev.initMouseEvent(type, true, true, window, init.detail,
            x, y, x, y, false, false, false, false, 0, null);
          return ev;
        }
      };

      const hit = document.elementFromPoint(x, y) || el;
      ['mouseover', 'mouseenter', 'mousemove'].forEach(function (t) {
        try { hit.dispatchEvent(mk(t, 0)); } catch (e) {}
      });
      let ok = true;
      try { el.dispatchEvent(mk('mousedown', 1)); } catch (e) { ok = false; }
      try { el.dispatchEvent(mk('mouseup', 0)); } catch (e) { ok = false; }
      try { el.dispatchEvent(mk('click', 0)); } catch (e) { ok = false; }
      return ok;
    },

    probe: function () {
      const self = this;
      return this.items().map(function (el, i) {
        const t = el.querySelector('.j-richTxt');
        const pos = el.querySelector('.position');
        return {
          no: i + 1,
          posNo: pos ? self.norm(pos.textContent) : '',
          type: self.typeOf(el),
          stem: t ? self.norm(t.textContent).slice(0, 120) : '',
          options: self.options(el).map(function (o) {
            return { letter: o.letter, correct: o.correctIcon, wrong: o.wrongIcon };
          })
        };
      });
    },

    fill: async function (plan, pace) {
      const self = this;
      const items = this.items();
      const out = [];
      for (let k = 0; k < plan.length; k++) {
        const p = plan[k];
        const el = items[p.no - 1];
        if (!el) { out.push({ no: p.no, ok: false, why: 'no-element' }); continue; }

        if (p.type === 'blank') {
          const inp = self.inputOf(el);
          if (!inp) { out.push({ no: p.no, ok: false, why: 'no-input' }); continue; }
          const v = String(p.value);
          inp.focus();
          inp.value = v;
          ['input', 'change', 'keyup', 'blur'].forEach(function (ev) {
            try { inp.dispatchEvent(new Event(ev, { bubbles: true })); } catch (e) {}
          });
          out.push({ no: p.no, ok: inp.value === v, got: inp.value });
        } else {
          let want = String(p.value).toUpperCase();
          if (p.type === 'judge') want = (want === 'T') ? 'A' : (want === 'F' ? 'B' : want);
          let opts = self.options(el);
          let target = null;
          if (p.type === 'judge') {
            target = opts.find(function (o) { return want === 'A' ? o.correctIcon : o.wrongIcon; });
          }
          if (!target) target = opts.find(function (o) { return o.letter === want; });
          if (!target) { out.push({ no: p.no, ok: false, why: 'no-option-' + want }); continue; }

          const label = target.el.querySelector('label') || target.el;
          let how = 'already-checked';
          if (!target.checked) {
            label.click();
            await self.sleep(120);
            how = 'label';
            // 回退 1：直接点 input
            if (!self.isChecked(el, target.letter)) {
              if (target.input) target.input.click();
              await self.sleep(120);
              how = 'input';
            }
            // 回退 2：合成鼠标事件链（框架把逻辑绑在 mousedown/mouseup 上的情况）
            if (!self.isChecked(el, target.letter)) {
              self.clickHard(label);
              await self.sleep(150);
              how = 'hard';
            }
          }
          await self.sleep(60);
          const now = self.options(el).filter(function (o) { return o.checked; }).map(function (o) { return o.letter; });
          out.push({ no: p.no, ok: now.length === 1 && now[0] === target.letter, got: now.join(''), how: how });
        }
        await self.sleep(pace || 300);
      }
      return out;
    },

    readback: function (plan) {
      const self = this;
      const items = this.items();
      return plan.map(function (p) {
        const el = items[p.no - 1];
        if (!el) return { no: p.no, ok: false, got: '' };
        if (p.type === 'blank') {
          const inp = self.inputOf(el);
          const got = inp ? String(inp.value) : '';
          const a = got.toLowerCase().replace(/[\s\-]+/g, '');
          const b = String(p.value).toLowerCase().replace(/[\s\-]+/g, '');
          return { no: p.no, ok: a === b, got: got };
        }
        const want = p.type === 'judge'
          ? (String(p.value).toUpperCase() === 'T' ? 'A' : 'B')
          : String(p.value).toUpperCase();
        const got = self.options(el).filter(function (o) { return o.checked; })
          .map(function (o) { return o.letter; }).join('');
        return { no: p.no, ok: got === want, got: got };
      });
    },

    clickSubmit: function () {
      const self = this;
      const btns = [].slice.call(document.querySelectorAll('a.j-submitBtn, .j-submitBtn'));
      if (!btns.length) return { ok: false, why: 'no-submit-button' };
      // 优先挑「可见且未禁用」的那个，避免点到隐藏的占位按钮
      let btn = null;
      for (let i = 0; i < btns.length; i++) {
        if (self.visible(btns[i]) && !self.disabled(btns[i])) { btn = btns[i]; break; }
      }
      if (!btn) return { ok: false, why: 'submit-button-not-clickable' };
      btn.scrollIntoView({ block: 'center' });
      btn.click();
      return { ok: true, text: this.norm(btn.textContent) };
    },

    /** 自定义 DOM 弹窗：找可见的「确定/确认/提交/是」按钮并点它 */
    clickDomDialog: function () {
      const self = this;
      const WORDS = ['\u786e\u5b9a', '\u786e\u8ba4', '\u63d0\u4ea4', '\u662f', 'OK'];
      const all = [].slice.call(document.querySelectorAll('button, a, span, div, .u-btn'));
      const cands = all.filter(function (el) {
        if (!el.getClientRects().length) return false;
        if (!self.visible(el)) return false;
        if (self.disabled(el)) return false;
        if (el.children.length > 2) return false;
        const t = self.norm(el.textContent);
        return WORDS.indexOf(t) >= 0;
      });
      // 优先点离屏幕中心最近的（弹窗一般在中间）
      const cx = window.innerWidth / 2, cy = window.innerHeight / 2;
      cands.sort(function (a, b) {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        const da = Math.hypot(ra.x + ra.width / 2 - cx, ra.y + ra.height / 2 - cy);
        const db = Math.hypot(rb.x + rb.width / 2 - cx, rb.y + rb.height / 2 - cy);
        return da - db;
      });
      if (!cands.length) return { ok: false };
      const t = this.norm(cands[0].textContent);
      cands[0].click();
      return { ok: true, text: t };
    },

    hasBlockingDialog: function () {
      const t = this.norm((document.body && document.body.innerText) || '');
      const words = ['\u5e76\u53d1\u9650\u5236', '\u8bf7\u7a0d\u540e\u518d\u8bd5', '\u64cd\u4f5c\u8fc7\u4e8e\u9891\u7e41', '\u8bf7\u6c42\u8fc7\u4e8e\u9891\u7e41'];
      for (let i = 0; i < words.length; i++) if (t.indexOf(words[i]) >= 0) return words[i];
      return '';
    },

    score: function () {
      const self = this;
      const totals = document.querySelector('.j-totalScore');
      const raw = totals ? self.norm(totals.textContent) : '';
      const m = raw.match(/([\d.]+)\s*\/\s*([\d.]+)/);
      const per = this.items().map(function (el, i) {
        const s = el.querySelector('.j-score');
        const icon = s ? (s.querySelector('.u-icon-correct') ? 'correct' : (s.querySelector('.u-icon-wrong') ? 'wrong' : '')) : '';
        const num = s ? self.norm(s.textContent).match(/([\d.]+)\s*\/\s*([\d.]+)/) : null;
        const ta = el.querySelector('textarea.inputtxt');
        return {
          no: i + 1,
          hasDetail: !!s,
          icon: icon,
          gain: num ? Number(num[1]) : null,
          full: num ? Number(num[2]) : null,
          text: ta ? String(ta.value || '') : ''
        };
      });
      return {
        raw: raw,
        score: m ? Number(m[1]) : null,
        total: m ? Number(m[2]) : null,
        per: per,
        hasScorePage: !!document.querySelector('.m-quizScore, .j-totalScore')
      };
    },

    bodyText: function (n) {
      return this.norm((document.body && document.body.innerText) || '').slice(0, n || 400);
    },

    /**
     * 登录态判定（三态）。
     *
     * 真机实测踩到两个坑：
     *  1) 不能用「页面里有没有『我的课程』」判断——未登录时导航栏照样有这四个字。
     *  2) 也不能用「『登录|注册』链接消失」判断——登录二维码弹窗打开时它会消失，
     *     会被误判成"已登录"（我在这里被骗过一次）。
     *
     * 所以改成只认强信号：
     *   logged-out = 存在 .navLoginBtn（那张「登录 | 注册」按钮，真机实测类名）
     *   logged-in  = 有用户名元素 或 window.g_user.userId
     *   都没有      = unknown（例如登录弹窗正开着），**不算已登录**
     */
    loginState: function () {
      if (document.querySelector('.navLoginBtn')) {
        return { state: 'logged-out', evidence: 'navLoginBtn' };
      }
      const userEl = document.querySelector('.u-username, .j-account, .m-nav-user, .u-user');
      const gUser = !!(window.g_user && window.g_user.userId);
      if (userEl || gUser) {
        return { state: 'logged-in', evidence: userEl ? 'user-element' : 'g_user' };
      }
      return { state: 'unknown', evidence: 'no-markers' };
    }
  };
  window.__MQ = MQ;
  return 'ok';
})();
`;

/* ------------------------------------------------------------- 页面操作封装 */

class Page {
  constructor(cdp) {
    this.cdp = cdp;
    this.autoAcceptDialogs = false;
    cdp.on('Page.javascriptDialogOpening', async (p) => {
      const msg = String(p.message || '').slice(0, 200);
      if (this.autoAcceptDialogs) {
        log('  原生弹窗 → 接受：' + msg);
        try { await cdp.send('Page.handleJavaScriptDialog', { accept: true }); } catch { /* ignore */ }
      } else {
        log('  原生弹窗（未自动接受）：' + msg);
        try { await cdp.send('Page.handleJavaScriptDialog', { accept: false }); } catch { /* ignore */ }
      }
    });
  }

  async ensureHelper() {
    await this.cdp.evaluate(INPAGE, { awaitPromise: false });
  }

  /** 执行页面内 __MQ 的方法 */
  async call(expr) {
    await this.ensureHelper();
    return this.cdp.evaluate('window.__MQ.' + expr);
  }

  async goto(url) {
    await this.cdp.send('Page.navigate', { url });
    await sleep(600);
  }

  async url() {
    return this.cdp.evaluate('location.href', { awaitPromise: false });
  }

  async pollQuizReady(timeout = DEFAULTS.readyTimeout, expectQid = null) {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end) {
      try {
        await this.ensureHelper();
        last = await this.cdp.evaluate(
          '({items: document.querySelectorAll(".u-questionItem").length,' +
          ' submit: !!document.querySelector("a.j-submitBtn, .j-submitBtn"),' +
          ' hash: location.hash, ready: document.readyState,' +
          ' block: window.__MQ.hasBlockingDialog(),' +
          ' loginState: window.__MQ.loginState().state,' +
          ' text: window.__MQ.bodyText(160)})'
        );
        // 未登录时 /learn/ 会被重定向回 /course/，干等 45 秒毫无意义。
        // 只认强信号 logged-out；unknown 可能只是页面还没渲染完，继续等。
        if (last.loginState === 'logged-out') {
          throw new Error('页面未登录（存在 .navLoginBtn「登录|注册」按钮），请先在该浏览器窗口登录');
        }
        // 答题页是 hash 路由：#/learn/quiz?id=X → id=Y 属于同文档跳转，
        // 旧 DOM 会短暂残留。必须核对 URL 已指向目标 quiz，否则会读到上一单元。
        const onTarget = !expectQid || String(last.hash || '').includes('id=' + expectQid);
        if (last.block) {
          log('  遇到限流（' + last.block + '），关闭弹窗后重试');
          await this.call('clickDomDialog()');
          await sleep(2500);
          continue;
        }
        if (onTarget && last.items > 0 && last.submit) return last;
      } catch { /* 导航中 DOM 还没好，继续轮询 */ }
      await sleep(500);
    }
    throw new Error('答题页未就绪，最后状态：' + JSON.stringify(last));
  }

  async pollScore(timeout = DEFAULTS.submitTimeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        await this.ensureHelper();
        const r = await this.cdp.evaluate('window.__MQ.score()');
        if (r && r.hasScorePage) {
          const parsed = parseScoreText(r.raw);
          if (parsed) return { ...r, ...parsed };
        }
      } catch { /* 页面还在跳转，继续等 */ }
      await sleep(600);
    }
    return null;
  }
}

/** "70.00/100.00" → {score:70,total:100}，解析不了返回 null */
function parseScoreText(raw) {
  const m = String(raw || '').match(/([\d.]+)\s*\/\s*([\d.]+)/);
  if (!m) return null;
  const score = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isFinite(score) || !Number.isFinite(total) || total <= 0) return null;
  return { score, total };
}

/**
 * 整卷指纹：把每题「题型 + 题干」串起来取个稳定哈希。
 * 用途：跨次运行对比同一 quiz_id 的卷子有没有变（换题、乱序）。
 * 注意：只用于"发现变化"，不参与决定答案落位——落位始终靠题库顺序。
 */
function paperFingerprint(probe) {
  const s = (probe || []).map((p) => p.type + ':' + (p.stem || '')).join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/* ------------------------------------------------------- 题干指纹（漂移检测） */

/**
 * 题干归一化：NFKC + 去掉所有空白与零宽字符 + 转小写。
 *
 * 为什么值得单独做：这一路借鉴的是 jsaq 上游用 questionId 做稳定主键的思路。
 * 我们拿不到平台的 questionId，但题干本身就是稳定标识——
 * 只要归一化足够狠（空白、零宽、全半角差异都吃掉），同一道题的指纹就恒定。
 */
function normalizeStem(s) {
  let t = String(s == null ? '' : s);
  try { t = t.normalize('NFKC'); } catch { /* 老运行时没有 normalize */ }
  return t.replace(/[\s\u00a0\u1680\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff]+/g, '').toLowerCase();
}

/** 单题题干指纹（FNV-1a，8 位十六进制） */
function stemHash(s) {
  const t = normalizeStem(s);
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function pageStemHashes(probe) {
  return (probe || []).map((p) => stemHash(p.stem));
}

/**
 * 卷面漂移检测：和上次 --learn 记下的指纹比。
 * 返回 null 表示一致；否则返回差异详情。
 * 注意按 quiz_id 存，不按单元号——单元号会变，quiz_id 不会。
 */
function checkDrift(stores, quizId, probe) {
  const saved = stores && stores[String(quizId)];
  if (!saved || !Array.isArray(saved.stems)) return null;
  const now = pageStemHashes(probe);
  if (saved.stems.length !== now.length) {
    return { reason: '题数变化', saved: saved.stems.length, now: now.length, diff: [] };
  }
  const diff = [];
  for (let i = 0; i < now.length; i++) {
    if (now[i] !== saved.stems[i]) diff.push(i + 1);
  }
  if (!diff.length) return null;
  return { reason: '题干变化', saved: saved.stems.length, now: now.length, diff };
}

function loadStems(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch { return {}; }
}

function saveStems(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

/* ------------------------------------------------------------- 答案库与计划 */

function loadBank(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function unitOrder(bank) {
  return Object.keys(bank.units)
    .filter((k) => /^\d+$/.test(k))
    .sort((a, b) => Number(a) - Number(b));
}

/**
 * 把 answer_bank 的一个单元 + 页面实际探测结果，编译成填写计划。
 * 关键校验：题库的题型序列必须和页面一致，否则整单元放弃（宁可不动，不能乱填）。
 */
function buildPlan(bankUnit, probe) {
  const items = bankUnit.items;
  const problems = [];

  if (items.length !== probe.length) {
    problems.push(`题数不一致：题库 ${items.length} 题，页面 ${probe.length} 题`);
  }
  const plan = [];
  const n = Math.min(items.length, probe.length);
  for (let i = 0; i < n; i++) {
    const b = items[i];
    const p = probe[i];
    if (b.type !== p.type) {
      problems.push(`第 ${b.q} 题题型不一致：题库 ${b.type}，页面 ${p.type}`);
      continue;
    }
    plan.push({ no: p.no, q: b.q, type: b.type, value: String(b.a) });
  }
  return { plan, problems };
}

/* ----------------------------------------------------------------- 主流程 */

async function runUnit(page, bank, unit, opts) {
  const bu = bank.units[unit];
  const result = {
    unit,
    quizId: bu.quiz_id,
    startedAt: new Date().toISOString(),
    status: 'unknown',
    filled: 0,
    verified: 0,
    score: null,
    total: null,
    wrong: [],
    notes: [],
  };

  if (!bu.quiz_id) {
    result.status = 'skipped';
    result.notes.push('answer_bank 里该单元没有 quiz_id，无法定位答题页');
    return result;
  }

  const url = quizUrl(bu.quiz_id);
  log(`— Unit ${unit}：${url}`);
  await page.goto(url);

  try {
    await page.pollQuizReady(DEFAULTS.readyTimeout, bu.quiz_id);
  } catch (e) {
    result.status = 'blocked';
    result.notes.push(e.message);
    return result;
  }

  const probe = await page.call('probe()');
  result.detected = probe.map((p) => `${p.no}:${p.type}`).join(' ');
  result.paperSig = paperFingerprint(probe);
  result.firstStem = String((probe[0] && probe[0].stem) || '').slice(0, 60);
  vlog('  卷面指纹 ' + result.paperSig);

  // --learn：只记录题干指纹，不填、不交。用于给「卷面漂移检测」建基线。
  if (opts.learn) {
    const key = String(bu.quiz_id);
    opts.stores[key] = {
      unit,
      savedAt: new Date().toISOString(),
      count: probe.length,
      stems: pageStemHashes(probe),
    };
    saveStems(opts.stems, opts.stores);
    result.status = 'learned';
    result.notes.push(`已记录 ${probe.length} 题题干指纹 → ${path.basename(opts.stems)}`);
    log(`  ✓ 已记录卷面指纹（${probe.length} 题）`);
    return result;
  }

  // 卷面漂移检测：和上次 --learn 的基线比（按 quiz_id 存，不按单元号）
  const drift = checkDrift(opts.stores, bu.quiz_id, probe);
  if (drift) {
    result.status = 'paper-changed';
    result.notes.push(
      `卷面与记录不一致（${drift.reason}）：基线 ${drift.saved} 题 / 现在 ${drift.now} 题` +
      (drift.diff.length ? `，不一致题号 ${drift.diff.join(',')}` : '')
    );
    log('  ✗ 卷面和基线不一致，拒绝填写（确认是换题了，就跑 --learn 重新记录）');
    return result;
  }

  const { plan, problems } = buildPlan(bu, probe);
  if (problems.length) {
    result.status = 'mismatch';
    result.notes.push(...problems);
    // 逐题翻页模式：一次只渲染 1 题，必须点「下一题」才能看到后面的题。
    // 本课程实测是整卷同页渲染，所以这里只做识别与提示，不猜着填。
    if (probe.length === 1 && bu.items.length > 1) {
      result.notes.push('页面只有 1 题，疑似「逐题翻页」模式：当前脚本按整卷同页设计，不适用于此模式');
    }
    log('  ✗ 题库与页面不匹配，放弃本单元（不填、不交）');
    for (const p of problems) log('    - ' + p);
    return result;
  }

  log(`  页面 ${probe.length} 题，按题库生成 ${plan.length} 条填写计划`);

  const filled = await page.call(`fill(${JSON.stringify(plan)}, ${opts.pace})`);
  result.filled = filled.filter((f) => f.ok).length;
  const badFill = filled.filter((f) => !f.ok);
  if (badFill.length) {
    result.notes.push('填写失败：' + badFill.map((f) => `Q${f.no}(${f.why || f.got})`).join(', '));
  }
  // 靠合成鼠标事件才选中的题：说明该页不认 el.click()，值得记下来
  const hardUsed = filled.filter((f) => f.how === 'hard');
  if (hardUsed.length) {
    result.notes.push(`${hardUsed.length} 题靠合成鼠标事件才选中：Q${hardUsed.map((f) => f.no).join(',Q')}`);
    log(`  ⚠ ${hardUsed.length} 题需要合成鼠标事件（mousedown/mouseup）才选中`);
  }

  await sleep(700);
  const back = await page.call(`readback(${JSON.stringify(plan)})`);
  result.verified = back.filter((b) => b.ok).length;
  const badRead = back.filter((b) => !b.ok);
  if (badRead.length) {
    result.notes.push('回读不符：' + badRead.map((b) => `Q${b.no}=${b.got}`).join(', '));
    log(`  ⚠ 回读 ${result.verified}/${plan.length}，有不符项`);
    for (const b of badRead) log(`    Q${b.no} 期望 ${plan.find((p) => p.no === b.no).value} 实际 "${b.got}"`);
  } else {
    log(`  ✓ 回读全部一致 ${result.verified}/${plan.length}`);
  }

  if (!opts.submit) {
    result.status = badRead.length ? 'verified-with-diff' : 'ready';
    result.notes.push('dry-run：未提交');
    return result;
  }

  if (badRead.length) {
    result.status = 'refused-submit';
    result.notes.push('回读有差异，拒绝提交（避免浪费一次机会）');
    log('  ✗ 回读不一致，为避免浪费机会，不提交');
    return result;
  }

  // ---- 提交（红线：IL-02 单元测验永不自动提交）----
  // 入口处已拒绝 --submit（不启动浏览器/不导航）；这里再走 SafetyGate 硬拒绝：
  // unitQuiz=true 时规则恒拒绝，act 不会调用下面的点击代码。保留代码只是为了
  // 让“提交路径必须经过 SafetyGate”在实现层也成立（ADR-0007 §8）。
  const submitGate = createSafetyGate({
    log: (ev) => {
      if (ev && ev.type === 'safety.blocked') log(`  ✗ 安全联锁拒绝（${ev.ruleId}）：${ev.reason}`);
    },
  });
  const gateResult = await submitGate.act(ACTIONS.QUIZ_SUBMIT, { unitQuiz: true }, async () => {
    page.autoAcceptDialogs = true;
    try {
      const clicked = await page.call('clickSubmit()');
      if (!clicked.ok) {
        result.status = 'submit-failed';
        result.notes.push('找不到提交按钮');
        return result;
      }
      log('  已点击「' + clicked.text + '」，等待弹窗/成绩页');
      await sleep(1200);

      // 先处理自定义 DOM 弹窗
      const dlg = await page.call('clickDomDialog()');
      if (dlg.ok) log('  确认弹窗 → 点击「' + dlg.text + '」');

      const score = await page.pollScore(DEFAULTS.submitTimeout);
      if (!score) {
        result.status = 'submit-unknown';
        result.notes.push('提交后未读到成绩页');
        return result;
      }
      result.score = score.score;
      result.total = score.total;
      result.scoreRaw = score.raw;
      result.status = 'submitted';
      result.wrong = score.per
        .filter((p) => p.hasDetail && p.icon === 'wrong')
        .map((p) => p.no);
      log(`  ✓ 本次得分 ${score.raw || score.score + '/' + score.total}` +
        (result.wrong.length ? `，判错题：${result.wrong.join(', ')}` : ''));
    } finally {
      page.autoAcceptDialogs = false;
    }
    return result;
  });

  if (gateResult && gateResult.blocked) {
    result.status = 'awaiting-human';
    result.notes.push(gateResult.reason || '单元测验不自动提交，已禁用（IL-02）');
    return result;
  }
  return result;
}

function printSummary(results) {
  console.log('\n' + '='.repeat(72));
  console.log('汇总');
  console.log('='.repeat(72));
  console.log('单元 | 状态            | 填/验    | 得分    | 判错题');
  console.log('-----+-----------------+----------+---------+---------------');
  for (const r of results) {
    const fv = `${r.filled}/${r.verified}`.padEnd(8);
    const sc = r.score != null ? `${r.score}/${r.total}` : '-';
    console.log(
      String(r.unit).padStart(4) + ' | ' +
      String(r.status).padEnd(15) + ' | ' +
      fv + ' | ' +
      String(sc).padEnd(7) + ' | ' +
      (r.wrong.length ? r.wrong.join(',') : '')
    );
  }
  const notes = results.filter((r) => r.notes.length);
  if (notes.length) {
    console.log('\n备注：');
    for (const r of notes) for (const n of r.notes) console.log(`  Unit ${r.unit}: ${n}`);
  }
  const scored = results.filter((r) => r.score != null);
  if (scored.length) {
    const avg = scored.reduce((a, r) => a + (r.score / r.total) * 100, 0) / scored.length;
    console.log(`\n本次实测平均：${avg.toFixed(1)}（${scored.length} 个单元）`);
  }
}

async function main() {
  const bank = loadBank(OPT.bank);
  const units = OPT.only || unitOrder(bank);
  OPT.stores = loadStems(OPT.stems);

  log('模式：' + (OPT.learn ? '学习卷面指纹（只记录，不填不交）' : '预演（只填不交）'));
  if (OPT.mock) log('目标：离线模拟站 ' + OPT.mock);

  // 1) 浏览器
  if (OPT.syncProfile) syncProfile(OPT.profile);

  let launched = false;
  if (await portUp(OPT.port)) {
    log('检测到已开的调试端口 ' + OPT.port + '，直接复用');
  } else if (OPT.login) {
    await launchEdge({ port: OPT.port, profile: OPT.profile, headless: false });
    launched = true;
    if (!(await waitPort(OPT.port))) {
      console.error('调试端口没起来，请改用：powershell -File start_browser.ps1');
      process.exit(1);
    }
    log('已开窗。请在弹出的 Edge 里登录中国大学MOOC，登录完回到这里按回车继续…');
    await new Promise((r) => process.stdin.once('data', r));
  } else if (OPT.launch) {
    await launchEdge({ port: OPT.port, profile: OPT.profile, headless: OPT.headless });
    launched = true;
    if (!(await waitPort(OPT.port))) {
      console.error('调试端口没起来。建议改用 PowerShell 启动：');
      console.error('  powershell -File start_browser.ps1');
      process.exit(1);
    }
  } else {
    // 默认不自己拉浏览器：从 Node 子进程拉起 Edge 在本机会秒崩，
    // 而项目自带的 fix_cdp_cookies.ps1 会先杀进程、再拷 Cookie、再带
    // --restore-last-session 启动，可靠得多。
    console.error(`调试端口 ${OPT.port} 没开。先运行项目自带的：`);
    console.error('  powershell -File fix_cdp_cookies.ps1');
    console.error('（这个脚本会关 Edge → 拷 Cookie/Local State → 带 --user-data-dir=D:\\EdgeCDP\\Data 重启）');
    process.exit(1);
  }

  // 2) 连接
  let cdp;
  try {
    cdp = await attach(OPT.port, OPT.mock || 'icourse163');
  } catch (e) {
    console.error('连不上浏览器调试端口：' + e.message);
    console.error('端口开着但不响应，通常是浏览器处于半死状态。');
    console.error('处理：关掉自动化浏览器窗口，重新运行 start_browser.ps1');
    process.exit(1);
  }
  const page = new Page(cdp);

  // 3) 登录检测（用真实信号，不猜文本）
  if (!OPT.mock) {
    try {
      await page.ensureHelper();
      await page.goto(`${COURSE.base}/learn/${COURSE.learn}?tid=${COURSE.tid}`);
      await sleep(1500);
      const st = await page.call('loginState()');
      if (st && st.state === 'logged-out') {
        console.error('');
        console.error('这个浏览器没有登录 —— 页面上还挂着「登录 | 注册」按钮。');
        console.error('处理办法（三选一）：');
        console.error(`  1) 切到端口 ${OPT.port} 那个 Edge 窗口，手动登录（扫码即可），登录后重跑本命令`);
        console.error('  2) 从日常配置导入登录态：powershell -File start_browser.ps1 -SyncProfile');
        console.error('  3) 开一个能登录的窗口：node auto_quiz.mjs --login');
        process.exit(1);
      }
      if (st && st.state === 'unknown') {
        log('登录态未知（' + st.evidence + '），继续尝试；若后续报未登录，请在该窗口登录一次');
      } else {
        log('登录状态：已登录（' + (st && st.evidence) + '）');
      }
    } catch (e) {
      log('登录检测跳过：' + e.message);
    }
  }

  // 4) 逐单元执行
  const results = [];
  for (const unit of units) {
    try {
      results.push(await runUnit(page, bank, unit, OPT));
    } catch (e) {
      results.push({
        unit, quizId: bank.units[unit]?.quiz_id, status: 'error',
        filled: 0, verified: 0, score: null, total: null, wrong: [],
        notes: [e.message],
      });
    }
    if (unit !== units[units.length - 1]) {
      log('  （单元间停顿 2s，避免触发并发限制）');
      await sleep(2000);
    }
  }

  // 5) 落盘 + 汇总
  const payload = { ranAt: new Date().toISOString(), mode: 'dry-run', results };
  fs.writeFileSync(OPT.log, JSON.stringify(payload, null, 2), 'utf8');
  printSummary(results);
  log('明细已写入 ' + OPT.log);

  if (launched && !OPT.login) log('提示：自动化浏览器是独立 profile，可随时关掉。');
  cdp.close();
  process.exit(0);
}

/**
 * --selftest：不碰任何答题页，只验证「端口 → CDP → 注入脚本」这条链路。
 * 换机器 / 换浏览器版本后先跑它，比直接跑全自动安全得多。
 */
async function selftest() {
  const steps = [];
  const step = (name, ok, detail = '') => {
    steps.push({ name, ok, detail });
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '   [' + detail + ']' : ''}`);
  };

  console.log('\n自检：CDP 链路\n');

  const up = await portUp(OPT.port);
  step(`调试端口 ${OPT.port} 可访问`, up);
  if (!up) {
    console.log('\n  端口没开。先运行：powershell -File start_browser.ps1');
    return 1;
  }

  let ver = null;
  try {
    ver = await (await fetch(`http://127.0.0.1:${OPT.port}/json/version`)).json();
    step('读取 /json/version', true, ver.Browser);
  } catch (e) {
    step('读取 /json/version', false, e.message);
  }

  let cdp = null;
  try {
    cdp = await attach(OPT.port, OPT.mock || 'icourse163');
    step('WebSocket 连接 + Page/Runtime 启用', true);
  } catch (e) {
    step('WebSocket 连接', false, e.message);
    return 1;
  }

  try {
    const v = await cdp.evaluate('1+1', { awaitPromise: false });
    step('Runtime.evaluate 往返', v === 2, String(v));
  } catch (e) {
    step('Runtime.evaluate 往返', false, e.message);
  }

  try {
    const url = await cdp.evaluate('location.href', { awaitPromise: false });
    step('读取当前页面 URL', typeof url === 'string', String(url).slice(0, 80));
  } catch (e) {
    step('读取当前页面 URL', false, e.message);
  }

  try {
    const page = new Page(cdp);
    await page.ensureHelper();
    const ok = await cdp.evaluate('typeof window.__MQ === "object" && window.__MQ.__v === 3', { awaitPromise: false });
    step('注入页面助手 __MQ', ok === true);
    const n = await page.call('items().length');
    step('页面助手可调用（读题容器数量）', typeof n === 'number', `${n} 个 .u-questionItem`);
  } catch (e) {
    step('注入页面助手 __MQ', false, e.message);
  }

  cdp.close();
  const bad = steps.filter((s) => !s.ok).length;
  console.log(`\n${bad ? '自检未通过：' + bad + ' 项失败' : '自检全部通过'}`);
  return bad ? 1 : 0;
}

/* ----------------------------------------------------------------- 入口 */

const isMain = process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  // IL-02 / ADR-0002 / ADR-0007 §8：--submit 启动前硬拒绝（不启动浏览器、不导航）。
  if (OPT.submit) {
    console.error('✗ --submit 已禁用：单元测验不自动提交，已禁用（ADR-0002 / IL-02）。');
    console.error('  请用默认 dry-run 只填不交，由人工核对后在页面提交。');
    process.exit(2);
  }
  if (process.argv.includes('--selftest')) {
    selftest().then((code) => process.exit(code)).catch((e) => {
      console.error('自检异常：' + (e.stack || e.message));
      process.exit(1);
    });
  } else {
    main().catch((e) => {
      // 括号必须写清：'前缀' + e.stack || e.message 会因字符串恒真而丢信息
      console.error('致命错误：' + (e.stack || e.message));
      process.exit(1);
    });
  }
}

export { buildPlan, unitOrder, loadBank, parseScoreText, paperFingerprint, normalizeStem, stemHash, checkDrift, loadStems, saveStems, quizUrl, CDP, Page, INPAGE };
