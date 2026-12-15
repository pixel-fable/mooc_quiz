#!/usr/bin/env node
/**
 * tools/metrics-server.mjs —— 实时指标服务（给悬浮 HUD 用）
 *
 * 为什么用"HTTP 服务 + 用户脚本"而不是写 DSH 客户端插件：
 *   - DSH 客户端插件改动要走 pnpm run dev:web 才能热更新，还得重建 apps/web；
 *   - 用户脚本改一行就生效，且能在任意页面显示（不止 DSH）。
 *
 * 提供：
 *   GET /metrics            当前会话指标（JSON）
 *   GET /                    一个自检页面（浏览器直接打开能看到数字）
 *
 * 用法：
 *   node tools/metrics-server.mjs            # 默认 127.0.0.1:8721
 *   node tools/metrics-server.mjs --port=9000
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const PORT = Number(arg('port', process.env.HUD_PORT || 8721));
const HOME = process.env.USERPROFILE || os.homedir();
const SESS_ROOT = path.join(HOME, '.dsh', 'sessions');

/** @type {[string, RegExp][]} */
  const SIGS = [
  ['退出码非0', /\[exit code: ([1-9]\d*)\]/],
  ['沙箱/权限', /EPERM|AuthorizationManager|PSSecurityException|UnauthorizedAccess|拒绝访问/],
  ['语法错误', /SyntaxError|Unexpected token|missing \) after argument|ParserError/],
  ['引用错误', /ReferenceError|is not defined|is not a function/],
  ['类型错误', /TypeError|Cannot read properties of (undefined|null)/],
  ['找不到', /Cannot find module|MODULE_NOT_FOUND|ENOENT|not found|NOT_FOUND|CommandNotFoundException/],
  ['超时', /timed out|aborted due to timeout|still running after/],
  ['编码/引号', /InvalidEndOfLine|字符串缺少终止符|参数列表中缺少/],
  ['断言失败', /AssertionError|FAIL |✖ /]
];
const classify = t => SIGS.filter(([, re]) => re.test(t)).map(([n]) => n);

function findSession() {
  const want = process.env.DSH_SESSION_ID;
  const all = [];
  if (!fs.existsSync(SESS_ROOT)) return null;
  for (const proj of fs.readdirSync(SESS_ROOT)) {
    const pd = path.join(SESS_ROOT, proj);
    if (!fs.statSync(pd).isDirectory()) continue;
    for (const sid of fs.readdirSync(pd)) {
      const f = path.join(pd, sid, 'session.v4.jsonl.zstd');
      if (fs.existsSync(f)) all.push({ id: sid, file: f, mtime: fs.statSync(f).mtimeMs });
    }
  }
  if (!all.length) return null;
  return all.find(s => s.id === want) || all.sort((a, b) => b.mtime - a.mtime)[0];
}

function compute() {
  const s = findSession();
  if (!s) return { ok: false, error: 'no session log' };
  let raw;
  try { raw = zlib.zstdDecompressSync(fs.readFileSync(s.file)).toString('utf8'); }
  catch (e) { return { ok: false, error: 'decompress: ' + e.message }; }

  const names = new Map();
  const calls = [];
  const results = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch (_) { continue; }
    if (o.type === 'tool/call') { names.set(o.data.callId, o.data.name); calls.push({ id: o.data.callId, name: o.data.name, args: String(o.data.arguments || ''), turn: o.data.turn }); }
    else if (o.type === 'tool/result') {
      const txt = (o.data.message?.content || []).map(c => c.text || '').join('\n');
      const cid = o.data.message?.source?.callId || o.data.toolCallId;
      results.push({ cid, text: txt });
    }
  }
  const byCall = new Map(calls.map(c => [c.id, c]));

  let failed = 0, streak = 0, maxStreak = 0;
  const byTool = {}, bySig = {};
  const rows = [];
  for (const r of results) {
    const c = byCall.get(r.cid) || {};
    const sigs = classify(r.text);
    const bad = sigs.length > 0;
    if (bad) { failed++; streak++; if (streak > maxStreak) maxStreak = streak; } else streak = 0;
    const tool = c.name || '?';
    byTool[tool] = byTool[tool] || { calls: 0, fails: 0 };
    byTool[tool].calls++; if (bad) byTool[tool].fails++;
    for (const x of sigs) bySig[x] = (bySig[x] || 0) + 1;
    rows.push({ tool, bad, sigs, args: c.args || '', turn: c.turn });
  }

  // 弯路簇
  const g = new Map();
  for (const r of rows) {
    const k = r.tool + '::' + r.args.replace(/\s+/g, ' ').slice(0, 70);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(r);
  }
  let detours = 0;
  for (const [, list] of g) if (list.length >= 3 && list.filter(x => x.bad).length >= 2) detours++;

  const total = results.length;
  return {
    ok: true,
    session: s.id,
    at: new Date().toISOString(),
    total,
    failed,
    rate: total ? Math.round(failed / total * 100) : 0,
    currentStreak: streak,
    maxStreak,
    detours,
    byTool,
    bySig
  };
}

const server = http.createServer((req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
  if (req.url.startsWith('/metrics')) {
    const m = compute();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...cors });
    res.end(JSON.stringify(m));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>DSH 指标</title>
<style>body{font:14px/1.6 system-ui;background:#111;color:#eee;padding:24px}
b{color:#4ade80}.bad{color:#f87171}pre{background:#1b1b1b;padding:12px;border-radius:8px}</style>
<h2>会话指标（每 2 秒刷新）</h2><div id="v">加载中…</div><pre id="raw"></pre>
<script>
async function tick(){
  try{
    const m = await (await fetch('/metrics')).json();
    if(!m.ok){ document.getElementById('v').textContent='无数据: '+m.error; return; }
    document.getElementById('v').innerHTML =
      '调用 <b>'+m.total+'</b>　失败 <span class="bad">'+m.failed+'</span>　失败率 <b>'+m.rate+'%</b><br>'+
      '当前连续失败 '+m.currentStreak+'　历史最长 '+m.maxStreak+'　弯路簇 <b>'+m.detours+'</b>';
    document.getElementById('raw').textContent = JSON.stringify({byTool:m.byTool,bySig:m.bySig},null,1);
  }catch(e){ document.getElementById('v').textContent='连不上服务'; }
}
tick(); setInterval(tick,2000);
</script>`);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`指标服务已启动: http://127.0.0.1:${PORT}/`);
  console.log(`JSON:            http://127.0.0.1:${PORT}/metrics`);
});
