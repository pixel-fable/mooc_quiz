#!/usr/bin/env node
/**
 * 按内容指纹定位文档（content-addressed index）
 *
 * 原理（学 git 的 .idx / IPFS 的 CID）：
 *   manifest 只有两列：<sha256前12位> <相对路径>
 *   按哈希排序 → 二分查找 O(log n)；同一份内容出现多次 → 天然发现"副本"
 *   内容变了但想找旧位置 → 用旧哈希查，命中即"它现在叫这个名字/跑到这里了"
 *
 * 用法：
 *   node tools/where.mjs build            重建清单（默认索引桌面 MOOC + 仓库 docs）
 *   node tools/where.mjs find <关键词>     按文件名/路径片段找
 *   node tools/where.mjs find <hash>       按哈希找（12 位十六进制）
 *   node tools/where.mjs dup              列出内容完全相同的副本
 *   node tools/where.mjs verify           检查清单里的文件是否还在原处
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO = path.resolve(HERE, '..');
const MANIFEST = path.join(HERE, 'where.manifest.tsv');

/** 默认索引根（可加） */
const ROOTS = [
  { root: path.join(REPO, 'docs'), tag: 'docs' },
  { root: path.join(REPO, 'packages'), tag: 'packages' },
  { root: path.join(REPO, 'quizauto', 'src'), tag: 'quizauto' },
  { root: 'D:/Downloads/OneDrive/Desktop/MOOC', tag: 'desktop' }
];
const SKIP = new Set(['node_modules', '.git', '08_对话包', 'wheels', '__pycache__']);
const EXTS = ['.md', '.mjs', '.js', '.json', '.py', '.ps1', '.txt', '.tsv'];

const hash12 = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);

function walk(dir, out, tag) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (SKIP.has(e.name)) continue;
    const q = path.join(dir, e.name);
    if (e.isDirectory()) { walk(q, out, tag); continue; }
    if (!EXTS.some(x => e.name.toLowerCase().endsWith(x))) continue;
    let st;
    try { st = fs.statSync(q); } catch { continue; }
    if (st.size > 2 * 1024 * 1024) continue;   // 2MB 以上不索引（二进制）
    out.push({ h: hash12(fs.readFileSync(q)), size: st.size, tag, p: q.replace(/\\/g, '/') });
  }
}

function build() {
  const rows = [];
  for (const r of ROOTS) if (fs.existsSync(r.root)) walk(r.root, rows, r.tag);
  rows.sort((a, b) => a.h.localeCompare(b.h) || a.p.localeCompare(b.p));
  const lines = rows.map(r => `${r.h}\t${r.size}\t${r.tag}\t${r.p}`);
  fs.writeFileSync(MANIFEST, lines.join('\n') + '\n', 'utf8');
  const dup = rows.length - new Set(rows.map(r => r.h)).size;
  console.log(`清单已写: ${path.relative(REPO, MANIFEST)}`);
  console.log(`  ${rows.length} 个文件，${lines.join('\n').length} 字节，重复内容组 ${dup}`);
  const byTag = {};
  for (const r of rows) byTag[r.tag] = (byTag[r.tag] || 0) + 1;
  console.log('  ' + Object.entries(byTag).map(([k, v]) => `${k}=${v}`).join('  '));
}

function load() {
  if (!fs.existsSync(MANIFEST)) { console.error('清单不存在，先跑 build'); process.exit(1); }
  const rows = [];
  for (const line of fs.readFileSync(MANIFEST, 'utf8').split('\n')) {
    if (!line) continue;
    const [h, size, tag, ...rest] = line.split('\t');
    rows.push({ h, size: +size, tag, p: rest.join('\t') });
  }
  return rows;
}

function find(q) {
  const rows = load();
  const isHash = /^[0-9a-f]{6,64}$/.test(q);
  const hits = isHash
    ? rows.filter(r => r.h.startsWith(q))
    : rows.filter(r => r.p.toLowerCase().includes(q.toLowerCase()));
  if (!hits.length) {
    console.log(`未命中: ${q}`);
    const near = rows.filter(r => path.basename(r.p).includes(q.slice(0, 3))).slice(0, 5);
    if (near.length) { console.log('相近的：'); for (const n of near) console.log(`  ${n.h}  ${n.p}`); }
    return;
  }
  console.log(`命中 ${hits.length} 处：`);
  for (const h of hits) console.log(`  ${h.h}  ${String(h.size).padStart(8)}  ${h.tag.padEnd(9)} ${h.p}`);
  if (isHash && hits.length > 1) console.log('\n同一内容出现在多处 → 这些是同一份文件的副本。');
}

function dup() {
  const rows = load();
  const by = new Map();
  for (const r of rows) { if (!by.has(r.h)) by.set(r.h, []); by.get(r.h).push(r); }
  const groups = [...by.values()].filter(g => g.length > 1).sort((a, b) => b.length - a.length);
  console.log(`重复内容组: ${groups.length}（共 ${groups.reduce((a, g) => a + g.length, 0)} 个文件）`);
  for (const g of groups.slice(0, 20)) {
    console.log(`\n  ${g[0].h}  ×${g.length}`);
    for (const r of g) console.log(`    ${r.p}`);
  }
}

function verify() {
  const rows = load();
  const missing = [], changed = [];
  for (const r of rows) {
    if (!fs.existsSync(r.p)) { missing.push(r); continue; }
    try { if (hash12(fs.readFileSync(r.p)) !== r.h) changed.push(r); } catch { missing.push(r); }
  }
  console.log(`核对 ${rows.length} 条：缺失 ${missing.length}，内容已变 ${changed.length}`);
  for (const m of missing.slice(0, 20)) console.log(`  缺失  ${m.p}`);
  for (const c of changed.slice(0, 20)) console.log(`  已改  ${c.p}`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'build') build();
else if (cmd === 'find') find(arg || '');
else if (cmd === 'dup') dup();
else if (cmd === 'verify') verify();
else {
  console.log('用法: node tools/where.mjs <build|find <词>|dup|verify>');
}
