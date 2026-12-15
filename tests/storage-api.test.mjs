import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createJournal } from '../packages/control/journal.mjs';
import { openStore } from '../packages/storage/sqlite-store.mjs';
import { importRunsDirectory } from '../packages/storage/run-import.mjs';
import { createApiServer, HOST } from '../tools/api-server.mjs';

test('运行账本：JSON/JSONL 导入 SQLite、脱敏、幂等和只读 HTTP API', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-storage-api-'));
  const runsDir = path.join(root, 'runs');
  const dbFile = path.join(root, 'data', 'mooc.sqlite3');
  let store;
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (store) store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const j1 = createJournal({
    runId: 'r-20261215-150000-aaaa',
    runDir: path.join(runsDir, 'r-20261215-150000-aaaa'),
    meta: { engine: 'discuss', task: 'discuss', apiKey: 'SECRET-KEY' },
    now: () => new Date('2026-12-15T07:00:00.000Z')
  });
  j1.start();
  j1.event({ type: 'task.start', task: 'u1:discuss:1', unit: 1 });
  j1.event({
    type: 'task.end',
    task: 'u1:discuss:1',
    state: 'done',
    value: { floor: 13 },
    answer: 'SECRET-ANSWER'
  });
  j1.finish({ ok: true, total: 1, done: 1, failed: 0, awaitingHuman: 0, paused: 0 });

  const j2 = createJournal({
    runId: 'r-20261215-150001-bbbb',
    runDir: path.join(runsDir, 'r-20261215-150001-bbbb'),
    meta: { engine: 'quiz', task: 'unit-quiz' },
    now: () => new Date('2026-12-15T07:00:01.000Z')
  });
  j2.start();
  j2.event({ type: 'task.start', task: 'u2:quiz:1' });
  j2.finish({ ok: false, total: 1, done: 0, failed: 1 });

  const badDir = path.join(runsDir, 'bad-run');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'run.json'), JSON.stringify({ runId: '../escape', status: 'done' }));

  store = openStore(dbFile);
  assert.equal(store.ping(), true);
  assert.equal(store.schemaVersion, 2);

  const report = importRunsDirectory(store, runsDir, { now: '2026-12-15T07:01:00.000Z' });
  assert.equal(report.ok, false);
  assert.equal(report.scanned, 3);
  assert.equal(report.imported, 2);
  assert.equal(report.failed, 1);
  assert.deepEqual(report.errors.map(x => x.error), ['invalid-run-id']);

  let listed = store.listRuns();
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.runs.map(x => x.runId), ['r-20261215-150001-bbbb', 'r-20261215-150000-aaaa']);
  assert.equal(store.listRuns({ status: 'done' }).total, 1);

  let run = store.getRun('r-20261215-150000-aaaa');
  assert.equal(run.status, 'done');
  assert.equal(run.ok, true);
  assert.equal(run.total, 1);
  assert.equal(run.done, 1);
  assert.equal(run.eventsTotal, 2);
  assert.equal(run.evidenceTotal, 1);
  assert.equal(JSON.stringify(run).includes('SECRET'), false);

  let events = store.getEvents('r-20261215-150000-aaaa');
  assert.deepEqual(events.items.map(x => x.seq), [1, 2]);
  assert.equal(events.items[0].type, 'task.start');
  assert.equal(events.items[1].type, 'task.end');
  assert.equal(JSON.stringify(events).includes('SECRET'), false);
  const evidence = store.getEvidence('r-20261215-150000-aaaa');
  assert.equal(evidence.total, 1);
  assert.equal(evidence.items[0].kind, 'verify');
  assert.equal(JSON.stringify(evidence).includes('SECRET'), false);

  // 再导入一次不应翻倍。
  const again = importRunsDirectory(store, runsDir, { now: '2026-12-15T07:02:00.000Z' });
  assert.equal(again.imported, 2);
  assert.equal(store.listRuns().total, 2);
  assert.equal(store.getEvents('r-20261215-150000-aaaa').total, 2);

  server = createApiServer({ store });
  await new Promise(resolve => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;

  let res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.readOnly, false);
  assert.equal(body.writes, true);
  assert.equal(body.likeExchange, true);

  res = await fetch(`${base}/api/runs?status=done&limit=10`);
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.total, 1);
  assert.equal(body.runs[0].runId, 'r-20261215-150000-aaaa');

  res = await fetch(`${base}/api/runs/r-20261215-150000-aaaa`);
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.run.eventsTotal, 2);
  assert.equal(body.run.evidenceTotal, 1);

  res = await fetch(`${base}/api/runs/r-20261215-150000-aaaa/events?limit=1`);
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.total, 2);
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].type, 'task.end');

  res = await fetch(`${base}/api/runs/r-20261215-150000-aaaa/evidence`);
  assert.equal(res.status, 200);
  body = await res.json();
  assert.equal(body.evidence.length, 1);

  res = await fetch(`${base}/api/runs/missing`);
  assert.equal(res.status, 404);
  res = await fetch(`${base}/api/runs?limit=-1`);
  assert.equal(res.status, 400);
  res = await fetch(`${base}/api/runs`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 405);
  res = await fetch(`${base}/api/not-found`);
  assert.equal(res.status, 404);

  await new Promise(resolve => server.close(resolve));
  server = null;
  store.close();
  store = null;

  // 关闭后直接回读数据库，确认表结构落盘且外键子表有数据。
  const raw = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(x => x.name);
    assert.deepEqual(tables, [
      'comment_anchors', 'like_events', 'like_exchange_records', 'like_jobs',
      'run_events', 'run_evidence', 'runs', 'schema_meta'
    ]);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 2);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM run_events').get().n, 3);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM run_evidence').get().n, 1);
  } finally {
    raw.close();
  }
});
