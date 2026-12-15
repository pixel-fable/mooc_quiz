/**
 * packages/storage/run-import.mjs — 把现有 JSON/JSONL 运行账本导入 SQLite
 *
 * 只读源文件；写入仅发生在传入的 store 中。失败目录单独报告，不影响其他目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, readJsonl } from '../control/read-model.mjs';
import { RUN_FILE, EVENTS_FILE, EVIDENCE_FILE } from '../control/journal.mjs';

function hasAnyJournal(dir) {
  return [RUN_FILE, EVENTS_FILE, EVIDENCE_FILE].some(name => {
    try { return fs.statSync(path.join(dir, name)).isFile(); } catch (_) { return false; }
  });
}

/**
 * 导入单个运行目录。
 * @param {ReturnType<typeof import('./sqlite-store.mjs').openStore>} store
 * @param {string} runDir
 * @param {{now?: string}} [opts]
 */
export function importRunDirectory(store, runDir, opts = {}) {
  const abs = path.resolve(String(runDir));
  const name = path.basename(abs);
  const run = readJsonFile(path.join(abs, RUN_FILE)) || { runId: name, status: 'unknown' };
  if (run.runId == null || run.runId === '') run.runId = name;
  const ev = readJsonl(path.join(abs, EVENTS_FILE), { limit: 0 });
  const evidence = readJsonl(path.join(abs, EVIDENCE_FILE), { limit: 0 });
  const written = store.importRun({
    run,
    events: ev.items,
    evidence: evidence.items,
    now: opts.now
  });
  return {
    runId: written.runId,
    events: written.events,
    evidence: written.evidence,
    badEventLines: ev.badLines,
    badEvidenceLines: evidence.badLines
  };
}

/**
 * 导入一个运行根目录下的全部直接子目录。
 * @param {ReturnType<typeof import('./sqlite-store.mjs').openStore>} store
 * @param {string} runsDir
 * @param {{now?: string}} [opts]
 */
export function importRunsDirectory(store, runsDir, opts = {}) {
  const root = path.resolve(String(runsDir));
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return {
      ok: false,
      error: e && e.code === 'ENOENT' ? 'runs-dir-not-found' : 'runs-dir-unreadable',
      runsDir: root,
      scanned: 0,
      imported: 0,
      failed: 0,
      runs: [],
      errors: []
    };
  }

  const dirs = entries
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
    .filter(name => hasAnyJournal(path.join(root, name)));

  const runs = [];
  const errors = [];
  for (const name of dirs) {
    try {
      runs.push({ name, ...importRunDirectory(store, path.join(root, name), opts) });
    } catch (e) {
      errors.push({ name, error: String(e && e.message ? e.message : e).slice(0, 200) });
    }
  }
  return {
    ok: errors.length === 0,
    runsDir: root,
    scanned: dirs.length,
    imported: runs.length,
    failed: errors.length,
    runs,
    errors
  };
}
