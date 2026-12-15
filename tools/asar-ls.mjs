/**
 * tools/asar-ls.mjs —— 不依赖任何库，直接读 Electron asar 的文件清单
 * asar 格式：4B uint32(=4) + 4B headerSize + 4B uint32(=headerLen) + headerLen JSON
 */
import fs from 'node:fs';

const file = process.argv[2] || 'D:/Install/DEEPSEEK/resources/app.asar';
const pattern = process.argv[3] ? new RegExp(process.argv[3], 'i') : null;

const fd = fs.openSync(file, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerLen = head.readUInt32LE(12);
const buf = Buffer.alloc(headerLen);
fs.readSync(fd, buf, 0, headerLen, 16);
fs.closeSync(fd);

const header = JSON.parse(buf.toString('utf8'));

const out = [];
function walk(node, prefix) {
  for (const [name, v] of Object.entries(node.files || {})) {
    const p = prefix + '/' + name;
    if (v.files) walk(v, p);
    else out.push({ path: p, size: v.size || 0 });
  }
}
walk(header, '');
console.log('文件总数:', out.length);

const hits = pattern ? out.filter(f => pattern.test(f.path)) : out;
console.log('匹配:', hits.length);
hits.slice(0, 60).forEach(f => console.log(`  ${(f.size / 1024).toFixed(0)}KB  ${f.path}`));
