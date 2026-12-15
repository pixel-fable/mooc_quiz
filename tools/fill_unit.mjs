/**
 * 通用填写器：只处理 填空(blank) 与 判断(judge)；遇到 4 选 1(choice) 会拒绝并报错，
 * 因为该平台四选一选项顺序每次会变（U1 45 分事故），必须按文本匹配，不能按字母。
 *
 * 用法: node tools/fill_unit.mjs <unit> [qid]
 * 前提: 单元测验必须由人工先在页面勾选协议并点「开始测验」（IL-01）。
 *       题块不在时本工具只提示并退出，绝不自动开始（ADR-0007 §8）。
 * 流程: 判断题(JS 点击) → 填空题(真键盘) → 逐题回读 → 截图
 */
import fs from 'node:fs';

const unit = process.argv[2];
if (!unit) { console.error('用法: node tools/fill_unit.mjs <unit>'); process.exit(2); }

const BANK = JSON.parse(fs.readFileSync('answer_bank.json', 'utf8'));
const items = BANK.units[unit].items.map(x => ({ q: Number(x.q), type: x.type, a: String(x.a) }));
const choices = items.filter(x => x.type === 'choice');
if (choices.length) {
  console.error(`✗ U${unit} 含 ${choices.length} 道四选一。该平台选项顺序会变，按字母填会挂（U1 45 分）。`);
  console.error('  先做按文本匹配再填，或换填空/判断型单元。');
  process.exit(3);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const tabs = (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter(t => t.type === 'page');
const tab = tabs.find(t => /icourse163/.test(t.url));
if (!tab) { console.error('没有课程标签'); process.exit(1); }
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }); return r.result && r.result.result ? r.result.result.value : undefined; };
const click = async (x, y) => {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};

// 1) 定位答题页（不自动开始）
const qid = process.argv[3];
if (qid) {
  const cur = String(await ev('location.href'));
  if (!cur.includes('id=' + qid)) {
    await send('Page.navigate', { url: 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457#/learn/quiz?id=' + qid });
    console.log('导航到 quiz', qid);
    await sleep(9000);
  }
}
// IL-01 / ADR-0007 §8：不勾协议、不点「开始测验」。题块不在时明确提示并退出，
// 由人工先开始；开始之后本工具的填写/回读/截图照常可用。
const n = await ev('document.querySelectorAll(".u-questionItem").length');
if (!n) {
  console.error('需人工先开始：本工具不自动勾协议、不点「开始测验」（IL-01）。');
  console.error('请人工在页面勾选协议并点「开始测验」，看到题目后重跑本命令。');
  ws.close();
  process.exit(1);
}
console.log('题块数:', n);

// 2) 先判断题（JS 点击，靠 radio 自身）
for (const it of items.filter(x => x.type === 'judge')) {
  const idx = it.a === 'T' ? 0 : 1;
  const r = await ev(`(() => {
    const b = document.querySelectorAll('.u-questionItem')[${it.q - 1}];
    if (!b) return 'NO_BLOCK';
    const lis = b.querySelectorAll('li'); if (lis.length < 2) return 'NO_LI';
    const li = lis[${idx}]; const inp = li.querySelector('input[type=radio]');
    (inp || li).click();
    inp && inp.dispatchEvent(new Event('change', { bubbles: true }));
    return 'OK';
  })()`);
  console.log(`Q${it.q} 判断←${it.a} ${r}`);
  await sleep(150);
}

// 3) 再填空（真键盘，最后做，避免重渲染吞值）
for (const it of items.filter(x => x.type === 'blank')) {
  const rect = await ev(`(() => {
    const b = document.querySelectorAll('.u-questionItem')[${it.q - 1}];
    const e = b && b.querySelector('input[type=text], textarea'); if (!e) return null;
    e.scrollIntoView({ block: 'center' });
    const r = e.getBoundingClientRect();
    return JSON.stringify([Math.round(r.x + r.width/2), Math.round(r.y + r.height/2)]);
  })()`);
  if (!rect) { console.log(`Q${it.q} 无输入框`); continue; }
  const [x, y] = JSON.parse(rect);
  await click(x, y); await sleep(150);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  await send('Input.insertText', { text: it.a });
  await sleep(200);
  console.log(`Q${it.q} 填空←${it.a}`);
}

// 4) 回读
await sleep(800);
const raw = await ev(`(() => {
  const bs = [].slice.call(document.querySelectorAll('.u-questionItem'));
  return JSON.stringify(bs.map((b,i) => {
    const pos=(b.querySelector('.position')||{}).innerText||String(i+1);
    const vals=[].slice.call(b.querySelectorAll('input[type=text], textarea')).map(e=>e.value);
    const ck=b.querySelector('input[type=radio]:checked');
    let letter=''; if (ck){const li=ck.closest('li');const p=li&&li.querySelector('.optionPos');letter=p?p.innerText.replace(/\\W/g,''):'?';}
    return {pos:parseInt(pos,10),vals,letter};
  }));
})()`);
const arr = JSON.parse(String(raw || '[]'));
let bad = 0;
for (const f of arr) {
  const it = items.find(x => x.q === f.pos);
  const got = it.type === 'blank' ? (f.vals[0] || '') : (f.letter === 'A' ? 'T' : f.letter === 'B' ? 'F' : '');
  const ok = String(got).toLowerCase() === it.a.toLowerCase();
  if (!ok) { bad++; console.log(`✗ Q${f.pos} 填=${JSON.stringify(got)} 期望=${it.a}`); }
}
console.log(bad ? `\n不一致 ${bad} 题` : `\nU${unit} ${arr.length} 题全部与库一致`);
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(`artifacts/_u${unit}_final.png`, Buffer.from(shot.result.data, 'base64'));
ws.close();
process.exit(bad ? 4 : 0);
