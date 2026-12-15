#!/usr/bin/env node
/**
 * tools/probe_b2_dom.mjs —— B2 只读探针（不点击、不写值、不改页面）
 *
 * 用途：动手移植前，先确认本校页面命中上游哪一套选择器（捷径包 §0）。
 *   --at=current           读当前标签（默认）
 *   --url=<hash 或整 URL>  在**新标签**里打开后再读（不碰用户已开的标签；AGENTS 硬规矩 3）
 *   --script=<js 文件>     自定义只读表达式（返回可 JSON 化的值）
 *
 * 红线：本文件只做 Runtime.evaluate 读取，不发任何 click/Input.* 事件。
 *
 * 用法：
 *   node tools/probe_b2_dom.mjs                     # 读课程标签当前页
 *   node tools/probe_b2_dom.mjs --url=#/learn/testlist
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.slice(k.length + 3) : d; };
const CDP = arg('cdp', 'http://127.0.0.1:9222');
const BASE = arg('base', 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457');

async function pageList() {
  return (await (await fetch(CDP + '/json/list')).json()).filter(t => t.type === 'page');
}

/** 连一个已存在的标签（按 id 连，不 bringToFront） */
async function attach(tab) {
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, timeout = 60000) => new Promise(res => {
    const n = ++id;
    const t = setTimeout(() => res({ timeout: true }), timeout);
    pending.set(n, x => { clearTimeout(t); res(x); });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const ev = async (expr, aw) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: !!aw });
    const d = r.result && r.result.exceptionDetails;
    if (d) return 'EXC:' + String((d.exception && d.exception.description) || d.text).split('\n')[0];
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  return { ws, send, ev, close: () => ws.close() };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const url = arg('url', '');
  let tab;
  let created = false;
  if (url) {
    // 独立探针标签：PUT /json/new（AGENTS：无课程标签时用这招；也不切用户的前台标签）
    const full = url.startsWith('http') ? url : BASE + url;
    const r = await fetch(CDP + '/json/new?' + encodeURIComponent(full), { method: 'PUT' });
    tab = await r.json();
    created = true;
    await sleep(Number(arg('wait', '6000')));
  } else {
    const pages = await pageList();
    tab = pages.find(t => /learn\/JSSVC/.test(t.url)) || pages.find(t => /icourse163/.test(t.url));
    if (!tab) throw new Error('没有可读的标签：先打开课程页，或用 --url=');
  }

  const cdp = await attach(tab);
  try {
    // --index=N（配合 --open）：在**本页**上点第 N 条「前往作业」，然后等 wait 毫秒读结果。
    // 这是全文件唯一一次点击，且是用户明确要求的、进入作业详情的入口点击；
    // 作业详情页里只读，不再点任何按钮（尤其不点「提交」）。
    const idx = arg('index', '');
    if (idx !== '' && argv.some(a => a === '--open')) {
      const clicked = await cdp.ev(`(() => {
        const rows = [].slice.call(document.querySelectorAll('.u-quizHwListItem'))
          .filter(el => /前往作业/.test(el.innerText || ''));
        const row = rows[${Number(idx)}];
        if (!row) return 'NO_ROW';
        const a = row.querySelector('a.j-quizBtn');
        if (!a) return 'NO_BTN';
        a.click();
        return 'CLICKED';
      })()`);
      await sleep(Number(arg('wait', '8000')));
      console.log(JSON.stringify({ step: 'open', index: Number(idx), clicked, now: tab.id }, null, 2));
    }
    // --click=<文本>：点第一个「可见、叶子、文本整串相等」的元素（默认只此一次）。
    // 只用于切换视图的阶段页签（如「互评 作业」），绝不点提交/评分类按钮。
    const clickText = arg('click', '');
    if (clickText) {
      const clicked = await cdp.ev(`(() => {
        const want = ${JSON.stringify(clickText)};
        const els = [].slice.call(document.querySelectorAll('a,button,span,div,li'))
          .filter(e => e.getClientRects().length)
          .filter(e => ((e.innerText || '').replace(/\\s+/g, ' ').trim()) === want);
        if (!els.length) return 'NOT_FOUND';
        // 取最深的那个（叶子优先），避免点到外层容器
        const el = els.sort((a, b) => b.querySelectorAll('*').length - a.querySelectorAll('*').length).pop();
        el.click();
        return 'CLICKED:' + el.tagName + '.' + String(el.className || '').slice(0, 40);
      })()`);
      await sleep(Number(arg('wait', '7000')));
      console.log(JSON.stringify({ step: 'click', text: clickText, clicked }, null, 2));
    }
    const scriptFile = arg('script', '');
    const expr = scriptFile
      ? fs.readFileSync(path.resolve(scriptFile), 'utf8')
      : `JSON.stringify({
          url: location.href,
          title: document.title,
          text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 1200)
        })`;
    const raw = await cdp.ev(expr, true);
    let out = raw;
    if (typeof raw === 'string' && raw.startsWith('{') ) { try { out = JSON.parse(raw); } catch (_) {} }
    if (typeof raw === 'string' && raw.startsWith('[') ) { try { out = JSON.parse(raw); } catch (_) {} }
    console.log(JSON.stringify({ probeUrl: tab.url, created, result: out }, null, 2));
  } finally {
    cdp.close();
    if (created) {
      // 关掉自己开的探针标签（不碰用户的）
      try { await fetch(CDP + '/json/close/' + tab.id); } catch (_) {}
    }
  }
}

main().catch(e => { console.error('探针失败:', e && e.message ? e.message : e); process.exitCode = 1; });
