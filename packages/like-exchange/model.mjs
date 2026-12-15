/**
 * packages/like-exchange/model.mjs — 跨账号互赞的纯领域规则
 *
 * 设计来源：docs/05_需求与设计/跨账号互赞与旧版SPOC架构设计.md
 * 本文件不碰浏览器、不碰数据库：只做参数标准化、复合锚点打分和错误类型。
 */
import { createHash } from 'node:crypto';

export class LikeExchangeError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message || code);
    this.name = 'LikeExchangeError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export const JOB_TYPES = Object.freeze({
  POST_AND_ANCHOR: 'POST_AND_ANCHOR',
  POST_AND_SELF_LIKE: 'POST_AND_SELF_LIKE',
  EXECUTE_LIKE_MATCH: 'EXECUTE_LIKE_MATCH',
  COMMENT_AND_RELAY_LIKE: 'COMMENT_AND_RELAY_LIKE'
});

export const JOB_TYPE_LIST = Object.freeze(Object.values(JOB_TYPES));
export const MATCH_STRATEGIES = Object.freeze(['RELAY_NEXT', 'RECIPROCAL', 'MANUAL', 'SELF']);
export const POOL_STATUSES = Object.freeze(['OPEN', 'FULFILLED', 'MISSING', 'CLOSED']);
export const EXCHANGE_STATUSES = Object.freeze(['LEASED', 'SUCCEEDED', 'FAILED', 'EXPIRED']);
export const JOB_STATUSES = Object.freeze(['QUEUED', 'LEASED', 'SUCCEEDED', 'FAILED', 'CANCELLED']);
export const EVENT_TYPES = Object.freeze(['anchor.created', 'like.succeeded', 'like.missing']);

export const DEFAULT_TARGET_LIKES = 1;
export const DEFAULT_LIKE_LEASE_MS = 120_000;
export const DEFAULT_JOB_LEASE_MS = 300_000;
export const DEFAULT_MATCH_THRESHOLD = 70;
export const MAX_PROMPT_CHARS = 5000;

const RELAY_MODE_ALIASES = new Map([
  ['POST_AND_ANCHOR', JOB_TYPES.POST_AND_ANCHOR],
  ['POSTONLY', JOB_TYPES.POST_AND_ANCHOR],
  ['POST_ONLY', JOB_TYPES.POST_AND_ANCHOR],
  ['POST', JOB_TYPES.POST_AND_ANCHOR],
  ['COMMENT', JOB_TYPES.POST_AND_ANCHOR],
  ['COMMENT_ONLY', JOB_TYPES.POST_AND_ANCHOR],
  ['POST_AND_SELF_LIKE', JOB_TYPES.POST_AND_SELF_LIKE],
  ['POST_AND_SELFLIKE', JOB_TYPES.POST_AND_SELF_LIKE],
  ['POST_SELF_LIKE', JOB_TYPES.POST_AND_SELF_LIKE],
  ['SELF_LIKE_AFTER_POST', JOB_TYPES.POST_AND_SELF_LIKE],
  ['SELF_LIKE', JOB_TYPES.POST_AND_SELF_LIKE],
  ['EXECUTE_LIKE_MATCH', JOB_TYPES.EXECUTE_LIKE_MATCH],
  ['LIKEMATCH', JOB_TYPES.EXECUTE_LIKE_MATCH],
  ['LIKE_ONLY', JOB_TYPES.EXECUTE_LIKE_MATCH],
  ['LIKE', JOB_TYPES.EXECUTE_LIKE_MATCH],
  ['COMMENT_AND_RELAY_LIKE', JOB_TYPES.COMMENT_AND_RELAY_LIKE],
  ['RELAY', JOB_TYPES.COMMENT_AND_RELAY_LIKE],
  ['LIKE_AND_POST', JOB_TYPES.COMMENT_AND_RELAY_LIKE],
  ['LIKE_THEN_POST', JOB_TYPES.COMMENT_AND_RELAY_LIKE]
]);

const STRATEGY_ALIASES = new Map([
  ['RELAY_NEXT', 'RELAY_NEXT'],
  ['RELAYNEXT', 'RELAY_NEXT'],
  ['RELAY_NEXT_DESC', 'RELAY_NEXT'],
  ['RECIPROCAL', 'RECIPROCAL'],
  ['RECIPROCAL_FIRST', 'RECIPROCAL'],
  ['MANUAL', 'MANUAL'],
  ['SELF', 'SELF'],
  ['SELF_LIKE', 'SELF'],
  ['SELF_LIKE_AFTER_POST', 'SELF']
]);

function tokenOf(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/[\s-]+/g, '_')
    .toUpperCase();
}

export function normalizeRelayMode(mode) {
  const raw = tokenOf(mode);
  const value = RELAY_MODE_ALIASES.get(raw);
  if (!value) {
    throw new LikeExchangeError('invalid-mode', 'mode 必须是 POST_AND_ANCHOR / POST_AND_SELF_LIKE / EXECUTE_LIKE_MATCH / COMMENT_AND_RELAY_LIKE（也接受 post-only / post-and-self-like / like-only / relay）');
  }
  return value;
}

export function normalizeStrategy(strategy, { default: fallback = 'RELAY_NEXT', allowManual = true } = {}) {
  if (strategy == null || (typeof strategy === 'string' && !strategy.trim())) {
    if (fallback == null) throw new LikeExchangeError('missing-strategy', 'strategy 不能为空');
    strategy = fallback;
  }
  const value = STRATEGY_ALIASES.get(tokenOf(strategy));
  if (!value) {
    throw new LikeExchangeError('invalid-strategy', 'strategy 必须是 RELAY_NEXT / RECIPROCAL / MANUAL / SELF');
  }
  if ((value === 'MANUAL' || value === 'SELF') && !allowManual) {
    throw new LikeExchangeError('manual-not-supported-here', '此处需要显式 anchorId，不能使用 MANUAL / SELF 批量匹配');
  }
  return value;
}

export function normalizePoolStatus(status) {
  const value = tokenOf(status);
  if (!POOL_STATUSES.includes(value)) {
    throw new LikeExchangeError('invalid-pool-status', 'poolStatus 必须是 OPEN / FULFILLED / MISSING / CLOSED');
  }
  return value;
}

export function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u200b-\u200f\ufeff\u00a0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 比对正文用：去空白/零宽，做 NFKC（全角半角等价），不改大小写。 */
export function normalizeForCompare(value) {
  return cleanText(value).normalize('NFKC').replace(/\s+/g, '');
}

/** 正文摘要（默认前 50 个 Unicode 码点，不把代理对切半）。 */
export function contentSnippet(text, limit = 50) {
  return Array.from(cleanText(text)).slice(0, limit).join('');
}

function plainObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new LikeExchangeError('invalid-body', '请求体必须是 JSON 对象');
  }
  return body;
}

export function normalizeAccountId(value, field = 'accountId') {
  if (typeof value !== 'string') {
    throw new LikeExchangeError('invalid-' + field, `${field} 必须是非空字符串`);
  }
  const id = value.trim();
  if (!id || id.length > 160 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new LikeExchangeError('invalid-' + field, `${field} 必须是非空、无控制字符且不超过 160 字的字符串`);
  }
  return id;
}

export function normalizePublishArea(value) {
  if (typeof value !== 'string') throw new LikeExchangeError('invalid-publish-area', 'publishArea 必须是非空字符串');
  const area = value.trim();
  if (!area || area.length > 512 || /[\u0000-\u001f\u007f]/.test(area)) {
    throw new LikeExchangeError('invalid-publish-area', 'publishArea 必须非空且不超过 512 字');
  }
  return area;
}

/**
 * 页面 URL 必须是中国大学 MOOC 的学习页，且带 tid 和讨论区 cid。
 * 不发起网络请求；只做字符串解析。
 */
export function normalizePageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new LikeExchangeError('invalid-page-url', 'pageUrl 必须是非空的 http(s) 地址');
  }
  let u;
  try { u = new URL(value.trim()); } catch (_) {
    throw new LikeExchangeError('invalid-page-url', 'pageUrl 不是合法 URL');
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) {
    throw new LikeExchangeError('invalid-page-url', 'pageUrl 必须是 http(s) 且不带用户名密码');
  }
  if (u.hostname !== 'icourse163.org' && !u.hostname.endsWith('.icourse163.org')) {
    throw new LikeExchangeError('invalid-page-url', 'pageUrl 必须指向 icourse163.org');
  }
  if (!/\/learn\//.test(u.pathname)) {
    throw new LikeExchangeError('invalid-page-url', 'pageUrl 必须是中国大学 MOOC 的 /learn/ 页面');
  }
  // 解析一次，确保 tid / cid 都取得到。
  publishAreaFromUrl(u.toString());
  return u.toString();
}

export function parseContentUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch (_) { return null; }
  const hash = u.hash || '';
  const q = hash.indexOf('?');
  const hashQuery = q >= 0 ? hash.slice(q + 1) : '';
  const hp = new URLSearchParams(hashQuery);
  const pathPart = q >= 0 ? hash.slice(0, q) : hash;
  const tid = u.searchParams.get('tid') || hp.get('tid') || '';
  const cid = hp.get('cid') || u.searchParams.get('cid') || hp.get('id') || u.searchParams.get('id') || '';
  const courseKeyMatch = u.pathname.match(/\/learn\/([^/]+)/);
  return {
    origin: u.origin,
    pathname: u.pathname,
    courseKey: courseKeyMatch ? decodeURIComponent(courseKeyMatch[1]) : '',
    tid,
    cid,
    route: pathPart || u.pathname
  };
}

/**
 * 标准化讨论区标识：v1:<tid>:<cid>:<hash>。
 * hash 取「去掉查询串的 hash 路由」的 SHA-256 前 16 位；cid / tid 变化也会改变标识。
 * 同一页面 URL 无论查询参数顺序如何，结果一致。
 */
export function publishAreaFromUrl(url) {
  const p = parseContentUrl(url);
  if (!p || !p.tid || !p.cid) {
    throw new LikeExchangeError('invalid-page-url', 'pageUrl 缺少讨论区 tid 或 cid');
  }
  const routeDigest = createHash('sha256').update(p.route).digest('hex').slice(0, 16);
  return `v1:${p.tid}:${p.cid}:${routeDigest}`;
}

function normalizePrompt(value) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new LikeExchangeError('invalid-prompt', 'prompt 必须是字符串');
  const prompt = value.trim();
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new LikeExchangeError('prompt-too-long', `prompt 不能超过 ${MAX_PROMPT_CHARS} 字`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(prompt)) {
    throw new LikeExchangeError('invalid-prompt', 'prompt 含不可见控制字符');
  }
  return prompt;
}

export function validateRelayRequest(body) {
  const b = plainObject(body);
  const accountId = normalizeAccountId(b.accountId);
  const pageUrl = normalizePageUrl(b.pageUrl);
  const publishArea = publishAreaFromUrl(pageUrl);
  const mode = normalizeRelayMode(b.mode);
  let matchStrategy;
  if (mode === JOB_TYPES.POST_AND_SELF_LIKE) {
    // 这条模式固定包含“发评后给刚发布的评论自赞”，策略由 Worker 决定为 SELF；
    // 若调用方照常带了 matchStrategy，仍校验合法性但不让它改变模式语义。
    if (b.matchStrategy != null && String(b.matchStrategy).trim() !== '') normalizeStrategy(b.matchStrategy);
    matchStrategy = 'SELF';
  } else {
    matchStrategy = normalizeStrategy(b.matchStrategy);
  }
  const prompt = normalizePrompt(b.prompt);
  let anchorId = null;
  if (b.anchorId != null) {
    if (typeof b.anchorId !== 'string' || !b.anchorId.trim() || b.anchorId.trim().length > 160) {
      throw new LikeExchangeError('invalid-anchor-id', 'anchorId 必须是不超过 160 字的非空字符串');
    }
    anchorId = b.anchorId.trim();
  }
  if (matchStrategy === 'MANUAL' && mode !== JOB_TYPES.POST_AND_ANCHOR && !anchorId) {
    throw new LikeExchangeError('manual-anchor-required', 'MANUAL 策略必须显式提供 anchorId');
  }
  if (matchStrategy === 'SELF' && (mode === JOB_TYPES.EXECUTE_LIKE_MATCH || mode === JOB_TYPES.COMMENT_AND_RELAY_LIKE) && !anchorId) {
    throw new LikeExchangeError('self-anchor-required', 'SELF 策略必须显式提供 anchorId');
  }
  if (mode !== JOB_TYPES.EXECUTE_LIKE_MATCH && !prompt) {
    throw new LikeExchangeError('missing-prompt', '发评任务必须提供 prompt');
  }
  let targetLikes = 1;
  if (b.targetLikes !== undefined) {
    const n = Number(b.targetLikes);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new LikeExchangeError('invalid-target-likes', 'targetLikes 必须是 1..1000 的整数');
    }
    targetLikes = n;
  }
  return { accountId, pageUrl, publishArea, mode, jobType: mode, matchStrategy, prompt, anchorId, targetLikes };
}

export function validateMatchEnqueueRequest(body) {
  const b = plainObject(body);
  const publishArea = normalizePublishArea(b.publishArea);
  if (!Array.isArray(b.actorAccountIds) || b.actorAccountIds.length === 0) {
    throw new LikeExchangeError('invalid-actor-account-ids', 'actorAccountIds 必须是非空数组');
  }
  if (b.actorAccountIds.length > 200) {
    throw new LikeExchangeError('too-many-actors', '一次最多为 200 个执行账号入队');
  }
  const seen = new Set();
  const actorAccountIds = [];
  for (let i = 0; i < b.actorAccountIds.length; i++) {
    const id = normalizeAccountId(b.actorAccountIds[i], `actorAccountIds[${i}]`);
    if (!seen.has(id)) { seen.add(id); actorAccountIds.push(id); }
  }
  const strategy = normalizeStrategy(b.strategy, { allowManual: false });
  return { publishArea, actorAccountIds, strategy };
}

export function validateAnchorPatch(body) {
  const b = plainObject(body);
  const out = {};
  if (b.poolStatus !== undefined) out.poolStatus = normalizePoolStatus(b.poolStatus);
  if (b.targetLikes !== undefined) {
    const n = Number(b.targetLikes);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      throw new LikeExchangeError('invalid-target-likes', 'targetLikes 必须是 1..1000 的整数');
    }
    out.targetLikes = n;
  }
  if (out.poolStatus === undefined && out.targetLikes === undefined) {
    throw new LikeExchangeError('empty-anchor-patch', '至少提供 poolStatus 或 targetLikes');
  }
  return out;
}

function asFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 页面内复合锚点打分（满分 100，阈值 >= 70）。
 * anchor / candidate 都是 camelCase；兼容传入数据库视图。
 */
export function scoreAnchorCandidate(anchor, candidate, { threshold = DEFAULT_MATCH_THRESHOLD } = {}) {
  const breakdown = {
    nickname: 0,
    uid: 0,
    content: 0,
    time: 0,
    position: 0
  };
  const aNick = cleanText(anchor && (anchor.moocNickname ?? anchor.mooc_nickname));
  const cNick = cleanText(candidate && (candidate.moocNickname ?? candidate.nickname ?? candidate.author));
  if (aNick && cNick && aNick === cNick) breakdown.nickname = 45;

  const aUid = cleanText(anchor && (anchor.moocUid ?? anchor.mooc_uid));
  const cUid = cleanText(candidate && (candidate.moocUid ?? candidate.uid));
  if (aUid && cUid && aUid === cUid) breakdown.uid = 10;

  const savedText = normalizeForCompare(anchor && (anchor.contentSnippet ?? anchor.content_snippet));
  const candidateText = normalizeForCompare(candidate && (candidate.text ?? candidate.content));
  const saved20 = Array.from(savedText).slice(0, 20).join('');
  if (saved20 && candidateText) {
    const candidate20 = Array.from(candidateText).slice(0, 20).join('');
    if (candidateText.includes(saved20) || savedText.includes(candidateText) || savedText.includes(candidate20)) {
      breakdown.content = 30;
    }
  }

  const aTime = cleanText(anchor && (anchor.publishTimeStr ?? anchor.publish_time_str));
  const cTime = cleanText(candidate && (candidate.publishTimeStr ?? candidate.timeText ?? candidate.time));
  if (aTime && cTime && aTime === cTime) breakdown.time = 15;

  const aY = asFiniteNumber(anchor && (anchor.docY ?? anchor.doc_y));
  const cY = asFiniteNumber(candidate && (candidate.docY ?? candidate.doc_y));
  if (aY !== null && cY !== null && Math.abs(cY - aY) <= 300) breakdown.position = 10;

  // 设计稿的权重是 45+10+30+15+10；为了同时满足「满分 100」，把原始和封顶为 100。
  const rawScore = breakdown.nickname + breakdown.uid + breakdown.content + breakdown.time + breakdown.position;
  const score = Math.min(100, rawScore);
  return { score, threshold, matched: score >= threshold, breakdown };
}

/**
 * 在页面扫描结果中锁定得分最高的卡片；同分优先离保存坐标更近，再按页面顺序。
 * @returns {{candidate:object, score:number, breakdown:object, matched:boolean}|null}
 */
export function selectBestAnchorCandidate(anchor, candidates, { threshold = DEFAULT_MATCH_THRESHOLD } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const savedY = asFiniteNumber(anchor && (anchor.docY ?? anchor.doc_y));
  let best = null;
  for (const candidate of candidates) {
    const scored = scoreAnchorCandidate(anchor, candidate, { threshold });
    if (!scored.matched) continue;
    const cY = asFiniteNumber(candidate && (candidate.docY ?? candidate.doc_y));
    const dist = savedY !== null && cY !== null ? Math.abs(cY - savedY) : Number.POSITIVE_INFINITY;
    const index = Number.isFinite(Number(candidate.index)) ? Number(candidate.index) : Number.MAX_SAFE_INTEGER;
    if (!best || scored.score > best.score
      || (scored.score === best.score && dist < best.distance)
      || (scored.score === best.score && dist === best.distance && index < best.index)) {
      best = { candidate, score: scored.score, breakdown: scored.breakdown, matched: true, distance: dist, index };
    }
  }
  return best ? { candidate: best.candidate, score: best.score, breakdown: best.breakdown, matched: true } : null;
}

export function isKnownJobType(value) {
  return JOB_TYPE_LIST.includes(value);
}
