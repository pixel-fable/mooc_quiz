/**
 * packages/control/lease.mjs —— 任务状态与租约纯函数（Phase 1A）
 *
 * 语义（设计 §3.2 / §5.1、ADR-0007）：
 *   - Controller 任务状态与 Attempt 步骤状态是两套；这里只管任务状态；
 *   - 只有 owner + 未过期的租约才能续租/写状态；
 *   - 租约过期由 Controller 的 expireLeases() 统一回收：
 *       可重试且 attempts < maxAttempts → queued；
 *       次数用尽 → failed；
 *       不可逆 → awaiting-human（绝不自动回队，交给人工）。
 *
 * 这里只有常量和纯函数：不读文件、不看系统时钟；nowMs 一律由调用方传入。
 */

export const TASK_STATUS = Object.freeze({
  QUEUED: 'queued',
  LEASED: 'leased',
  RUNNING: 'running',
  PAUSED: 'paused',
  AWAITING_HUMAN: 'awaiting-human',
  DONE: 'done',
  FAILED: 'failed',
  BLOCKED: 'blocked'
});

export const TASK_STATUSES = Object.freeze(Object.values(TASK_STATUS));

/** 终态：不再接受领租约/心跳/写状态；重复 complete 只做幂等 no-op */
export const TERMINAL_STATUSES = Object.freeze([
  TASK_STATUS.DONE,
  TASK_STATUS.FAILED,
  TASK_STATUS.BLOCKED
]);

/** 持有租约的活跃态（可心跳/写状态/被过期回收） */
export const ACTIVE_STATUSES = Object.freeze([
  TASK_STATUS.LEASED,
  TASK_STATUS.RUNNING
]);

/** 缺省重试上限：明确写死，绝不无限重试 */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** 缺省租约 TTL：30s（可由 createController({ leaseTtlMs }) 覆盖） */
export const DEFAULT_LEASE_TTL_MS = 30_000;

const ACTIVE_SET = new Set(ACTIVE_STATUSES);
const TERMINAL_SET = new Set(TERMINAL_STATUSES);
const STATUS_SET = new Set(TASK_STATUSES);

export function isKnownStatus(status) {
  return STATUS_SET.has(status);
}

export function isActiveStatus(status) {
  return ACTIVE_SET.has(status);
}

export function isTerminalStatus(status) {
  return TERMINAL_SET.has(status);
}

/**
 * 是否可被 claim：只有 queued、且还有重试预算。
 * 用 attempts >= maxAttempts 兜底，防止坏状态/手工改文件造成无限重试。
 */
export function canClaim(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.status !== TASK_STATUS.QUEUED) return false;
  const attempts = Number.isInteger(task.attempts) && task.attempts >= 0 ? task.attempts : 0;
  const maxAttempts = Number.isInteger(task.maxAttempts) && task.maxAttempts > 0
    ? task.maxAttempts
    : DEFAULT_MAX_ATTEMPTS;
  return attempts < maxAttempts;
}

/**
 * 活跃租约是否已过期。
 * 保守策略：活跃态但没有 owner / 没有合法 leaseExpiresAt，一律视为已过期（可回收）。
 * 非活跃态（queued/paused/done/...）不参与租约判断，返回 false。
 */
export function isLeaseExpired(task, nowMs) {
  if (!task || !isActiveStatus(task.status)) return false;
  const now = Number(nowMs);
  if (!Number.isFinite(now)) throw new TypeError('isLeaseExpired 需要有效的 nowMs');
  if (typeof task.owner !== 'string' || !task.owner) return true;
  const expiresAt = Date.parse(String(task.leaseExpiresAt == null ? '' : task.leaseExpiresAt));
  if (!Number.isFinite(expiresAt)) return true;
  return now >= expiresAt;
}

/** 新租约到期时间（ISO）；ttlMs 必须为正 */
export function leaseExpiry(nowMs, ttlMs) {
  const now = Number(nowMs);
  const ttl = Number(ttlMs);
  if (!Number.isFinite(now) || !Number.isFinite(ttl) || ttl <= 0) {
    throw new TypeError('leaseExpiry 需要有效的 nowMs 与正数 ttlMs');
  }
  return new Date(now + ttl).toISOString();
}

/**
 * 租约过期后的去向（纯函数，便于单测）：
 *   不可逆 → awaiting-human（不确定是否已做，必须人工）
 *   可重试且 attempts < maxAttempts → queued
 *   否则 → failed
 */
export function expiryOutcome(task) {
  if (!task || typeof task !== 'object') {
    return { status: TASK_STATUS.FAILED, reason: 'lease-expired:invalid-task' };
  }
  if (task.irreversible) {
    return { status: TASK_STATUS.AWAITING_HUMAN, reason: 'lease-expired:irreversible' };
  }
  const attempts = Number.isInteger(task.attempts) && task.attempts >= 0 ? task.attempts : 0;
  const maxAttempts = Number.isInteger(task.maxAttempts) && task.maxAttempts > 0
    ? task.maxAttempts
    : DEFAULT_MAX_ATTEMPTS;
  if (attempts < maxAttempts) {
    return { status: TASK_STATUS.QUEUED, reason: 'lease-expired:requeued' };
  }
  return { status: TASK_STATUS.FAILED, reason: 'lease-expired:max-attempts' };
}
