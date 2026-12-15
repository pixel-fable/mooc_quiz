/**
 * tools/gh-file.mjs —— 用 GitHub API 读文件（raw.githubusercontent.com 被拦时用这个）
 *
 * 用法：
 *   node tools/gh-file.mjs ls <owner/repo> [path]
 *   node tools/gh-file.mjs cat <owner/repo> <path>
 */
import fs from 'node:fs';
import path from 'node:path';

const [cmd, repo, target] = process.argv.slice(2);
const H = { 'User-Agent': 'node', Accept: 'application/vnd.github+json' };

async function api(url) {
  const r = await fetch(url, { headers: H, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
  return r.json();
}

if (cmd === 'ls') {
  const p = target || '';
  const list = await api(`https://api.github.com/repos/${repo}/contents/${p}`);
  const arr = Array.isArray(list) ? list : [list];
  arr.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  arr.forEach(x => console.log(`${x.type === 'dir' ? 'DIR ' : 'FILE'}  ${String(x.size || '').padStart(7)}  ${p ? p + '/' : ''}${x.name}`));
} else if (cmd === 'cat') {
  const j = await api(`https://api.github.com/repos/${repo}/contents/${target}`);
  if (Array.isArray(j)) { console.log('（这是目录，用 ls）'); process.exit(1); }
  const text = Buffer.from(j.content, 'base64').toString('utf8');
  console.log(text);
} else {
  console.log('用法: node tools/gh-file.mjs ls <owner/repo> [path] | cat <owner/repo> <path>');
}
