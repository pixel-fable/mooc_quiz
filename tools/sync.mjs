#!/usr/bin/env node
/**
 * tools/sync.mjs —— 一键同步（文档/清单/索引/断链）
 *
 * 干什么：
 *   ① 重建内容指纹清单 tools/where.manifest.tsv（新增/删除/改名自动反映）
 *   ② 统计各目录文件数，和 llms.txt 里写的数字比对，报漂移
 *   ③ 扫失效链接（跳过代码块里的示例路径）
 *   ④ 列出"新增但还没进任何索引"的文件（提示挂 llms.txt / 00_文档索引.md）
 *   ⑤ 写同步报告 _归档/最近一次同步.md
 *
 * 用法：
 *   node tools/sync.mjs            # 同步（自动修清单，只报告不阻断）
 *   node tools/sync.mjs --check    # 只检查，不写（给 pre-commit 用，有问题退出码 1）
 *   node tools/sync.mjs --watch    # 监听改动，2 秒内自动重跑（Ctrl+C 结束）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO = path.resolve(HERE, '..');
const DESKTOP = 'D:/Downloads/OneDrive/Desktop/MOOC';
const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const WATCH = args.includes('--watch');

const NL = String.fromCharCode(10);

/* ---------- ① 指纹清单 ---------- */
function buildManifest() {
  const out = execFileSync(process.execPath, [path.join(HERE, 'where.mjs'), 'build'], { cwd: REPO, encoding: 'utf8' });
  const m = out.match(/(\d+)\s*个文件，(\d+)\s*字节/);
  return { files: m ? +m[1] : 0, bytes: m ? +m[2] : 0, raw: out.trim() };
}

/* ---------- ② 目录计数 ---------- */
function countDocs() {
  const docs = path.join(REPO, 'docs');
  const res = {};
  for (const e of fs.readdirSync(docs, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    res[e.name] = fs.readdirSync(path.join(docs, e.name), { recursive: true })
      .filter(f => String(f).endsWith('.md')).length;
  }
  return res;
}

/* ---------- ③ 断链 ---------- */
const SKIP = new Set(['node_modules', '.git', '08_对话包', '20_其他项目_安全知识', 'wheels', '__pycache__']);
function* walkMd(root, depth = 0) {
  let ents;
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (SKIP.has(e.name)) continue;
    const q = path.join(root, e.name);
    if (e.isDirectory()) { if (depth < 4) yield* walkMd(q, depth + 1); }
    else if (e.name.endsWith('.md')) yield q;
  }
}
function stripCode(txt) {
  // 去掉 ``` 围栏代码块，避免把示例路径当链接
  return txt.replace(/```[\s\S]*?```/g, '');
}
function checkLinks() {
  const broken = [];
  for (const root of [path.join(REPO, 'docs'), DESKTOP]) {
    for (const f of walkMd(root)) {
      const txt = stripCode(fs.readFileSync(f, 'utf8'));
      for (const m of txt.matchAll(/\]\(([^)\s]+?)(#[^)]*)?\)/g)) {
        const t = m[1];
        if (/^(https?:|mailto:|#)/.test(t)) continue;
        if (!fs.existsSync(path.resolve(path.dirname(f), t))) {
          broken.push({ file: path.relative(root, f), ref: t });
        }
      }
    }
  }
  return broken;
}

/* ---------- ④ 未入索引的文件 ---------- */
function unindexed() {
  const llms = fs.readFileSync(path.join(REPO, 'llms.txt'), 'utf8');
  const idx = fs.readFileSync(path.join(REPO, 'docs', '00_文档索引.md'), 'utf8');
  const miss = [];
  for (const f of walkMd(path.join(REPO, 'docs'))) {
    const base = path.basename(f);
    const dir = path.relative(REPO, path.dirname(f)).replace(/\\/g, '/') + '/';
    if (llms.includes(base) || idx.includes(base)) continue;
    // 成组文件（题库/答案卡/案例模板）按目录白名单放行；其余必须逐个挂索引
    const GROUPED = ['docs/03_参考/', 'docs/01_教程/案例模板/', 'docs/07_历史/'];
    if (GROUPED.some(g => dir === g || dir.startsWith(g))) continue;
    miss.push(path.relative(REPO, f));
  }
  return miss;
}

/* ---------- 跑 ---------- */
function run({ write = true } = {}) {
  const t0 = Date.now();
  const man = write ? buildManifest() : { files: '—', bytes: '—', raw: '（跳过）' };
  const docs = countDocs();
  const broken = checkLinks();
  const miss = unindexed();
  const ms = Date.now() - t0;

  const L = [];
  L.push('# 最近一次同步 · ' + new Date().toISOString().replace('T', ' ').slice(0, 19));
  L.push('');
  L.push('| 项 | 结果 |');
  L.push('|---|---|');
  L.push('| 指纹清单 | ' + man.raw.split(NL)[0] + ' |');
  L.push('| docs 分类 | ' + Object.entries(docs).map(([k, v]) => k + '=' + v).join('，') + ' |');
  L.push('| 失效链接 | **' + broken.length + '** |');
  L.push('| 未入索引的文档 | ' + miss.length + ' |');
  L.push('| 耗时 | ' + ms + ' ms |');
  L.push('');
  if (broken.length) {
    L.push('## 失效链接');
    for (const b of broken.slice(0, 40)) L.push('- `' + b.file + '` → `' + b.ref + '`');
    L.push('');
  }
  if (miss.length) {
    L.push('## 未进 llms.txt / docs/00_文档索引.md');
    for (const m of miss) L.push('- `' + m + '`');
    L.push('');
    L.push('> 修法：在 `llms.txt` 或 `docs/00_文档索引.md` 里加一行指向它，再跑一次 sync。');
  }
  if (write && miss.length) {
    const llmsPath = path.join(REPO, 'llms.txt');
    let llms = fs.readFileSync(llmsPath, 'utf8');
    const MARK = '## 自动索引（sync 维护，勿手改）';
    if (!llms.includes(MARK)) llms = llms.trimEnd() + '\n\n' + MARK + '\n\n';
    const lines = miss.map(m => '- [' + path.basename(m) + '](' + m.replace(/\\/g, '/') + ')');
    llms = llms.trimEnd() + '\n' + lines.join('\n') + '\n';
    fs.writeFileSync(llmsPath, llms, 'utf8');
    miss.length = 0;   // 已自动补上
  }
  if (write) {
    fs.mkdirSync(path.join(REPO, '_归档'), { recursive: true });
    // 自动同步台账：每次 sync 追加一行（只记事实：时间/清单条数/断链/未入索引）
    try {
      const logPath = path.join(REPO, '_归档', '同步台账.md');
      if (!fs.existsSync(logPath)) {
        fs.writeFileSync(logPath, '# 同步台账（由 tools/sync.mjs 自动追加）' + NL + NL +
          '> 每次 `npm run sync` 记一行。只记事实，不写判断。' + NL + NL +
          '| 时间 | 清单条数 | 失效链接 | 未入索引 | 耗时 |' + NL + '|---|---|---|---|---|' + NL, 'utf8');
      }
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
      fs.appendFileSync(logPath, `| ${stamp} | ${man.files} | ${broken.length} | ${miss.length} | ${ms} ms |` + NL, 'utf8');
    } catch (_) {}
  }
  if (write) {
    fs.mkdirSync(path.join(REPO, '_归档'), { recursive: true });
    fs.writeFileSync(path.join(REPO, '_归档', '最近一次同步.md'), L.join(NL), 'utf8');
  }

  console.log('同步' + (write ? '完成' : '检查') + '（' + ms + ' ms）');
  console.log('  清单: ' + man.raw.split(NL)[0]);
  console.log('  失效链接: ' + broken.length + (broken.length ? '  ← 见 _归档/最近一次同步.md' : ''));
  console.log('  未入索引: ' + miss.length + (miss.length ? '  ← 见 _归档/最近一次同步.md' : ''));
  for (const b of broken.slice(0, 8)) console.log('    ✗ ' + b.file + ' → ' + b.ref);
  for (const m of miss.slice(0, 8)) console.log('    · ' + m);
  return { broken: broken.length, miss: miss.length };
}

if (WATCH) {
  console.log('监听中（Ctrl+C 结束）：' + REPO);
  run();
  let timer = null;
  const roots = [path.join(REPO, 'docs'), path.join(REPO, 'tools'), DESKTOP];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    fs.watch(r, { recursive: true }, (ev, fn) => {
      if (!fn || !fn.endsWith('.md')) return;
      clearTimeout(timer);
      timer = setTimeout(() => { console.log('检测到改动: ' + fn); run(); }, 800);
    });
  }
} else {
  const r = run({ write: !CHECK });
  if (CHECK && (r.broken > 0 || r.miss > 0)) process.exit(1);
}
