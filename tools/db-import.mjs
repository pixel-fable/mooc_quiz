#!/usr/bin/env node
/**
 * tools/db-import.mjs — 把 artifacts/runs 下的 JSON/JSONL 运行账本导入 SQLite
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, DEFAULT_DB_FILE } from '../packages/storage/sqlite-store.mjs';
import { importRunsDirectory } from '../packages/storage/run-import.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_RUNS_DIR = path.join(REPO_ROOT, 'artifacts', 'runs');

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { db: DEFAULT_DB_FILE, runsDir: DEFAULT_RUNS_DIR, help: false };
  for (const arg of argv || []) {
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg.startsWith('--db=')) {
      const raw = arg.slice('--db='.length);
      if (!raw) throw new Error('empty-db-path');
      out.db = path.resolve(process.cwd(), raw);
    } else if (arg.startsWith('--runs-dir=')) {
      const raw = arg.slice('--runs-dir='.length);
      if (!raw) throw new Error('empty-runs-dir');
      out.runsDir = path.resolve(process.cwd(), raw);
    } else {
      throw new Error('unknown-argument: ' + arg);
    }
  }
  return out;
}

export const USAGE = `用法:
  node tools/db-import.mjs [--db=data/mooc.sqlite3] [--runs-dir=artifacts/runs]

行为:
  - 读取每个直接子目录中的 run.json / events.jsonl / evidence.jsonl
  - 事务内写入 SQLite；重复导入同一 runId 会替换该 run 的旧记录
  - 源文件不改动，不执行课程任务`;

async function main() {
  const opts = parseArgs();
  if (opts.help) { console.log(USAGE); return; }
  const store = openStore(opts.db);
  try {
    const report = importRunsDirectory(store, opts.runsDir);
    console.log(JSON.stringify({ ok: report.ok, db: store.file, ...report }, null, 2));
    if (!report.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error('db-import failed:', error && error.message ? error.message : error);
    process.exitCode = 1;
  });
}
