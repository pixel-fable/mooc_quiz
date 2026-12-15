// @ts-nocheck — sqlite rows are dynamically shaped; runtime contracts are covered by repo tests.
/**
 * packages/like-exchange/repository.mjs — 评论互赞池、匹配记录和 Job 的 SQLite 仓储
 *
 * 事务都在 BEGIN IMMEDIATE 内；SQLite 的写锁让「读候选 → 检查硬约束 → 发租约」
 * 对多个 Worker 进程仍是串行的。所有时间戳都是毫秒整数。
 */
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_JOB_LEASE_MS,
  DEFAULT_LIKE_LEASE_MS,
  JOB_TYPES,
  LikeExchangeError,
  contentSnippet,
  normalizeAccountId,
  normalizePageUrl,
  normalizePoolStatus,
  normalizePublishArea,
  normalizeStrategy,
  validateAnchorPatch
} from './model.mjs';

function requiredString(value, code, label, max = 5000) {
  if (typeof value !== 'string' || !value.trim()) throw new LikeExchangeError(code, `${label} 必须是非空字符串`);
  const out = value.trim();
  if (out.length > max) throw new LikeExchangeError(code, `${label} 过长`);
  return out;
}

function optionalString(value, max = 500) {
  if (value == null) return null;
  if (typeof value !== 'string') return null;
  const out = value.trim();
  return out ? out.slice(0, max) : null;
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nonNegativeInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return fallback;
  return n;
}

function parseJson(text, fallback) {
  try {
    const out = JSON.parse(text);
    return out && typeof out === 'object' ? out : fallback;
  } catch (_) {
    return fallback;
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function anchorView(row) {
  if (!row) return null;
  return {
    id: row.id,
    runId: row.run_id,
    ownerAccountId: row.owner_account_id,
    moocUid: row.mooc_uid,
    moocNickname: row.mooc_nickname,
    publishArea: row.publish_area,
    pageUrl: row.page_url,
    publishTimeStr: row.publish_time_str,
    contentSnippet: row.content_snippet,
    docX: Number(row.doc_x) || 0,
    docY: Number(row.doc_y) || 0,
    likeBtnOffsetX: Number(row.like_btn_offset_x) || 0,
    likeBtnOffsetY: Number(row.like_btn_offset_y) || 0,
    targetLikes: Number(row.target_likes) || 0,
    currentLikes: Number(row.current_likes) || 0,
    initialPlatformLikes: Number(row.initial_platform_likes) || 0,
    poolStatus: row.pool_status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

function exchangeView(row) {
  if (!row) return null;
  return {
    id: row.id,
    anchorId: row.anchor_id,
    targetAccountId: row.target_account_id,
    actorAccountId: row.actor_account_id,
    jobId: row.job_id,
    matchStrategy: row.match_strategy,
    status: row.status,
    numBefore: row.num_before == null ? null : Number(row.num_before),
    numAfter: row.num_after == null ? null : Number(row.num_after),
    leaseExpiresAt: row.lease_expires_at == null ? null : Number(row.lease_expires_at),
    completedAt: row.completed_at == null ? null : Number(row.completed_at),
    createdAt: Number(row.created_at)
  };
}

function jobView(row) {
  if (!row) return null;
  const payload = parseJson(row.payload_json, {});
  return {
    id: row.id,
    runId: row.run_id,
    type: row.type,
    status: row.status,
    actorAccountId: row.actor_account_id,
    pageUrl: row.page_url,
    publishArea: row.publish_area,
    matchStrategy: row.match_strategy,
    payload,
    prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
    result: row.result_json ? parseJson(row.result_json, null) : null,
    error: row.error,
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 1,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at == null ? null : Number(row.lease_expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    completedAt: row.completed_at == null ? null : Number(row.completed_at)
  };
}

function eventView(row) {
  return {
    id: Number(row.id),
    type: row.type,
    payload: parseJson(row.payload_json, {}),
    createdAt: Number(row.created_at)
  };
}

/**
 * @param {{db: import('node:sqlite').DatabaseSync, now?:()=>number, idFactory?:()=>string,
 *          likeLeaseMs?:number, jobLeaseMs?:number}} opts
 */
export function createLikeExchangeRepository({
  db,
  now = () => Date.now(),
  idFactory = () => randomUUID(),
  likeLeaseMs = DEFAULT_LIKE_LEASE_MS,
  jobLeaseMs = DEFAULT_JOB_LEASE_MS
} = {}) {
  if (!db) throw new TypeError('createLikeExchangeRepository 需要 db');

  let txDepth = 0;
  const nowMs = () => {
    const n = Number(now());
    if (!Number.isFinite(n)) throw new TypeError('now() 必须返回有限毫秒数');
    return Math.trunc(n);
  };

  function tx(fn) {
    if (txDepth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    txDepth++;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      txDepth--;
    }
  }

  function appendEvent(type, payload, at) {
    db.prepare('INSERT INTO like_events(type, payload_json, created_at) VALUES (?, ?, ?)')
      .run(type, JSON.stringify(payload), at);
  }

  function getAnchorRow(id) {
    return db.prepare('SELECT * FROM comment_anchors WHERE id = ?').get(String(id));
  }

  function getExchangeRow(id) {
    return db.prepare('SELECT * FROM like_exchange_records WHERE id = ?').get(String(id));
  }

  function getJobRow(id) {
    return db.prepare('SELECT * FROM like_jobs WHERE id = ?').get(String(id));
  }

  /**
   * 回收过期租约。Job 的租约过期视为 FAILED（不确定是否已产生公开动作，不自动重放）；
   * 对应 LEASED 匹配记录置 EXPIRED；过期记录之后可以被新任务重新匹配，点击前还会再测已赞态。
   */
  function expireLeasesInternal(at) {
    const expiredJobs = db.prepare(`
      SELECT id, run_id FROM like_jobs
      WHERE status = 'LEASED' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
    `).all(at);
    let expiredRecords = 0;
    if (expiredJobs.length) {
      const markJob = db.prepare(`
        UPDATE like_jobs SET status = 'FAILED', error = COALESCE(error, 'lease-expired'),
          completed_at = ?, updated_at = ?, lease_expires_at = NULL
        WHERE id = ? AND status = 'LEASED'
      `);
      const markRun = db.prepare(`
        UPDATE runs SET status = 'failed', ended_at = ?, ok = 0, updated_at = ?
        WHERE run_id = ? AND engine = 'like-exchange'
      `);
      const markRecordForJob = db.prepare(`
        UPDATE like_exchange_records SET status = 'EXPIRED', lease_expires_at = NULL
        WHERE job_id = ? AND status = 'LEASED'
      `);
      for (const j of expiredJobs) {
        markJob.run(at, at, j.id);
        markRun.run(iso(at), iso(at), j.run_id);
        expiredRecords += Number(markRecordForJob.run(j.id).changes) || 0;
      }
    }
    expiredRecords += Number(db.prepare(`
      UPDATE like_exchange_records SET status = 'EXPIRED', lease_expires_at = NULL
      WHERE status = 'LEASED' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
    `).run(at).changes) || 0;
    return { expiredJobs: expiredJobs.length, expiredRecords };
  }

  function updateRunStatus(runId, jobStatus, at) {
    let status = 'queued';
    let endedAt = null;
    let ok = null;
    if (jobStatus === 'LEASED') {
      status = 'running';
    } else if (jobStatus === 'SUCCEEDED') {
      status = 'done'; endedAt = iso(at); ok = 1;
    } else if (jobStatus === 'FAILED' || jobStatus === 'CANCELLED') {
      status = 'failed'; endedAt = iso(at); ok = 0;
    }
    db.prepare(`
      UPDATE runs SET status = ?, ended_at = ?, ok = ?, updated_at = ?,
        started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END
      WHERE run_id = ? AND engine = 'like-exchange'
    `).run(status, endedAt, ok, iso(at), status, iso(at), runId);
  }

  function createAnchor(input = {}) {
    const at = nowMs();
    const id = input.id ? requiredString(input.id, 'invalid-anchor-id', 'id', 160) : idFactory();
    const runId = requiredString(input.runId, 'invalid-run-id', 'runId', 160);
    const owner = normalizeAccountId(input.ownerAccountId, 'ownerAccountId');
    const nickname = requiredString(input.moocNickname, 'invalid-mooc-nickname', 'moocNickname', 200);
    const area = normalizePublishArea(input.publishArea);
    const pageUrl = normalizePageUrl(input.pageUrl);
    const snippet = typeof input.contentSnippet === 'string' && input.contentSnippet.trim()
      ? contentSnippet(input.contentSnippet, 50)
      : contentSnippet(requiredString(input.content, 'invalid-content-snippet', 'content'), 50);
    if (!snippet) throw new LikeExchangeError('invalid-content-snippet', 'contentSnippet 不能为空');
    const targetLikes = input.targetLikes == null ? 1 : Number(input.targetLikes);
    if (!Number.isInteger(targetLikes) || targetLikes < 1 || targetLikes > 1000) {
      throw new LikeExchangeError('invalid-target-likes', 'targetLikes 必须是 1..1000 的整数');
    }
    const poolStatus = input.poolStatus == null ? 'OPEN' : normalizePoolStatus(input.poolStatus);
    const initial = nonNegativeInt(input.initialPlatformLikes, 0);
    const insert = db.prepare(`
      INSERT INTO comment_anchors(
        id, run_id, owner_account_id, mooc_uid, mooc_nickname, publish_area, page_url,
        publish_time_str, content_snippet, doc_x, doc_y, like_btn_offset_x, like_btn_offset_y,
        target_likes, current_likes, initial_platform_likes, pool_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    `);
    tx(() => {
      insert.run(
        id, runId, owner, optionalString(input.moocUid, 160), nickname, area, pageUrl,
        optionalString(input.publishTimeStr, 200), snippet,
        finiteNumber(input.docX, 0), finiteNumber(input.docY, 0),
        finiteNumber(input.likeBtnOffsetX, 0), finiteNumber(input.likeBtnOffsetY, 0),
        targetLikes, initial, poolStatus, at, at
      );
      appendEvent('anchor.created', {
        anchorId: id,
        ownerAccount: owner,
        publishArea: area,
        snippet,
        targetLikes,
        runId
      }, at);
    });
    return anchorView(getAnchorRow(id));
  }

  function getAnchor(id) {
    return anchorView(getAnchorRow(id));
  }

  function listAnchors({ publishArea = null, poolStatus = null, limit = 100 } = {}) {
    const lim = Math.min(1000, Math.max(1, nonNegativeInt(limit, 100)));
    const where = [];
    const params = [];
    if (publishArea) { where.push('publish_area = ?'); params.push(normalizePublishArea(publishArea)); }
    if (poolStatus) { where.push('pool_status = ?'); params.push(normalizePoolStatus(poolStatus)); }
    const rows = db.prepare(`
      SELECT * FROM comment_anchors ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...params, lim);
    return rows.map(anchorView);
  }

  function patchAnchor(id, patchBody) {
    const cleanId = requiredString(id, 'invalid-anchor-id', 'anchorId', 160);
    const patch = validateAnchorPatch(patchBody);
    const at = nowMs();
    return tx(() => {
      const row = getAnchorRow(cleanId);
      if (!row) throw new LikeExchangeError('anchor-not-found', '锚点不存在', 404);
      const current = anchorView(row);
      const targetLikes = patch.targetLikes === undefined ? current.targetLikes : patch.targetLikes;
      let poolStatus = patch.poolStatus === undefined ? current.poolStatus : patch.poolStatus;
      // 只改配额时自动处理满额边界；显式给 poolStatus 时以人工指令为准。
      if (patch.poolStatus === undefined) {
        if (poolStatus === 'FULFILLED' && current.currentLikes < targetLikes) poolStatus = 'OPEN';
        else if (poolStatus === 'OPEN' && current.currentLikes >= targetLikes) poolStatus = 'FULFILLED';
      }
      db.prepare(`
        UPDATE comment_anchors SET target_likes = ?, pool_status = ?, updated_at = ? WHERE id = ?
      `).run(targetLikes, poolStatus, at, cleanId);
      return anchorView(getAnchorRow(cleanId));
    });
  }

  function enqueueJob(input = {}) {
    const type = String(input.type || '').trim().toUpperCase();
    if (!Object.values(JOB_TYPES).includes(type)) {
      throw new LikeExchangeError('invalid-job-type', '未知的互赞 Job 类型');
    }
    const actor = normalizeAccountId(input.actorAccountId);
    const area = normalizePublishArea(input.publishArea);
    const pageUrl = input.pageUrl == null ? null : normalizePageUrl(input.pageUrl);
    const strategy = normalizeStrategy(input.matchStrategy);
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const payload = { ...(input.payload && typeof input.payload === 'object' ? input.payload : {}) };
    if (prompt) payload.prompt = prompt;
    if (input.anchorId) payload.anchorId = String(input.anchorId);
    if (input.targetLikes !== undefined) {
      const n = Number(input.targetLikes);
      if (!Number.isInteger(n) || n < 1 || n > 1000) {
        throw new LikeExchangeError('invalid-target-likes', 'targetLikes 必须是 1..1000 的整数');
      }
      payload.targetLikes = n;
    }
    const maxAttempts = input.maxAttempts == null ? 1 : Number(input.maxAttempts);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
      throw new LikeExchangeError('invalid-max-attempts', 'maxAttempts 必须是 1..10 的整数');
    }
    const at = nowMs();
    const id = idFactory();
    const runId = `relay-${at}-${id.slice(0, 8)}`;
    const summary = JSON.stringify({
      engine: 'like-exchange',
      jobId: id,
      jobType: type,
      mode: type,
      accountId: actor,
      publishArea: area,
      promptChars: Array.from(prompt).length
    });
    tx(() => {
      db.prepare(`
        INSERT INTO runs(run_id, status, started_at, ended_at, ok, engine, task, summary_json, imported_at, updated_at)
        VALUES (?, 'queued', ?, NULL, NULL, 'like-exchange', ?, ?, ?, ?)
      `).run(runId, iso(at), type, summary, iso(at), iso(at));
      db.prepare(`
        INSERT INTO like_jobs(
          id, run_id, type, status, actor_account_id, page_url, publish_area, match_strategy,
          payload_json, result_json, error, attempts, max_attempts, lease_owner, lease_expires_at,
          created_at, updated_at, started_at, completed_at
        ) VALUES (?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, NULL, NULL, 0, ?, NULL, NULL, ?, ?, NULL, NULL)
      `).run(id, runId, type, actor, pageUrl, area, strategy, JSON.stringify(payload), maxAttempts, at, at);
    });
    return jobView(getJobRow(id));
  }

  function getJob(id) {
    const row = tx(() => {
      expireLeasesInternal(nowMs());
      return getJobRow(id);
    });
    return jobView(row);
  }

  function listJobs({ status = null, actorAccountId = null, limit = 100 } = {}) {
    const lim = Math.min(1000, Math.max(1, nonNegativeInt(limit, 100)));
    const where = [];
    const params = [];
    if (status) { where.push('status = ?'); params.push(String(status).toUpperCase()); }
    if (actorAccountId) { where.push('actor_account_id = ?'); params.push(String(actorAccountId)); }
    const rows = db.prepare(`
      SELECT * FROM like_jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at ASC, id ASC LIMIT ?
    `).all(...params, lim);
    return rows.map(jobView);
  }

  function claimNextJob({ workerId, actorAccountId = null, leaseMs = jobLeaseMs } = {}) {
    const owner = requiredString(workerId, 'invalid-worker-id', 'workerId', 160);
    const actor = actorAccountId == null ? null : normalizeAccountId(actorAccountId);
    const ttl = Number(leaseMs);
    if (!Number.isFinite(ttl) || ttl <= 0) throw new LikeExchangeError('invalid-lease-ms', 'leaseMs 必须为正数');
    const at = nowMs();
    return tx(() => {
      expireLeasesInternal(at);
      const row = db.prepare(`
        SELECT * FROM like_jobs
        WHERE status = 'QUEUED' AND (? IS NULL OR actor_account_id = ?)
        ORDER BY created_at ASC, id ASC LIMIT 1
      `).get(actor, actor);
      if (!row) return null;
      const expires = at + Math.trunc(ttl);
      db.prepare(`
        UPDATE like_jobs SET status = 'LEASED', lease_owner = ?, lease_expires_at = ?,
          attempts = attempts + 1, started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE id = ? AND status = 'QUEUED'
      `).run(owner, expires, at, at, row.id);
      updateRunStatus(row.run_id, 'LEASED', at);
      return jobView(getJobRow(row.id));
    });
  }

  function heartbeatJob({ jobId, workerId, leaseMs = jobLeaseMs } = {}) {
    const ttl = Number(leaseMs);
    if (!Number.isFinite(ttl) || ttl <= 0) throw new LikeExchangeError('invalid-lease-ms', 'leaseMs 必须为正数');
    const at = nowMs();
    return tx(() => {
      expireLeasesInternal(at);
      const row = getJobRow(jobId);
      if (!row) throw new LikeExchangeError('job-not-found', 'Job 不存在', 404);
      if (row.status !== 'LEASED' || row.lease_owner !== workerId) {
        throw new LikeExchangeError('job-lease-lost', 'Job 租约不在该 Worker 手里', 409);
      }
      db.prepare('UPDATE like_jobs SET lease_expires_at = ?, updated_at = ? WHERE id = ?')
        .run(at + Math.trunc(ttl), at, jobId);
      return jobView(getJobRow(jobId));
    });
  }

  function activeLeasesForAnchor(anchorId) {
    return Number(db.prepare(`
      SELECT COUNT(*) AS n FROM like_exchange_records WHERE anchor_id = ? AND status = 'LEASED'
    `).get(anchorId).n) || 0;
  }

  function eligibleForActor(anchor, actorAccountId) {
    if (!anchor) return { ok: false, reason: 'anchor-not-found' };
    if (anchor.pool_status !== 'OPEN') return { ok: false, reason: 'anchor-not-open' };
    if (Number(anchor.current_likes) >= Number(anchor.target_likes)) return { ok: false, reason: 'quota-full' };
    if (Number(anchor.current_likes) + activeLeasesForAnchor(anchor.id) >= Number(anchor.target_likes)) {
      return { ok: false, reason: 'quota-leased' };
    }
    const existing = db.prepare(`
      SELECT * FROM like_exchange_records WHERE anchor_id = ? AND actor_account_id = ?
    `).get(anchor.id, actorAccountId);
    if (existing && (existing.status === 'LEASED' || existing.status === 'SUCCEEDED')) {
      return { ok: false, reason: existing.status === 'SUCCEEDED' ? 'already-liked' : 'already-leased' };
    }
    return { ok: true, existing: existing || null };
  }

  /**
   * 带租约领取下一条可赞匹配。领取时就把 LEASED 记录算进名额，避免 target_likes=1
   * 时两个 Worker 同时领到同一条评论造成过量点赞。
   * @returns {{exchange:object, anchor:object}|null}
   */
  function claimNextLikeMatch({
    jobId = null,
    workerId = null,
    actorAccountId,
    publishArea,
    strategy = 'RELAY_NEXT',
    anchorId = null,
    leaseMs = likeLeaseMs
  } = {}) {
    const actor = normalizeAccountId(actorAccountId);
    const area = normalizePublishArea(publishArea);
    const strat = normalizeStrategy(strategy);
    const ttl = Number(leaseMs);
    if (!Number.isFinite(ttl) || ttl <= 0) throw new LikeExchangeError('invalid-lease-ms', 'leaseMs 必须为正数');
    if (strat === 'MANUAL' && !anchorId) {
      throw new LikeExchangeError('manual-anchor-required', 'MANUAL 策略必须提供 anchorId');
    }
    if (strat === 'SELF' && !anchorId) {
      throw new LikeExchangeError('self-anchor-required', 'SELF 策略必须提供 anchorId');
    }
    const at = nowMs();
    return tx(() => {
      expireLeasesInternal(at);
      if (jobId) {
        const jobRow = getJobRow(jobId);
        if (!jobRow) throw new LikeExchangeError('job-not-found', 'Job 不存在', 404);
        if (jobRow.status !== 'LEASED') throw new LikeExchangeError('job-not-leased', 'Job 不在 LEASED 状态', 409);
        if (jobRow.actor_account_id !== actor) throw new LikeExchangeError('job-actor-mismatch', 'Job 不属于该执行账号', 409);
        if (workerId && jobRow.lease_owner !== workerId) throw new LikeExchangeError('job-lease-lost', 'Job 租约不在该 Worker 手里', 409);
      }

      let chosen = null;
      let existing = null;
      if (strat === 'MANUAL' || strat === 'SELF') {
        const row = getAnchorRow(anchorId);
        if (!row) throw new LikeExchangeError('anchor-not-found', '锚点不存在', 404);
        if (row.publish_area !== area) throw new LikeExchangeError('anchor-area-mismatch', '锚点不属于当前讨论区', 409);
        if (strat === 'SELF' && row.owner_account_id !== actor) {
          throw new LikeExchangeError('anchor-not-self', 'SELF 策略只能领取自己的评论锚点', 409);
        }
        const e = eligibleForActor(row, actor);
        if (!e.ok) throw new LikeExchangeError('anchor-not-eligible', '该锚点当前不可赞（' + e.reason + '）', 409);
        chosen = row;
        existing = e.existing;
      } else {
        let rows = db.prepare(`
          SELECT * FROM comment_anchors
          WHERE publish_area = ? AND pool_status = 'OPEN' AND current_likes < target_likes
          ORDER BY created_at DESC, id DESC LIMIT 1000
        `).all(area);
        if (strat === 'RECIPROCAL') {
          const likedB = db.prepare(`
            SELECT 1 AS yes FROM like_exchange_records
            WHERE actor_account_id = ? AND target_account_id = ? AND status = 'SUCCEEDED' LIMIT 1
          `);
          const decorated = rows.map((row, order) => ({
            row,
            order,
            // 自己的锚点始终可选，但不因自己曾给自己点过赞而获得“互惠优先”加成。
            reciprocal: row.owner_account_id !== actor && !!likedB.get(row.owner_account_id, actor)
          }));
          decorated.sort((a, b) => {
            if (a.reciprocal !== b.reciprocal) return a.reciprocal ? -1 : 1;
            return a.order - b.order; // 已按 created_at DESC；同时间按 id DESC
          });
          rows = decorated.map(x => x.row);
        }
        let firstEligible = null;
        for (const row of rows) {
          const e = eligibleForActor(row, actor);
          if (e.ok) { firstEligible = { row, e }; break; }
        }
        if (!firstEligible) return null;
        chosen = firstEligible.row;
        existing = firstEligible.e.existing;
      }

      const leaseExpiresAt = at + Math.trunc(ttl);
      let recordId;
      if (existing) {
        recordId = existing.id;
        db.prepare(`
          UPDATE like_exchange_records SET target_account_id = ?, job_id = ?, match_strategy = ?,
            status = 'LEASED', num_before = NULL, num_after = NULL, lease_expires_at = ?,
            completed_at = NULL
          WHERE id = ?
        `).run(chosen.owner_account_id, jobId || null, strat, leaseExpiresAt, recordId);
      } else {
        recordId = idFactory();
        db.prepare(`
          INSERT INTO like_exchange_records(
            id, anchor_id, target_account_id, actor_account_id, job_id, match_strategy,
            status, num_before, num_after, lease_expires_at, completed_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'LEASED', NULL, NULL, ?, NULL, ?)
        `).run(recordId, chosen.id, chosen.owner_account_id, actor, jobId || null, strat, leaseExpiresAt, at);
      }
      return { exchange: exchangeView(getExchangeRow(recordId)), anchor: anchorView(chosen) };
    });
  }

  function getExchange(id) {
    const row = tx(() => {
      expireLeasesInternal(nowMs());
      return getExchangeRow(id);
    });
    return exchangeView(row);
  }

  function listExchanges({ anchorId = null, actorAccountId = null, status = null, limit = 100 } = {}) {
    const lim = Math.min(1000, Math.max(1, nonNegativeInt(limit, 100)));
    const where = [];
    const params = [];
    if (anchorId) { where.push('anchor_id = ?'); params.push(String(anchorId)); }
    if (actorAccountId) { where.push('actor_account_id = ?'); params.push(String(actorAccountId)); }
    if (status) { where.push('status = ?'); params.push(String(status).toUpperCase()); }
    const rows = db.prepare(`
      SELECT * FROM like_exchange_records ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...params, lim);
    return rows.map(exchangeView);
  }

  function requireNonNegativeNumberOrNull(value, field) {
    if (value == null) return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) throw new LikeExchangeError('invalid-' + field, `${field} 必须是非负整数`);
    return n;
  }

  function completeLikeMatch({
    exchangeId,
    workerId = null,
    jobId = null,
    numBefore,
    numAfter,
    alreadyLiked = false
  } = {}) {
    const id = requiredString(exchangeId, 'invalid-exchange-id', 'exchangeId', 160);
    const before = requireNonNegativeNumberOrNull(numBefore, 'num-before');
    const after = requireNonNegativeNumberOrNull(numAfter, 'num-after');
    if (alreadyLiked) {
      // 页面已是已赞态时禁止再点；计数读不到也仍按规范直接回写 SUCCEEDED，数值保持 null。
      if (before != null && after != null && after < before) {
        throw new LikeExchangeError('like-count-decreased', '已赞态回读的 numAfter 不能小于 numBefore');
      }
    } else {
      if (before == null || after == null) {
        throw new LikeExchangeError('missing-like-counts', '真实点击成功必须带 numBefore / numAfter');
      }
      if (after <= before) {
        throw new LikeExchangeError('like-count-not-increased', '真实点击后 numAfter 必须大于 numBefore');
      }
    }
    const at = nowMs();
    return tx(() => {
      expireLeasesInternal(at);
      let rec = getExchangeRow(id);
      if (!rec) throw new LikeExchangeError('exchange-not-found', '匹配记录不存在', 404);
      if (jobId && rec.job_id && rec.job_id !== jobId) {
        throw new LikeExchangeError('exchange-job-mismatch', '匹配记录不属于该 Job', 409);
      }
      if (rec.status === 'SUCCEEDED') {
        const anchor = getAnchorRow(rec.anchor_id);
        return {
          idempotent: true,
          exchange: exchangeView(rec),
          anchor: anchorView(anchor),
          currentSystemLikes: Number(anchor.current_likes) || 0,
          alreadyLiked: !!alreadyLiked
        };
      }
      if (rec.status !== 'LEASED') {
        throw new LikeExchangeError('exchange-not-leased', '匹配记录已不在 LEASED 状态', 409);
      }
      if (workerId && rec.job_id) {
        const j = getJobRow(rec.job_id);
        if (!j || j.status !== 'LEASED' || j.lease_owner !== workerId) {
          throw new LikeExchangeError('job-lease-lost', 'Job 租约不在该 Worker 手里', 409);
        }
      }
      db.prepare(`
        UPDATE like_exchange_records SET status = 'SUCCEEDED', num_before = ?, num_after = ?,
          lease_expires_at = NULL, completed_at = ? WHERE id = ?
      `).run(before, after, at, id);
      const anchorRow = getAnchorRow(rec.anchor_id);
      if (!anchorRow) throw new LikeExchangeError('anchor-not-found', '锚点不存在', 404);
      const count = Number(db.prepare(`
        SELECT COUNT(*) AS n FROM like_exchange_records WHERE anchor_id = ? AND status = 'SUCCEEDED'
      `).get(rec.anchor_id).n) || 0;
      let poolStatus = anchorRow.pool_status;
      if (poolStatus === 'OPEN' && count >= Number(anchorRow.target_likes)) poolStatus = 'FULFILLED';
      db.prepare(`
        UPDATE comment_anchors SET current_likes = ?, pool_status = ?, updated_at = ? WHERE id = ?
      `).run(count, poolStatus, at, rec.anchor_id);
      rec = getExchangeRow(id);
      const anchor = getAnchorRow(rec.anchor_id);
      appendEvent('like.succeeded', {
        exchangeId: rec.id,
        anchorId: rec.anchor_id,
        actorAccount: rec.actor_account_id,
        targetAccount: rec.target_account_id,
        matchStrategy: rec.match_strategy,
        numBefore: rec.num_before == null ? null : Number(rec.num_before),
        numAfter: rec.num_after == null ? null : Number(rec.num_after),
        currentSystemLikes: count,
        alreadyLiked: !!alreadyLiked,
        selfLike: rec.actor_account_id === rec.target_account_id,
        jobId: rec.job_id
      }, at);
      return {
        idempotent: false,
        exchange: exchangeView(rec),
        anchor: anchorView(anchor),
        currentSystemLikes: count,
        alreadyLiked: !!alreadyLiked,
        selfLike: rec.actor_account_id === rec.target_account_id
      };
    });
  }

  function failLikeMatch({ exchangeId, reason = 'like-failed', missing = false } = {}) {
    const id = requiredString(exchangeId, 'invalid-exchange-id', 'exchangeId', 160);
    const why = optionalString(String(reason == null ? '' : reason), 500) || 'like-failed';
    const at = nowMs();
    return tx(() => {
      expireLeasesInternal(at);
      const rec = getExchangeRow(id);
      if (!rec) throw new LikeExchangeError('exchange-not-found', '匹配记录不存在', 404);
      if (rec.status !== 'LEASED') {
        return { idempotent: true, exchange: exchangeView(rec), anchor: anchorView(getAnchorRow(rec.anchor_id)) };
      }
      db.prepare(`
        UPDATE like_exchange_records SET status = 'FAILED', completed_at = ?, lease_expires_at = NULL WHERE id = ?
      `).run(at, id);
      let anchor = getAnchorRow(rec.anchor_id);
      if (missing && anchor) {
        db.prepare("UPDATE comment_anchors SET pool_status = 'MISSING', updated_at = ? WHERE id = ?")
          .run(at, rec.anchor_id);
        anchor = getAnchorRow(rec.anchor_id);
        appendEvent('like.missing', {
          exchangeId: rec.id,
          anchorId: rec.anchor_id,
          actorAccount: rec.actor_account_id,
          targetAccount: rec.target_account_id,
          matchStrategy: rec.match_strategy,
          reason: why,
          jobId: rec.job_id
        }, at);
      }
      return { idempotent: false, exchange: exchangeView(getExchangeRow(id)), anchor: anchorView(anchor) };
    });
  }

  function completeJob({ jobId, workerId, status = 'SUCCEEDED', result = null, error = null } = {}) {
    const finalStatus = String(status || '').toUpperCase();
    if (finalStatus !== 'SUCCEEDED' && finalStatus !== 'FAILED' && finalStatus !== 'CANCELLED') {
      throw new LikeExchangeError('invalid-job-final-status', 'Job 终态只能是 SUCCEEDED / FAILED / CANCELLED');
    }
    const owner = requiredString(workerId, 'invalid-worker-id', 'workerId', 160);
    const at = nowMs();
    return tx(() => {
      expireLeasesInternal(at);
      let row = getJobRow(jobId);
      if (!row) throw new LikeExchangeError('job-not-found', 'Job 不存在', 404);
      if (row.status === finalStatus && ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(row.status)) {
        return jobView(row);
      }
      if (row.status !== 'LEASED' || row.lease_owner !== owner) {
        throw new LikeExchangeError('job-lease-lost', 'Job 租约不在该 Worker 手里', 409);
      }
      const err = error == null ? null : optionalString(String(error), 1000);
      db.prepare(`
        UPDATE like_jobs SET status = ?, result_json = ?, error = ?, completed_at = ?,
          updated_at = ?, lease_expires_at = NULL WHERE id = ?
      `).run(finalStatus, result == null ? null : JSON.stringify(result), err, at, at, jobId);
      // 终态 Job 不能留下仍占名额的互赞租约。
      db.prepare(`
        UPDATE like_exchange_records SET status = 'EXPIRED', lease_expires_at = NULL
        WHERE job_id = ? AND status = 'LEASED'
      `).run(jobId);
      updateRunStatus(row.run_id, finalStatus, at);
      row = getJobRow(jobId);
      return jobView(row);
    });
  }

  function expireLeases() {
    const at = nowMs();
    return tx(() => expireLeasesInternal(at));
  }

  function getLedger() {
    const at = nowMs();
    return tx(() => {
      expireLeasesInternal(at);
      const ids = db.prepare(`
        SELECT DISTINCT account_id FROM (
          SELECT owner_account_id AS account_id FROM comment_anchors
          UNION SELECT actor_account_id AS account_id FROM like_exchange_records
          UNION SELECT target_account_id AS account_id FROM like_exchange_records
          UNION SELECT actor_account_id AS account_id FROM like_jobs
        ) ORDER BY account_id ASC
      `).all().map(r => r.account_id);
      const sentMap = new Map(db.prepare(`
        SELECT actor_account_id AS id, COUNT(*) AS n FROM like_exchange_records
        WHERE status = 'SUCCEEDED' GROUP BY actor_account_id
      `).all().map(r => [r.id, Number(r.n)]));
      const receivedMap = new Map(db.prepare(`
        SELECT target_account_id AS id, COUNT(*) AS n FROM like_exchange_records
        WHERE status = 'SUCCEEDED' GROUP BY target_account_id
      `).all().map(r => [r.id, Number(r.n)]));
      const accounts = ids.map(accountId => {
        const sentLikes = sentMap.get(accountId) || 0;
        const receivedLikes = receivedMap.get(accountId) || 0;
        return { accountId, sentLikes, receivedLikes, net: sentLikes - receivedLikes };
      });
      const pendingAnchors = Number(db.prepare(`
        SELECT COUNT(*) AS n FROM comment_anchors
        WHERE pool_status = 'OPEN' AND current_likes < target_likes
      `).get().n) || 0;
      const pendingLikes = Number(db.prepare(`
        SELECT COALESCE(SUM(target_likes - current_likes), 0) AS n FROM comment_anchors
        WHERE pool_status = 'OPEN' AND current_likes < target_likes
      `).get().n) || 0;
      const inFlightLikes = Number(db.prepare(`
        SELECT COUNT(*) AS n FROM like_exchange_records WHERE status = 'LEASED'
      `).get().n) || 0;
      return {
        accounts,
        totals: {
          accounts: accounts.length,
          sentLikes: accounts.reduce((n, a) => n + a.sentLikes, 0),
          receivedLikes: accounts.reduce((n, a) => n + a.receivedLikes, 0)
        },
        pool: {
          pendingAnchors,
          pendingLikes,
          inFlightLikes,
          availableLikes: Math.max(0, pendingLikes - inFlightLikes)
        },
        generatedAt: at
      };
    });
  }

  function latestEventId() {
    return Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM like_events').get().n) || 0;
  }

  function listEventsAfter(afterId = 0, { limit = 200 } = {}) {
    const last = Math.max(0, Math.trunc(Number(afterId) || 0));
    const lim = Math.min(1000, Math.max(1, nonNegativeInt(limit, 200)));
    const rows = db.prepare(`
      SELECT * FROM like_events WHERE id > ? ORDER BY id ASC LIMIT ?
    `).all(last, lim);
    return rows.map(eventView);
  }

  return {
    db,
    now: nowMs,
    createAnchor,
    getAnchor,
    listAnchors,
    patchAnchor,
    enqueueJob,
    getJob,
    listJobs,
    claimNextJob,
    heartbeatJob,
    claimNextLikeMatch,
    getExchange,
    listExchanges,
    completeLikeMatch,
    failLikeMatch,
    completeJob,
    expireLeases,
    getLedger,
    latestEventId,
    listEventsAfter
  };
}
