/**
 * U1 按题干匹配填写：题干→库里那条→选它的答案文本（判断题按 对/错）
 * 不提交。填完逐题核对。
 */
import fs from 'node:fs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '')
  .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  .replace(/[’'`]/g, "'")
  .replace(/[^a-zA-Z0-9' ]/g, ' ')
  .replace(/\s+/g, ' ').trim().toLowerCase();
const toks = s => new Set(norm(s).split(' ').filter(Boolean));

// 旧答卷(attempt-a) 提供 题干 + 选项原文；库给最终字母
const old = JSON.parse(fs.readFileSync('artifacts/_ans_uu1a.json', 'utf8'));
const bank = JSON.parse(fs.readFileSync('answer_bank.json', 'utf8'));
const bankLetter = Object.fromEntries(bank.units['1'].items.map(x => [Number(x.q), String(x.a)]));

const idx = {};
for (const x of old) {
  const q = Number(x.q);
  const opts = {};
  for (const o of x.opts || []) {
    const m = /^([A-D])\s*([\s\S]*)$/.exec(o);
    if (m) opts[m[1]] = m[2].trim();
  }
  const letter = bankLetter[q];
  const isJudge = Object.keys(opts).length === 0 || (x.opts || []).length <= 2 && /^[AB]$/.test(letter) && !opts[letter];
  idx[norm(x.stem)] = { q, stem: x.stem, opts, letter, answerText: opts[letter] || '', judge: !opts[letter] };
}
console.log('题库条目:', Object.keys(idx).length);

const tabs = (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter(t => t.type === 'page');
const tab = tabs.find(t => /icourse163/.test(t.url));
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }); return r.result && r.result.result ? r.result.result.value : undefined; };

const blocks = JSON.parse(String(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.u-questionItem')).map((b,i)=>{
  const lis=[].slice.call(b.querySelectorAll('li'));
  return { pos:i+1,
    stem:((b.querySelector('.j-richTxt')||{}).innerText||'').replace(/\\s+/g,' ').trim(),
    opts: lis.map(li=>((li.querySelector('.optionCnt')||li).innerText||'').replace(/\\s+/g,' ').trim()),
    radios: b.querySelectorAll('input[type=radio]').length };
}))`)));
console.log('页面题块:', blocks.length);

let hit = 0, miss = 0, bad = 0;
for (const b of blocks) {
  // 题干匹配
  let key = norm(b.stem);
  let entry = idx[key];
  if (!entry) {
    let best = 0, bk = null;
    const bt = toks(b.stem);
    for (const k of Object.keys(idx)) {
      const kt = toks(k); let inter = 0; kt.forEach(x => { if (bt.has(x)) inter++; });
      const sc = bt.size ? inter / bt.size : 0;
      if (sc > best) { best = sc; bk = k; }
    }
    if (best >= 0.85) entry = idx[bk];
  }
  if (!entry) { miss++; console.log(`pos${b.pos} ✗ 题干匹配不到 | ${b.stem.slice(0, 60)}`); continue; }
  hit++;
  let target = -1, want = '';
  if (entry.answerText) {
    want = norm(entry.answerText);
    target = b.opts.findIndex(o => norm(o) === want);
    if (target < 0) {
      let best = 0;
      b.opts.forEach((o, k) => { const ot = toks(o); let inter = 0; want.split(' ').forEach(x => { if (ot.has(x)) inter++; }); const sc = inter / Math.max(1, want.split(' ').length); if (sc > best) { best = sc; target = k; } });
      if (best < 0.6) target = -1;
    }
  } else {
    target = entry.letter === 'A' ? 0 : 1;  // 判断：A=对 第1项，B=错 第2项
  }
  if (target < 0) { bad++; console.log(`pos${b.pos} (库Q${entry.q}) ✗ 选项找不到 | ${b.opts.join(' / ').slice(0, 100)}`); continue; }
  await ev(`(() => { const b=document.querySelectorAll('.u-questionItem')[${b.pos - 1}]; const li=b.querySelectorAll('li')[${target}];
    const inp=li.querySelector('input[type=radio]'); (inp||li).click(); return 1; })()`);
  await sleep(120);
  console.log(`pos${b.pos} → 库Q${entry.q} 选第${target + 1}项${entry.answerText ? '' : '（判断' + (entry.letter === 'A' ? '对' : '错') + '）'}`);
}

// 核对
const rb = JSON.parse(String(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.u-questionItem')).map((b,i)=>{
  const ck=b.querySelector('input[type=radio]:checked'); let t='', l='';
  if(ck){const li=ck.closest('li'); t=((li.querySelector('.optionCnt')||li).innerText||'').replace(/\\s+/g,' ').trim();
    const p=li.querySelector('.optionPos'); l=p?p.innerText.replace(/\\W/g,''):'';}
  return {pos:i+1, chosen:t, letter:l}; }))`)));
let notChosen = rb.filter(r => !r.letter).length;
console.log(`\n匹配命中 ${hit} / 未命中 ${miss} / 选项找不到 ${bad} / 仍空 ${notChosen}`);
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync('artifacts/_u1_stem.png', Buffer.from(shot.result.data, 'base64'));
ws.close();
