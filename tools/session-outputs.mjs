/**
 * tools/session-outputs.mjs —— 会话产出盘点（防漏）
 *
 * 读某个会话的日志，抽出「碰过的所有文件路径 + 所有 GitHub 仓库」，
 * 逐个检查，给出三态对账：存在 / 已移动（给出新位置）/ 真缺失。
 *
 * 用法：
 *   node tools/session-outputs.mjs                    # 本会话
 *   node tools/session-outputs.mjs --session=<id>     # 指定会话
 *   node tools/session-outputs.mjs --list             # 列出会话
 *   node tools/session-outputs.mjs --json             # 机读
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const has = k => argv.includes('--' + k);

const HOME = process.env.USERPROFILE;
const SESS = path.join(HOME, '.dsh', 'sessions');
const ROOT = path.resolve(process.cwd());

/* ---------- 会话列表 ---------- */
const sessions = [];
for (const proj of fs.readdirSync(SESS)) {
  const pd = path.join(SESS, proj);
  let st; try { st = fs.statSync(pd); } catch (_) { continue; }
  if (!st.isDirectory()) continue;
  for (const sid of fs.readdirSync(pd)) {
    const f = path.join(pd, sid, 'session.v4.jsonl.zstd');
    if (!fs.existsSync(f)) continue;
    const s = fs.statSync(f);
    sessions.push({ proj, sid, f, size: s.size, mtime: s.mtime });
  }
}
sessions.sort((a, b) => b.mtime - a.mtime);

if (has('list')) {
  console.log('会话列表（按时间倒序）：');
  for (const s of sessions.slice(0, 25)) {
    console.log(`  ${s.sid}  ${(s.size / 1024 / 1024).toFixed(1)}MB  ${s.mtime.toISOString().slice(0, 16)}`);
  }
  console.log(`\n共 ${sessions.length} 个会话。用 --session=<id> 指定要盘点的那个。`);
  process.exit(0);
}

const sidArg = arg('session', process.env.DSH_SESSION_ID || '');
const target = sidArg
  ? sessions.find(s => s.sid === sidArg || s.sid.includes(sidArg))
  : sessions[0];
if (!target) { console.error('找不到会话:', sidArg); process.exit(1); }

/* ---------- 解压 ---------- */
const raw = zlib.zstdDecompressSync(fs.readFileSync(target.f)).toString('utf8');

/* ---------- 抽路径 ---------- */
const paths = new Set();
const repos = new Map();
const addPath = p => {
  let s = String(p).replace(/\\\\/g, '/').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (s.length < 5 || s.length > 200) return;
  if (!/\.(md|mjs|js|cjs|ts|py|ps1|bat|cmd|json|txt|yml|log)$/i.test(s)) return;
  // 过滤 \r\n 被误当路径分隔产生的假路径
  if (/\/(r|n)(\/|$)/.test(s)) return;
  paths.add(s);
};
for (const m of raw.matchAll(/"path"\s*:\s*"([^"]+)"/g)) addPath(m[1]);
for (const m of raw.matchAll(/[A-Za-z]:[\\/][^"'\s,]{3,180}\.(?:md|mjs|js|py|ps1|bat|json|txt|log)/g)) addPath(m[0]);
for (const m of raw.matchAll(/`([A-Za-z0-9_\-.\/\u4e00-\u9fa5]{2,180}\.(?:md|mjs|js|py|ps1|json|txt))`/g)) addPath(m[1]);
for (const m of raw.matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g)) {
  const r = m[1].replace(/\.git$/, '').replace(/[.,)]$/, '');
  if (/^(features|topics|about|sponsors|orgs|users)$/.test(r.split('/')[0])) continue;
  repos.set(r, (repos.get(r) || 0) + 1);
}

/* ---------- 建仓库内文件名索引（用于判"已移动"） ---------- */
const byName = new Map();
(function walk(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of ents) {
    if (['node_modules', '.git', '_ref', 'wheels', '__pycache__'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else {
      const n = e.name;
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push(path.relative(ROOT, p).replace(/\\/g, '/'));
    }
  }
})(ROOT);

/** 额外索引：桌面 MOOC 目录 + 回收站（文件被移出仓库后仍能判为"已移动"） */
const EXTRA_ROOTS = [
  'D:/Downloads/OneDrive/Desktop/MOOC',
  path.join(ROOT, '_回收站')
];
for (const root of EXTRA_ROOTS) {
  if (!fs.existsSync(root)) continue;
  (function walkExtra(d) {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const q = path.join(d, e.name);
      if (e.isDirectory()) walkExtra(q);
      else {
        const n = e.name;
        if (!byName.has(n)) byName.set(n, []);
        byName.get(n).push(q.replace(/\\/g, '/'));
      }
    }
  })(root);
}

/* ---------- 三态判定 ---------- */
/* ---------- 改名映射（旧名 → 现役文件） ---------- */
const NAMING_ALIASES = (() => {
  try {
    const f = path.join(ROOT, '_归档', '命名变体.json');
    return JSON.parse(fs.readFileSync(f, 'utf8')).aliases || {};
  } catch { return {}; }
})();

const state = { exist: [], moved: [], missing: [] };
for (const p of paths) {
  let abs = /^[A-Za-z]:/.test(p) ? p : path.resolve(ROOT, p);
  abs = abs.replace(/\//g, path.sep);
  if (fs.existsSync(abs)) { state.exist.push(p); continue; }

  const base = path.basename(p);
  const cands = (byName.get(base) || []).filter(x => !x.startsWith('_归档/'));
  if (cands.length) { state.moved.push({ from: p, to: cands }); continue; }

  const archived = (byName.get(base) || []).filter(x => x.startsWith('_归档/'));
  if (archived.length) { state.moved.push({ from: p, to: archived }); continue; }

  // 改名映射命中 → 归入 moved（null 表示有意不保留）
  const aliasHit = NAMING_ALIASES[base] !== undefined ? NAMING_ALIASES[base] : NAMING_ALIASES[path.relative(ROOT, abs).replace(/\\/g, '/')];
  if (aliasHit !== undefined) {
    state.moved.push({ from: p, to: aliasHit ? [aliasHit] : ['(有意未保留：见 _归档/归档台账.md 命名变体对账表)'] });
    continue;
  }

  // 只报仓库内的路径为缺失
  if (!/^[A-Za-z]:/.test(p) || path.resolve(abs).startsWith(ROOT)) state.missing.push(p);
}

const out = {
  session: target.sid,
  at: target.mtime.toISOString(),
  mentioned: paths.size,
  exist: state.exist.length,
  moved: state.moved.length,
  missing: state.missing.length,
  missingList: state.missing,
  movedList: state.moved.slice(0, 200),
  repos: [...repos.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => ({ repo: r, mentions: n }))
};

if (has('json')) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }

console.log(`会话: ${target.sid}`);
console.log(`时间: ${target.mtime.toISOString().slice(0, 16)}  大小: ${(target.size / 1024 / 1024).toFixed(1)}MB`);
console.log('');
console.log('=== 文件路径对账 ===');
console.log(`  提到 ${out.mentioned} 个`);
console.log(`  ✅ 原地存在      ${out.exist}`);
console.log(`  📦 已移动/已归档  ${out.moved}`);
console.log(`  ❌ **真缺失**     ${out.missing}`);
if (out.missingList.length) {
  console.log('');
  console.log('  真缺失清单（要么找回来，要么确认是有意没落地）:');
  for (const m of out.missingList.slice(0, 50)) console.log('    ❌ ' + m);
  if (out.missingList.length > 50) console.log(`    …还有 ${out.missingList.length - 50} 个`);
}
if (out.movedList.length) {
  console.log('');
  console.log('  已移动（抽查前 10 条）:');
  for (const m of out.movedList.slice(0, 10)) console.log(`    📦 ${path.basename(m.from)} → ${m.to[0]}`);
}
console.log('');
console.log(`=== GitHub 仓库（${out.repos.length} 个，前 30）===`);
for (const r of out.repos.slice(0, 30)) console.log(`  ${String(r.mentions).padStart(3)}  ${r.repo}`);
console.log('');
console.log('=== 下一步 ===');
console.log('  1) 真缺失逐个确认');
console.log('  2) 仓库清单与 docs/04_解释/github-projects.md 对比，新的补进去');
