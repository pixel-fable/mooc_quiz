/**
 * packages/storage/sqlite-store.mjs — 运行账本的本地 SQLite 持久层
 *
 * 第一版只保存已有 journal 的运行摘要、事件和证据，不接管任务执行，
 * 不保存平台登录态或模型密钥，也不开放写接口。
 * v2 起在同一数据库追加跨账号互赞的表（详见 packages/like-exchange/repository.mjs）。
 * 使用 Node 内置 node:sqlite，不新增依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeForJournal } from '../control/journal.mjs';
import { createLikeExchangeRepository } from '../like-exchange/repository.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

export const SCHEMA_VERSION = 2;
export const DEFAULT_DB_FILE = path.join(REPO_ROOT, 'data', 'mooc.sqlite3');

const RUN_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;

const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  ok INTEGER CHECK (ok IS NULL OR ok IN (0, 1)),
  engine TEXT,
  task TEXT,
  summary_json TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  at TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS run_evidence (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  id TEXT,
  at TEXT,
  task TEXT,
  kind TEXT,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS idx_run_events_at ON run_events(run_id, at);
CREATE INDEX IF NOT EXISTS idx_run_evidence_at ON run_evidence(run_id, at);

-- ===== v2：旧版 SPOC 评论复合锚点、跨账号点赞匹配、互赞队列/事件 =====
CREATE TABLE IF NOT EXISTS comment_anchors (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  mooc_uid TEXT,
  mooc_nickname TEXT NOT NULL,
  publish_area TEXT NOT NULL,
  page_url TEXT NOT NULL,
  publish_time_str TEXT,
  content_snippet TEXT NOT NULL,
  doc_x REAL DEFAULT 0,
  doc_y REAL DEFAULT 0,
  like_btn_offset_x REAL DEFAULT 0,
  like_btn_offset_y REAL DEFAULT 0,
  target_likes INTEGER DEFAULT 1,
  current_likes INTEGER DEFAULT 0,
  initial_platform_likes INTEGER DEFAULT 0,
  pool_status TEXT DEFAULT 'OPEN',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS like_exchange_records (
  id TEXT PRIMARY KEY,
  anchor_id TEXT NOT NULL,
  target_account_id TEXT NOT NULL,
  actor_account_id TEXT NOT NULL,
  job_id TEXT,
  match_strategy TEXT NOT NULL,
  status TEXT DEFAULT 'LEASED',
  num_before INTEGER,
  num_after INTEGER,
  lease_expires_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(anchor_id, actor_account_id)
);

CREATE TABLE IF NOT EXISTS like_jobs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  actor_account_id TEXT NOT NULL,
  page_url TEXT,
  publish_area TEXT NOT NULL,
  match_strategy TEXT NOT NULL DEFAULT 'RELAY_NEXT',
  payload_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER
);

CREATE TABLE IF NOT EXISTS like_events (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_anchors_area_status ON comment_anchors (publish_area, pool_status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_exchange_actor_status ON like_exchange_records (actor_account_id, status);
CREATE INDEX IF NOT EXISTS idx_exchange_target_actor ON like_exchange_records (target_account_id, actor_account_id, status);
CREATE INDEX IF NOT EXISTS idx_exchange_lease ON like_exchange_records (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_like_jobs_status ON like_jobs (status, actor_account_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_like_jobs_lease ON like_jobs (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_like_events_type ON like_events (type, id);
`;

function textOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

function safeJson(value) {
  try { return JSON.stringify(value); } catch (_) { return '{}'; }
}

function parseJson(value, fallback = {}) {
  try {
    const out = JSON.parse(value);
    return out && typeof out === 'object' ? out : fallback;
  } catch (_) {
    return fallback;
  }
}

function cleanRunId(value) {
  const id = String(value == null ? '' : value).trim();
  if (!RUN_ID_RE.test(id)) throw new Error('invalid-run-id');
  return id;
}

function positiveInt(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.trunc(n), max);
}

function normalizeEvent(item, fallbackSeq) {
  const safe = sanitizeForJournal(item && typeof item === 'object' ? item : {}) || {};
  const rawSeq = Number(safe.seq);
  return {
    seq: Number.isFinite(rawSeq) ? Math.trunc(rawSeq) : fallbackSeq,
    at: textOrNull(safe.at),
    type: textOrNull(safe.type) || 'unknown',
    payload: safe
  };
}

function normalizeEvidence(item, fallbackSeq) {
  const safe = sanitizeForJournal(item && typeof item === 'object' ? item : {}) || {};
  const rawSeq = Number(safe.seq);
  return {
    seq: Number.isFinite(rawSeq) ? Math.trunc(rawSeq) : fallbackSeq,
    id: textOrNull(safe.id),
    at: textOrNull(safe.at),
    task: safe.task == null ? null : String(safe.task),
    kind: textOrNull(safe.kind),
    payload: safe
  };
}

function runRowToView(row) {
  const summary = parseJson(row.summary_json);
  return {
    runId: row.run_id,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    ok: row.ok === 1 ? true : (row.ok === 0 ? false : null),
    engine: row.engine,
    task: row.task,
    total: summary.total ?? null,
    done: summary.done ?? null,
    failed: summary.failed ?? null,
    awaitingHuman: summary.awaitingHuman ?? null,
    paused: summary.paused ?? null,
    summary,
    importedAt: row.imported_at,
    updatedAt: row.updated_at
  };
}

/**
 * 打开或创建数据库；数据库文件缺目录时自动创建。
 * @param {string} [file]
 * @param {{now?:()=>number, idFactory?:()=>string, likeLeaseMs?:number, jobLeaseMs?:number}} [options]
 * @returns {any}
 */
export function openStore(file = DEFAULT_DB_FILE, options = {}) {
  const resolved = file === ':memory:' ? file : path.resolve(String(file));
  if (resolved !== ':memory:') fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  db.prepare("INSERT INTO schema_meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(String(SCHEMA_VERSION));
  const likeExchange = createLikeExchangeRepository({ db, ...options });

  const upsertRun = db.prepare(`
    INSERT INTO runs(run_id, status, started_at, ended_at, ok, engine, task, summary_json, imported_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      status = excluded.status,
      started_at = excluded.started_at,
      ended_at = excluded.ended_at,
      ok = excluded.ok,
      engine = excluded.engine,
      task = excluded.task,
      summary_json = excluded.summary_json,
      imported_at = excluded.imported_at,
      updated_at = excluded.updated_at
  `);
  const deleteEvents = db.prepare('DELETE FROM run_events WHERE run_id = ?');
  const deleteEvidence = db.prepare('DELETE FROM run_evidence WHERE run_id = ?');
  const insertEvent = db.prepare(`
    INSERT INTO run_events(run_id, seq, at, type, payload_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertEvidence = db.prepare(`
    INSERT INTO run_evidence(run_id, seq, id, at, task, kind, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  /**
   * 幂等导入一次运行快照；相同 runId 再次导入会替换该运行的事件和证据。
   * @param {{run: any, events?: object[], evidence?: object[], now?: string}} snapshot
   */
  function importRun(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') throw new Error('snapshot-invalid');
    const rawRun = snapshot.run && typeof snapshot.run === 'object' ? snapshot.run : {};
    const runId = cleanRunId(rawRun.runId);
    const safeRun = sanitizeForJournal(rawRun) || {};
    const now = textOrNull(snapshot.now) || new Date().toISOString();
    const status = textOrNull(safeRun.status) || 'unknown';
    const ok = typeof safeRun.ok === 'boolean' ? (safeRun.ok ? 1 : 0) : null;
    const events = Array.isArray(snapshot.events) ? snapshot.events : [];
    const evidence = Array.isArray(snapshot.evidence) ? snapshot.evidence : [];

    db.exec('BEGIN IMMEDIATE');
    try {
      upsertRun.run(
        runId,
        status,
        textOrNull(safeRun.startedAt),
        textOrNull(safeRun.endedAt),
        ok,
        textOrNull(safeRun.engine),
        textOrNull(safeRun.task),
        safeJson(safeRun),
        now,
        now
      );
      deleteEvents.run(runId);
      deleteEvidence.run(runId);
      for (let i = 0; i < events.length; i++) {
        const ev = normalizeEvent(events[i], i + 1);
        insertEvent.run(runId, ev.seq, ev.at, ev.type, safeJson(ev.payload));
      }
      for (let i = 0; i < evidence.length; i++) {
        const item = normalizeEvidence(evidence[i], i + 1);
        insertEvidence.run(runId, item.seq, item.id, item.at, item.task, item.kind, safeJson(item.payload));
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
    return { runId, events: events.length, evidence: evidence.length };
  }

  function listRuns({ limit = 50, offset = 0, status = '' } = {}) {
    const lim = Math.max(1, positiveInt(limit, 50, 500));
    const off = positiveInt(offset, 0, 1_000_000);
    const filter = textOrNull(status);
    const where = filter ? 'WHERE status = ?' : '';
    const params = filter ? [filter, lim, off] : [lim, off];
    const rows = db.prepare(`
      SELECT run_id, status, started_at, ended_at, ok, engine, task,
             summary_json, imported_at, updated_at
      FROM runs ${where}
      ORDER BY COALESCE(started_at, updated_at) DESC, run_id DESC
      LIMIT ? OFFSET ?
    `).all(...params);
    const countRow = db.prepare(`SELECT COUNT(*) AS n FROM runs ${where}`).get(...(filter ? [filter] : []));
    return { runs: rows.map(runRowToView), total: Number(countRow.n) || 0, limit: lim, offset: off };
  }

  function getRun(runId) {
    let id;
    try { id = cleanRunId(runId); } catch (_) { return null; }
    const row = db.prepare(`
      SELECT run_id, status, started_at, ended_at, ok, engine, task,
             summary_json, imported_at, updated_at
      FROM runs WHERE run_id = ?
    `).get(id);
    if (!row) return null;
    const view = runRowToView(row);
    view.eventsTotal = Number(db.prepare('SELECT COUNT(*) AS n FROM run_events WHERE run_id = ?').get(id).n) || 0;
    view.evidenceTotal = Number(db.prepare('SELECT COUNT(*) AS n FROM run_evidence WHERE run_id = ?').get(id).n) || 0;
    return view;
  }

  function getEvents(runId, { limit = 200 } = {}) {
    let id;
    try { id = cleanRunId(runId); } catch (_) { return { runId: String(runId), items: [], total: 0 }; }
    const lim = Math.max(1, positiveInt(limit, 200, 1000));
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM run_events WHERE run_id = ?').get(id).n) || 0;
    const rows = db.prepare(`
      SELECT seq, at, type, payload_json FROM run_events
      WHERE run_id = ? ORDER BY seq DESC LIMIT ?
    `).all(id, lim).reverse();
    return {
      runId: id,
      total,
      items: rows.map(row => ({
        ...parseJson(row.payload_json),
        seq: Number(row.seq),
        at: row.at,
        type: row.type
      }))
    };
  }

  function getEvidence(runId, { limit = 100 } = {}) {
    let id;
    try { id = cleanRunId(runId); } catch (_) { return { runId: String(runId), items: [], total: 0 }; }
    const lim = Math.max(1, positiveInt(limit, 100, 500));
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM run_evidence WHERE run_id = ?').get(id).n) || 0;
    const rows = db.prepare(`
      SELECT seq, id, at, task, kind, payload_json FROM run_evidence
      WHERE run_id = ? ORDER BY seq DESC LIMIT ?
    `).all(id, lim).reverse();
    return {
      runId: id,
      total,
      items: rows.map(row => ({
        ...parseJson(row.payload_json),
        seq: Number(row.seq),
        id: row.id,
        at: row.at,
        task: row.task,
        kind: row.kind
      }))
    };
  }

  function ping() {
    const row = db.prepare('SELECT 1 AS ok').get();
    return !!row && Number(row.ok) === 1;
  }

  function close() {
    try { db.close(); } catch (_) {}
  }

  return {
    file: resolved,
    schemaVersion: SCHEMA_VERSION,
    importRun,
    listRuns,
    getRun,
    getEvents,
    getEvidence,
    likeExchange,
    ping,
    close
  };
}
