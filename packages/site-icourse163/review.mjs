/**
 * packages/site-icourse163/review.mjs —— 作业互评/自评站点端口
 *
 * 实现来源：jiyeguang25/mooc-peer-review-helper v3.5.0（MIT），
 * 见 packages/site-icourse163/review-helper.js 与 NOTICE.md。
 * 行为：
 *   - 从互评列表进入互评/自评页；
 *   - 动态选每组最高分、填评语、点击提交、等成功信号、切下一份/返回列表；
 *   - 不自动运行；没有 task.live=true 一律 declined（停 awaiting-human）。
 *   - 不猜新选择器；选择器来自 MIT 上游并经离线 DOM 测试。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIONS, createSafetyGate } from '../safety/index.mjs';
import { verifyPageIdentity, resolveHighRiskPermit } from './site.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER_FILE = path.join(__dirname, 'review-helper.js');
const HELPER_SRC = fs.readFileSync(HELPER_FILE, 'utf8');

/** 互评/自评 Permit 的动作名（grant / check / consume 三处必须一致）。 */
export const REVIEW_PERMIT_ACTION = 'social.review';

/**
 * 互评/自评 Permit 的任务键（与 core/taskKey 同一形状）。
 * 形如 `u0:review:current`；无 unit 时退回 0，无 cid 时退回 'current'。
 */
export function reviewPermitTaskKey(task) {
  const t = task && typeof task === 'object' ? task : {};
  const unit = t.unit != null && String(t.unit).trim() !== '' ? String(t.unit).trim() : '0';
  const type = t.type != null && String(t.type).trim() !== '' ? String(t.type).trim() : 'review';
  const cid = t.cid != null && String(t.cid).trim() !== '' ? String(t.cid).trim() : 'current';
  return `u${unit}:${type}:${cid}`;
}

/**
 * Permit 证据复核（纯校验，补在 store 判定之上；防止坏 store 给出不符证据）。
 * 只对证据里出现的字段做严格校验：已用/已撤销/动作或任务不符/过期一律拒绝。
 */
function verifyPermitEvidence(d, { action, taskKey }, { afterConsume = false } = {}) {
  if (!d || typeof d !== 'object') return { ok: false, reason: 'permit-check-invalid' };
  if (d.ok !== true) return { ok: false, reason: String(d.reason || 'permit-denied') };
  if (!d.permit || typeof d.permit !== 'object') return { ok: false, reason: 'permit-evidence-missing' };
  const p = d.permit;
  if (p.action !== undefined && p.action !== action) return { ok: false, reason: 'permit-action-mismatch' };
  if (p.taskKey !== undefined && p.taskKey !== taskKey) return { ok: false, reason: 'permit-task-mismatch' };
  if (p.revokedAt) return { ok: false, reason: 'permit-revoked' };
  if (!afterConsume) {
    if (p.usedAt) return { ok: false, reason: 'permit-already-used' };
    const uses = Number(p.uses) || 0;
    const maxUses = Number.isFinite(Number(p.maxUses)) && Number(p.maxUses) > 0 ? Number(p.maxUses) : 1;
    if (p.uses !== undefined && uses >= maxUses) return { ok: false, reason: 'permit-uses-exhausted' };
  }
  if (p.expiresAt !== undefined) {
    const expiresMs = Date.parse(String(p.expiresAt));
    if (!Number.isFinite(expiresMs)) return { ok: false, reason: 'permit-expiry-invalid' };
    if (expiresMs <= Date.now()) return { ok: false, reason: 'permit-expired' };
  }
  return { ok: true, permit: { ...p } };
}

/** Permit 只读检查；缺 store / 抛错 / 形状不对一律 fail-closed 拒绝（不抛给上层）。 */
function checkReviewPermit(store, { action, taskKey }) {
  if (!store || typeof store.check !== 'function') return { ok: false, reason: 'permit-store-missing' };
  let d;
  try {
    d = store.check({ action, taskKey });
  } catch (_) {
    return { ok: false, reason: 'permit-check-error' };
  }
  return verifyPermitEvidence(d, { action, taskKey });
}

/** Permit 一次性消费；失败不抛出、不提交，交给上层按拒绝处理。 */
function consumeReviewPermit(store, { action, taskKey }) {
  if (!store || typeof store.consume !== 'function') return { ok: false, reason: 'permit-store-missing' };
  let d;
  try {
    d = store.consume({ action, taskKey });
  } catch (_) {
    return { ok: false, reason: 'permit-consume-error' };
  }
  const v = verifyPermitEvidence(d, { action, taskKey }, { afterConsume: true });
  if (!v.ok && v.reason === 'permit-check-invalid') return { ok: false, reason: 'permit-consume-invalid' };
  return v;
}

export function createReviewPorts(cdp, {
  log = () => {},
  safety,
  safetyGate,
  gate,
  permit,
  permitOk,
  // opt-in 一次性 Permit：默认不要求；不传 requirePermit/permitStore 时行为完全不变。
  requirePermit = false,
  permitStore,
  permitAction,
  permitTaskKey
} = {}) {
  if (typeof requirePermit !== 'boolean') {
    throw new TypeError(`requirePermit 只接受 boolean（收到 ${JSON.stringify(requirePermit)}）`);
  }
  if (permitAction !== undefined && (typeof permitAction !== 'string' || !permitAction.trim())) {
    throw new TypeError(`permitAction 只接受非空字符串（收到 ${JSON.stringify(permitAction)}）`);
  }
  if (permitTaskKey !== undefined && typeof permitTaskKey !== 'function') {
    throw new TypeError(`permitTaskKey 只接受函数（收到 ${JSON.stringify(typeof permitTaskKey)}）`);
  }
  const permitEnabled = requirePermit === true;
  const permitActionValue = permitAction !== undefined ? permitAction : REVIEW_PERMIT_ACTION;
  const permitTaskKeyOf = permitTaskKey || reviewPermitTaskKey;
  let lastResult = null;
  const BASE_URL = (cdp && cdp.base) || '';
  const safetyGateImpl = safety || safetyGate || gate || createSafetyGate({
    log: ev => { if (ev && ev.type === 'safety.blocked') log(`    安全联锁拒绝（${ev.ruleId}）：${ev.reason}`); }
  });

  /** IL-07：动作前页面身份核验；旧假 cdp 没有 pageIdentity() 时跳过。 */
  async function checkPageIdentity(task, { requireCid = false } = {}) {
    if (!cdp || typeof cdp.pageIdentity !== 'function') {
      return { ok: true, skipped: true, pageVerified: true, reason: 'identity-probe-unavailable' };
    }
    let page = null;
    try { page = await cdp.pageIdentity(); } catch (_) { page = null; }
    const v = verifyPageIdentity({ page, base: BASE_URL, task, requireCid });
    const decision = safetyGateImpl.guard(ACTIONS.SITE_IDENTITY, {
      pageVerified: v.pageVerified === true,
      task,
      reason: v.reason
    });
    if (v.pageVerified !== true || !decision.allow) {
      log(`    site-changed：${v.reason}`);
      log(`    安全联锁拒绝（${decision.ruleId}）：${decision.reason}`);
      return { ok: false, pageVerified: false, ruleId: decision.ruleId, reason: decision.reason, detail: v.reason };
    }
    return { ok: true, pageVerified: true, reason: v.reason };
  }

  /**
   * IL-10：互评/自评提交属高风险动作。入口（CLI --live + task.live）已作人工门，
   * 因此默认 permitOk=true 以保持既有显式 --live 行为；可用 permit / permitOk 注入收紧。
   * opt-in requirePermit=true 时：先只读检查一次性 PermitStore，有效才放行；
   * 真正的 consume 在页面身份核验/helper 就绪之后、runReview 提交之前。
   */
  function highRiskDecision(task) {
    if (permitEnabled) {
      let key = '';
      try { key = permitTaskKeyOf(task); } catch (_) { key = ''; }
      const taskKey = typeof key === 'string' ? key.trim() : '';
      if (!taskKey) {
        log(`    互评/自评：Permit taskKey 无效，拒绝提交（action=${permitActionValue}）`);
        return { allow: false, ruleId: 'IL-10', reason: 'Permit taskKey 无效' };
      }
      const checked = checkReviewPermit(permitStore, { action: permitActionValue, taskKey });
      if (!checked.ok) {
        log(`    互评/自评：缺少有效 Permit（${checked.reason}），拒绝提交（action=${permitActionValue}，taskKey=${taskKey}）`);
        return { allow: false, ruleId: 'IL-10', reason: `缺少有效 Permit（${checked.reason}）` };
      }
      const decision = safetyGateImpl.guard(ACTIONS.HIGH_RISK, { permitOk: true, permit: checked.permit, task });
      return { ...decision, __permit: { action: permitActionValue, taskKey, id: checked.permit.id || '' } };
    }
    const ok = resolveHighRiskPermit({ permitOk, permit, defaultPermitOk: true });
    return safetyGateImpl.guard(ACTIONS.HIGH_RISK, { permitOk: ok, task });
  }

  async function ensureHelper() {
    const present = await cdp.ev('!!window.__moocReviewHelper');
    if (present) return true;
    await cdp.ev(HELPER_SRC + '\n;!!window.__moocReviewHelper');
    return !!(await cdp.ev('!!window.__moocReviewHelper'));
  }

  return {
    /** 当前页是互评列表页或批阅页；不自动导航（由 helper 的 ensureOnList/enter 负责） */
    async locate(task) {
      const idCheck = await checkPageIdentity(task, { requireCid: false });
      if (!idCheck.ok) {
        log(`    互评/自评 locate：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}）`);
        return 'missing';
      }
      await ensureHelper();
      const page = await cdp.ev(`(() => {
        try { return window.__moocReviewHelper.detectPage(); }
        catch (e) { return { list: false, eval: false, finished: false }; }
      })()`);
      if (page && (page.list || page.eval || page.finished)) return 'found';
      return 'missing';
    },

    /** 执行互评/自评批次；无 live 默认拒绝 */
    async review(task) {
      if (!(task && task.live === true)) {
        log('    互评/自评：缺少 task.live=true，按 declined 处理（不提交）');
        return 'declined';
      }
      // IL-10：互评/自评提交前必须取得人工许可（默认沿用显式 --live 人工门）。
      const risk = highRiskDecision(task);
      if (!risk.allow) {
        log(`    互评/自评：高风险动作缺少人工许可（${risk.ruleId}），拒绝提交`);
        return 'declined';
      }
      // IL-07：提交前核验页面身份；不符 → fail-closed，不提交、不写完成态。
      const idCheck = await checkPageIdentity(task, { requireCid: false });
      if (!idCheck.ok) {
        log(`    互评/自评：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}），拒绝提交`);
        return 'declined';
      }
      await ensureHelper();
      // opt-in 一次性 Permit：所有既有预检通过后、真正提交前消费；失败不提交。
      if (risk.__permit) {
        const consumed = consumeReviewPermit(permitStore, risk.__permit);
        if (!consumed.ok) {
          log(`    互评/自评：Permit 一次性消费失败（${consumed.reason}），拒绝提交（action=${risk.__permit.action}，taskKey=${risk.__permit.taskKey}）`);
          return 'declined';
        }
        log(`    互评/自评：Permit 已核验并一次性消费（${consumed.permit && consumed.permit.id ? consumed.permit.id : 'unknown'}；action=${risk.__permit.action}，taskKey=${risk.__permit.taskKey}）`);
      }
      const mode = task.reviewMode || task.mode || 'peer';
      const opts = {
        mode,
        peerCount: task.peerCount != null ? task.peerCount : (task.count != null ? task.count : 5),
        selfCount: task.selfCount != null ? task.selfCount : 1,
        comment: task.comment || '优秀，完成度很高。',
        fillOnly: false,
        goBack: task.goBack !== false
      };
      const r = await cdp.ev(`window.__moocReviewHelper.runReview(${JSON.stringify(opts)})`, true);
      lastResult = r && typeof r === 'object' ? r : { ok: false, error: 'invalid-helper-result' };
      if (lastResult.ok) return 'ok';
      log(`    互评/自评未完成：${lastResult.error || 'progress-stalled'}（peer=${lastResult.peer || 0}/${opts.peerCount}，self=${lastResult.self || 0}/${opts.selfCount}）`);
      return 'stalled';
    },

    /** 用本次 runReview 的结果作完成证据；不把“点过按钮”当成功 */
    async verify() {
      if (lastResult && lastResult.ok) {
        return {
          event: 'ok',
          value: {
            ok: true,
            peer: lastResult.peer || 0,
            self: lastResult.self || 0,
            requested: lastResult.requested || null,
            finished: !!lastResult.finished,
            source: 'mooc-peer-review-helper@3.5.0'
          }
        };
      }
      return {
        event: 'mismatch',
        value: {
          ok: false,
          reason: lastResult ? (lastResult.error || 'progress-stalled') : 'no-result'
        }
      };
    }
  };
}

export default { createReviewPorts };
