/**
 * run_all.mjs —— 总驱动：整门课从头跑到尾（视频 + 文档 + 答题），**永不提交**
 *
 * 用法：
 *   node run_all.mjs                        # 全部单元（1..10）
 *   node run_all.mjs --units=1,3            # 指定单元
 *   node run_all.mjs --maxvideos=2 --maxdocs=2 --cool=60
 *   node run_all.mjs --skip=video,doc       # 只答题
 *
 * 每个单元三步：
 *   A 课件：推完未学视频（currentTime = dur*0.98 → 等 ended）
 *   B 课件：下载文档（点「文档下载」+ CDP 下载目录）
 *   C 答题：只填「已由人工开始」的卷面 → 终局复验
 *
 * 安全（ADR-0002 / ADR-0007 / IL-01 / IL-02）：
 *   不自动开始单元测验（题块不在就提示需人工开始并跳过），也不点「提交答案」。
 *   所有验证都是读 DOM。
 */
import fs from 'node:fs';
import path from 'node:path';

/* ---------------- 参数 ---------------- */
const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const MAXV = Number(arg('maxvideos', 3));
const MAXD = Number(arg('maxdocs', 2));
const COOL = Number(arg('cool', 60)) * 1000;
const SKIP = new Set(String(arg('skip', '')).split(',').filter(Boolean));
const COOL_DOWN_CHARS = 90000;

const PORT = 9222;
const BASE = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';
const DOWN_DIR = path.resolve('docs_dl');
fs.mkdirSync(DOWN_DIR, { recursive: true });

const bank = JSON.parse(fs.readFileSync('answer_bank.json', 'utf8').replace(/^\uFEFF/, ''));
const unitKeys = arg('units', Object.keys(bank.units).sort((a, b) => Number(a) - Number(b)).join(','))
  .split(',').map(s => s.trim()).filter(Boolean);

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- CDP ---------------- */
const tabs = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).filter(t => t.type === 'page');
const tab = tabs.find(t => /icourse163/.test(t.url)) || tabs[0];
if (!tab) { console.error('没有可用的浏览器标签'); process.exit(1); }
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let msgId = 0; const pending = new Map();
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}, timeoutMs = 45000) => new Promise(res => {
  const i = ++msgId;
  const t = setTimeout(() => res({ timeout: true }), timeoutMs);
  pending.set(i, m => { clearTimeout(t); res(m); });
  ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  const d = r.result && r.result.exceptionDetails;
  if (d) throw new Error(String((d.exception && d.exception.description) || d.text).split('\n')[0]);
  return r.result && r.result.result ? r.result.result.value : undefined;
};
async function realClick(x, y) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
  await sleep(40);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(60);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(200);
}
const clickByText = async (re, maxLen = 70) => {
  const c = await ev(`(() => {
    const els = [].slice.call(document.querySelectorAll('a,button,.ant-menu-item,li,span,div,h3,h4'))
      .filter(e => e.getClientRects().length)
      .filter(e => { const t = (e.innerText||'').replace(/\\s+/g,' ').trim();
        return new RegExp(${JSON.stringify(re)}).test(t) && t.length <= ${maxLen} && !e.querySelector('div,span,ul'); });
    const el = els[0]; if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return [Math.round(r.x + r.width/2), Math.round(r.y + r.height/2)];
  })()`).catch(() => null);
  if (!c) return false;
  await sleep(350);
  await realClick(c[0], c[1]);
  return true;
};
const clearDialogs = async () => {
  for (let i = 0; i < 6; i++) {
    const c = await ev(`(() => {
      const b = [].slice.call(document.querySelectorAll('.ux-modal-btn, .ux-modal-ok, .u-btn'))
        .filter(e => e.getClientRects().length && e.children.length === 0 && (e.innerText||'').trim() === '确定');
      if (!b.length) return null;
      const r = b[0].getBoundingClientRect();
      return [Math.round(r.x+r.width/2), Math.round(r.y+r.height/2)];
    })()`).catch(() => null);
    if (!c) return;
    await realClick(c[0], c[1]);
  }
};

/* ---------------- 工具 ---------------- */
const report = [];
const log = (...a) => console.log(...a);

/* ---------------- A/B 课件：视频 + 文档 ---------------- */
async function doCourseware(unit) {
  const row = { unit, videos: 0, videoOk: 0, docs: 0, docsOk: 0 };
  if (SKIP.has('video') && SKIP.has('doc')) return row;

  await send('Page.navigate', { url: BASE + '#/learn/content' });
  await sleep(8000);
  await clickByText('^课件$');
  await sleep(5000);
  if (!(await clickByText('^Unit\\s*' + unit + '\\b'))) { log(`  [U${unit}] 点不到 Unit 标题`); return row; }
  await sleep(3000);
  await clearDialogs();

  /* 视频 */
  if (!SKIP.has('video')) {
    const vids = JSON.parse(await ev(`(() => {
      const a = [].slice.call(document.querySelectorAll('[data-cid]'))
        .filter(e => /^视频/.test((e.getAttribute('title')||e.innerText||'').replace(/\\s+/g,' ').trim()));
      return JSON.stringify(a.map(e => ({ cid: e.getAttribute('data-cid'),
        t: (e.getAttribute('title')||e.innerText||'').replace(/\\s+/g,' ').trim().slice(0,24),
        learned: (e.className||'').toString().indexOf('learned') >= 0 })));
    })()`) || '[]');
    const todo = vids.filter(v => !v.learned).slice(0, MAXV);
    row.videos = vids.filter(v => !v.learned).length;
    log(`  [U${unit}] 视频 ${vids.length}，未学 ${row.videos}，本轮处理 ${todo.length}`);
    for (const v of todo) {
      const c = await ev(`(() => { const el = document.querySelector('[data-cid="${v.cid}"]'); if(!el) return null;
        el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect();
        return [Math.round(r.x+r.width/2), Math.round(r.y+r.height/2)]; })()`).catch(() => null);
      if (!c) continue;
      await sleep(400); await realClick(c[0], c[1]); await sleep(11000);
      const st = await ev(`(() => { const v = document.querySelector('video'); return v ? JSON.stringify({dur: Math.round(v.duration||0), ct: Math.round(v.currentTime||0)}) : 'none'; })()`);
      if (st === 'none') { log('    无 video 元素，跳过'); continue; }
      await ev(fs.readFileSync('quizauto/dist/quiz-automation.js', 'utf8'));
      await ev('QuizAutomation.startVideo(' + JSON.stringify({ toRatio: 0.98, tailSeconds: 2, perVideoTimeoutMs: 40000 }) + ')');
      for (let i = 0; i < 45; i++) {
        await sleep(1000);
        const s = JSON.parse(await ev('JSON.stringify((QuizAutomation.currentVideo||{}).status ? QuizAutomation.currentVideo.status() : {})') || '{}');
        if (s.state === 'stopped') { const last = (s.logs || []).slice(-1)[0]; log('    ' + (last ? last.message : '')); if ((s.logs||[]).some(l => /完成/.test(l.message))) row.videoOk++; break; }
      }
      await sleep(1500);
    }
  }

  /* 文档 */
  if (!SKIP.has('doc')) {
    await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWN_DIR });
    const docs = JSON.parse(await ev(`(() => {
      const a = [].slice.call(document.querySelectorAll('[data-cid]'))
        .filter(e => /^文档/.test((e.getAttribute('title')||e.innerText||'').replace(/\\s+/g,' ').trim()));
      return JSON.stringify(a.map(e => ({ cid: e.getAttribute('data-cid'),
        t: (e.getAttribute('title')||e.innerText||'').replace(/\\s+/g,' ').trim().slice(0,24) })));
    })()`) || '[]');
    row.docs = docs.length;
    const todoD = docs.slice(0, MAXD);
    log(`  [U${unit}] 文档 ${docs.length}，本轮下载 ${todoD.length}`);
    for (const d of todoD) {
      const c = await ev(`(() => { const el = document.querySelector('[data-cid="${d.cid}"]'); if(!el) return null;
        el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect();
        return [Math.round(r.x+r.width/2), Math.round(r.y+r.height/2)]; })()`).catch(() => null);
      if (!c) continue;
      const before = new Set(fs.readdirSync(DOWN_DIR));
      await sleep(400); await realClick(c[0], c[1]); await sleep(9000);
      const dl = await ev(`(() => { const b = [].slice.call(document.querySelectorAll('a,button,span,div'))
        .filter(e => e.getClientRects().length && (e.innerText||'').trim() === '文档下载')[0];
        if (!b) return null; b.scrollIntoView({block:'center'});
        const r = b.getBoundingClientRect(); return [Math.round(r.x+r.width/2), Math.round(r.y+r.height/2)]; })()`).catch(() => null);
      if (dl) {
        await realClick(dl[0], dl[1]);
        for (let i = 0; i < 16; i++) {
          await sleep(1500);
          const now = fs.readdirSync(DOWN_DIR).filter(f => !f.endsWith('.crdownload'));
          if (now.length > before.size) { log('    下载: ' + now.filter(f => !before.has(f)).join(', ')); row.docsOk++; break; }
        }
      } else log('    该文档无「文档下载」按钮');
      await sleep(1200);
    }
  }
  return row;
}

/* ---------------- C 答题 ---------------- */
async function doQuiz(unit) {
  const qid = bank.units[unit] && bank.units[unit].quiz_id;
  const row = { unit, qid, total: 0, verified: 0, dialogs: 0, ok: false, note: '' };
  if (!qid) { row.note = '题库无 quiz_id'; return row; }
  if (SKIP.has('quiz')) { row.note = 'skip'; return row; }

  await send('Page.navigate', { url: BASE + '#/learn/quiz?id=' + qid });
  await sleep(9000);

  // IL-01 / ADR-0007 §8：旧入口不得代点「开始测验」。题块不在时按未开始处理，
  // 写明确日志并返回；由人工在页面点开始后再跑（不要在这里循环点击）。
  const n = await ev(`document.querySelectorAll('.u-questionItem').length`);
  if (!n) {
    row.note = '需人工先开始：请人工在页面点「开始测验」，本脚本不点';
    log(`  [U${unit}] ${row.note}`);
    return row;
  }

  const byNumber = {};
  for (const it of bank.units[unit].items) byNumber[String(it.q)] = String(it.a);
  await ev(`localStorage.setItem('mq_rate_v1','3'); 'ok'`);
  await ev(fs.readFileSync('quizauto/dist/quiz-automation.js', 'utf8'));
  await ev('QuizAutomation.startMooc(' + JSON.stringify({ byNumber, config: { rateLock: true, stopBeforeSubmit: true } }) + ')');
  for (let i = 0; i < 300; i++) {
    await sleep(1000);
    const st = JSON.parse(await ev('JSON.stringify((QuizAutomation.currentMooc||{}).stats||{})') || '{}');
    const state = await ev('(QuizAutomation.currentMooc||{}).state||""');
    if (state === 'stopped') {
      row.total = st.total || 0; row.verified = st.verified || 0; row.dialogs = st.dialogs || 0;
      row.ok = row.verified === row.total && row.total > 0;
      if (st.blanksBad && st.blanksBad.length) row.note = '未落实填空 ' + st.blanksBad.length;
      if (st.picksBad && st.picksBad.length) row.note += ' 未落实选择 ' + st.picksBad.length;
      break;
    }
  }
  return row;
}

/* ---------------- 主循环 ---------------- */
log('=== 总驱动 ===');
log(`单元: ${unitKeys.join(',')}  maxvideos=${MAXV} maxdocs=${MAXD} cool=${COOL / 1000}s  skip=${[...SKIP].join(',') || '无'}`);

for (let i = 0; i < unitKeys.length; i++) {
  const unit = unitKeys[i];
  log(`\n--- Unit ${unit} (${i + 1}/${unitKeys.length}) ---`);
  const r = { unit };
  try {
    Object.assign(r, await doCourseware(unit));
    Object.assign(r, await doQuiz(unit));
  } catch (e) {
    r.error = e.message;
    log('  异常: ' + e.message);
  }
  report.push(r);
  if (i < unitKeys.length - 1) {
    log(`  冷却 ${COOL / 1000}s ...`);
    await sleep(COOL);
  }
}

fs.writeFileSync('run_all_report.json', JSON.stringify({ at: new Date().toISOString(), report }, null, 2));

log('\n=== 汇总 ===');
log('单元 | 未学视频 | 推完 | 文档 | 下载 | 答题      | 弹窗');
for (const r of report) {
  const ans = r.total ? `${r.verified}/${r.total}` : (r.note || '-');
  log(`  ${String(r.unit).padStart(2)} |   ${String(r.videos ?? '-').padStart(4)}   |  ${String(r.videoOk ?? '-').padStart(2)}  |  ${String(r.docs ?? '-').padStart(2)}  |  ${String(r.docsOk ?? '-').padStart(2)}  | ${String(ans).padEnd(9)} |  ${r.dialogs ?? '-'}`);
}
log('\n报告已写入 run_all_report.json');
log('**没有点击任何「提交答案」**');
ws.close();
