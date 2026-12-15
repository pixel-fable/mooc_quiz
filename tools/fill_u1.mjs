/**
 * 在你当前打开的课程标签上，一次性把 U1 填完（按选项原文匹配，判断题按对/错）
 * 不点提交。
 * 前提：单元测验必须由人工先在页面勾选协议并点开始（IL-01 / ADR-0007 §8）。
 *       题块不在时提示人工先开始并退出，绝不自动开始。
 */
import fs from 'node:fs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const BASE = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';
const QID = '1258947393';

const txt = JSON.parse(fs.readFileSync('artifacts/_u1_text_answers.json', 'utf8'));
const bank = JSON.parse(fs.readFileSync('answer_bank.json', 'utf8'));
const judge = Object.fromEntries(bank.units['1'].items.map(x => [Number(x.q), String(x.a)]));
const want = {};
for (const t of txt) if (t.text) want[t.q] = t.text;
const norm = s => String(s || '').replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  .replace(/[^a-zA-Z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

const tabs = (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter(t => t.type === 'page');
const tab = tabs.find(t => /icourse163/.test(t.url));
console.log('用标签:', tab.url.slice(0, 90));
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }); return r.result && r.result.result ? r.result.result.value : undefined; };
// IL-01 / ADR-0007 §8：本工具不勾协议、不点开始按钮，单元测验必须先由人工在页面上开始。

// 1) 进 U1 答题页（只导航，不自动开始）
if (!String(await ev('location.href')).includes(QID)) {
  await send('Page.navigate', { url: BASE });
  await sleep(8000);
  await ev(`location.hash = '#/learn/quiz?id=${QID}'; 1`);
  await sleep(8000);
}
// 2) 题块不在时只等待渲染，绝不自动点开始；等不到就提示人工先开始并退出。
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

// 3) 逐题填
for (let q = 1; q <= 20; q++) {
  if (want[q]) {
    const r = await ev(`(() => {
      const b = document.querySelectorAll('.u-questionItem')[${q - 1}];
      const lis = [].slice.call(b.querySelectorAll('li'));
      const texts = lis.map(li => ((li.querySelector('.optionCnt') || li).innerText || '').replace(/\\s+/g, ' ').trim());
      const nrm = s => String(s||'').replace(/[^a-zA-Z0-9' ]/g,' ').replace(/\\s+/g,' ').trim().toLowerCase();
      const w = nrm(${JSON.stringify(want[q])});
      const toks = s => new Set(nrm(s).split(' ').filter(Boolean));
      const wt = toks(${JSON.stringify(want[q])});
      let idx = texts.findIndex(t => nrm(t) === w);
      if (idx < 0) idx = texts.findIndex(t => { const x = nrm(t); return x.length > 3 && (x.includes(w) || w.includes(x)); });
      let score = 1;
      if (idx < 0) {
        let best = 0;
        texts.forEach((t, k) => {
          const tt = toks(t); let inter = 0;
          wt.forEach(x => { if (tt.has(x)) inter++; });
          const sc = wt.size ? inter / wt.size : 0;
          if (sc > best) { best = sc; idx = k; }
        });
        score = best;
        if (best < 0.5) idx = -1;
      }
      if (idx >= 0) { const inp = lis[idx].querySelector('input[type=radio]'); (inp || lis[idx]).click(); }
      return JSON.stringify({ idx, score, texts });
    })()`);
    const i = JSON.parse(String(r));
    console.log(`Q${q} ${i.idx >= 0 ? `✓ 第${i.idx + 1}项 (score ${i.score.toFixed(2)})` : '✗ 没命中'} | ${String(want[q]).slice(0, 40)}`);
    if (i.idx < 0) console.log('    页面选项:', JSON.stringify(i.texts).slice(0, 220));
  } else {
    const idx = judge[q] === 'A' ? 0 : 1;
    await ev(`(() => { const b = document.querySelectorAll('.u-questionItem')[${q - 1}];
      const li = b.querySelectorAll('li')[${idx}]; const inp = li.querySelector('input[type=radio]');
      (inp || li).click(); return 1; })()`);
    console.log(`Q${q} 判断←${judge[q] === 'A' ? '对' : '错'}`);
  }
  await sleep(150);
}

// 4) 核对：每题的选中项文本
const rb = JSON.parse(String(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.u-questionItem')).map((b,i)=>{
  const ck=b.querySelector('input[type=radio]:checked'); let t='', l='';
  if(ck){const li=ck.closest('li'); t=((li.querySelector('.optionCnt')||li).innerText||'').replace(/\\s+/g,' ').trim();
    const p=li.querySelector('.optionPos'); l=p?p.innerText.replace(/\\W/g,''):'';}
  return {q:i+1, chosen:t, letter:l}; }))`)));
let bad = 0;
for (const r of rb) {
  if (want[r.q]) {
    if (norm(r.chosen) !== norm(want[r.q])) { bad++; console.log(`  ✗ Q${r.q} 选了「${r.chosen.slice(0,40)}」应为「${want[r.q].slice(0,40)}」`); }
  } else {
    const exp = judge[r.q] === 'T' ? 'A' : 'B';
    if (r.letter !== exp) { bad++; console.log(`  ✗ Q${r.q} 判断选了 ${r.letter} 应为 ${exp}`); }
  }
}
console.log(bad ? `\n不一致 ${bad} 题` : '\n20 题全部核对一致，可以提交');
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync('artifacts/_u1_ready.png', Buffer.from(shot.result.data, 'base64'));
ws.close();
