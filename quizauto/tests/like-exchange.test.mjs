/**
 * tests/like-exchange.test.mjs — 跨账号互赞领域/仓储/Worker 的离线断言
 * 跑：node --test tests/like-exchange.test.mjs（在 quizauto 目录）或根目录 npm run backend:test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../../packages/storage/sqlite-store.mjs';
import {
  JOB_TYPES,
  LikeExchangeError,
  contentSnippet,
  normalizeRelayMode,
  normalizeStrategy,
  publishAreaFromUrl,
  scoreAnchorCandidate,
  selectBestAnchorCandidate,
  validateAnchorPatch,
  validateMatchEnqueueRequest,
  validateRelayRequest
} from '../../packages/like-exchange/model.mjs';
import { createLikeRelayWorker } from '../../packages/like-exchange/worker.mjs';
import { createDeepSeekCommentGenerator, directCommentGenerator } from '../../packages/like-exchange/comment-generator.mjs';

const PAGE_A = 'https://www.icourse163.org/spoc/learn/ENG-1?tid=1488#/learn/content?type=detail&id=11&cid=222';
const PAGE_OTHER_AREA = 'https://www.icourse163.org/spoc/learn/ENG-1?tid=1488#/learn/content?type=detail&id=11&cid=333';
const AREA_A = publishAreaFromUrl(PAGE_A);
const AREA_B = publishAreaFromUrl(PAGE_OTHER_AREA);

function freshStore(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-like-repo-'));
  const clock = { value: 1_800_000_000_000 };
  let seq = 0;
  const store = openStore(path.join(root, 'like.sqlite3'), {
    now: () => clock.value,
    idFactory: () => 'id-' + String(++seq).padStart(4, '0'),
    ...extra
  });
  t.after(() => {
    try { store.close(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { store, repo: store.likeExchange, clock };
}

function addAnchor(repo, {
  owner = 'A',
  nickname = 'Alice',
  uid = '1001',
  area = AREA_A,
  pageUrl = PAGE_A,
  snippet = 'Hello from Alice',
  time = '2026-12-15 16:00',
  docY = 1200,
  targetLikes = 1,
  initialPlatformLikes = 0,
  poolStatus = 'OPEN'
} = {}) {
  return repo.createAnchor({
    runId: 'run-test',
    ownerAccountId: owner,
    moocNickname: nickname,
    moocUid: uid,
    publishArea: area,
    pageUrl,
    publishTimeStr: time,
    contentSnippet: snippet,
    docX: 100,
    docY,
    likeBtnOffsetX: 25,
    likeBtnOffsetY: 8,
    initialPlatformLikes,
    targetLikes,
    poolStatus
  });
}

function candidateOf(anchor, overrides = {}) {
  return {
    index: 0,
    uid: anchor.moocUid,
    moocNickname: anchor.moocNickname,
    text: anchor.contentSnippet + ' — 这里是很长的正文后半段',
    publishTimeStr: anchor.publishTimeStr,
    likeCount: anchor.initialPlatformLikes,
    docY: anchor.docY,
    ...overrides
  };
}

function enqueue(repo, type, actorAccountId, extra = {}) {
  const pageUrl = extra.pageUrl === undefined ? PAGE_A : extra.pageUrl;
  return repo.enqueueJob({
    type,
    actorAccountId,
    pageUrl,
    publishArea: extra.publishArea || AREA_A,
    matchStrategy: extra.matchStrategy || 'RELAY_NEXT',
    prompt: extra.prompt || '',
    ...extra
  });
}

test('模型：讨论区标识由 tid + cid + hash 路由稳定生成，参数顺序不影响', () => {
  const a = publishAreaFromUrl(PAGE_A);
  const reordered = publishAreaFromUrl('https://www.icourse163.org/spoc/learn/ENG-1?foo=1&tid=1488#/learn/content?cid=222&id=11&x=2');
  assert.match(a, /^v1:1488:222:[0-9a-f]{16}$/);
  assert.equal(a, reordered);
  assert.notEqual(a, AREA_B);
  assert.notEqual(a, publishAreaFromUrl('https://www.icourse163.org/spoc/learn/ENG-1?tid=999#/learn/content?id=11&cid=222'));
  assert.notEqual(a, publishAreaFromUrl('https://www.icourse163.org/spoc/learn/ENG-1?tid=1488#/learn/forumdetail?cid=222'));
  assert.throws(() => publishAreaFromUrl('https://www.icourse163.org/learn/ENG-1?tid=1488'), /缺少讨论区/);
});

test('模型：snippet 按码点截 50 字、清理零宽/空白；规范化和模式别名', () => {
  assert.equal(contentSnippet('  a\u200b  b\u00a0c  '), 'a b c');
  assert.equal(Array.from(contentSnippet('😀'.repeat(60))).length, 50);
  assert.equal(contentSnippet('😀'.repeat(60)).length, 100); // 50 个代理对，不截半
  assert.equal(normalizeRelayMode('post-only'), JOB_TYPES.POST_AND_ANCHOR);
  assert.equal(normalizeRelayMode('like_only'), JOB_TYPES.EXECUTE_LIKE_MATCH);
  assert.equal(normalizeRelayMode('comment-and-relay-like'), JOB_TYPES.COMMENT_AND_RELAY_LIKE);
  assert.equal(normalizeRelayMode('relay'), JOB_TYPES.COMMENT_AND_RELAY_LIKE);
  assert.equal(normalizeRelayMode('post-and-self-like'), JOB_TYPES.POST_AND_SELF_LIKE);
  assert.equal(normalizeStrategy('relay-next'), 'RELAY_NEXT');
  assert.equal(normalizeStrategy('self-like'), 'SELF');
  assert.equal(normalizeStrategy(undefined), 'RELAY_NEXT');
  assert.throws(() => normalizeRelayMode('nope'), e => e instanceof LikeExchangeError && e.code === 'invalid-mode');
  assert.throws(() => normalizeStrategy('MANUAL', { allowManual: false }), /anchorId/);
  assert.throws(() => normalizeStrategy('SELF', { allowManual: false }), /anchorId/);
});

test('模型：REST 请求校验（mode/prompt/URL/账号/批量）', () => {
  const relay = validateRelayRequest({
    accountId: ' B ', pageUrl: PAGE_A, mode: 'relay', matchStrategy: 'RECIPROCAL', prompt: '  talk about hobbies  '
  });
  assert.equal(relay.accountId, 'B');
  assert.equal(relay.jobType, JOB_TYPES.COMMENT_AND_RELAY_LIKE);
  assert.equal(relay.matchStrategy, 'RECIPROCAL');
  assert.equal(relay.publishArea, AREA_A);
  assert.equal(relay.prompt, 'talk about hobbies');
  assert.equal(validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'like-only' }).prompt, '');
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'post-only' }),
    e => e.code === 'missing-prompt');
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: 'https://evil.example/learn/x?tid=1#/learn/content?cid=2', mode: 'like-only' }),
    e => e.code === 'invalid-page-url');
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: 'https://www.icourse163.org/spoc/learn/x?tid=1#/learn/content', mode: 'like-only' }),
    e => e.code === 'invalid-page-url');
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'like-only', matchStrategy: 'NOPE' }),
    e => e.code === 'invalid-strategy');
  assert.throws(() => validateRelayRequest({ accountId: '', pageUrl: PAGE_A, mode: 'like-only' }), /accountId/);
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'post', prompt: 'x'.repeat(5001) }),
    e => e.code === 'prompt-too-long');
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'like-only', matchStrategy: 'MANUAL' }),
    e => e.code === 'manual-anchor-required');
  const manual = validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'like-only', matchStrategy: 'MANUAL', anchorId: ' anchor-1 ' });
  assert.equal(manual.anchorId, 'anchor-1');
  assert.equal(manual.matchStrategy, 'MANUAL');
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'like-only', matchStrategy: 'SELF' }),
    e => e.code === 'self-anchor-required');
  assert.equal(validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'like-only', matchStrategy: 'SELF', anchorId: 'a-own' }).matchStrategy, 'SELF');
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'post-and-self-like' }),
    e => e.code === 'missing-prompt');
  const selfAfterPost = validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'post-and-self-like', prompt: 'my comment' });
  assert.equal(selfAfterPost.jobType, JOB_TYPES.POST_AND_SELF_LIKE);
  assert.equal(selfAfterPost.matchStrategy, 'SELF');
  const selfAfterPost3 = validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'post-and-self-like', prompt: 'my comment', targetLikes: 3 });
  assert.equal(selfAfterPost3.targetLikes, 3);
  assert.throws(() => validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'post-and-self-like', prompt: 'my comment', targetLikes: 0 }),
    e => e.code === 'invalid-target-likes');
  // 调用方照常传 relay_next 也不会改变“发评后自赞”的固定语义。
  assert.equal(validateRelayRequest({ accountId: 'B', pageUrl: PAGE_A, mode: 'post-and-self-like', prompt: 'my comment', matchStrategy: 'RELAY_NEXT' }).matchStrategy, 'SELF');

  const bulk = validateMatchEnqueueRequest({ publishArea: ` ${AREA_A} `, actorAccountIds: ['B', 'B', ' C '], strategy: 'relay_next' });
  assert.deepEqual(bulk, { publishArea: AREA_A, actorAccountIds: ['B', 'C'], strategy: 'RELAY_NEXT' });
  assert.throws(() => validateMatchEnqueueRequest({ publishArea: AREA_A, actorAccountIds: [], strategy: 'RELAY_NEXT' }), /非空数组/);
  assert.throws(() => validateMatchEnqueueRequest({ publishArea: AREA_A, actorAccountIds: ['B'], strategy: 'MANUAL' }), /anchorId/);
  assert.throws(() => validateMatchEnqueueRequest({ publishArea: AREA_A, actorAccountIds: ['B'], strategy: 'SELF' }), /anchorId/);
  assert.deepEqual(validateAnchorPatch({ targetLikes: 2 }), { targetLikes: 2 });
  assert.throws(() => validateAnchorPatch({ targetLikes: 0 }), e => e.code === 'invalid-target-likes');
  assert.throws(() => validateAnchorPatch({}), e => e.code === 'empty-anchor-patch');
  assert.throws(() => validateAnchorPatch({ poolStatus: 'LOCKED' }), e => e.code === 'invalid-pool-status');
});

test('复合锚点打分：45+10+30+15+10=100；70 阈值；缺时间也能靠昵称+正文命中', () => {
  const anchor = {
    moocNickname: '张三', moocUid: 'u1', contentSnippet: '第一句正文内容够长用来做前缀匹配啊'.slice(0, 30),
    publishTimeStr: '刚刚', docX: 10, docY: 1000
  };
  const cand = {
    moocNickname: '张三', uid: 'u1', text: anchor.contentSnippet + '后面还有更多字', timeText: '刚刚', docY: 1299
  };
  const full = scoreAnchorCandidate(anchor, cand);
  assert.equal(full.score, 100);
  assert.deepEqual(full.breakdown, { nickname: 45, uid: 10, content: 30, time: 15, position: 10 });
  assert.equal(full.matched, true);

  const changedTime = scoreAnchorCandidate(anchor, { ...cand, timeText: '1小时前' });
  assert.equal(changedTime.score, 95);
  assert.equal(changedTime.breakdown.time, 0);
  assert.equal(changedTime.matched, true);

  const noTime = scoreAnchorCandidate({ ...anchor, publishTimeStr: '刚刚' }, { ...cand, timeText: '1天前' });
  assert.equal(noTime.score, 95);

  const onlyNameAndText = scoreAnchorCandidate({ ...anchor, moocUid: 'u1', docY: 1000 }, {
    ...cand, uid: 'u2', timeText: '昨天', docY: 5000
  });
  assert.equal(onlyNameAndText.score, 75); // 昵称 45 + 正文 30
  assert.equal(onlyNameAndText.matched, true);
  assert.equal(scoreAnchorCandidate({ ...anchor, moocUid: 'u1', docY: 1000 }, { ...cand, moocNickname: '李四', text: '无关内容', docY: 5000 }).matched, false);
  assert.equal(scoreAnchorCandidate({ ...anchor, docY: 0 }, { ...cand, docY: 300 }).breakdown.position, 10);
  assert.equal(scoreAnchorCandidate({ ...anchor, docY: 0 }, { ...cand, docY: 301 }).breakdown.position, 0);
});

test('复合锚点打分：容忍全半角/空白、相对时间变化；selectBest 选最高分再选近坐标', () => {
  const anchor = { moocNickname: 'Alice', moocUid: '', contentSnippet: 'Nice to meet you，everyone', publishTimeStr: '', docY: 1000 };
  const c1 = { index: 1, moocNickname: 'Alice', text: 'nice to meet you, everyone', docY: 900 };
  const s = scoreAnchorCandidate(anchor, c1);
  assert.equal(s.breakdown.nickname, 45);
  assert.equal(s.breakdown.content, 0); // 大小写不同，不模糊匹配
  const c2 = { index: 2, moocNickname: 'Alice', text: '  Nice   to meet you，everyone!! 更多正文', docY: 1800 };
  assert.equal(scoreAnchorCandidate(anchor, c2).breakdown.content, 30);
  const both = [
    { ...candidateOf(anchor), index: 1, docY: 1700 },
    { ...candidateOf(anchor), index: 2, docY: 5000 },
    { ...candidateOf(anchor), index: 3, docY: 1010 }
  ];
  const best = selectBestAnchorCandidate(anchor, both);
  assert.equal(best.candidate.index, 3);
  assert.equal(best.score, 85); // 该锚点没有 uid/时间可加分：45+30+10
  assert.equal(selectBestAnchorCandidate(anchor, [both[1]]).candidate.index, 2);
  assert.equal(selectBestAnchorCandidate(anchor, [{ index: 9, moocNickname: 'Alice', text: '别的', docY: 1000 }]), null);
});

test('仓储：创建锚点即入池 + anchor.created 事件；补丁配额会自动开/满', t => {
  const { store, repo, clock } = freshStore(t);
  const a = addAnchor(repo, { targetLikes: 1 });
  assert.equal(a.poolStatus, 'OPEN');
  assert.equal(a.currentLikes, 0);
  assert.equal(a.moocUid, '1001');
  assert.equal(a.likeBtnOffsetX, 25);
  const events = repo.listEventsAfter(0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'anchor.created');
  assert.deepEqual(
    { anchorId: events[0].payload.anchorId, ownerAccount: events[0].payload.ownerAccount, targetLikes: events[0].payload.targetLikes, snippet: events[0].payload.snippet },
    { anchorId: a.id, ownerAccount: 'A', targetLikes: 1, snippet: 'Hello from Alice' }
  );
  clock.value += 10;
  const p1 = repo.patchAnchor(a.id, { targetLikes: 3 });
  assert.equal(p1.targetLikes, 3);
  assert.equal(p1.poolStatus, 'OPEN');
  clock.value += 10;
  const p2 = repo.patchAnchor(a.id, { poolStatus: 'CLOSED' });
  assert.equal(p2.poolStatus, 'CLOSED');
  assert.throws(() => repo.patchAnchor('missing', { targetLikes: 2 }), e => e.code === 'anchor-not-found' && e.status === 404);
  assert.equal(repo.listAnchors({ publishArea: AREA_A }).length, 1);
  assert.equal(repo.listAnchors({ poolStatus: 'CLOSED' }).length, 1);
  assert.equal(store.getAnchor, undefined); // 互赞方法挂在 store.likeExchange 下
});

test('LikeMatcher：错区/非 OPEN 不进候选；RELAY_NEXT 最新优先；允许匹配自己的评论；防同账号重复租', t => {
  const { repo, clock } = freshStore(t);
  const bobAnchor = addAnchor(repo, { owner: 'B', nickname: 'Bob', uid: '2', snippet: 'Bob own comment' });
  addAnchor(repo, { owner: 'A', area: AREA_B, pageUrl: PAGE_OTHER_AREA, nickname: 'Alice', snippet: 'other area' });
  addAnchor(repo, { owner: 'A', poolStatus: 'CLOSED', nickname: 'Alice', snippet: 'closed areaA' });
  addAnchor(repo, { owner: 'A', poolStatus: 'MISSING', nickname: 'Alice', snippet: 'missing areaA' });
  clock.value += 10;
  const older = addAnchor(repo, { owner: 'A', nickname: 'Alice', snippet: 'Hello older' });
  clock.value += 10;
  const newer = addAnchor(repo, { owner: 'C', nickname: 'Carol', uid: '3', snippet: 'Hello newer' });
  const first = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(first.anchor.id, newer.id);
  assert.equal(first.exchange.status, 'LEASED');
  assert.equal(first.exchange.matchStrategy, 'RELAY_NEXT');
  assert.equal(first.exchange.leaseExpiresAt, clock.value + 120_000);
  assert.ok(first.anchor.ownerAccountId !== 'B');
  const second = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(second.anchor.id, older.id);
  assert.notEqual(second.exchange.id, first.exchange.id);
  // 自赞限制已按用户要求取消：队列轮到自己时，B 可以领取自己的 bobAnchor。
  const selfMatch = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(selfMatch.anchor.id, bobAnchor.id);
  assert.equal(selfMatch.anchor.ownerAccountId, 'B');
  assert.equal(selfMatch.exchange.actorAccountId, 'B');
  assert.equal(selfMatch.exchange.targetAccountId, 'B');
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
  // 三个 OPEN 锚点名额都已被 B 的 LEASED 租约占满，其他账号此刻也不能抢。
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'A', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
});

test('LikeMatcher：自己给自己点赞成功，current_likes+1、事件 selfLike=true，账本自赞发出/收到各 1', t => {
  const { repo } = freshStore(t);
  const a = addAnchor(repo, { owner: 'B', nickname: 'Bob', targetLikes: 1 });
  const claim = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(claim.anchor.id, a.id);
  assert.equal(claim.exchange.targetAccountId, 'B');
  const done = repo.completeLikeMatch({ exchangeId: claim.exchange.id, numBefore: 0, numAfter: 1 });
  assert.equal(done.selfLike, true);
  assert.equal(done.anchor.currentLikes, 1);
  assert.equal(done.anchor.poolStatus, 'FULFILLED');
  const ev = repo.listEventsAfter(0).find(x => x.type === 'like.succeeded');
  assert.equal(ev.payload.actorAccount, 'B');
  assert.equal(ev.payload.targetAccount, 'B');
  assert.equal(ev.payload.selfLike, true);
  assert.deepEqual(repo.getLedger().accounts, [{ accountId: 'B', sentLikes: 1, receivedLikes: 1, net: 0 }]);
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
});

test('LikeMatcher：target_likes 配额把 LEASED 也计入，接力和回赞都严格防超赞', t => {
  const { repo } = freshStore(t);
  const a = addAnchor(repo, { owner: 'A', targetLikes: 2, snippet: 'Need two likes' });
  const b = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  const c = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(b.anchor.id, a.id);
  assert.equal(c.anchor.id, a.id);
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'D', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
  // B 成功后释放它自己的租约名额，但 C 的 LEASED 仍占第二个名额，所以 D 暂时不能领。
  repo.completeLikeMatch({ exchangeId: b.exchange.id, numBefore: 0, numAfter: 1 });
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'D', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
  // C 确认失败后第二个名额才释放，D 可以领；E 不行，因为 D 的租约已占满配额。
  repo.failLikeMatch({ exchangeId: c.exchange.id, reason: 'like-unconfirmed' });
  const d = repo.claimNextLikeMatch({ actorAccountId: 'D', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(d.anchor.id, a.id);
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'E', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
  // C 的 FAILED 记录可以原地重租，但当前两个名额（B 成功 + D 在租）已满，所以仍不能抢同一锚点。
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
  // 配额已满（B 成功 + D 在租）；作者 A 此时也不能再领自己的锚点。
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'A', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
});

test('LikeMatcher：租约过期可回收；同账号过期记录原地重租，不产生重复行', t => {
  const { repo, clock } = freshStore(t);
  const a = addAnchor(repo, { owner: 'A', targetLikes: 2 });
  const b1 = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT', leaseMs: 1000 });
  assert.equal(b1.exchange.status, 'LEASED');
  clock.value += 1001;
  assert.equal(repo.getExchange(b1.exchange.id).status, 'EXPIRED');
  const b2 = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT', leaseMs: 1000 });
  assert.equal(b2.exchange.id, b1.exchange.id);
  assert.equal(b2.exchange.status, 'LEASED');
  assert.equal(repo.listExchanges({ actorAccountId: 'B' }).length, 1);
  clock.value += 1001;
  // 换账号：过期租约不得占名额
  const c = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT', leaseMs: 1000 });
  assert.equal(c.anchor.id, a.id);
  assert.notEqual(c.exchange.id, b1.exchange.id);
});

test('LikeMatcher：RECIPROCAL 优先回赞曾赞过自己的 owner；RELAY_NEXT 不分优先级', t => {
  const { repo, clock } = freshStore(t);
  // 先让 C 给 B 的评论成功点过赞。
  const bAnchor = addAnchor(repo, { owner: 'B', nickname: 'Bob', snippet: 'B asks for like' });
  const cLike = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(cLike.anchor.id, bAnchor.id);
  repo.completeLikeMatch({ exchangeId: cLike.exchange.id, numBefore: 0, numAfter: 1 });
  clock.value += 10;
  const cAnchor = addAnchor(repo, { owner: 'C', nickname: 'Carol', uid: '3', snippet: 'C comment first' });
  clock.value += 10;
  const dAnchor = addAnchor(repo, { owner: 'D', nickname: 'Dave', uid: '4', snippet: 'D comment newer' });
  const reciprocal = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RECIPROCAL' });
  assert.equal(reciprocal.anchor.id, cAnchor.id);
  assert.equal(reciprocal.exchange.matchStrategy, 'RECIPROCAL');
  // 剩余 D 仍按最新优先；C 已经给 B 点过，这里检查另一执行者 E 的纯接力顺序。
  const relay = repo.claimNextLikeMatch({ actorAccountId: 'E', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(relay.anchor.id, dAnchor.id);
});

test('LikeMatcher：成功后 current_likes+1、满额 FULFILLED、事件字段完整且重复回写幂等', t => {
  const { repo, clock } = freshStore(t);
  const a = addAnchor(repo, { owner: 'A', nickname: 'Alice', targetLikes: 1, initialPlatformLikes: 2 });
  const claim = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  clock.value += 100;
  const done = repo.completeLikeMatch({ exchangeId: claim.exchange.id, numBefore: 2, numAfter: 3 });
  assert.equal(done.idempotent, false);
  assert.equal(done.exchange.status, 'SUCCEEDED');
  assert.equal(done.anchor.currentLikes, 1);
  assert.equal(done.anchor.initialPlatformLikes, 2);
  assert.equal(done.anchor.poolStatus, 'FULFILLED');
  assert.equal(done.currentSystemLikes, 1);
  const ev = repo.listEventsAfter(0).filter(x => x.type === 'like.succeeded');
  assert.equal(ev.length, 1);
  assert.deepEqual(
    {
      exchangeId: ev[0].payload.exchangeId, anchorId: ev[0].payload.anchorId, actorAccount: ev[0].payload.actorAccount,
      targetAccount: ev[0].payload.targetAccount, matchStrategy: ev[0].payload.matchStrategy,
      numBefore: ev[0].payload.numBefore, numAfter: ev[0].payload.numAfter, currentSystemLikes: ev[0].payload.currentSystemLikes
    },
    {
      exchangeId: claim.exchange.id, anchorId: a.id, actorAccount: 'B', targetAccount: 'A',
      matchStrategy: 'RELAY_NEXT', numBefore: 2, numAfter: 3, currentSystemLikes: 1
    }
  );
  clock.value += 100;
  const again = repo.completeLikeMatch({ exchangeId: claim.exchange.id, numBefore: 2, numAfter: 3 });
  assert.equal(again.idempotent, true);
  assert.equal(again.anchor.currentLikes, 1);
  assert.equal(repo.listEventsAfter(0).filter(x => x.type === 'like.succeeded').length, 1);
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);
});

test('LikeMatcher：已赞激活态可回写 SUCCEEDED（计数可为 null）；真实点击计数必增；过期回写拒绝', t => {
  const { repo, clock } = freshStore(t);
  const a1 = addAnchor(repo, { owner: 'A', targetLikes: 2 });
  const c1 = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  const r1 = repo.completeLikeMatch({ exchangeId: c1.exchange.id, numBefore: null, numAfter: null, alreadyLiked: true });
  assert.equal(r1.exchange.status, 'SUCCEEDED');
  assert.equal(r1.anchor.currentLikes, 1);
  assert.equal(r1.anchor.currentLikes < r1.anchor.targetLikes, true);
  assert.equal(repo.listEventsAfter(0).filter(x => x.type === 'like.succeeded').pop().payload.numBefore, null);

  const c2 = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.throws(() => repo.completeLikeMatch({ exchangeId: c2.exchange.id, numBefore: 3, numAfter: 3 }), e => e.code === 'like-count-not-increased');
  assert.throws(() => repo.completeLikeMatch({ exchangeId: c2.exchange.id, numBefore: 3, numAfter: null }), e => e.code === 'missing-like-counts');
  // 上两次抛错已回滚，记录仍是 LEASED；可以正常完成第二个名额。
  const ok = repo.completeLikeMatch({ exchangeId: c2.exchange.id, numBefore: 3, numAfter: 4 });
  assert.equal(ok.anchor.currentLikes, 2);
  assert.equal(ok.anchor.poolStatus, 'FULFILLED');

  const a2 = addAnchor(repo, { owner: 'A', targetLikes: 1 });
  const c3 = repo.claimNextLikeMatch({ actorAccountId: 'D', publishArea: AREA_A, strategy: 'RELAY_NEXT', leaseMs: 1000 });
  assert.equal(c3.anchor.id, a2.id);
  clock.value += 1001;
  assert.throws(() => repo.completeLikeMatch({ exchangeId: c3.exchange.id, numBefore: 0, numAfter: 1 }),
    e => e.code === 'exchange-not-leased');
  assert.equal(repo.getAnchor(a2.id).currentLikes, 0);
});

test('异常：MISSING 推送 like.missing、锚点标 MISSING、释放租约；FAILED 不标 MISSING', t => {
  const { repo, clock } = freshStore(t);
  const a = addAnchor(repo, { owner: 'A', targetLikes: 1 });
  const c1 = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  const miss = repo.failLikeMatch({ exchangeId: c1.exchange.id, reason: 'target-anchor-not-found', missing: true });
  assert.equal(miss.exchange.status, 'FAILED');
  assert.equal(miss.anchor.poolStatus, 'MISSING');
  const ev = repo.listEventsAfter(0).filter(x => x.type === 'like.missing');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].payload.anchorId, a.id);
  assert.equal(ev[0].payload.exchangeId, c1.exchange.id);
  assert.equal(ev[0].payload.reason, 'target-anchor-not-found');
  assert.equal(repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' }), null);

  // 人工重开锚点后，新账号可重新匹配（旧的 FAILED 记录不占名额）。
  repo.patchAnchor(a.id, { poolStatus: 'OPEN' });
  clock.value += 10;
  const c2 = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(c2.anchor.id, a.id);
  const fail = repo.failLikeMatch({ exchangeId: c2.exchange.id, reason: 'like-unconfirmed' });
  assert.equal(fail.anchor.poolStatus, 'OPEN');
  assert.equal(fail.exchange.status, 'FAILED');
  assert.equal(repo.listEventsAfter(0).filter(x => x.type === 'like.missing').length, 1);
  // 同账号 C 的 FAILED 记录可被下一次匹配原地重租（不占名额且 UNIQUE 不冲突）。
  const c3 = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(c3.exchange.id, c2.exchange.id);
  assert.equal(c3.exchange.status, 'LEASED');
});

test('LikeMatcher：MANUAL/SELF 必须显式 anchorId；SELF 只认自己的锚点且仍受配额/状态过滤', t => {
  const { repo, clock } = freshStore(t);
  const a = addAnchor(repo, { owner: 'A', targetLikes: 1 });
  clock.value += 10;
  const c = addAnchor(repo, { owner: 'C', targetLikes: 1, snippet: 'newer other' });
  clock.value += 10;
  const own = addAnchor(repo, { owner: 'A', targetLikes: 1, snippet: 'A own newest' });
  assert.throws(() => repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'MANUAL' }),
    e => e.code === 'manual-anchor-required');
  assert.throws(() => repo.claimNextLikeMatch({ actorAccountId: 'A', publishArea: AREA_A, strategy: 'SELF' }),
    e => e.code === 'self-anchor-required');
  assert.throws(() => repo.claimNextLikeMatch({ actorAccountId: 'A', publishArea: AREA_A, strategy: 'SELF', anchorId: c.id }),
    e => e.code === 'anchor-not-self');
  const selfClaim = repo.claimNextLikeMatch({ actorAccountId: 'A', publishArea: AREA_A, strategy: 'SELF', anchorId: own.id });
  assert.equal(selfClaim.anchor.id, own.id);
  assert.equal(selfClaim.exchange.matchStrategy, 'SELF');
  assert.equal(selfClaim.exchange.actorAccountId, 'A');
  assert.equal(selfClaim.exchange.targetAccountId, 'A');
  const m = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'MANUAL', anchorId: a.id });
  assert.equal(m.anchor.id, a.id);
  assert.equal(m.exchange.matchStrategy, 'MANUAL');
  assert.throws(() => repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_B, strategy: 'MANUAL', anchorId: a.id }),
    e => e.code === 'anchor-area-mismatch');
});

test('Job 租约：按账号领取、attempts、终态写回、过期 FAILED 且不自动重放', t => {
  const { store, repo, clock } = freshStore(t);
  const jobA = enqueue(repo, JOB_TYPES.POST_AND_ANCHOR, 'A', { prompt: 'hello' });
  clock.value += 10;
  const jobB = enqueue(repo, JOB_TYPES.EXECUTE_LIKE_MATCH, 'B', { pageUrl: null });
  assert.equal(jobA.status, 'QUEUED');
  assert.equal(jobB.pageUrl, null);
  assert.equal(store.getRun(jobA.runId).status, 'queued');
  const claimedB = repo.claimNextJob({ workerId: 'w-B', actorAccountId: 'B', leaseMs: 10_000 });
  assert.equal(claimedB.id, jobB.id);
  assert.equal(claimedB.attempts, 1);
  assert.equal(claimedB.status, 'LEASED');
  assert.equal(store.getRun(jobB.runId).status, 'running');
  assert.equal(repo.claimNextJob({ workerId: 'w-B', actorAccountId: 'B', leaseMs: 10_000 }), null);
  const claimedA = repo.claimNextJob({ workerId: 'w-A', actorAccountId: 'A', leaseMs: 10_000 });
  assert.equal(claimedA.id, jobA.id);
  assert.throws(() => repo.completeJob({ jobId: jobA.id, workerId: 'other', status: 'SUCCEEDED' }), e => e.code === 'job-lease-lost');
  const done = repo.completeJob({ jobId: jobA.id, workerId: 'w-A', status: 'SUCCEEDED', result: { ok: 1 } });
  assert.equal(done.status, 'SUCCEEDED');
  assert.deepEqual(done.result, { ok: 1 });
  assert.equal(store.getRun(jobA.runId).status, 'done');
  assert.equal(store.getRun(jobA.runId).ok, true);
  // B 的租约过期后标 FAILED，不能再被领取。
  clock.value += 10_001;
  assert.equal(repo.claimNextJob({ workerId: 'w-B', actorAccountId: 'B', leaseMs: 10_000 }), null);
  const expiredB = repo.getJob(jobB.id);
  assert.equal(expiredB.status, 'FAILED');
  assert.equal(expiredB.error, 'lease-expired');
  assert.equal(store.getRun(jobB.runId).status, 'failed');
  assert.equal(store.getRun(jobB.runId).ok, false);
  assert.throws(() => repo.completeJob({ jobId: jobB.id, workerId: 'w-B', status: 'SUCCEEDED' }), e => e.code === 'job-lease-lost');
});

test('账本：发出/收到/净差额/池内待赞/在途租约', t => {
  const { repo } = freshStore(t);
  const a1 = addAnchor(repo, { owner: 'A', targetLikes: 1 });
  const c1 = repo.claimNextLikeMatch({ actorAccountId: 'B', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(c1.anchor.id, a1.id);
  let ledger = repo.getLedger();
  assert.deepEqual(ledger.accounts.find(x => x.accountId === 'B'), { accountId: 'B', sentLikes: 0, receivedLikes: 0, net: 0 });
  assert.equal(ledger.pool.pendingAnchors, 1);
  assert.equal(ledger.pool.pendingLikes, 1);
  assert.equal(ledger.pool.inFlightLikes, 1);
  assert.equal(ledger.pool.availableLikes, 0);
  repo.completeLikeMatch({ exchangeId: c1.exchange.id, numBefore: 0, numAfter: 1 });
  const a2 = addAnchor(repo, { owner: 'A', targetLikes: 2, snippet: 'A second comment' });
  const c2 = repo.claimNextLikeMatch({ actorAccountId: 'C', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(c2.anchor.id, a2.id);
  repo.completeLikeMatch({ exchangeId: c2.exchange.id, numBefore: 1, numAfter: 2 });
  const b1 = addAnchor(repo, { owner: 'B', targetLikes: 1, snippet: 'B comment' });
  const c3 = repo.claimNextLikeMatch({ actorAccountId: 'A', publishArea: AREA_A, strategy: 'RELAY_NEXT' });
  assert.equal(c3.anchor.id, b1.id);
  repo.completeLikeMatch({ exchangeId: c3.exchange.id, numBefore: 0, numAfter: 1 });
  ledger = repo.getLedger();
  assert.deepEqual(ledger.accounts, [
    { accountId: 'A', sentLikes: 1, receivedLikes: 2, net: -1 },
    { accountId: 'B', sentLikes: 1, receivedLikes: 1, net: 0 },
    { accountId: 'C', sentLikes: 1, receivedLikes: 0, net: 1 }
  ]);
  assert.deepEqual(ledger.totals, { accounts: 3, sentLikes: 3, receivedLikes: 3 });
  assert.deepEqual(ledger.pool, { pendingAnchors: 1, pendingLikes: 1, inFlightLikes: 0, availableLikes: 1 });
});

test('Worker：先赞后评复合任务；点赞 MISSING 不阻断发评入池，默认间隔 1500~3500ms', async t => {
  const { repo } = freshStore(t);
  const anchor = addAnchor(repo, { owner: 'A', targetLikes: 1 });
  const job = enqueue(repo, JOB_TYPES.COMMENT_AND_RELAY_LIKE, 'B', { prompt: 'talk about hobbies' });
  const seen = { like: [], publish: [], generated: [], waits: [] };
  const adapter = {
    async likeMatch({ anchor: a, exchange }) {
      seen.like.push({ anchor: a, exchange });
      return { status: 'missing', reason: 'target-anchor-not-found' };
    },
    async publishAndAnchor({ job: j, text }) {
      seen.publish.push({ job: j, text });
      return {
        status: 'succeeded', text, snapshot: { url: PAGE_A },
        candidate: {
          moocNickname: 'Bob', moocUid: '2002', publishTimeStr: '刚刚', contentSnippet: text,
          docX: 12, docY: 1500, likeBtnOffsetX: 30, likeBtnOffsetY: 9, initialPlatformLikes: 0
        }
      };
    }
  };
  const worker = createLikeRelayWorker({
    repo, workerId: 'w-B', accountId: 'B', adapter,
    generateComment: async args => { seen.generated.push(args); return 'My comment about hobbies'; },
    random: () => 0, sleep: async ms => { seen.waits.push(ms); },
    delayMinMs: 1500, delayMaxMs: 3500
  });
  const r = await worker.runOnce();
  assert.equal(r.worked, true);
  assert.equal(r.status, 'SUCCEEDED');
  assert.deepEqual(seen.waits, [1500]);
  assert.equal(seen.like.length, 1);
  assert.equal(seen.like[0].anchor.id, anchor.id);
  assert.equal(seen.generated[0].accountId, 'B');
  assert.equal(seen.generated[0].prompt, 'talk about hobbies');
  assert.equal(seen.publish[0].text, 'My comment about hobbies');
  assert.equal(r.result.like.status, 'missing');
  assert.equal(r.result.like.anchorId, anchor.id);
  assert.equal(r.result.post.status, 'succeeded');
  assert.equal(repo.getAnchor(anchor.id).poolStatus, 'MISSING');
  const created = repo.listEventsAfter(0).filter(x => x.type === 'anchor.created');
  assert.equal(created.length, 2); // 原有 A 锚点 + 新发评的 B 锚点
  const freshEvent = created.find(x => x.payload.anchorId === r.result.post.anchorId);
  assert.equal(freshEvent.payload.ownerAccount, 'B');
  assert.equal(repo.listEventsAfter(0).filter(x => x.type === 'like.missing').length, 1);
  assert.equal(repo.getJob(job.id).status, 'SUCCEEDED');
  assert.equal(repo.listAnchors({ publishArea: AREA_A }).length, 2);
});

test('Worker：仅点赞成功；无匹配也算 SUCCEEDED(no_match)；适配器失败则 FAILED', async t => {
  const { repo, clock } = freshStore(t);
  const a = addAnchor(repo, { owner: 'A', targetLikes: 2 });
  const outcomes = [
    { status: 'succeeded', numBefore: 5, numAfter: 6, alreadyLiked: false },
    { status: 'succeeded', numBefore: 6, numAfter: 7, alreadyLiked: false }
  ];
  const adapter = {
    async likeMatch() { return outcomes.shift(); },
    async publishAndAnchor() { return { status: 'failed', reason: 'should-not-publish' }; }
  };
  const worker = createLikeRelayWorker({ repo, workerId: 'w-B', accountId: 'B', adapter });
  const j1 = enqueue(repo, JOB_TYPES.EXECUTE_LIKE_MATCH, 'B', { pageUrl: null });
  const r1 = await worker.runOnce();
  assert.equal(r1.status, 'SUCCEEDED');
  assert.equal(r1.result.like.status, 'succeeded');
  assert.equal(r1.result.like.anchorId, a.id);
  assert.equal(r1.result.like.numAfter, 6);
  assert.equal(r1.result.like.currentSystemLikes, 1);
  assert.equal(repo.getExchange(r1.result.like.exchangeId).status, 'SUCCEEDED');
  // B 再无匹配可领，即使 job 成功结束。
  clock.value += 10;
  const j2 = enqueue(repo, JOB_TYPES.EXECUTE_LIKE_MATCH, 'B', { pageUrl: null });
  const r2 = await worker.runOnce();
  assert.equal(r2.status, 'SUCCEEDED');
  assert.equal(r2.result.like.status, 'no_match');
  assert.equal(repo.getAnchor(a.id).poolStatus, 'OPEN');

  // 另一个账号拿到适配器失败。
  const wC = createLikeRelayWorker({
    repo, workerId: 'w-C', accountId: 'C',
    adapter: { async likeMatch() { return { status: 'failed', reason: 'like-unconfirmed' }; }, async publishAndAnchor() { return { status: 'failed' }; } }
  });
  const j3 = enqueue(repo, JOB_TYPES.EXECUTE_LIKE_MATCH, 'C', { pageUrl: null });
  const r3 = await wC.runOnce();
  assert.equal(r3.status, 'FAILED');
  assert.equal(r3.job.error, 'like-unconfirmed');
  assert.equal(r3.result.like.status, 'failed');
  assert.equal(repo.getAnchor(a.id).poolStatus, 'OPEN'); // 尚未确认失败不等于楼层丢失
  assert.equal(repo.listExchanges({ actorAccountId: 'C' })[0].status, 'FAILED');
});

test('Worker：仅发评走 generateComment→publish→anchor.created；生成空正文不碰页面', async t => {
  const { repo } = freshStore(t);
  let publishCalls = 0;
  const adapter = {
    async likeMatch() { return { status: 'failed', reason: 'not-used' }; },
    async publishAndAnchor({ text }) {
      publishCalls++;
      return {
        status: 'succeeded', text, snapshot: { url: PAGE_A },
        candidate: {
          moocNickname: 'Bob', moocUid: '2002', publishTimeStr: '刚刚', contentSnippet: text,
          docX: 12, docY: 1500, likeBtnOffsetX: 30, likeBtnOffsetY: 9, initialPlatformLikes: 0
        }
      };
    }
  };
  const j1 = enqueue(repo, JOB_TYPES.POST_AND_ANCHOR, 'B', { prompt: 'Prompt for model' });
  const w1 = createLikeRelayWorker({ repo, workerId: 'w-B', accountId: 'B', adapter, generateComment: async () => 'Generated final text' });
  const r1 = await w1.runOnce();
  assert.equal(r1.status, 'SUCCEEDED');
  assert.equal(publishCalls, 1);
  assert.equal(r1.result.post.anchorId, repo.listAnchors()[0].id);
  assert.equal(repo.listAnchors()[0].contentSnippet, 'Generated final text');
  const j2 = enqueue(repo, JOB_TYPES.POST_AND_ANCHOR, 'B', { prompt: 'again' });
  const w2 = createLikeRelayWorker({ repo, workerId: 'w-B', accountId: 'B', adapter, generateComment: async () => '   ' });
  const r2 = await w2.runOnce();
  assert.equal(r2.status, 'FAILED');
  assert.equal(r2.job.error, 'comment-generation-empty');
  assert.equal(publishCalls, 1);
  assert.equal(repo.listAnchors().length, 1);
});

test('Worker：POST_AND_SELF_LIKE 发评后立即自赞自己的新评论（无需其他账号）；自赞失败则 Job FAILED', async t => {
  const { repo } = freshStore(t);
  const seen = {};
  const adapter = {
    async publishAndAnchor({ text }) {
      seen.publish = { text };
      return {
        status: 'succeeded', text, snapshot: { url: PAGE_A },
        candidate: {
          moocNickname: 'Bob', moocUid: '2002', publishTimeStr: '刚刚', contentSnippet: text,
          docX: 12, docY: 1500, likeBtnOffsetX: 30, likeBtnOffsetY: 9, initialPlatformLikes: 0
        }
      };
    },
    async likeMatch({ anchor, exchange, job }) {
      seen.like = { anchor, exchange, job };
      return { status: 'succeeded', numBefore: 0, numAfter: 1, alreadyLiked: false };
    }
  };
  const job = enqueue(repo, JOB_TYPES.POST_AND_SELF_LIKE, 'B', { prompt: '请发一条评论并自己点赞', matchStrategy: 'SELF', targetLikes: 3 });
  const worker = createLikeRelayWorker({ repo, workerId: 'w-B', accountId: 'B', adapter, generateComment: directCommentGenerator });
  const r = await worker.runOnce();
  assert.equal(r.status, 'SUCCEEDED', JSON.stringify(r));
  assert.equal(r.result.post.status, 'succeeded');
  assert.equal(r.result.like.status, 'succeeded');
  assert.equal(r.result.like.selfLike, true);
  assert.equal(r.result.like.anchorId, r.result.post.anchorId);
  assert.equal(r.result.like.targetAccountId, 'B');
  assert.equal(r.result.like.numBefore, 0);
  assert.equal(r.result.like.numAfter, 1);
  assert.equal(seen.like.anchor.id, r.result.post.anchorId);
  assert.equal(seen.like.anchor.ownerAccountId, 'B');
  assert.equal(seen.like.exchange.actorAccountId, 'B');
  assert.equal(seen.like.exchange.targetAccountId, 'B');
  assert.equal(seen.like.exchange.matchStrategy, 'SELF');
  assert.equal(seen.publish.text, '请发一条评论并自己点赞');
  const anchor = repo.getAnchor(r.result.post.anchorId);
  assert.equal(anchor.ownerAccountId, 'B');
  assert.equal(anchor.currentLikes, 1);
  assert.equal(anchor.targetLikes, 3);
  assert.equal(anchor.poolStatus, 'OPEN'); // 自赞 1 个后还差 2 个名额，不能提前封池
  assert.equal(anchor.initialPlatformLikes, 0);
  assert.equal(repo.getJob(job.id).status, 'SUCCEEDED');
  const events = repo.listEventsAfter(0);
  assert.deepEqual(events.map(e => e.type), ['anchor.created', 'like.succeeded']);
  assert.equal(events[1].payload.actorAccount, 'B');
  assert.equal(events[1].payload.targetAccount, 'B');
  assert.equal(events[1].payload.matchStrategy, 'SELF');
  assert.equal(events[1].payload.selfLike, true);
  assert.equal(events[1].payload.currentSystemLikes, 1);
  assert.deepEqual(repo.getLedger().accounts, [{ accountId: 'B', sentLikes: 1, receivedLikes: 1, net: 0 }]);
  assert.deepEqual(repo.getLedger().pool, { pendingAnchors: 1, pendingLikes: 2, inFlightLikes: 0, availableLikes: 2 });

  // 发评成功但自赞未确认：Job 标记 FAILED，评论锚点仍在池里；FAILED 记录不会算已赞。
  const j2 = enqueue(repo, JOB_TYPES.POST_AND_SELF_LIKE, 'B', { prompt: '第二条', matchStrategy: 'SELF' });
  const w2 = createLikeRelayWorker({
    repo, workerId: 'w-B', accountId: 'B',
    adapter: {
      ...adapter,
      async likeMatch() { return { status: 'failed', reason: 'like-unconfirmed' }; }
    }
  });
  const r2 = await w2.runOnce();
  assert.equal(r2.status, 'FAILED');
  assert.equal(r2.job.error, 'self-like-failed: like-unconfirmed');
  assert.equal(r2.result.post.status, 'succeeded');
  assert.equal(r2.result.like.status, 'failed');
  const a2 = repo.getAnchor(r2.result.post.anchorId);
  assert.equal(a2.currentLikes, 0);
  assert.equal(a2.poolStatus, 'OPEN');
  assert.equal(repo.getExchange(r2.result.like.exchangeId).status, 'FAILED');
  assert.equal(repo.getJob(j2.id).status, 'FAILED');
});

test('Worker：先赞已成功但发评失败 → Job FAILED，不回滚已发生的点赞；空队列不工作', async t => {
  const { repo } = freshStore(t);
  addAnchor(repo, { owner: 'A', targetLikes: 1 });
  const job = enqueue(repo, JOB_TYPES.COMMENT_AND_RELAY_LIKE, 'B', { prompt: 'x' });
  const adapter = {
    async likeMatch() { return { status: 'succeeded', numBefore: 0, numAfter: 1, alreadyLiked: true }; },
    async publishAndAnchor() { return { status: 'failed', reason: 'comment-unconfirmed' }; }
  };
  const worker = createLikeRelayWorker({
    repo, workerId: 'w-B', accountId: 'B', adapter,
    generateComment: directCommentGenerator, random: () => 0.5, sleep: async () => {}
  });
  const r = await worker.runOnce();
  assert.equal(r.status, 'FAILED');
  assert.equal(r.job.error, 'comment-unconfirmed');
  assert.equal(r.result.like.status, 'succeeded');
  assert.equal(repo.listEventsAfter(0).filter(x => x.type === 'like.succeeded').length, 1);
  assert.equal(repo.listEventsAfter(0).filter(x => x.type === 'anchor.created').length, 1); // 只有最初 A 的池子
  assert.equal(repo.listAnchors({ publishArea: AREA_A }).length, 1);
  assert.equal((await worker.runOnce()).worked, false);
});

test('评论生成器：direct 即 prompt；deepseek 只在服务端用注入 fetch，key 不落请求体', async () => {
  assert.equal(await directCommentGenerator({ prompt: ' hello ' }), 'hello');
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, async json() { return { choices: [{ message: { content: '"A natural comment."' } }] }; } };
  };
  const gen = createDeepSeekCommentGenerator({ apiKey: 'secret-key', fetchImpl: fakeFetch, endpoint: 'https://model.invalid/chat' });
  assert.equal(await gen({ prompt: 'hobbies', accountId: 'B' }), 'A natural comment.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret-key');
  assert.equal(calls[0].init.body.includes('secret-key'), false);
  assert.equal(calls[0].init.body.includes('hobbies'), true);
  const noKey = createDeepSeekCommentGenerator({ apiKey: '', fetchImpl: fakeFetch });
  await assert.rejects(() => noKey({ prompt: 'x', accountId: 'B' }), /model-api-key-missing/);
  const bad = createDeepSeekCommentGenerator({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(() => bad({ prompt: 'x', accountId: 'B' }), /model-http-429/);
});
