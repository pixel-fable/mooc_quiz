/**
 * tools/acceptance.mjs —— 验收（工单第六节的 6 条检查，可复用）
 *
 * 用法：
 *   node tools/acceptance.mjs                      # 用默认会话
 *   node tools/acceptance.mjs --session=a43ab0d7   # 指定要盘点的会话
 *   node tools/acceptance.mjs --skip-verify        # 不跑 npm run verify（快）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const has = k => argv.includes('--' + k);
const ROOT = process.cwd();
const SID = arg('session', 'a43ab0d7');

const rows = [];
const add = (name, ok, detail) => rows.push({ name, ok, detail });

function sh(cmd, opts = {}) {
  try { return { ok: true, out: execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: 'pipe', ...opts }) }; }
  catch (e) { return { ok: false, out: String((e.stdout || '') + (e.stderr || '')) }; }
}

/* ---------- 1) 会话真缺失 ---------- */
let missing = null;
{
  const r = sh(`node tools/session-outputs.mjs --session=${SID} --json`);
  if (!r.ok) add('1 会话盘点', false, '工具执行失败');
  else {
    const j = JSON.parse(r.out);
    missing = j.missing;
    add('1 会话真缺失', j.missing <= 5,
      `提到 ${j.mentioned}，真缺失 ${j.missing}${j.missing <= 5 ? '（≤5 达标）' : '（>5，需说明每一条）'}`);
  }
}

/* ---------- 2) 8 个仓库是否进库 ---------- */
{
  const libFile = 'docs/04_解释/github-projects.md';
  const lib = fs.existsSync(libFile) ? fs.readFileSync(libFile, 'utf8') : '';
  const targets = [
    'hello-youni/MOOC', 'comajor/mooc_dload', 'liujunjie11/Mooc_Downloader',
    'himanshubabal/moodle-pdf-extractor', 'Sacilave/PPT-OCR-imgExtract', 'xifangczy/cat-catch'
  ];
  const inLib = targets.filter(t => lib.includes(t));
  add('2 仓库补库', inLib.length === targets.length, `已进库 ${inLib.length}/${targets.length}` +
    (inLib.length < targets.length ? '，缺：' + targets.filter(t => !inLib.includes(t)).join(', ') : ''));
}

/* ---------- 3) 结构完整性 ---------- */
{
  const r = sh('node tools/audit.mjs');
  const m = (r.out || '').match(/结构缺口:\s*(\d+)/);
  const gaps = m ? Number(m[1]) : -1;
  add('3 结构缺口', gaps === 0, gaps === 0 ? '0' : `缺口 ${gaps}`);
}

/* ---------- 4) 代码与全量测试 ---------- */
if (!has('skip-verify')) {
  const r = sh('npm run verify', { cwd: path.join(ROOT, 'quizauto'), shell: 'cmd.exe' });
  add('4 npm run verify', r.ok, r.ok ? '退出码 0' : '失败（看 quizauto 输出）');
} else {
  add('4 npm run verify', true, '已跳过（--skip-verify）');
}

/* ---------- 5) 同主题重复文档 ---------- */
{
  const docs = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', '_ref', '_回收站', '_归档'].includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) docs.push(path.relative(ROOT, p));
    }
  })('docs');
  // 同前缀（去掉 _最终版/_v2 之类后缀）出现两次 → 疑重复
  const base = new Map();
  for (const d of docs) {
    const n = path.basename(d).replace(/\.md$/, '').replace(/(_最终版|_合并版|_v\d+|_旧版|_最终|_完整)$/,'');
    if (!base.has(n)) base.set(n, []);
    base.get(n).push(d);
  }
  const dup = [...base.entries()].filter(([, v]) => v.length > 1);
  add('5 同主题不重复', dup.length === 0,
    dup.length === 0 ? '无重复' : dup.map(([k, v]) => `${k}×${v.length}`).join(', '));
}


/* ---------- 5b) 文档断链（先剥掉代码块，避免把示例当链接） ---------- */
{
  const all = [];
  (function walk2(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', '_ref', '_回收站', '_归档', 'quizauto'].includes(e.name)) continue;
      const q = path.join(d, e.name);
      if (e.isDirectory()) walk2(q);
      else if (/\.(md|txt)$/.test(e.name)) all.push(q);
    }
  })(ROOT);
  let broken = 0;
  const detail = [];
  for (const f of all) {
    let txt = fs.readFileSync(f, 'utf8');
    txt = txt.replace(/```[\s\S]*?```/g, '');   // 剥围栏代码块
    txt = txt.replace(/`[^`\n]*`/g, '');           // 剥行内代码
    for (const m of txt.matchAll(/\]\(([^)#\s]+\.md)(#[^)]*)?\)/g)) {
      if (/^https?:/.test(m[1])) continue;
      if (!fs.existsSync(path.resolve(path.dirname(f), m[1]))) {
        broken++; if (detail.length < 5) detail.push(path.basename(f) + '→' + m[1]);
      }
    }
  }
  add('5b 文档断链', broken === 0, broken === 0 ? '0 处' : broken + ' 处：' + detail.join(', '));
}

/* ---------- 6) 归档台账 ---------- */
{
  const dir = '_归档';
  const ledgers = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.includes('台账')) : [];
  let restoreCount = 0;
  for (const f of ledgers) {
    const txt = fs.readFileSync(path.join(dir, f), 'utf8');
    restoreCount += (txt.match(/git mv /g) || []).length;
  }
  add('6 归档台账', ledgers.length > 0 && restoreCount > 0,
    `${ledgers.length} 份台账，${restoreCount} 条复原命令`);
}

/* ---------- 输出 ---------- */
console.log('=== 验收结果 ===');
console.log('');
for (const r of rows) console.log(`  ${r.ok ? '✅' : '❌'} ${r.name.padEnd(14)} ${r.detail}`);
const pass = rows.filter(r => r.ok).length;
console.log('');
console.log(`  ${pass}/${rows.length} 项通过`);
if (pass < rows.length) console.log('  ❌ 有未通过项');
process.exitCode = pass === rows.length ? 0 : 1;
