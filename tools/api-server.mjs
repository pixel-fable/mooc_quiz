#!/usr/bin/env node
/**
 * tools/api-server.mjs — 本地运行账本 + 跨账号互赞调度 API
 *
 * 只绑定 127.0.0.1（默认 8735），不接触模型密钥；评论正文由独立 Worker 生成。
 * 原有运行账本查询保留；新增架构设计 §5 的 REST/SSE 契约与任务查询。
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, DEFAULT_DB_FILE } from '../packages/storage/sqlite-store.mjs';
import {
  JOB_TYPES,
  LikeExchangeError,
  validateAnchorPatch,
  validateMatchEnqueueRequest,
  validateRelayRequest
} from '../packages/like-exchange/model.mjs';

export const HOST = '127.0.0.1';
export const DEFAULT_PORT = 8735;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;
export const MAX_BODY_BYTES = 256 * 1024;

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { port: DEFAULT_PORT, db: DEFAULT_DB_FILE, help: false };
  for (const arg of argv || []) {
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg.startsWith('--port=')) {
      const n = Number(arg.slice('--port='.length));
      if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error('invalid-port');
      out.port = n;
    } else if (arg.startsWith('--db=')) {
      const raw = arg.slice('--db='.length);
      if (!raw) throw new Error('empty-db-path');
      out.db = path.resolve(process.cwd(), raw);
    } else {
      throw new Error('unknown-argument: ' + arg);
    }
  }
  return out;
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent) { try { res.end(); } catch (_) {} return; }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders
  });
  res.end(text);
}

function intQuery(url, key, fallback, max) {
  const raw = url.searchParams.get(key);
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return null;
  return Math.min(n, max);
}

function allowedMethods(pathname) {
  if (['/api/health', '/api/runs', '/api/like-exchange/ledger', '/api/events/stream',
    '/api/like-exchange/jobs'].includes(pathname)) return ['GET'];
  if (pathname === '/api/runs/relay' || pathname === '/api/like-exchange/match-and-enqueue') return ['POST'];
  if (/^\/api\/anchors\/[^/]+\/status$/.test(pathname)) return ['PATCH'];
  if (/^\/api\/like-exchange\/jobs\/[^/]+$/.test(pathname)) return ['GET'];
  if (/^\/api\/runs\/[^/]+(?:\/(?:events|evidence))?$/.test(pathname)) return ['GET'];
  return null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      reject(new LikeExchangeError('unsupported-media-type', '写接口要求 Content-Type: application/json', 415));
      req.resume();
      return;
    }
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(new LikeExchangeError('body-too-large', '请求体超过上限', 413));
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) throw new LikeExchangeError('invalid-json', '请求体不能为空');
        let out;
        try { out = JSON.parse(text); } catch (_) {
          throw new LikeExchangeError('invalid-json', '请求体不是合法 JSON');
        }
        resolve(out);
      } catch (e) { reject(e); }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new LikeExchangeError('request-error', '读取请求体失败', 400));
    });
  });
}

function sendError(res, error) {
  if (res.headersSent) { try { res.end(); } catch (_) {} return; }
  if (error instanceof LikeExchangeError) {
    return sendJson(res, error.status || 400, {
      ok: false,
      error: error.code,
      message: error.message
    });
  }
  return sendJson(res, 500, { ok: false, error: 'internal-error' });
}

function decodePathPart(raw) {
  try { return decodeURIComponent(String(raw || '')); } catch (_) {
    throw new LikeExchangeError('invalid-path-id', '路径 ID 编码无效', 400);
  }
}

function likeRepo(store) {
  const repo = store && store.likeExchange;
  if (!repo) throw new LikeExchangeError('like-exchange-unavailable', '该 store 未启用互赞仓储', 503);
  return repo;
}

function streamSse({ req, res, url, repo, pollMs, heartbeatMs }) {
  const rawCursor = req.headers['last-event-id'] != null
    ? String(req.headers['last-event-id'])
    : (url.searchParams.get('after') != null ? url.searchParams.get('after') : '');
  let cursor;
  if (rawCursor === '') {
    cursor = repo.latestEventId();
  } else {
    const n = Number(rawCursor);
    if (!Number.isInteger(n) || n < 0) {
      return sendJson(res, 400, { ok: false, error: 'invalid-event-cursor', message: 'Last-Event-ID / after 必须是非负整数' });
    }
    cursor = n;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  });
  res.write('retry: 2000\n\n');

  let closed = false;
  let polling = false;
  let pollTimer = null;
  let heartbeatTimer = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  };
  const drain = () => {
    if (closed || polling) return;
    polling = true;
    try {
      while (!closed) {
        const events = repo.listEventsAfter(cursor, { limit: 500 });
        if (!events.length) break;
        for (const ev of events) {
          const data = { ...ev.payload, eventId: ev.id, type: ev.type, at: ev.createdAt };
          res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(data)}\n\n`);
          cursor = ev.id;
        }
        if (events.length < 500) break;
      }
    } catch (_) {
      cleanup();
      try { res.end(); } catch (_) {}
    } finally {
      polling = false;
    }
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
  req.socket && typeof req.socket.setTimeout === 'function' && req.socket.setTimeout(0);

  drain();
  pollTimer = setInterval(drain, pollMs);
  heartbeatTimer = setInterval(() => {
    if (closed) return;
    try { res.write(': keepalive\n\n'); } catch (_) { cleanup(); }
  }, heartbeatMs);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
}

/**
 * @param {{store: ReturnType<typeof import('../packages/storage/sqlite-store.mjs').openStore>,
 *          ssePollMs?:number, sseHeartbeatMs?:number}} deps
 */
export function createApiServer(/** @type {any} */ { store, ssePollMs = 100, sseHeartbeatMs = 15_000 } = {}) {
  if (!store || typeof store.getRun !== 'function') throw new Error('store-required');
  return http.createServer((req, res) => {
    handle(req, res).catch(error => sendError(res, error));
  });

  async function handle(req, res) {
    const url = new URL(req.url || '/', `http://${HOST}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const allowed = allowedMethods(pathname);
    if (!allowed) return sendJson(res, 404, { ok: false, error: 'not-found' });
    if (!allowed.includes(method)) {
      res.setHeader('allow', allowed.join(', '));
      return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    }

    if (pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: store.ping(),
        service: 'mooc-run-ledger',
        schemaVersion: store.schemaVersion,
        readOnly: false,
        writes: true,
        likeExchange: !!store.likeExchange
      });
    }

    if (pathname === '/api/runs') {
      const limit = intQuery(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
      const offset = intQuery(url, 'offset', 0, 1_000_000);
      if (limit == null || offset == null) return sendJson(res, 400, { ok: false, error: 'invalid-pagination' });
      const status = url.searchParams.get('status') || '';
      return sendJson(res, 200, { ok: true, ...store.listRuns({ limit, offset, status }) });
    }

    if (pathname === '/api/runs/relay') {
      const body = await readJsonBody(req);
      const request = validateRelayRequest(body);
      const repo = likeRepo(store);
      const job = repo.enqueueJob({
        type: request.jobType,
        actorAccountId: request.accountId,
        pageUrl: request.pageUrl,
        publishArea: request.publishArea,
        matchStrategy: request.matchStrategy,
        prompt: request.prompt,
        anchorId: request.anchorId,
        targetLikes: request.targetLikes
      });
      return sendJson(res, 201, { ok: true, runId: job.runId, jobId: job.id, job });
    }

    if (pathname === '/api/like-exchange/match-and-enqueue') {
      const body = await readJsonBody(req);
      const request = validateMatchEnqueueRequest(body);
      const repo = likeRepo(store);
      const jobs = request.actorAccountIds.map(actorAccountId => repo.enqueueJob({
        type: JOB_TYPES.EXECUTE_LIKE_MATCH,
        actorAccountId,
        pageUrl: null,
        publishArea: request.publishArea,
        matchStrategy: request.strategy,
        prompt: ''
      }));
      return sendJson(res, 201, {
        ok: true,
        count: jobs.length,
        jobs,
        runIds: jobs.map(j => j.runId)
      });
    }

    if (pathname === '/api/like-exchange/ledger') {
      const ledger = likeRepo(store).getLedger();
      return sendJson(res, 200, { ok: true, ...ledger });
    }

    if (pathname === '/api/like-exchange/jobs') {
      const limit = intQuery(url, 'limit', 100, MAX_LIMIT);
      if (limit == null) return sendJson(res, 400, { ok: false, error: 'invalid-limit' });
      const status = url.searchParams.get('status') || null;
      const actorAccountId = url.searchParams.get('actorAccountId') || null;
      const jobs = likeRepo(store).listJobs({ status, actorAccountId, limit });
      return sendJson(res, 200, { ok: true, jobs, total: jobs.length });
    }

    if (/^\/api\/like-exchange\/jobs\/[^/]+$/.test(pathname)) {
      const jobId = decodePathPart(pathname.split('/')[4]);
      const job = likeRepo(store).getJob(jobId);
      if (!job) return sendJson(res, 404, { ok: false, error: 'job-not-found', jobId });
      return sendJson(res, 200, { ok: true, job });
    }

    if (/^\/api\/anchors\/[^/]+\/status$/.test(pathname)) {
      const anchorId = decodePathPart(pathname.split('/')[3]);
      const body = await readJsonBody(req);
      validateAnchorPatch(body); // 先校验；仓储还会再校验一次，保证直接调用者也安全。
      const anchor = likeRepo(store).patchAnchor(anchorId, body);
      return sendJson(res, 200, { ok: true, anchor });
    }

    if (pathname === '/api/events/stream') {
      return streamSse({
        req, res, url, repo: likeRepo(store),
        pollMs: Math.max(5, Number(ssePollMs) || 100),
        heartbeatMs: Math.max(10, Number(sseHeartbeatMs) || 15_000)
      });
    }

    // ===== 原有运行账本只读路由 =====
    let rawId;
    try { rawId = decodeURIComponent(pathname.split('/')[3] || ''); } catch (_) {
      return sendJson(res, 400, { ok: false, error: 'invalid-run-id' });
    }
    const run = store.getRun(rawId);
    if (!run) return sendJson(res, 404, { ok: false, error: 'run-not-found', runId: rawId });
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length === 3) return sendJson(res, 200, { ok: true, run });
    const limit = intQuery(url, 'limit', parts[3] === 'events' ? 200 : 100, MAX_LIMIT);
    if (limit == null) return sendJson(res, 400, { ok: false, error: 'invalid-limit' });
    if (parts[3] === 'events') {
      const out = store.getEvents(rawId, { limit });
      return sendJson(res, 200, { ok: true, runId: rawId, total: out.total, events: out.items });
    }
    const out = store.getEvidence(rawId, { limit });
    return sendJson(res, 200, { ok: true, runId: rawId, total: out.total, evidence: out.items });
  }
}

export const USAGE = `用法:
  node tools/api-server.mjs [--port=8735] [--db=data/mooc.sqlite3]

仅监听 127.0.0.1。

原运行账本（GET）:
  /api/health
  /api/runs?limit=50&offset=0&status=
  /api/runs/:runId
  /api/runs/:runId/events?limit=200
  /api/runs/:runId/evidence?limit=100

跨账号互赞（写接口要求 Content-Type: application/json）:
  POST  /api/runs/relay
  POST  /api/like-exchange/match-and-enqueue
  GET   /api/like-exchange/ledger
  PATCH /api/anchors/:id/status
  GET   /api/like-exchange/jobs?status=&actorAccountId=&limit=
  GET   /api/like-exchange/jobs/:id
  GET   /api/events/stream   （SSE；支持 Last-Event-ID 或 ?after=）

本服务只入队，不会自己操作浏览器；实际执行由 account 绑定的 Worker 完成。`;

async function main() {
  const opts = parseArgs();
  if (opts.help) { console.log(USAGE); return; }
  const store = openStore(opts.db);
  const server = createApiServer({ store });
  const close = () => { try { server.close(); } finally { store.close(); } };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: opts.port, host: HOST }, () => resolve(undefined));
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : opts.port;
  console.log(JSON.stringify({ ok: true, host: HOST, port, db: store.file, readOnly: false, writes: true }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error('api-server failed:', error && error.message ? error.message : error);
    process.exitCode = 1;
  });
}
