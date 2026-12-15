/**
 * tools/session-compare.mjs —— 两个会话的工作量对比（精确版，解析 tool/call）
 *
 * 用法：node tools/session-compare.mjs [会话A片段] [会话B片段]
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const HOME = process.env.USERPROFILE;
const SESS = path.join(HOME, '.dsh', 'sessions');
const ROOT = process.cwd();

function findSession(frag) {
  const out = [];
  for (const proj of fs.readdirSync(SESS)) {
    const pd = path.join(SESS, proj);
    let st; try { st = fs.statSync(pd); } catch (_) { continue; }
    if (!st.isDirectory()) continue;
    for (const sid of fs.readdirSync(pd)) {
      if (frag && !sid.includes(frag)) continue;
      const f = path.join(pd, sid, 'session.v4.jsonl.zstd');
      if (fs.existsSync(f)) out.push({ sid, f, mtime: fs.statSync(f).mtime });
    }
  }
  out.sort((x, y) => y.mtime - x.mtime);
  return out[0] || null;
}

function analyze(sess) {
  const raw = zlib.zstdDecompressSync(fs.readFileSync(sess.f)).toString('utf8');
  const lines = raw.split('\n').filter(Boolean);

  const tools = new Map();
  const written = new Map();
  const edits = new Map();
  const repos = new Map();
  let present = 0;

  const norm = v => String(v).replace(/\\\\/g, '\\').replace(/\\/g, '/');

  for (const line of lines) {
    let o; try { o = JSON.parse(line); } catch (_) { continue; }
    if (o.type === 'tool/call' && o.data) {
      const name = o.data.name || '?';
      tools.set(name, (tools.get(name) || 0) + 1);
      let args = {};
      try { args = JSON.parse(o.data.arguments || '{}'); } catch (_) { args = {}; }
      const fp = args.file_path || args.path || args.target;
      if (fp && typeof fp === 'string') {
        if (name === 'write') written.set(norm(fp), (written.get(norm(fp)) || 0) + 1);
        if (name === 'edit') edits.set(norm(fp), (edits.get(norm(fp)) || 0) + 1);
      }
    }
    if (o.type === 'deliverables/presented') present++;
  }

  for (const m of raw.matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g)) {
    const r = m[1].replace(/\.git$/, '').replace(/[.,)]$/, '');
    if (/^(features|topics|about|sponsors|orgs|users|repos)$/.test(r.split('/')[0])) continue;
    repos.set(r, (repos.get(r) || 0) + 1);
  }

  return {
    sid: sess.sid,
    zstdMB: +(fs.statSync(sess.f).size / 1024 / 1024).toFixed(1),
    rawMB: +(raw.length / 1024 / 1024).toFixed(1),
    lines: lines.length,
    tools,
    writtenCount: written.size,
    writeCalls: [...written.values()].reduce((x, y) => x + y, 0),
    editCount: edits.size,
    written: [...written.keys()],
    reposCount: repos.size,
    repos: [...repos.keys()],
    present
  };
}

const A = findSession(process.argv[2] || process.env.DSH_SESSION_ID || '36f95b03');
const B = findSession(process.argv[3] || 'a43ab0d7');
if (!A || !B) { console.error('找不到会话'); process.exit(1); }

const a = analyze(A), b = analyze(B);
const pad = (s, n) => String(s).padEnd(n);
const row = (l, x, y) => console.log(pad(l, 24) + pad(x, 16) + pad(y, 16));

console.log('=== 工作量对比（精确）===\n');
console.log(pad('指标', 24) + pad('本会话', 16) + pad('另一个会话', 16));
console.log('-'.repeat(56));
row('会话', a.sid.slice(8, 16), b.sid.slice(8, 16));
row('压缩体积', a.zstdMB + ' MB', b.zstdMB + ' MB');
row('解压后文本', a.rawMB + ' MB', b.rawMB + ' MB');
row('日志条目', a.lines, b.lines);
row('**写过的不同文件**', a.writtenCount, b.writtenCount);
row('写文件调用次数', a.writeCalls, b.writeCalls);
row('编辑过的文件', a.editCount, b.editCount);
row('碰过的仓库', a.reposCount, b.reposCount);
row('交付卡片', a.present, b.present);
console.log('');
console.log('--- 工具调用次数 ---');
const keys = new Set([...a.tools.keys(), ...b.tools.keys()]);
for (const k of [...keys].sort((x, y) => (b.tools.get(y) || 0) - (b.tools.get(x) || 0))) {
  row('  ' + k, a.tools.get(k) || 0, b.tools.get(k) || 0);
}

console.log('\n--- 对方写过的文件，现在在哪 ---');
let exist = 0; const gone = [];
for (const w of b.written) {
  const abs = /^[A-Za-z]:/.test(w) ? w.replace(/\//g, path.sep) : path.resolve(ROOT, w);
  if (fs.existsSync(abs)) exist++; else gone.push(w);
}
console.log(`  写过 ${b.writtenCount} 个不同文件，仍在原位 ${exist}，不在原位 ${gone.length}`);
if (gone.length) {
  const names = new Set();
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'wheels', '__pycache__'].includes(e.name)) continue;
      const q = path.join(d, e.name);
      if (e.isDirectory()) walk(q); else names.add(e.name);
    }
  })(ROOT);
  const moved = gone.filter(g => names.has(path.basename(g)));
  const lost = gone.filter(g => !names.has(path.basename(g)));
  console.log(`  其中改名的 ${moved.length}，彻底找不到的 ${lost.length}`);
  for (const g of lost.slice(0, 20)) console.log('    ✗ ' + g);
}

const lib = fs.existsSync('docs/04_解释/github-projects.md') ? fs.readFileSync('docs/04_解释/github-projects.md', 'utf8') : '';
const miss = b.repos.filter(r => !lib.includes(r));
console.log('\n--- 对方仓库进库 ---');
console.log(`  碰过 ${b.reposCount}，未进库 ${miss.length}`);
for (const r of miss.slice(0, 20)) console.log('    ✗ ' + r);
