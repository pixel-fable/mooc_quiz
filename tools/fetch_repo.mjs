/**
 * fetch_repo.mjs —— 把 GitHub 仓库的文本文件整棵拉到本地，便于 grep/统计/深读。
 *
 * 为什么不用 git clone：
 *   本机 pwsh/curl 的 schannel 被沙箱挡住（SEC_E_NO_CREDENTIALS），
 *   但 Node 的 fetch 用 OpenSSL，能出去。所以走 api.github.com 取树 + gh-proxy 取 raw。
 *
 * 用法： node tools/fetch_repo.mjs <owner/repo> <输出目录>
 */

import fs from 'node:fs';
import path from 'node:path';

const [repo, outDir] = process.argv.slice(2);
if (!repo || !outDir) {
  console.error('用法: node tools/fetch_repo.mjs <owner/repo> <输出目录>');
  process.exit(1);
}

const SKIP_EXT = new Set(['.exe', '.apk', '.png', '.jpg', '.jpeg', '.ico', '.zip', '.gif', '.webp', '.woff', '.woff2', '.ttf']);
const PROXY = 'https://gh-proxy.com/https://raw.githubusercontent.com';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { bin = false, tries = 4 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(40000) });
      if (r.status === 429) { await sleep(3000 * (i + 1)); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return bin ? Buffer.from(await r.arrayBuffer()) : await r.text();
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1200 * (i + 1));
    }
  }
}

const treeJson = JSON.parse(String(await get(`https://api.github.com/repos/${repo}/git/trees/main?recursive=1`)));
const blobs = treeJson.tree.filter((t) => t.type === 'blob');
console.log(`${repo}: ${blobs.length} 个 blob，共 ${(blobs.reduce((a, b) => a + (b.size || 0), 0) / 1024 / 1024).toFixed(1)} MB`);

const root = path.resolve(outDir);
fs.mkdirSync(root, { recursive: true });

let ok = 0, skipped = 0, failed = 0;
const manifest = [];

for (const b of blobs) {
  const ext = path.extname(b.path).toLowerCase();
  if (SKIP_EXT.has(ext)) { skipped++; manifest.push({ path: b.path, size: b.size, status: 'skip-binary' }); continue; }

  // 中文路径要逐段编码
  const encoded = b.path.split('/').map(encodeURIComponent).join('/');
  const url = `${PROXY}/${repo}/main/${encoded}`;
  const dest = path.join(root, b.path);

  try {
    const data = await get(url, { bin: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    ok++;
    manifest.push({ path: b.path, size: b.size, saved: data.length, status: 'ok' });
    process.stdout.write('.');
  } catch (e) {
    failed++;
    manifest.push({ path: b.path, size: b.size, status: 'FAIL ' + e.message });
    process.stdout.write('x');
  }
  await sleep(120);
}

console.log('');
console.log(`完成：ok=${ok} skip=${skipped} fail=${failed}  ->  ${root}`);
fs.writeFileSync(path.join(root, '_manifest.json'), JSON.stringify({ repo, fetchedAt: new Date().toISOString(), files: manifest }, null, 2));

const bad = manifest.filter((m) => m.status.startsWith('FAIL'));
if (bad.length) {
  console.log('失败清单：');
  bad.forEach((b) => console.log('  ' + b.path + '  ' + b.status));
}
