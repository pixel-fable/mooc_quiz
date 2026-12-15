/**
 * 互赞 REST / SSE 契约测试（本地临时端口，不碰真实平台）。
 * 跑：node tests/like-exchange-api.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openStore } from '../packages/storage/sqlite-store.mjs';
import { createApiServer, HOST } from '../tools/api-server.mjs';
import { publishAreaFromUrl } from '../packages/like-exchange/model.mjs';

const PAGE_A = 'https://www.icourse163.org/spoc/learn/ENG-1?tid=1488#/learn/content?type=detail&id=11&cid=222';
const AREA_A = publishAreaFromUrl(PAGE_A);

async function jsonReq(base, pathname, { method = 'GET', body, contentType = 'application/json', headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['content-type'] = contentType;
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(base + pathname, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { res, json, text };
}

async function readSse(url, count, { headers = {}, timeoutMs = 3000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events = [];
  let contentType = '';
  try {
    const res = await fetch(url, { headers: { accept: 'text/event-stream', ...headers }, signal: controller.signal });
    contentType = res.headers.get('content-type') || '';
    assert.equal(res.status, 200);
    const dec = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += dec.decode(chunk, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const lines = block.split('\n');
        const dataLine = lines.find(line => line.startsWith('data:'));
        if (!dataLine) continue;
        const ev = {};
        for (const line of lines) {
          if (line.startsWith('id:')) ev.id = Number(line.slice(3).trim());
          else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
          else if (line.startsWith('data:')) ev.data = JSON.parse(line.slice(5).trim());
        }
        events.push(ev);
        if (events.length >= count) return { events, contentType };
      }
    }
    return { events, contentType };
  } catch (e) {
    if (e && e.name === 'AbortError') return { events, contentType };
    throw e;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function anchorInput(owner = 'A', snippet = 'Hello comment') {
  return {
    runId: 'run-api-test',
    ownerAccountId: owner,
    moocNickname: owner === 'A' ? 'Alice' : owner,
    moocUid: owner === 'A' ? '1001' : '2002',
    publishArea: AREA_A,
    pageUrl: PAGE_A,
    publishTimeStr: '刚刚',
    contentSnippet: snippet,
    docX: 100,
    docY: 800,
    likeBtnOffsetX: 25,
    likeBtnOffsetY: 8,
    targetLikes: 1,
    initialPlatformLikes: 0
  };
}

test('互赞 API：REST 校验/入队/账本/锚点补丁 + SSE（anchor.created / like.succeeded / like.missing）', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-like-api-'));
  let clock = 1_800_000_000_000;
  let seq = 0;
  const store = openStore(path.join(root, 'api.sqlite3'), { now: () => clock, idFactory: () => 'a-' + (++seq) });
  const repo = store.likeExchange;
  const server = createApiServer({ store, ssePollMs: 10, sseHeartbeatMs: 500 });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  const base = `http://${HOST}:${server.address().port}`;

  // health
  let r = await jsonReq(base, '/api/health');
  assert.equal(r.res.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.schemaVersion, 2);
  assert.equal(r.json.readOnly, false);
  assert.equal(r.json.likeExchange, true);

  // 媒体类型/JSON/参数校验
  r = await jsonReq(base, '/api/runs/relay', { method: 'POST', body: { x: 1 }, contentType: 'text/plain' });
  assert.equal(r.res.status, 415);
  assert.equal(r.json.error, 'unsupported-media-type');
  r = await jsonReq(base, '/api/runs/relay', { method: 'POST', body: '{bad json' });
  assert.equal(r.res.status, 400);
  assert.equal(r.json.error, 'invalid-json');
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST', body: { accountId: 'B', pageUrl: PAGE_A, mode: 'post-only', matchStrategy: 'RELAY_NEXT' }
  });
  assert.equal(r.res.status, 400);
  assert.equal(r.json.error, 'missing-prompt');
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST', body: { accountId: 'B', pageUrl: 'https://evil.example/learn/x?tid=1#/learn/content?cid=2', mode: 'like-only' }
  });
  assert.equal(r.res.status, 400);
  assert.equal(r.json.error, 'invalid-page-url');
  r = await jsonReq(base, '/api/runs/relay', { method: 'GET' });
  assert.equal(r.res.status, 405);
  assert.equal(r.res.headers.get('allow'), 'POST');

  // POST /api/runs/relay：仅发评
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST',
    body: { accountId: 'A', pageUrl: PAGE_A, mode: 'POST_AND_ANCHOR', matchStrategy: 'RELAY_NEXT', prompt: '  Hello from A  ' }
  });
  assert.equal(r.res.status, 201);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.job.type, 'POST_AND_ANCHOR');
  assert.equal(r.json.job.actorAccountId, 'A');
  assert.equal(r.json.job.status, 'QUEUED');
  assert.equal(r.json.job.publishArea, AREA_A);
  assert.equal(r.json.job.prompt, 'Hello from A');
  assert.equal(r.json.runId, r.json.job.runId);
  assert.equal(store.getRun(r.json.runId).status, 'queued');
  const relayJobId = r.json.jobId;

  // POST /api/runs/relay：仅点赞，prompt 可省；别名 relay/like-only 也可
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST', body: { accountId: 'B', pageUrl: PAGE_A, mode: 'relay', matchStrategy: 'RECIPROCAL', prompt: 'x' }
  });
  assert.equal(r.res.status, 201);
  assert.equal(r.json.job.type, 'COMMENT_AND_RELAY_LIKE');
  assert.equal(r.json.job.matchStrategy, 'RECIPROCAL');
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST', body: { accountId: 'B', pageUrl: PAGE_A, mode: 'like-only' }
  });
  assert.equal(r.res.status, 201);
  assert.equal(r.json.job.type, 'EXECUTE_LIKE_MATCH');
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST', body: { accountId: 'B', pageUrl: PAGE_A, mode: 'like-only', matchStrategy: 'MANUAL' }
  });
  assert.equal(r.res.status, 400);
  assert.equal(r.json.error, 'manual-anchor-required');
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST', body: { accountId: 'B', pageUrl: PAGE_A, mode: 'like-only', matchStrategy: 'MANUAL', anchorId: 'anchor-manual-1' }
  });
  assert.equal(r.res.status, 201);
  assert.equal(r.json.job.matchStrategy, 'MANUAL');
  assert.equal(r.json.job.payload.anchorId, 'anchor-manual-1');
  // 新模式：发评并立刻用自己的账号给刚发的评论点赞
  r = await jsonReq(base, '/api/runs/relay', {
    method: 'POST', body: { accountId: 'B', pageUrl: PAGE_A, mode: 'post-and-self-like', prompt: 'Comment then self-like it', targetLikes: 3 }
  });
  assert.equal(r.res.status, 201);
  assert.equal(r.json.job.type, 'POST_AND_SELF_LIKE');
  assert.equal(r.json.job.matchStrategy, 'SELF');
  assert.equal(r.json.job.actorAccountId, 'B');
  assert.equal(r.json.job.prompt, 'Comment then self-like it');
  assert.equal(r.json.job.payload.targetLikes, 3);

  // 批量触发匹配入队：去重、每个 actor 一个 Job
  r = await jsonReq(base, '/api/like-exchange/match-and-enqueue', {
    method: 'POST', body: { publishArea: AREA_A, actorAccountIds: ['B', 'C', 'B'], strategy: 'RELAY_NEXT' }
  });
  assert.equal(r.res.status, 201);
  assert.equal(r.json.count, 2);
  assert.deepEqual(r.json.jobs.map(j => j.actorAccountId), ['B', 'C']);
  assert.ok(r.json.jobs.every(j => j.type === 'EXECUTE_LIKE_MATCH' && j.status === 'QUEUED'));
  r = await jsonReq(base, '/api/like-exchange/match-and-enqueue', {
    method: 'POST', body: { publishArea: AREA_A, actorAccountIds: ['B'], strategy: 'MANUAL' }
  });
  assert.equal(r.res.status, 400);
  assert.equal(r.json.error, 'manual-not-supported-here');

  // 任务查询
  r = await jsonReq(base, '/api/like-exchange/jobs');
  assert.equal(r.res.status, 200);
  assert.equal(r.json.total, 7);
  assert.equal(r.json.jobs.length, 7);
  r = await jsonReq(base, '/api/like-exchange/jobs/' + relayJobId);
  assert.equal(r.res.status, 200);
  assert.equal(r.json.job.id, relayJobId);
  r = await jsonReq(base, '/api/like-exchange/jobs/no-such');
  assert.equal(r.res.status, 404);
  assert.equal(r.json.error, 'job-not-found');
  r = await jsonReq(base, '/api/like-exchange/jobs?status=QUEUED&actorAccountId=C&limit=10');
  assert.equal(r.res.status, 200);
  assert.equal(r.json.jobs.length, 1);
  assert.equal(r.json.jobs[0].actorAccountId, 'C');

  // ledger：目前只有账号和空池
  r = await jsonReq(base, '/api/like-exchange/ledger');
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json.accounts.map(a => a.accountId), ['A', 'B', 'C']);
  assert.deepEqual(r.json.pool, { pendingAnchors: 0, pendingLikes: 0, inFlightLikes: 0, availableLikes: 0 });

  // 通过仓储制造三个 SSE 事件：anchor.created → like.succeeded → anchor.created → like.missing
  const a1 = repo.createAnchor(anchorInput('A', 'A first comment'));
  const ex1 = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(ex1.anchor.id, a1.id);
  repo.completeLikeMatch({ exchangeId: ex1.exchange.id, numBefore: 0, numAfter: 1 });
  clock += 10;
  const a2 = repo.createAnchor(anchorInput('A', 'A second comment'));
  const ex2 = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(ex2.anchor.id, a2.id);
  repo.failLikeMatch({ exchangeId: ex2.exchange.id, reason: 'target-anchor-not-found', missing: true });

  // SSE 重放 after=0；事件带 id/event/data，字段与设计稿一致
  const sse = await readSse(`${base}/api/events/stream?after=0`, 4);
  assert.match(sse.contentType, /^text\/event-stream/);
  assert.deepEqual(sse.events.map(e => e.event), ['anchor.created', 'like.succeeded', 'anchor.created', 'like.missing']);
  assert.deepEqual(sse.events.map(e => e.id), sse.events.map(e => e.data.eventId));
  assert.equal(sse.events[0].data.anchorId, a1.id);
  assert.equal(sse.events[0].data.ownerAccount, 'A');
  assert.equal(sse.events[0].data.snippet, 'A first comment');
  assert.equal(sse.events[0].data.targetLikes, 1);
  assert.equal(typeof sse.events[0].data.at, 'number');
  const likeData = sse.events[1].data;
  assert.equal(likeData.exchangeId, ex1.exchange.id);
  assert.equal(likeData.anchorId, a1.id);
  assert.equal(likeData.actorAccount, 'B');
  assert.equal(likeData.targetAccount, 'A');
  assert.equal(likeData.matchStrategy, 'RELAY_NEXT');
  assert.equal(likeData.numBefore, 0);
  assert.equal(likeData.numAfter, 1);
  assert.equal(likeData.currentSystemLikes, 1);
  assert.equal(sse.events[3].data.exchangeId, ex2.exchange.id);
  assert.equal(sse.events[3].data.anchorId, a2.id);
  assert.equal(sse.events[3].data.reason, 'target-anchor-not-found');

  // Last-Event-ID 续传（从 2 之后：a2.created + like.missing）
  const from2 = await readSse(`${base}/api/events/stream`, 2, { headers: { 'last-event-id': '2' } });
  assert.deepEqual(from2.events.map(e => e.id), [3, 4]);
  // 不带游标：从当前末尾开始，只等新事件；先创建再读即可拿到 1 条。
  const tailPromise = readSse(`${base}/api/events/stream`, 1);
  // readSse 要等 fetch 返回后才开始读；先让出事件循环，确保 SSE 已连接并从当前 max 开始。
  await new Promise(resolve => setTimeout(resolve, 30));
  clock += 10;
  const a3 = repo.createAnchor(anchorInput('A', 'A third pending comment'));
  const tail = await tailPromise;
  assert.equal(tail.events.length, 1);
  assert.equal(tail.events[0].event, 'anchor.created');
  assert.equal(tail.events[0].data.anchorId, a3.id);
  // 非法游标在写 SSE 头之前拒绝
  r = await jsonReq(base, '/api/events/stream?after=x');
  assert.equal(r.res.status, 400);
  assert.equal(r.json.error, 'invalid-event-cursor');

  // ledger 汇总（net = 发出 - 收到）
  r = await jsonReq(base, '/api/like-exchange/ledger');
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json.accounts, [
    { accountId: 'A', sentLikes: 0, receivedLikes: 1, net: -1 },
    { accountId: 'B', sentLikes: 1, receivedLikes: 0, net: 1 },
    { accountId: 'C', sentLikes: 0, receivedLikes: 0, net: 0 }
  ]);
  assert.deepEqual(r.json.pool, { pendingAnchors: 1, pendingLikes: 1, inFlightLikes: 0, availableLikes: 1 });

  // PATCH /api/anchors/:id/status
  r = await jsonReq(base, '/api/anchors/' + a3.id + '/status', { method: 'PATCH', body: { targetLikes: 3 } });
  assert.equal(r.res.status, 200);
  assert.equal(r.json.anchor.id, a3.id);
  assert.equal(r.json.anchor.targetLikes, 3);
  assert.equal(r.json.anchor.poolStatus, 'OPEN');
  r = await jsonReq(base, '/api/anchors/' + a2.id + '/status', { method: 'PATCH', body: { poolStatus: 'OPEN', targetLikes: 2 } });
  assert.equal(r.res.status, 200);
  assert.equal(r.json.anchor.poolStatus, 'OPEN');
  r = await jsonReq(base, '/api/anchors/' + a3.id + '/status', { method: 'PATCH', body: { targetLikes: 0 } });
  assert.equal(r.res.status, 400);
  assert.equal(r.json.error, 'invalid-target-likes');
  r = await jsonReq(base, '/api/anchors/no-such/status', { method: 'PATCH', body: { poolStatus: 'CLOSED' } });
  assert.equal(r.res.status, 404);
  assert.equal(r.json.error, 'anchor-not-found');
  r = await jsonReq(base, '/api/anchors/' + a3.id + '/status', { method: 'GET' });
  assert.equal(r.res.status, 405);
  assert.equal(r.res.headers.get('allow'), 'PATCH');

  // 补丁后池内待赞数：a3 差 3，a2 重开差 2（当前 0）
  r = await jsonReq(base, '/api/like-exchange/ledger');
  assert.equal(r.json.pool.pendingAnchors, 2);
  assert.equal(r.json.pool.pendingLikes, 5);
  assert.equal(r.json.pool.availableLikes, 5);

  // 原有只读路由仍工作，写路由不会误接 GET/POST
  r = await jsonReq(base, '/api/nope');
  assert.equal(r.res.status, 404);
  r = await jsonReq(base, '/api/health', { method: 'POST', body: {} });
  assert.equal(r.res.status, 405);
});
