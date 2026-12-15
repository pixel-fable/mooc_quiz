/**
 * run_lesson_quizzes.mjs —— 整门课「随堂测验」一次跑完（**提速版**）
 *
 * 提速思路（不改作答逻辑，只砍无谓等待）：
 *   1. 所有 `sleep(9000)` 换成 **轮询等待**：条件一满足就走，通常 2–4 秒而不是 9 秒
 *   2. dist **只注入一次**（SPA 内跳转不整页刷新时，window.QuizAutomation 还在）
 *   3. 已交过的测验直接点「重做」，不再整页重导航
 *   4. 字段间延迟可调（--pace，默认 1500ms），保证作答节奏不炸并发限制
 *
 * 安全边界：作答间隔不要低于 1.5 秒/题——上游实测 20 题 2 秒内点完会触发
 * 「并发限制」，弹窗堆到 216 个。本脚本默认 pace=1500ms，满足 ≥1–2 秒红线；
 * 如果仍被限流，用 `--pace=2000` 放慢。
 *
 * 用法：
 *   node run_lesson_quizzes.mjs --units=1 --max=6
 *   node run_lesson_quizzes.mjs --units=1 --pace=2000    # 更稳
 *   node run_lesson_quizzes.mjs --dry
 */
import fs from 'node:fs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const has = k => argv.includes('--' + k);
const UNITS = arg('units', '1,2,3,4,5,6,7,8,9,10').split(',').map(s => s.trim()).filter(Boolean);
const MAXQ = Number(arg('max', 6));
const PACE = Number(arg('pace', 1500));
const DRY = has('dry');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DIST = fs.readFileSync('quizauto/dist/quiz-automation.js', 'utf8');
const BASE = 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457';

const tabs = (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter(t => t.type === 'page');
const tab = tabs.find(t => /learn\/JSSVC/.test(t.url)) || tabs.find(t => /icourse163/.test(t.url));
if (!tab) { console.error('找不到课程标签'); process.exit(1); }

const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let msgId = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, pa = {}, tmo = 60000) => new Promise(res => {
  const i = ++msgId; const t = setTimeout(() => res({ timeout: true }), tmo);
  pending.set(i, x => { clearTimeout(t); res(x); });
  ws.send(JSON.stringify({ id: i, method: m, params: pa }));
});
const ev = async (x, aw) => {
  const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: !!aw });
  const d = r.result && r.result.exceptionDetails;
  if (d) return 'EXC:' + String((d.exception && d.exception.description) || d.text).split('\n')[0];
  return r.result && r.result.result ? r.result.result.value : undefined;
};

/** 轮询等待：条件成立立刻返回，最多等 timeoutMs */
async function waitFor(expr, timeoutMs = 15000, pollMs = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await ev(expr);
    if (v) return { ok: true, ms: Date.now() - t0 };
    await sleep(pollMs);
  }
  return { ok: false, ms: Date.now() - t0 };
}

const jsClickText = async (re, maxLen) => ev(`(() => {
  const els = [].slice.call(document.querySelectorAll('a,span,div,li,h3,h4'))
    .filter(e => e.getClientRects().length)
    .filter(e => { const t = (e.innerText||'').replace(/\\s+/g,' ').trim();
      return new RegExp(${JSON.stringify(re)}).test(t) && t.length <= ${maxLen || 60} && e.children.length === 0; });
  if (!els.length) return 'NOT_FOUND';
  els[0].click(); return 'OK';
})()`);

const jsRows = async () => JSON.parse(await ev(`JSON.stringify([].slice.call(document.querySelectorAll('[data-cid]')).map(e => ({
  cid: e.getAttribute('data-cid'),
  t: (e.getAttribute('title') || e.innerText || '').replace(/\\s+/g,' ').trim().slice(0, 40)
})))`) || '[]');

let distInjected = false;
async function ensureDist() {
  if (distInjected) {
    const still = await ev('typeof QuizAutomation !== "undefined" && !!QuizAutomation.QuizLite');
    if (still) return false;
  }
  await ev(DIST);
  distInjected = true;
  return true;
}

async function getAnswers() {
  const raw = await ev('(async () => { try { const r = await QuizAutomation.QuizLite.lqFetchFromApi(QuizAutomation.QuizLite.lqContext()); return JSON.stringify(r); } catch (e) { return JSON.stringify({ok:false,err:e.message}); } })()', true);
  let r = {}; try { r = JSON.parse(String(raw)); } catch (_) {}
  if (!r.ok) return { ok: false, error: r.error || r.err };
  return {
    ok: true,
    items: r.questions.map(q => {
      const letters = Array.isArray(q.letters) ? q.letters.filter(Boolean) : [];
      const ans = q.answers || q.blanks || [];
      const first = Array.isArray(ans) && ans.length ? ans[0] : '';
      const text = typeof first === 'string' ? first : (first && (first.label || first.text) || '');
      return { kind: letters.length ? 'choice' : 'blank', letter: letters[0] || '', text: String(text).split(',')[0].trim(), labels: q.labels || [] };
    })
  };
}

async function answerAll(items) {
  const res = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind === 'choice') {
      const r = await ev(`(() => {
        const b = [].slice.call(document.querySelectorAll('.u-questionItem'))[${i}];
        if (!b) return 'NO_BLOCK';
        const lis = [].slice.call(b.querySelectorAll('li'));
        const want = ${JSON.stringify(it.letter)};
        let hit = null;
        for (const li of lis) {
          const p = li.querySelector('.optionPos');
          const pos = p ? (p.innerText || '') : '';
          if (pos && new RegExp('^\\\\s*' + want + '\\\\s*[.、．]', 'i').test(pos)) { hit = li; break; }
        }
        if (!hit) {
          const w2 = ${JSON.stringify((it.labels && it.labels[0]) || '')};
          if (w2) for (const li of lis) { if ((li.innerText||'').replace(/\\s+/g,'').indexOf(w2) >= 0) { hit = li; break; } }
        }
        if (!hit) return 'NO_OPTION';
        const radio = hit.querySelector('input[type=radio]') || hit.querySelector('input');
        if (radio && radio.disabled) return 'DISABLED';
        (radio || hit.querySelector('label') || hit).click();
        return 'OK';
      })()`);
      res.push({ i: i + 1, kind: 'choice', letter: it.letter, r });
    } else {
      const ok = await ev(`(() => {
        const b = [].slice.call(document.querySelectorAll('.u-questionItem'))[${i}];
        if (!b) return 'NO_BLOCK';
        const f = b.querySelector('textarea, input[type=text], [contenteditable="true"]');
        if (!f) return 'NO_FIELD';
        if (f.disabled || f.readOnly) return 'DISABLED';
        f.focus(); return 'OK';
      })()`);
      if (ok === 'OK') {
        await send('Input.insertText', { text: it.text });
        await ev(`(() => { const b=[].slice.call(document.querySelectorAll('.u-questionItem'))[${i}]; if(b){const f=b.querySelector('textarea, input[type=text]'); if(f) f.blur();} return 1; })()`);
      }
      res.push({ i: i + 1, kind: 'blank', text: it.text, r: ok });
    }
    if (PACE > 0) await sleep(PACE);
  }
  return res;
}

console.log('=== 随堂测验总驱动（提速版）===');
console.log(`单元: ${UNITS.join(',')}  max=${MAXQ}  pace=${PACE}ms  dry=${DRY}`);
console.log('标签:', tab.url.slice(0, 90));

const report = [];
const tStart = Date.now();

for (const u of UNITS) {
  const row = { unit: u, quizzes: 0, done: 0, ok: 0, fail: 0, ms: 0, note: '' };
  console.log(`\n--- Unit ${u} ---`);
  const tu = Date.now();

  // 1) 到课件页（轮询等目录出现）
  const hasList = (await jsRows()).length > 0;
  if (!hasList) {
    await send('Page.navigate', { url: BASE + '#/learn/content' });
    await waitFor('document.querySelectorAll("[data-cid]").length > 0', 20000);
  }
  await jsClickText('^课件$', 6);
  await waitFor('document.querySelectorAll("[data-cid]").length > 0', 12000);

  let rows = (await jsRows()).filter(r => /^测验/.test(r.t));
  if (!rows.length) {
    await jsClickText('^Unit\\s*' + u + '\\b', 70);
    await waitFor('document.querySelectorAll("[data-cid]").length > 4', 10000);
    rows = (await jsRows()).filter(r => /^测验/.test(r.t));
  }
  row.quizzes = rows.length;
  console.log(`  测验行 ${rows.length} 个`);
  if (DRY) { report.push(row); continue; }

  for (let i = 0; i < Math.min(rows.length, MAXQ); i++) {
    const tq = Date.now();
    // 回目录（用点「课件」而不是整页 navigate，快得多）
    if (i > 0) {
      await jsClickText('^课件$', 6);
      if (!(await waitFor('document.querySelectorAll("[data-cid]").length > 0', 8000)).ok) {
        await send('Page.navigate', { url: BASE + '#/learn/content' });
        await waitFor('document.querySelectorAll("[data-cid]").length > 0', 20000);
      }
      if (!(await jsRows()).filter(r => /^测验/.test(r.t)).length) {
        await jsClickText('^Unit\\s*' + u + '\\b', 70);
        await waitFor('document.querySelectorAll("[data-cid]").length > 4', 8000);
      }
    }

    const cur = (await jsRows()).filter(r => /^测验/.test(r.t));
    if (i >= cur.length) break;
    const target = cur[i];

    await ensureDist();     // 只注入一次
    await ev(`(() => { const el = document.querySelector('[data-cid="${target.cid}"]'); if (!el) return 0; el.click(); return 1; })()`);
    const ready = await waitFor('document.querySelectorAll(".u-questionItem").length > 0', 20000);
    if (!ready.ok) { console.log(`  #${i + 1} 题块没出来`); continue; }

    // 已交过 → 重做（轮询等可编辑）
    const redo = await ev(`(() => { const b=[].slice.call(document.querySelectorAll('a,button,div,span')).filter(e=>e.getClientRects().length && e.children.length===0 && (e.innerText||'').trim()==='重做'); if(!b.length) return 'NONE'; b[0].click(); return 'REDO'; })()`);
    if (redo === 'REDO') await waitFor('!!document.querySelector(".u-questionItem textarea:not([disabled]), .u-questionItem input[type=text]:not([disabled])")', 10000);

    const blocks = await ev('document.querySelectorAll(".u-questionItem").length');
    const ans = await getAnswers();
    if (!ans.ok) { console.log(`  #${i + 1} 取不到答案: ${ans.error}`); row.fail++; continue; }

    const filled = await answerAll(ans.items);
    const bad = filled.filter(f => f.r !== 'OK');

    await ev(`(() => { const b=[].slice.call(document.querySelectorAll('a,button,div,span')).filter(e=>e.getClientRects().length && e.children.length===0 && /^(提交|提交答案)$/.test((e.innerText||'').trim())); if(!b.length) return 'NO_SUBMIT'; b[0].click(); return 'OK'; })()`);
    // 轮询等结果出现（「正确答案」或「你没有填写答案」任一出现即说明已判卷）
    await waitFor('(document.body.innerText||"").indexOf("正确答案")>=0 || (document.body.innerText||"").indexOf("你没有填写答案")>=0', 15000);

    const txt = String(await ev('(document.body.innerText||"")') || '');
    const missFill = txt.split('你没有填写答案').length - 1;
    const missPick = (txt.split('你未选择答案').length - 1) + (txt.split('你没有选择').length - 1);
    const okAll = missFill === 0 && missPick === 0 && bad.length === 0;
    if (okAll) row.ok++; else row.fail++;
    row.done++;
    const dt = Date.now() - tq;
    const detail = filled.map(f => f.kind === 'choice' ? (f.letter || '?') : 'fill').join(',');
    console.log(`  #${i + 1} ${target.t.slice(0, 15)} | ${blocks}题 [${detail}] | ${okAll ? '✅' : '❌ 未填' + missFill + ' 未选' + missPick + ' 失败' + bad.length} | ${(dt / 1000).toFixed(1)}s`);
  }
  row.ms = Date.now() - tu;
  report.push(row);
}

console.log('\n=== 汇总 ===');
console.log('单元 | 测验 | 已做 | 成功 | 失败 | 用时');
for (const r of report) {
  console.log(`  ${String(r.unit).padStart(2)} |  ${String(r.quizzes).padStart(2)}  |  ${String(r.done).padStart(2)}  |  ${String(r.ok).padStart(2)}  |  ${String(r.fail).padStart(2)}  | ${(r.ms / 1000).toFixed(1)}s${r.note ? '  (' + r.note + ')' : ''}`);
}
const totalMs = Date.now() - tStart;
const done = report.reduce((a, r) => a + r.done, 0);
console.log(`\n总用时 ${(totalMs / 1000).toFixed(1)}s，做了 ${done} 个测验` + (done ? `，平均 ${(totalMs / done / 1000).toFixed(1)}s/个` : ''));
fs.writeFileSync('lesson_quizzes_report.json', JSON.stringify({ at: new Date().toISOString(), totalMs, report }, null, 2));
ws.close();
