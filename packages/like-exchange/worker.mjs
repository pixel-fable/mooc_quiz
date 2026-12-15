/**
 * packages/like-exchange/worker.mjs — 互赞 Job 的 Worker 编排
 *
 * 依赖注入：
 *   repo        — createLikeExchangeRepository(...) / store.likeExchange
 *   adapter     — legacy-spoc 的 likeMatch / publishAndAnchor（或测试用假的）
 *   generateComment — ({prompt, accountId, job}) → string
 *
 * 安全边界：租约、防重复赞、配额都交给 repo；这里不绕过任何过滤。
 * 按用户后续要求已允许自赞：POST_AND_SELF_LIKE 发评后立即对刚入池的锚点执行一次 SELF 点赞。
 */
import { directCommentGenerator } from './comment-generator.mjs';
import { JOB_TYPES, LikeExchangeError } from './model.mjs';

function errorText(error) {
  if (!error) return 'worker-error';
  const code = error.code ? String(error.code) : '';
  const msg = String(error.message || error);
  return (code && !msg.includes(code) ? code + ': ' : '') + msg;
}

function normalizeOutcome(outcome, fallbackReason) {
  if (!outcome || typeof outcome !== 'object') return { status: 'failed', reason: fallbackReason };
  if (!['succeeded', 'failed', 'missing'].includes(outcome.status)) {
    return { status: 'failed', reason: fallbackReason };
  }
  return outcome;
}

/**
 * @param {{repo:object, workerId:string, accountId:string, adapter:{likeMatch:Function,publishAndAnchor:Function},
 *          generateComment?:Function, random?:()=>number, sleep?:(ms:number)=>Promise<void>, now?:()=>number,
 *          log?:Function, jobLeaseMs?:number, matchLeaseMs?:number, delayMinMs?:number, delayMaxMs?:number}} opts
 */
export function createLikeRelayWorker({
  repo,
  workerId,
  accountId,
  adapter,
  generateComment = directCommentGenerator,
  random = Math.random,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
  log = () => {},
  jobLeaseMs = 300_000,
  matchLeaseMs = 120_000,
  delayMinMs = 1500,
  delayMaxMs = 3500
} = {}) {
  if (!repo || typeof repo.claimNextJob !== 'function' || typeof repo.claimNextLikeMatch !== 'function') {
    throw new TypeError('createLikeRelayWorker 需要 repo');
  }
  if (!workerId) throw new TypeError('createLikeRelayWorker 需要 workerId');
  if (!accountId) throw new TypeError('createLikeRelayWorker 需要 accountId');
  if (!adapter || typeof adapter.likeMatch !== 'function' || typeof adapter.publishAndAnchor !== 'function') {
    throw new TypeError('createLikeRelayWorker 需要 adapter.likeMatch / adapter.publishAndAnchor');
  }
  if (typeof generateComment !== 'function') throw new TypeError('generateComment 必须是函数');
  const low = Math.max(0, Number(delayMinMs) || 0);
  const high = Math.max(low, Number(delayMaxMs) || 0);

  function randomDelayMs() {
    const r = Math.min(0.999999999, Math.max(0, Number(random()) || 0));
    return Math.floor(low + r * (high - low + 1));
  }

  async function likeStep(job, override = {}) {
    let claim = null;
    try {
      claim = repo.claimNextLikeMatch({
        jobId: job.id,
        workerId,
        actorAccountId: accountId,
        publishArea: job.publishArea,
        strategy: override.strategy || job.matchStrategy,
        anchorId: override.anchorId !== undefined
          ? override.anchorId
          : (job.payload && job.payload.anchorId ? job.payload.anchorId : null),
        leaseMs: matchLeaseMs
      });
    } catch (e) {
      return { status: 'failed', matched: false, reason: e && e.code ? e.code : errorText(e) };
    }
    if (!claim) return { status: 'no_match', matched: false };

    let outcome;
    try {
      outcome = normalizeOutcome(await adapter.likeMatch({
        anchor: claim.anchor,
        exchange: claim.exchange,
        job
      }), 'like-failed');
    } catch (e) {
      outcome = { status: 'failed', matched: true, reason: errorText(e) };
    }

    if (outcome.status === 'succeeded') {
      try {
        const done = repo.completeLikeMatch({
          exchangeId: claim.exchange.id,
          workerId,
          jobId: job.id,
          numBefore: outcome.numBefore == null ? null : outcome.numBefore,
          numAfter: outcome.numAfter == null ? null : outcome.numAfter,
          alreadyLiked: outcome.alreadyLiked === true
        });
        return {
          status: 'succeeded',
          matched: true,
          exchangeId: claim.exchange.id,
          anchorId: claim.anchor.id,
          targetAccountId: claim.anchor.ownerAccountId,
          numBefore: done.exchange.numBefore,
          numAfter: done.exchange.numAfter,
          alreadyLiked: outcome.alreadyLiked === true,
          selfLike: claim.anchor.ownerAccountId === accountId,
          currentSystemLikes: done.currentSystemLikes
        };
      } catch (e) {
        try { repo.failLikeMatch({ exchangeId: claim.exchange.id, reason: errorText(e), missing: false }); } catch (_) {}
        return { status: 'failed', matched: true, exchangeId: claim.exchange.id, anchorId: claim.anchor.id, reason: errorText(e) };
      }
    }

    const missing = outcome.status === 'missing';
    const reason = String(outcome.reason || (missing ? 'target-missing' : 'like-failed'));
    try {
      repo.failLikeMatch({ exchangeId: claim.exchange.id, reason, missing });
    } catch (e) {
      log(`  回写点赞失败状态时出错：${errorText(e)}`);
    }
    return {
      status: missing ? 'missing' : 'failed',
      matched: true,
      exchangeId: claim.exchange.id,
      anchorId: claim.anchor.id,
      reason
    };
  }

  async function postStep(job) {
    let generated;
    try {
      generated = await generateComment({
        prompt: job.prompt || (job.payload && job.payload.prompt) || '',
        accountId,
        job,
        now: now()
      });
    } catch (e) {
      return { status: 'failed', reason: 'comment-generation-failed: ' + errorText(e) };
    }
    let text = generated;
    if (text && typeof text === 'object' && typeof text.text === 'string') text = text.text;
    text = String(text == null ? '' : text).trim();
    if (!text) return { status: 'failed', reason: 'comment-generation-empty' };

    let outcome;
    try {
      outcome = normalizeOutcome(await adapter.publishAndAnchor({ job, text }), 'publish-failed');
    } catch (e) {
      return { status: 'failed', reason: 'publish-error: ' + errorText(e) };
    }
    if (outcome.status !== 'succeeded' || !outcome.candidate) {
      return { status: 'failed', reason: outcome.reason || 'publish-failed' };
    }
    const c = outcome.candidate;
    try {
      const anchor = repo.createAnchor({
        runId: job.runId,
        ownerAccountId: accountId,
        moocUid: c.moocUid,
        moocNickname: c.moocNickname,
        publishArea: job.publishArea,
        pageUrl: job.pageUrl || (outcome.snapshot && outcome.snapshot.url) || null,
        publishTimeStr: c.publishTimeStr,
        contentSnippet: c.contentSnippet || outcome.text,
        docX: c.docX,
        docY: c.docY,
        likeBtnOffsetX: c.likeBtnOffsetX,
        likeBtnOffsetY: c.likeBtnOffsetY,
        initialPlatformLikes: c.initialPlatformLikes,
        targetLikes: job.payload && job.payload.targetLikes ? job.payload.targetLikes : 1
      });
      return { status: 'succeeded', anchorId: anchor.id };
    } catch (e) {
      return { status: 'failed', reason: 'anchor-save-failed: ' + errorText(e) };
    }
  }

  async function dispatch(job) {
    if (job.type === JOB_TYPES.EXECUTE_LIKE_MATCH) {
      const like = await likeStep(job);
      if (like.status === 'succeeded' || like.status === 'no_match') {
        return repo.completeJob({ jobId: job.id, workerId, status: 'SUCCEEDED', result: { like } });
      }
      return repo.completeJob({
        jobId: job.id, workerId, status: 'FAILED', result: { like }, error: like.reason || 'like-failed'
      });
    }

    if (job.type === JOB_TYPES.POST_AND_ANCHOR) {
      const post = await postStep(job);
      if (post.status === 'succeeded') {
        return repo.completeJob({ jobId: job.id, workerId, status: 'SUCCEEDED', result: { post } });
      }
      return repo.completeJob({
        jobId: job.id, workerId, status: 'FAILED', result: { post }, error: post.reason || 'publish-failed'
      });
    }

    if (job.type === JOB_TYPES.POST_AND_SELF_LIKE) {
      const post = await postStep(job);
      if (post.status !== 'succeeded') {
        return repo.completeJob({
          jobId: job.id, workerId, status: 'FAILED', result: { post }, error: post.reason || 'publish-failed'
        });
      }
      let like;
      try {
        // 刚发布的评论已入池；立即用 SELF 策略领取这条锚点并给同一个账号点赞。
        like = await likeStep(job, { strategy: 'SELF', anchorId: post.anchorId });
      } catch (e) {
        like = { status: 'failed', matched: false, reason: errorText(e) };
      }
      if (like.status === 'succeeded') {
        return repo.completeJob({
          jobId: job.id, workerId, status: 'SUCCEEDED', result: { post, like }
        });
      }
      return repo.completeJob({
        jobId: job.id,
        workerId,
        status: 'FAILED',
        result: { post, like },
        error: 'self-like-' + (like.status || 'failed') + (like.reason ? ': ' + like.reason : '')
      });
    }

    if (job.type === JOB_TYPES.COMMENT_AND_RELAY_LIKE) {
      let like;
      try {
        like = await likeStep(job);
      } catch (e) {
        like = { status: 'failed', matched: false, reason: errorText(e) };
      }
      const wait = randomDelayMs();
      log(`  Job ${job.id}：先赞结果=${like.status}，等待 ${wait}ms 后发评`);
      if (wait > 0) await sleep(wait);
      let post;
      try {
        post = await postStep(job);
      } catch (e) {
        post = { status: 'failed', reason: errorText(e) };
      }
      // 规范：前置点赞缺失/失败不阻断发评；Job 成败只看发评是否成功。
      if (post.status === 'succeeded') {
        return repo.completeJob({
          jobId: job.id, workerId, status: 'SUCCEEDED', result: { like, post }
        });
      }
      return repo.completeJob({
        jobId: job.id,
        workerId,
        status: 'FAILED',
        result: { like, post },
        error: post.reason || 'publish-failed'
      });
    }

    return repo.completeJob({
      jobId: job.id, workerId, status: 'FAILED', error: 'unsupported-job-type: ' + job.type
    });
  }

  async function runOnce() {
    const job = repo.claimNextJob({ workerId, actorAccountId: accountId, leaseMs: jobLeaseMs });
    if (!job) return { worked: false, job: null };
    log(`Worker ${workerId} 领取 ${job.type} job=${job.id} account=${accountId}`);
    try {
      const finalJob = await dispatch(job);
      return { worked: true, job: finalJob, status: finalJob.status, result: finalJob.result };
    } catch (e) {
      const fresh = typeof repo.getJob === 'function' ? repo.getJob(job.id) : null;
      let finalJob = fresh || job;
      if (fresh && fresh.status === 'LEASED') {
        try {
          finalJob = repo.completeJob({
            jobId: job.id, workerId, status: 'FAILED', error: errorText(e)
          });
        } catch (e2) {
          log(`  Job ${job.id} 回写失败终态也失败：${errorText(e2)}`);
        }
      }
      return { worked: true, job: finalJob, status: finalJob.status, error: errorText(e) };
    }
  }

  return { workerId, accountId, runOnce, randomDelayMs };
}

export async function runWorkerLoop(worker, { maxJobs = Infinity, idleMs = 1000, signal = null } = {}) {
  const results = [];
  while (results.length < maxJobs && !(signal && signal.aborted)) {
    const r = await worker.runOnce();
    if (r.worked) results.push(r);
    else if (results.length < maxJobs && !(signal && signal.aborted)) {
      await new Promise(resolve => setTimeout(resolve, idleMs));
    }
  }
  return results;
}
