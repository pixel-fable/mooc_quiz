#!/usr/bin/env node
/**
 * tools/session-report.mjs —— 会话自审报告（量化"我的成功率与弯路"）
 *
 * 为什么需要它：靠回忆复盘只能想起一小部分错误（实测本会话 89 次失败，我只能列出 12 条）。
 * 这个工具把 DSH 会话日志（session.v4.jsonl.zstd）当数据源，算：
 *   1. 工具调用成功率 / 失败率
 *   2. 失败类型分布（按错误签名）
 *   3. 按工具、按轮次的失败分布
 *   4. **弯路检测**：同样的调用反复做、且反复失败 → 一个弯路簇
 *   5. 连续失败段（说明当时卡住了）
 *
 * 用法：
 *   node tools/session-report.mjs                 # 本会话（由 DSH_SESSION_ID 决定）
 *   node tools/session-report.mjs --session <id>  # 指定会话
 *   node tools/session-report.mjs --all           # 全部会话汇总
 *   node tools/session-report.mjs --json          # 只输出 JSON
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const HOME = process.env.USERPROFILE || process.env.HOME;
const SESS_ROOT = path.join(HOME, '.dsh', 'sessions');
const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const has = k => argv.includes('--' + k);

/* ---------------- 定位会话文件 ---------------- */
function findSessions() {
  const out = [];
  if (!fs.existsSync(SESS_ROOT)) return out;
  for (const proj of fs.readdirSync(SESS_ROOT)) {
    const pd = path.join(SESS_ROOT, proj);
    if (!fs.statSync(pd).isDirectory()) continue;
    for (const sid of fs.readdirSync(pd)) {
      const f = path.join(pd, sid, 'session.v4.jsonl.zstd');
      if (fs.existsSync(f)) out.push({ id: sid, file: f, size: fs.statSync(f).size });
    }
  }
  return out.sort((a, b) => b.size - a.size);
}

function loadSession(file) {
  const buf = zlib.zstdDecompressSync(fs.readFileSync(file));
  const lines = buf.toString('utf8').split('\n').filter(Boolean);
  const names = new Map();
  const calls = [];
  const results = [];
  const order = [];
  for (const l of lines) {
    let o; try { o = JSON.parse(l); } catch (_) { continue; }
    if (o.type === 'tool/call') {
      const c = o.data;
      names.set(c.callId, c.name);
      calls.push({ callId: c.callId, name: c.name, args: String(c.arguments || ''), turn: c.turn, step: c.step, time: o.time });
    } else if (o.type === 'tool/result') {
      const txt = (o.data.message?.content || []).map(c => c.text || '').join('\n');
      const cid = o.data.message?.source?.callId || o.data.toolCallId;
      results.push({ callId: cid, name: names.get(cid) || '?', text: txt, time: o.time });
      order.push({ type: 'result', callId: cid });
    } else if (o.type === 'turn/start') {
      order.push({ type: 'turn', turn: o.data?.turn ?? o.seq });
    }
  }
  return { calls, results, names };
}

/* ---------------- 失败识别 ---------------- */
/** @type {[string, RegExp][]} */
  const SIGS = [
  ['退出码非0', /\[exit code: ([1-9]\d*)\]/],
  ['沙箱/权限', /EPERM|AuthorizationManager|PSSecurityException|UnauthorizedAccess|拒绝访问/],
  ['语法错误', /SyntaxError|Unexpected token|missing \) after argument|ParserError/],
  ['引用错误', /ReferenceError|is not defined|is not a function/],
  ['类型错误', /TypeError|Cannot read properties of (undefined|null)/],
  ['找不到', /Cannot find module|MODULE_NOT_FOUND|ENOENT|not found|NOT_FOUND|CommandNotFoundException/],
  ['超时', /timed out|aborted due to timeout|still running after/],
  ['编码/引号', /InvalidEndOfLine|字符串缺少终止符|参数列表中缺少|乱码/],
  ['断言失败', /AssertionError|FAIL |✖ /]
];

function classify(text) {
  const hits = [];
  for (const [name, re] of SIGS) if (re.test(text)) hits.push(name);
  return hits;
}

/* ---------------- 主分析 ---------------- */
function analyze(one) {
  const { calls, results } = loadSession(one.file);
  const byCall = new Map(calls.map(c => [c.callId, c]));
  const rows = results.map(r => {
    const c = byCall.get(r.callId) || {};
    const sigs = classify(r.text);
    return {
      callId: r.callId,
      tool: c.name || r.name || '?',
      turn: c.turn ?? null,
      step: c.step ?? null,
      args: c.args || '',
      sigs,
      failed: sigs.length > 0,
      snippet: r.text.replace(/\s+/g, ' ').slice(0, 120)
    };
  });

  const total = rows.length;
  const failed = rows.filter(r => r.failed).length;

  const byTool = {};
  for (const r of rows) {
    byTool[r.tool] = byTool[r.tool] || { calls: 0, fails: 0 };
    byTool[r.tool].calls++;
    if (r.failed) byTool[r.tool].fails++;
  }

  const bySig = {};
  for (const r of rows) for (const s of r.sigs) bySig[s] = (bySig[s] || 0) + 1;

  const byTurn = {};
  for (const r of rows) {
    if (r.turn == null) continue;
    byTurn[r.turn] = byTurn[r.turn] || { calls: 0, fails: 0 };
    byTurn[r.turn].calls++;
    if (r.failed) byTurn[r.turn].fails++;
  }

  /* 弯路簇：同一工具 + 同一参数前缀，重复 ≥3 次且其中 ≥2 次失败 */
  const groups = new Map();
  for (const r of rows) {
    const key = r.tool + '::' + r.args.replace(/\s+/g, ' ').slice(0, 80);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const detours = [...groups.entries()]
    .map(([key, list]) => ({
      key,
      attempts: list.length,
      fails: list.filter(x => x.failed).length,
      turns: [...new Set(list.map(x => x.turn).filter(t => t != null))]
    }))
    .filter(d => d.attempts >= 3 && d.fails >= 2)
    .sort((a, b) => b.attempts - a.attempts);

  /* 连续失败段 */
  const streaks = [];
  let cur = null;
  for (const r of rows) {
    if (r.failed) {
      if (!cur) cur = { start: r.step, len: 0, tools: new Set(), sigs: new Set() };
      cur.len++;
      cur.tools.add(r.tool);
      r.sigs.forEach(s => cur.sigs.add(s));
    } else if (cur) { streaks.push({ ...cur, tools: [...cur.tools], sigs: [...cur.sigs] }); cur = null; }
  }
  if (cur) streaks.push({ ...cur, tools: [...cur.tools], sigs: [...cur.sigs] });
  streaks.sort((a, b) => b.len - a.len);

  return { id: one.id, sizeKB: Math.round(one.size / 1024), total, failed, rate: total ? Math.round(failed / total * 100) : 0, byTool, bySig, byTurn, detours, streaks, rows };
}

/* ---------------- 输出 ---------------- */
const all = findSessions();
const target = has('all') ? null
  : arg('session', process.env.DSH_SESSION_ID) ? all.find(s => s.id === (arg('session', process.env.DSH_SESSION_ID)))
    : all.find(s => s.id === process.env.DSH_SESSION_ID) || all[0];

if (!target) { console.error('没找到会话日志'); process.exit(1); }

const r = analyze(target);

if (has('json')) { console.log(JSON.stringify({ id: r.id, total: r.total, failed: r.failed, rate: r.rate, byTool: r.byTool, bySig: r.bySig, detours: r.detours, streaks: r.streaks }, null, 2)); process.exit(0); }

console.log(`# 会话自审报告\n`);
console.log(`会话: ${r.id}`);
console.log(`日志: ${r.sizeKB} KB`);
console.log(`统计: 工具结果 ${r.total} 条，**失败 ${r.failed} 条（${r.rate}%）**\n`);

console.log(`## 失败类型分布\n`);
console.log('| 类型 | 次数 |');
console.log('|---|---|');
Object.entries(r.bySig).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`| ${k} | ${v} |`));

console.log(`\n## 按工具\n`);
console.log('| 工具 | 调用 | 失败 | 失败率 |');
console.log('|---|---|---|---|');
Object.entries(r.byTool).sort((a, b) => b[1].calls - a[1].calls).forEach(([t, v]) => {
  console.log(`| ${t} | ${v.calls} | ${v.fails} | ${v.calls ? Math.round(v.fails / v.calls * 100) : 0}% |`);
});

const worstTurns = Object.entries(r.byTurn).filter(([, v]) => v.fails > 0).sort((a, b) => b[1].fails - a[1].fails).slice(0, 8);
if (worstTurns.length) {
  console.log(`\n## 失败最多的轮次（TOP 8）\n`);
  console.log('| 轮 | 调用 | 失败 | 失败率 |');
  console.log('|---|---|---|---|');
  worstTurns.forEach(([t, v]) => console.log(`| ${t} | ${v.calls} | ${v.fails} | ${Math.round(v.fails / v.calls * 100)}% |`));
}

if (r.detours.length) {
  console.log(`\n## 弯路簇（同一操作反复做且反复失败）\n`);
  console.log(`共 **${r.detours.length}** 个弯路簇，下面列最严重的 8 个：\n`);
  r.detours.slice(0, 8).forEach((d, i) => {
    console.log(`${i + 1}. 尝试 **${d.attempts}** 次 / 失败 **${d.fails}** 次（轮次 ${d.turns.slice(0, 6).join(',')}）`);
    console.log(`   \`${d.key.slice(0, 110)}\``);
  });
}

if (r.streaks.length) {
  console.log(`\n## 连续失败段（说明当时卡住了）\n`);
  r.streaks.slice(0, 5).forEach((s, i) => {
    console.log(`${i + 1}. 连续失败 **${s.len}** 次｜工具 ${s.tools.join('/')}｜类型 ${s.sigs.join('+')}`);
  });
}

console.log(`\n## 结论口径\n`);
console.log(`- 失败率 = 失败结果 / 全部工具结果，是"动作层"的成功率，不代表交付质量；`);
console.log(`- **弯路簇数**才是"折腾程度"的指标：同一个操作反复试且反复错；`);
console.log(`- 连续失败段越长，说明当时越该停下来换方法，而不是继续试。`);
