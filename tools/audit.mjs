/**
 * _audit.mjs —— 完整性审计：文档里提到的路径，实际存在吗
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const docs = fs.readdirSync(ROOT).filter(f => f.endsWith('.md'));
const referenced = new Map();

// 从 md 里抽 `xxx.md` / `xxx.json` / `xxx.mjs` / `xxx.ps1` 这类路径
const re = /`([A-Za-z0-9_\-./\\]+\.(?:md|json|mjs|js|ps1|py|txt|yml))`/g;
for (const d of docs) {
  const txt = fs.readFileSync(path.join(ROOT, d), 'utf8');
  let m;
  while ((m = re.exec(txt)) !== null) {
    const p = m[1];
    if (/^(node_modules|_ref)\//.test(p)) continue;
    if (!referenced.has(p)) referenced.set(p, new Set());
    referenced.get(p).add(d);
  }
}

const missing = [];
/** 全库按文件名建索引（文档移动后，裸文件名也能解析） */
const nameIndex = new Set();
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (['node_modules', '.git', '_ref', '_回收站', 'wheels', '__pycache__'].includes(e.name)) continue;
    const q = path.join(d, e.name);
    if (e.isDirectory()) walk(q); else nameIndex.add(e.name);
  }
})(ROOT);
for (const [p, from] of referenced) {
  const abs = path.resolve(ROOT, p);
  const existsHere = fs.existsSync(abs) || nameIndex.has(path.basename(p));
  if (!existsHere) missing.push({ p, from: [...from] });
}

console.log('=== 文档引用但缺失的路径 ===');
if (!missing.length) console.log('  无');
else missing.sort((a, b) => b.from.length - a.from.length).forEach(m =>
  console.log(`  ❌ ${m.p}   （${m.from.length} 篇文档提到：${m.from.slice(0, 3).join(', ')}${m.from.length > 3 ? '…' : ''}）`));

/* ---- 结构完整性检查 ---- */
const expect = [
  ['文档索引', 'docs/00_文档索引.md'],
  ['上手手册', 'docs/01_教程/上手手册_怎么用怎么测.md'],
  ['使用说明', 'docs/01_教程/全自动答题_使用说明.md'],
  ['交接', 'docs/02_操作指南/交接_下一轮对话从这里开始.md'],
  ['配置说明', 'docs/02_操作指南/配置说明.md'],
  ['整理规范', 'docs/02_操作指南/文档整理规范.md'],
  ['答案资产目录', 'docs/03_参考'],
  ['台账', 'docs/03_参考/台账_待办与决策.md'],
  ['上游解剖', 'docs/04_解释/上游深度学习_架构解剖.md'],
  ['GitHub 项目库', 'docs/04_解释/github-projects.md'],
  ['需求规格书', 'docs/05_需求与设计/需求规格书.md'],
  ['架构决策目录', 'docs/06_决策记录'],
  ['项目说明书', 'AGENTS.md'],
  ['根 README', 'README.md'],
  ['AI 检索索引', 'llms.txt'],
  ['上游许可声明', 'NOTICE.md'],
  ['框架 core', 'packages/core/index.mjs'],
  ['框架流程', 'packages/core/flow.mjs'],
  ['框架 resolve', 'packages/core/resolve.mjs'],
  ['题干指纹', 'packages/core/stem.mjs'],
  ['课程配置加载', 'packages/core/course.mjs'],
  ['站点包', 'packages/site-icourse163/site.mjs'],
  ['站点端口', 'packages/site-icourse163/ports.mjs'],
  ['CLI', 'bin/mooc.mjs'],
  ['课程配置', 'courses/oral-english.json'],
  ['表驱动用例', 'tests/fixtures/cases.json'],
  ['失败产物目录', 'artifacts'],
  ['git 仓库', '.git'],
  ['git hook', '.git/hooks/pre-commit'],
  ['测试床', 'quizauto/tests/quizlite.harness.mjs'],
  ['tsconfig', 'quizauto/tsconfig.json'],
  ['VSCode 任务', '.vscode/tasks.json'],
  ['归档说明', '_归档/README.md']
];

/** 已知待实现（不算结构缺口） */
const pending = [['断点状态', 'state.json']]

console.log('\n=== 结构完整性 ===');
const gaps = [];
for (const [label, rel] of expect) {
  const abs = path.resolve(ROOT, rel);
  const okk = fs.existsSync(abs);
  console.log(`  ${okk ? '✅' : '❌'} ${label.padEnd(22)} ${rel}`);
  if (!okk) gaps.push(rel);
}

console.log('\n=== 结论 ===');
console.log('  缺失引用:', missing.length, '| 结构缺口:', gaps.length);
if (gaps.length) console.log('  待补:', gaps.join(', '));
