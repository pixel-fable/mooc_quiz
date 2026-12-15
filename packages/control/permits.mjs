/**
 * packages/control/permits.mjs —— 人工许可（Permit）存储（离线库）
 *
 * 对应设计 §4.5 / §8 与《手自动切换设计》§3.2：
 *   action + taskKey + grantedBy + expiresAt + 一次性使用。
 * 纪律：
 *   1. 批准/消费/拒绝都留事件回调（宿主可接 journal）；
 *   2. 过期、已用、已撤销、动作不符、任务不符一律拒绝；
 *   3. 不写密码/token；不直接点击；**本轮不接入 SafetyGate 执行路径**。
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_PERMIT_FILE = path.resolve('artifacts', 'control', 'permits.json');
export const DEFAULT_PERMIT_TTL_MS = 10 * 60 * 1000;
const ACTION_RE = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

function toMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? ms : Date.now();
}

function iso(ms) { return new Date(ms).toISOString(); }

function safeText(v, max = 120) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

function writeAtomic(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * @param {{file?:string, now?:()=>any, defaultTtlMs?:number, onEvent?:(event:object)=>void, limit?:number}} [opts]
 */
export function createPermitStore({
  file = DEFAULT_PERMIT_FILE,
  now = () => new Date(),
  defaultTtlMs = DEFAULT_PERMIT_TTL_MS,
  onEvent = () => {},
  limit = 500
} = {}) {
  const filePath = path.resolve(String(file));
  const emit = typeof onEvent === 'function' ? onEvent : () => {};
  const ttlDefault = Number.isFinite(Number(defaultTtlMs)) && Number(defaultTtlMs) > 0
    ? Number(defaultTtlMs) : DEFAULT_PERMIT_TTL_MS;
  let permits = [];
  let loadError = null;
  let seq = 0;

  function load() {
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.permits) ? raw.permits : []);
      permits = list.filter(p => p && typeof p === 'object' && p.id).map(p => ({ ...p }));
    } catch (e) {
      loadError = String((e && e.message) || e);
      permits = [];
    }
  }
  load();

  function persist() {
    try {
      writeAtomic(filePath, { version: 1, updatedAt: iso(toMs(now())), permits });
      return true;
    } catch (_) {
      return false;
    }
  }

  function copy(p) { return { ...p }; }

  /**
   * @param {{action?:string, taskKey?:string, grantedBy?:string, ttlMs?:number}} [opts]
   */
  function grant({ action, taskKey, grantedBy = 'human', ttlMs } = {}) {
    const a = safeText(action, 80);
    const k = safeText(taskKey, 300);
    if (!ACTION_RE.test(a)) return { ok: false, reason: 'invalid-action' };
    if (!k) return { ok: false, reason: 'missing-task-key' };
    const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : ttlDefault;
    const ms = toMs(now());
    seq++;
    const permit = {
      id: `p-${ms.toString(36)}-${seq.toString(36)}`,
      action: a,
      taskKey: k,
      grantedBy: safeText(grantedBy, 80) || 'human',
      grantedAt: iso(ms),
      expiresAt: iso(ms + ttl),
      usedAt: null,
      uses: 0,
      maxUses: 1,
      revokedAt: null
    };
    permits.push(permit);
    if (permits.length > limit) permits = permits.slice(permits.length - limit);
    if (!persist()) return { ok: false, reason: 'persist-failed' };
    emit({ type: 'permit.granted', id: permit.id, action: permit.action, taskKey: permit.taskKey, grantedBy: permit.grantedBy });
    return { ok: true, permit: copy(permit) };
  }

  function find(id) { return permits.find(p => p.id === id) || null; }

  /**
   * @param {{action?:string, taskKey?:string}} [ctx]
   */
  function decide({ action, taskKey } = {}) {
    const a = safeText(action, 80);
    const k = safeText(taskKey, 300);
    const ms = toMs(now());
    if (permits.some(p => p.action === a && p.taskKey === k && !p.revokedAt && !p.usedAt && Date.parse(p.expiresAt) > ms)) {
      const found = permits.find(p => p.action === a && p.taskKey === k && !p.revokedAt && !p.usedAt && Date.parse(p.expiresAt) > ms);
      return { ok: true, permit: copy(found) };
    }
    if (!permits.some(p => p.action === a)) return { ok: false, reason: 'action-mismatch' };
    if (!permits.some(p => p.action === a && p.taskKey === k)) return { ok: false, reason: 'task-mismatch' };
    if (permits.some(p => p.action === a && p.taskKey === k && p.revokedAt && !p.usedAt)) return { ok: false, reason: 'revoked' };
    if (permits.some(p => p.action === a && p.taskKey === k && p.usedAt)) return { ok: false, reason: 'already-used' };
    return { ok: false, reason: 'expired' };
  }

  /** @param {{action?:string, taskKey?:string}} [ctx] */
  function check(ctx = {}) {
    return decide(ctx);
  }

  /** @param {{action?:string, taskKey?:string}} [ctx] */
  function consume(ctx = {}) {
    const d = decide(ctx);
    if (!d.ok) {
      emit({ type: 'permit.denied', action: safeText(ctx.action, 80), taskKey: safeText(ctx.taskKey, 300), reason: d.reason });
      return d;
    }
    const p = find(d.permit.id);
    const ms = toMs(now());
    p.usedAt = iso(ms);
    p.uses = (Number(p.uses) || 0) + 1;
    if (!persist()) return { ok: false, reason: 'persist-failed' };
    emit({ type: 'permit.used', id: p.id, action: p.action, taskKey: p.taskKey, uses: p.uses });
    return { ok: true, permit: copy(p) };
  }

  function revoke(id, { by = 'human' } = {}) {
    const p = find(id);
    if (!p) return { ok: false, reason: 'not-found' };
    if (p.revokedAt) return { ok: true, permit: copy(p), already: true };
    p.revokedAt = iso(toMs(now()));
    p.revokedBy = safeText(by, 80) || 'human';
    if (!persist()) return { ok: false, reason: 'persist-failed' };
    emit({ type: 'permit.revoked', id: p.id, by: p.revokedBy });
    return { ok: true, permit: copy(p) };
  }

  function list({ activeOnly = false } = {}) {
    const ms = toMs(now());
    const out = activeOnly
      ? permits.filter(p => !p.revokedAt && !p.usedAt && Date.parse(p.expiresAt) > ms)
      : permits;
    return out.map(copy);
  }

  function snapshot() {
    const ms = toMs(now());
    return {
      ok: loadError === null,
      file: filePath,
      loadError,
      active: permits.filter(p => !p.revokedAt && !p.usedAt && Date.parse(p.expiresAt) > ms).map(copy),
      permits: permits.map(copy)
    };
  }

  return { grant, check, consume, revoke, list, snapshot, file: filePath };
}

export default { DEFAULT_PERMIT_FILE, DEFAULT_PERMIT_TTL_MS, createPermitStore };
