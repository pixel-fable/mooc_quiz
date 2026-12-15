/**
 * 通用：按题干匹配填某单元（不按题号、不按字母）
 * 用法: node tools/fill_by_stem.mjs <unit> <dumpTag>
 *   dumpTag 指 artifacts/_ans_<dumpTag>.json（旧答卷，含题干+选项原文）
 * 判断：A=对(第1项) / B=错(第2项)；单选：按答案选项原文匹配
 * 前提：单元测验必须由人工先在页面勾选协议并点开始（IL-01 / ADR-0007 §8）。
 *       本工具只填不交；题块不在时提示人工先开始并退出，绝不自动开始。
 */
import fs from 'node:fs';

const unit = process.argv[2];
const tag = process.argv[3];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '')
  .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  .replace(/[’'`]/g, "'")
  .replace(/[^a-zA-Z0-9' ]/g, ' ')
  .replace(/\s+/g, ' ').trim().toLowerCase();
const toks = s => norm(s).split(' ').filter(Boolean);

const old = JSON.parse(fs.readFileSync(`artifacts/_ans_${tag}.json`, 'utf8'));
const bank = JSON.parse(fs.readFileSync('answer_bank.json', 'utf8'));
const items = bank.units[unit].items;
const byQ = Object.fromEntries(items.map(x => [Number(x.q), String(x.a)]));
const qid = bank.units[unit].quiz_id;

const idx = {};
for (const x of old) {
  const q = Number(x.q);
  const opts = {};
  for (const o of x.opts || []) { const m = /^([A-D])\s*([\s\S]*)$/.exec(o); if (m) opts[m[1]] = m[2].trim(); }
  const letter = byQ[q];
  const answerText = opts[letter] || '';
  idx[norm(x.stem)] = { q, opts, letter, answerText, judge: !answerText };
}
console.log(`U${unit} 题库条目 ${Object.keys(idx).length}（dump=${tag}）`);

const BASE = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';
const tabs = (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter(t => t.type === 'page');
const tab = tabs.find(t => /icourse163/.test(t.url));
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }); return r.result && r.result.result ? r.result.result.value : undefined; };
// IL-01 / ADR-0007 §8：本工具不勾协议、不点开始按钮，单元测验必须先由人工在页面上开始。

// 进答题页（只导航，不自动开始）
if (!String(await ev('location.href')).includes(String(qid))) {
  await send('Page.navigate', { url: BASE });
  await sleep(8000);
  await ev(`location.hash = '#/learn/quiz?id=${qid}'; 1`);
  await sleep(8000);
}
// 题块不在时只等待渲染，绝不自动点开始；等不到就提示人工先开始并退出。
let n = 0;
for (let i = 0; i < 8 && !n; i++) {
  n = await ev('document.querySelectorAll(".u-questionItem").length');
  if (!n) await sleep(1000);
}
if (!n) {
  console.error('需人工先开始：本工具不自动勾协议、不点开始按钮（IL-01 / ADR-0007 §8）。');
  console.error('请人工在页面先勾选协议并点开始，看到题目后重跑本命令。');
  ws.close();
  process.exit(1);
}
console.log('题块:', n);

const blocks = JSON.parse(String(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.u-questionItem')).map((b,i)=>{
  const lis=[].slice.call(b.querySelectorAll('li'));
  return { pos:i+1, stem:((b.querySelector('.j-richTxt')||{}).innerText||'').replace(/\\s+/g,' ').trim(),
    opts: lis.map(li=>((li.querySelector('.optionCnt')||li).innerText||'').replace(/\\s+/g,' ').trim()) };
}))`)));

let hit = 0, miss = 0, bad = 0;
for (const b of blocks) {
  let key = norm(b.stem);
  let e = idx[key];
  if (!e) {
    let best = 0, bk = null; const bt = new Set(toks(b.stem));
    for (const k of Object.keys(idx)) {
      const kt = toks(k); let inter = 0; kt.forEach(x => { if (bt.has(x)) inter++; });
      const sc = bt.size ? inter / bt.size : 0; if (sc > best) { best = sc; bk = k; }
    }
    if (best >= 0.85) e = idx[bk];
  }
  if (!e) { miss++; console.log(`pos${b.pos} ✗ 题干没匹配到 | ${b.stem.slice(0, 55)}`); continue; }
  hit++;
  let target = -1;
  if (e.answerText) {
    const w = norm(e.answerText);
    target = b.opts.findIndex(o => norm(o) === w);
    if (target < 0) {
      const wt = new Set(w.split(' ')); let best = 0;
      b.opts.forEach((o, k) => { const ot = new Set(toks(o)); let inter = 0; wt.forEach(x => { if (ot.has(x)) inter++; });
        const sc = inter / Math.max(1, wt.size); if (sc > best) { best = sc; target = k; } });
      if (best < 0.6) target = -1;
    }
  } else {
    target = (e.letter === 'A' || e.letter === 'T') ? 0 : 1;
  }
  if (target < 0) { bad++; console.log(`pos${b.pos}(库Q${e.q}) ✗ 选项没命中 | ${b.opts.join(' / ').slice(0, 90)}`); continue; }
  await ev(`(() => { const b=document.querySelectorAll('.u-questionItem')[${b.pos-1}]; const li=b.querySelectorAll('li')[${target}];
    const inp=li.querySelector('input[type=radio]'); (inp||li).click(); return 1; })()`);
  await sleep(110);
  console.log(`pos${b.pos} → 库Q${e.q} 第${target+1}项${e.answerText ? '' : '（判断' + ((e.letter === 'A' || e.letter === 'T') ? '对' : '错') + '）'}`);
}

const rb = JSON.parse(String(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.u-questionItem')).map((b,i)=>{
  const ck=b.querySelector('input[type=radio]:checked'); let l=''; if(ck){const li=ck.closest('li'); const p=li.querySelector('.optionPos'); l=p?p.innerText.replace(/\\W/g,''):'';}
  return {pos:i+1, letter:l}; }))`)));
const empty = rb.filter(r => !r.letter).length;
console.log(`\n命中 ${hit} / 未命中 ${miss} / 选项没命中 ${bad} / 仍空 ${empty}`);
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(`artifacts/_u${unit}_stem.png`, Buffer.from(shot.result.data, 'base64'));
ws.close();

