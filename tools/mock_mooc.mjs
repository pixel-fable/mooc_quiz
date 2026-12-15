/**
 * mock_mooc.mjs — 离线模拟站，用来验证 auto_quiz.mjs 的全自动流程。
 *
 * 为什么要有它：
 *   线上平台每单元只有 2 次机会，提交不可撤销，不能拿真账号试错。
 *   这里用「真实抓包得到的 DOM 类名」复刻答题页/成绩页，让脚本在
 *   不碰线上的前提下跑完整链路：导航 → 读题 → 填涂 → 校验 → 提交 → 读分。
 *
 * DOM 依据：mooc_quiz/captures/capture_171047.html（填空）、
 *           capture_164053.html（单选/判断/提交按钮）、score_172533.html（成绩页）
 *
 * 用法：
 *   node tools/mock_mooc.mjs --port 8899
 *   node tools/mock_mooc.mjs --port 8899 --flip 6:12   # 故意把 U6 第12题判错
 *   node tools/mock_mooc.mjs --port 8899 --native       # 提交用原生 confirm()
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const PORT = Number(argOf('--port', '8899'));
const NATIVE = argv.includes('--native');

// --flip 6:12 → 让 Unit 6 第 12 题的“标准答案”与 answer_bank 不同，
// 模拟「题库答案与平台答案键不一致」，用来验证错题能否被自动定位。
const flips = new Set(
  argv.filter((a, i) => argv[i - 1] === '--flip').flatMap((s) => s.split(','))
);

const bank = JSON.parse(fs.readFileSync(path.join(ROOT, 'answer_bank.json'), 'utf8'));

/** 平台侧“标准答案”：默认等于 answer_bank，被 --flip 指定的题改成别的值 */
function keyFor(unit, item) {
  const flipped = flips.has(`${unit}:${item.q}`);
  const a = String(item.a);
  if (!flipped) return a;
  if (item.type === 'blank') return a + '-WRONG';
  if (item.type === 'judge') return a === 'T' ? 'F' : 'T';
  return a === 'A' ? 'B' : 'A';
}

/** 把 answer_bank 的一个单元转成模拟页要渲染的题目对象 */
function quizOf(qid) {
  for (const [unit, u] of Object.entries(bank.units)) {
    if (String(u.quiz_id) === String(qid)) {
      return {
        unit,
        qid,
        title: 'Unit Review',
        questions: u.items.map((it) => ({
          no: it.q,
          type: it.type,
          stem: stemOf(unit, it),
          options: it.type === 'choice' ? ['A', 'B', 'C', 'D'] : it.type === 'judge' ? ['A', 'B'] : [],
        })),
      };
    }
  }
  return null;
}

function stemOf(unit, it) {
  const label = it.type === 'blank' ? '填空' : it.type === 'judge' ? '判断' : '单选';
  return `[Unit ${unit}] 第 ${it.q} 题（${label}）—— 模拟题干`;
}

const submissions = new Map(); // qid -> 最近一次提交结果

/* ---------------------------------------------------------------- 页面模板 */

const PAGE = (native) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>模拟答题页</title>
<style>
  body{font-family:sans-serif;margin:0;padding:24px;background:#f6f7f9}
  .u-questionItem{border-bottom:1px solid #e5e7eb;padding:14px 0}
  .j-choicebox li{list-style:none;margin:6px 0}
  .f-dn{display:none}
  .u-icon-correct::after{content:"✔";color:#16a34a}
  .u-icon-wrong::after{content:"✘";color:#dc2626}
  .j-hidden-score{display:none}
  .mask{position:fixed;inset:0;background:#0006;display:flex;align-items:center;justify-content:center}
  .mask .box{background:#fff;padding:20px 28px;border-radius:8px}
  .u-btn{cursor:pointer;display:inline-block;padding:8px 18px;border:1px solid #ccc;border-radius:4px}
</style></head><body>
<div id="app" class="m-learnbox"></div>
<script>
const NATIVE = ${native ? 'true' : 'false'};

function norm(s){ return String(s == null ? '' : s).replace(/\\s+/g,' ').trim(); }

/* ---------- 答题页：类名照抄真实站点 ---------- */
function renderDoing(q){
  const items = q.questions.map(function(item){
    const cate = item.type === 'blank' ? 'pan' : (item.type === 'judge' ? 'pan' : 'dan');
    const cateText = item.type === 'blank' ? '填空' : (item.type === 'judge' ? '判断' : '单选');
    const cls = item.type === 'blank' ? 'm-FillBlank' : 'm-choiceQuestion';
    let body = '';
    if (item.type === 'blank'){
      body = '<div class="f-cb inputArea"><div class="f-fl j-input input">'
        + '<div class="u-baseinputui" style="width:250px;height:35px;">'
        + '<textarea name="inputtxt" class="j-textarea inputtxt" style="width:240px;height:25px;"></textarea>'
        + '<label class="j-hint inputhint">请输入答案</label>'
        + '</div></div></div>';
    } else {
      body = '<div class="j-choicebox"><ul class="choices f-cb">'
        + item.options.map(function(letter){
            const mark = item.type === 'judge'
              ? (letter === 'A' ? '<span class="u-icon-correct"></span>' : '<span class="u-icon-wrong"></span>')
              : '<span>' + letter + '. option</span>';
            return '<li class="f-cb"><input class="u-tbi" id="op_' + item.no + '_' + letter
              + '" type="radio" name="op_' + item.no + '">'
              + '<label class="u-tbl f-pr f-cb" for="op_' + item.no + '_' + letter + '">'
              + '<div class="f-fl optionPos">' + letter + '.</div>'
              + '<div class="f-fl f-richEditorText optionCnt">' + mark + '</div>'
              + '</label></li>';
          }).join('')
        + '</ul></div>';
    }
    return '<div class="' + cls + ' u-questionItem examMode">'
      + '<div class="j-title title f-cb"><div class="position f-fl">' + item.no + '</div>'
      + '<div class="qaDescription f-fl f-cb">'
      + '<div class="qaCate j-qacate f-fl"><span class="' + cate + '">' + cateText + '</span>(5分)</div>'
      + '<div class="f-richEditorText j-richTxt"><p>' + item.stem + '</p></div>'
      + '</div></div>'
      + body + '</div>';
  }).join('');

  document.getElementById('app').innerHTML =
    '<div class="m-quizDoing u-learn-modulewidth">'
    + '<div class="u-learn-moduletitle f-cb"><h2 class="j-title f-fl">' + q.title + '</h2></div>'
    + '<div class="j-doing"><div class="m-quizDoing">'
    + '<div class="j-quizPool quizPool"><div class="m-basepool f-cb">'
    + '<div class="j-list"><div class="m-data-lists f-cb j-data-list">' + items + '</div></div>'
    + '</div></div>'
    + '<a class="u-btn u-btn-default j-submitBtn" id="submitBtn">提交答案</a>'
    + '</div></div></div>';

  document.getElementById('submitBtn').addEventListener('click', onSubmit);
}

function collect(){
  const out = {};
  document.querySelectorAll('.u-questionItem').forEach(function(el){
    const no = norm(el.querySelector('.position').textContent);
    const ta = el.querySelector('textarea.inputtxt');
    if (ta){ out[no] = { type:'blank', text: ta.value }; return; }
    const lis = [].slice.call(el.querySelectorAll('li')).filter(function(li){ return li.querySelector('.optionPos'); });
    const picked = lis.filter(function(li){ const i = li.querySelector('input'); return i && i.checked; })
      .map(function(li){ return norm(li.querySelector('.optionPos').textContent).replace(/[^A-H]/g,''); });
    out[no] = { type: lis.length <= 2 ? 'judge' : 'choice', letters: picked };
  });
  return out;
}

function onSubmit(){
  const payload = collect();
  const go = function(){
    fetch('/api/submit?id=' + encodeURIComponent(currentQid), {
      method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload)
    }).then(function(r){ return r.json(); }).then(function(){
      location.hash = '#/learn/quizscore?id=' + currentQid;
    });
  };
  if (NATIVE){ if (confirm('确定要提交本次答案吗？')) go(); return; }

  const mask = document.createElement('div');
  mask.className = 'mask';
  mask.innerHTML = '<div class="box"><p>确定要提交本次答案吗？</p>'
    + '<a class="u-btn" id="okBtn">确定</a> <a class="u-btn" id="cancelBtn">取消</a></div>';
  document.body.appendChild(mask);
  mask.querySelector('#okBtn').addEventListener('click', function(){ mask.remove(); go(); });
  mask.querySelector('#cancelBtn').addEventListener('click', function(){ mask.remove(); });
}

/* ---------- 成绩页：类名照抄真实站点 ---------- */
function renderScore(q){
  const s = submissions.get(String(q.qid));
  if (!s){ document.getElementById('app').innerHTML = '<p>还没有提交记录</p>'; return; }
  const items = q.questions.map(function(item){
    const r = s.results.find(function(x){ return x.no === item.no; });
    const icon = r && r.ok ? 'u-icon-correct' : 'u-icon-wrong';
    const gain = r && r.ok ? '5.00/5.00' : '0.00/5.00';
    const cate = item.type === 'blank' ? 'pan' : (item.type === 'judge' ? 'pan' : 'dan');
    const cateText = item.type === 'blank' ? '填空' : (item.type === 'judge' ? '判断' : '单选');
    let body = '';
    if (item.type === 'blank'){
      const got = (r && r.got) || '';
      body = '<div class="f-cb inputArea"><div class="f-fl j-input input">'
        + '<div class="u-baseinputui u-baseinputui-disable" style="width:250px;height:35px;">'
        + '<textarea name="inputtxt" class="j-textarea inputtxt" disabled="disabled">' + got + '</textarea>'
        + '</div></div>'
        + '<div class="score f-fr f-fn j-score j-hidden-score"><span class="f-icon ' + icon + '"></span> ' + gain + '</div>'
        + '</div>';
    } else {
      body = '<div class="j-choicebox"><ul class="choices f-cb">'
        + item.options.map(function(letter){
            return '<li class="f-cb"><div class="f-fl optionPos">' + letter + '.</div></li>';
          }).join('')
        + '</ul></div>'
        + '<div class="score f-fr f-fn j-score j-hidden-score"><span class="f-icon ' + icon + '"></span> ' + gain + '</div>';
    }
    return '<div class="' + (item.type === 'blank' ? 'm-FillBlank' : 'm-choiceQuestion')
      + ' u-questionItem analysisMode"><div class="j-title title f-cb">'
      + '<div class="position f-fl">' + item.no + '</div>'
      + '<div class="qaDescription f-fl f-cb"><div class="qaCate j-qacate f-fl">'
      + '<span class="' + cate + '">' + cateText + '</span>(5分)</div>'
      + '<div class="f-richEditorText j-richTxt"><p>' + item.stem + '</p></div>'
      + '</div></div>' + body + '</div>';
  }).join('');

  document.getElementById('app').innerHTML =
    '<div class="m-quizScore u-learn-modulewidth">'
    + '<div class="u-learn-moduletitle f-cb"><h2 class="j-title f-fl">' + q.title + '</h2></div>'
    + '<div class="totalScore f-f0 j-scoreInfo">本次得分为：<b class="j-totalScore">'
    + s.score.toFixed(2) + '/' + s.total.toFixed(2) + '</b>, 本次测试的提交时间为：<b class="j-submitTime">'
    + new Date().toISOString().slice(0,10) + '</b></div>'
    + '<div class="j-quizPool"><div class="m-basepool f-cb"><div class="j-list">'
    + '<div class="m-data-lists f-cb j-data-list">' + items + '</div>'
    + '</div></div></div></div>';
}

/* ---------- 极简路由 ---------- */
let currentQid = null;
function route(){
  const h = location.hash || '';
  const mQuiz = h.match(/quiz\\?id=(\\d+)/);
  const mScore = h.match(/quizscore\\?id=(\\d+)/);
  if (mScore){
    currentQid = mScore[1];
    fetch('/api/quiz?id=' + currentQid).then(function(r){ return r.json(); })
      .then(function(q){ renderScore(q); });
    return;
  }
  if (mQuiz){
    currentQid = mQuiz[1];
    fetch('/api/quiz?id=' + currentQid).then(function(r){ return r.json(); })
      .then(function(q){ renderDoing(q); });
    return;
  }
  document.getElementById('app').innerHTML = '<p>首页</p>';
}
window.addEventListener('hashchange', route);
route();
</script></body></html>`;

/* ---------------------------------------------------------------- 服务端 */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (url.pathname === '/' || url.pathname.startsWith('/learn')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE(NATIVE));
    return;
  }

  if (url.pathname === '/api/quiz') {
    const q = quizOf(url.searchParams.get('id'));
    if (!q) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"no such quiz"}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(q));
    return;
  }

  if (url.pathname === '/api/submit' && req.method === 'POST') {
    const qid = url.searchParams.get('id');
    const q = quizOf(qid);
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const got = JSON.parse(raw || '{}');
      const unit = q.unit;
      const unitItems = bank.units[unit].items;
      const results = unitItems.map((it) => {
        const mine = got[String(it.q)] || {};
        const key = keyFor(unit, it);
        let ok;
        if (it.type === 'blank') {
          const a = String(mine.text || '').toLowerCase().replace(/[\s\-]+/g, '');
          const b = key.toLowerCase().replace(/[\s\-]+/g, '');
          ok = a === b;
        } else if (it.type === 'judge') {
          const want = key === 'T' ? 'A' : 'B';
          ok = (mine.letters || []).join('') === want;
        } else {
          ok = (mine.letters || []).join('') === key;
        }
        return { no: it.q, ok, got: it.type === 'blank' ? String(mine.text || '') : (mine.letters || []).join('') };
      });
      const score = results.filter((r) => r.ok).length * 5;
      const total = unitItems.length * 5;
      submissions.set(String(qid), { score, total, results });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ score, total }));
    });
    return;
  }

  res.writeHead(404); res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] http://127.0.0.1:${PORT}/#/learn/quiz?id=1258952482`);
  console.log(`[mock] 单元: ${Object.entries(bank.units).map(([u, v]) => `${u}=${v.quiz_id}`).join(' ')}`);
  console.log(`[mock] 弹窗: ${NATIVE ? '原生 confirm()' : '自定义 DOM 弹窗'}`);
  console.log(`[mock] 故意判错: ${flips.size ? [...flips].join(',') : '(无)'}`);
});
