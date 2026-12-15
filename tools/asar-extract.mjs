/**
 * tools/asar-extract.mjs —— 从 asar 里按路径提取文件（不依赖 asar 库）
 * 用法: node tools/asar-extract.mjs <asar> <outDir> <路径前缀或正则>
 */
import fs from 'node:fs';
import path from 'node:path';

const asar = process.argv[2] || 'D:/Install/DEEPSEEK/resources/app.asar';
const outDir = process.argv[3] || '_asar_out';
const pat = new RegExp(process.argv[4] || '.', 'i');

const fd = fs.openSync(asar, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerLen = head.readUInt32LE(12);
const hb = Buffer.alloc(headerLen);
fs.readSync(fd, hb, 0, headerLen, 16);
const header = JSON.parse(hb.toString('utf8'));
const dataStart = 16 + headerLen;

const entries = [];
function walk(node, prefix) {
  for (const [name, v] of Object.entries(node.files || {})) {
    const p = prefix + '/' + name;
    if (v.files) walk(v, p);
    else entries.push({ path: p, size: v.size || 0, offset: v.offset != null ? Number(v.offset) : null });
  }
}
walk(header, '');

const targets = entries.filter(e => pat.test(e.path) && e.size > 0 && e.offset != null);
console.log('待提取:', targets.length);

let ok = 0;
for (const t of targets) {
  const buf = Buffer.alloc(t.size);
  fs.readSync(fd, buf, 0, t.size, dataStart + t.offset);
  const dest = path.join(outDir, t.path);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  ok++;
  if (ok <= 20) console.log(`  ✓ ${(t.size / 1024).toFixed(1)}KB  ${t.path}`);
}
fs.closeSync(fd);
console.log(`完成: ${ok}/${targets.length} -> ${outDir}`);
