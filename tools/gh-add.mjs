#!/usr/bin/env node
/**
 * tools/gh-add.mjs —— 搜到的 GitHub 项目自动入库（不用人再提醒）
 *
 * 往 docs/04_解释/github-projects.md 末尾的「自动同步」区追加一行；
 * 同时在桌面 06_GitHub项目库/MOOC_GitHub项目库.md 追加同样一行（保持两份一致）。
 * 去重：同一个 owner/repo 只写一次。
 *
 * 用法：
 *   node tools/gh-add.mjs owner/repo "一句话它有什么值得拿" [采纳|否决|只读]
 *   node tools/gh-add.mjs --list           # 看已同步了哪些
 *   node tools/gh-add.mjs --batch file.txt # 每行：owner/repo<TAB>说明<TAB>结论
 */
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO = path.resolve(HERE, '..');
const REPO_DOC = path.join(REPO, 'docs', '04_解释', 'github-projects.md');
const DESK_DOC = 'D:/Downloads/OneDrive/Desktop/MOOC/06_GitHub项目库/MOOC_GitHub项目库.md';
const NL = String.fromCharCode(10);
const MARK = '## 自动同步（搜到即入库）';

const args = process.argv.slice(2);

function section() {
  return [
    '',
    '---',
    '',
    MARK,
    '',
    '> 由 `node tools/gh-add.mjs` 自动追加；同一仓库只写一次。',
    '> 格式：`owner/repo` ｜ 一句话 ｜ 结论（采纳 / 否决 / 只读）',
    '',
    '| 仓库 | 一句话 | 结论 |',
    '|---|---|---|'
  ].join(NL);
}

function ensureSection(file) {
  let t = fs.readFileSync(file, 'utf8');
  if (!t.includes(MARK)) { t = t.trimEnd() + NL + section() + NL; fs.writeFileSync(file, t, 'utf8'); }
  return t;
}

function existing(text) {
  const set = new Set();
  for (const m of text.matchAll(/^\|\s*\[?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\]?/gm)) set.add(m[1].toLowerCase());
  return set;
}

function add(repo, why, verdict) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) { console.log('  ✗ 仓库名不合法: ' + repo); return false; }
  let changed = false;
  for (const file of [REPO_DOC, DESK_DOC]) {
    if (!fs.existsSync(file)) continue;
    let t = ensureSection(file);
    if (existing(t).has(repo.toLowerCase())) { console.log('  ⏭ 已有: ' + repo + '  (' + path.basename(file) + ')'); continue; }
    t = t.trimEnd() + NL + '| [' + repo + '](https://github.com/' + repo + ') | ' + why + ' | ' + (verdict || '只读') + ' |' + NL;
    fs.writeFileSync(file, t, 'utf8');
    changed = true;
    console.log('  ✅ 入库: ' + repo + '  (' + path.basename(file) + ')');
  }
  return changed;
}

if (!args.length || args[0] === '--help') {
  console.log('用法: node tools/gh-add.mjs owner/repo "一句话" [采纳|否决|只读]');
  process.exit(0);
}

if (args[0] === '--list') {
  const t = fs.existsSync(REPO_DOC) ? fs.readFileSync(REPO_DOC, 'utf8') : '';
  const list = [...t.matchAll(/^\|\s*\[([A-Za-z0-9_.\/-]+)\]\(https:\/\/github\.com/gm)].map(m => m[1]);
  console.log('已入库 ' + list.length + ' 个：');
  for (const l of list) console.log('  ' + l);
  process.exit(0);
}

if (args[0] === '--batch') {
  const f = args[1];
  if (!f || !fs.existsSync(f)) { console.error('找不到清单文件: ' + f); process.exit(1); }
  let n = 0;
  for (const line of fs.readFileSync(f, 'utf8').split(NL)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [repo, why, verdict] = line.split('\t');
    if (add(repo.trim(), (why || '').trim() || '待补说明', (verdict || '').trim() || '只读')) n++;
  }
  console.log('批量入库 ' + n + ' 个');
  process.exit(0);
}

add(args[0], args[1] || '待补说明', args[2] || '只读');
