/**
 * tools/recover-from-session.mjs —— 从会话日志里恢复被丢掉的文件
 *
 * 原理：日志里每条 `tool/call` 的 arguments 带着 write 的完整 content。
 *       所以"文件丢了"不等于"内容没了"。
 *
 * 用法：
 *   node tools/recover-from-session.mjs --session=a43ab0d7 --list
 *   node tools/recover-from-session.mjs --session=a43ab0d7 --restore <相对路径或文件名>
 *   node tools/recover-from-session.mjs --session=a43ab0d7 --restore-all --to=_归档/待恢复
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const a = argv.find(x => x.startsWith('--' + k + '='));
  if (a) return a.slice(k.length + 3);
  const i = argv.indexOf('--' + k);            // 支持 --restore xxx 空格形式
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return d;
};
const has = k => argv.includes('--' + k);
const ROOT = process.cwd();
const HOME = process.env.USERPROFILE;
const SESS = path.join(HOME, '.dsh', 'sessions');

const frag = arg('session', process.env.DSH_SESSION_ID || '');
let target = null;
for (const proj of fs.readdirSync(SESS)) {
  const pd = path.join(SESS, proj);
  let st; try { st = fs.statSync(pd); } catch (_) { continue; }
  if (!st.isDirectory()) continue;
  for (const sid of fs.readdirSync(pd)) {
    if (frag && !sid.includes(frag)) continue;
    const f = path.join(pd, sid, 'session.v4.jsonl.zstd');
    if (fs.existsSync(f)) target = { sid, f };
  }
}
if (!target) { console.error('找不到会话:', frag); process.exit(1); }

const raw = zlib.zstdDecompressSync(fs.readFileSync(target.f)).toString('utf8');

/** 收集所有 write 调用：path → 最后一次 content */
const writes = new Map();
for (const line of raw.split('\n')) {
  if (!line || !line.includes('tool/call')) continue;
  let o; try { o = JSON.parse(line); } catch (_) { continue; }
  if (o.type !== 'tool/call' || !o.data || o.data.name !== 'write') continue;
  let args; try { args = JSON.parse(o.data.arguments || '{}'); } catch (_) { continue; }
  if (!args.file_path || typeof args.content !== 'string') continue;
  const p = String(args.file_path).replace(/\\\\/g, '\\').replace(/\\/g, '/');
  writes.set(p, { content: args.content, seq: o.seq, time: o.time });
}

console.log(`会话 ${target.sid}：共 ${writes.size} 次不同文件的 write 记录`);

/* ---- 哪些已经不存在 ---- */
/** 全库文件名索引：判断"是丢了"还是"只是被归档/改名了" */
const nameIndex = new Set();
(function walkIdx(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (['node_modules', '.git', 'wheels', '__pycache__'].includes(e.name)) continue;
    const q = path.join(d, e.name);
    if (e.isDirectory()) walkIdx(q); else nameIndex.add(e.name);
  }
})(ROOT);

const missing = [];
const relocated = [];
for (const [p, v] of writes) {
  const abs = /^[A-Za-z]:/.test(p) ? p.replace(/\//g, path.sep) : path.resolve(ROOT, p);
  if (fs.existsSync(abs)) continue;
  if (nameIndex.has(path.basename(p))) { relocated.push(p); continue; }   // 已归档/改名，不算丢
  missing.push({ p, ...v });
}

if (has('list') || (!has('restore') && !has('restore-all'))) {
  console.log(`\n被归档/改名的：${relocated.length} 个（不算丢）`);
  console.log(`真正丢失的：${missing.length} 个\n`);
  for (const m of missing.slice(0, 60)) {
    const kb = (Buffer.byteLength(m.content, 'utf8') / 1024).toFixed(1);
    console.log(`  ${String(kb).padStart(6)} KB  seq=${String(m.seq).padStart(5)}  ${m.p}`);
  }
  if (missing.length > 60) console.log(`  …还有 ${missing.length - 60} 个`);
  console.log('\n恢复用法：');
  console.log('  node tools/recover-from-session.mjs --session=' + target.sid.slice(8, 16) + ' --restore <文件名>');
  console.log('  node tools/recover-from-session.mjs --session=' + target.sid.slice(8, 16) + ' --restore-all --to=_归档/待恢复');
  process.exit(0);
}

/* ---- 恢复 ---- */
const to = arg('to', '_归档/待恢复');
let n = 0;
if (has('restore-all')) {
  fs.mkdirSync(path.join(ROOT, to), { recursive: true });
  for (const m of missing) {
    const out = path.join(ROOT, to, path.basename(m.p));
    fs.writeFileSync(out, m.content, 'utf8');
    n++;
    console.log(`  ✅ ${path.basename(m.p)} ← ${(Buffer.byteLength(m.content, 'utf8') / 1024).toFixed(1)} KB`);
  }
  console.log(`\n恢复到 ${to}/ 共 ${n} 个（先别直接放回原位，看过再说）`);
} else {
  const want = arg('restore', '');
  const hits = [...writes.entries()].filter(([p]) => p === want || path.basename(p) === path.basename(want));
  if (!hits.length) { console.error('没找到:', want); process.exit(1); }
  for (const [p, v] of hits) {
    let outAbs = /^[A-Za-z]:/.test(p) ? p.replace(/\//g, path.sep) : path.resolve(ROOT, p);
    if (fs.existsSync(outAbs)) { console.log(`  ⏭ 已存在，跳过: ${p}`); continue; }
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, v.content, 'utf8');
    n++;
    console.log(`  ✅ ${p} ← ${(Buffer.byteLength(v.content, 'utf8') / 1024).toFixed(1)} KB`);
  }
  console.log(`\n恢复 ${n} 个`);
}
