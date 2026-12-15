/**
 * packages/safety/gate.mjs —— SafetyGate（危险动作的唯一执行出口）
 *
 * 用法（见 ADR-0007 / 设计 §4.3）：
 *   const gate = createSafetyGate({ log });
 *   const decision = gate.guard(ACTIONS.QUIZ_SUBMIT, { task });   // 只看决定
 *   await gate.act(ACTIONS.QUIZ_SUBMIT, { task }, () => io.click()); // 允许才执行
 *
 * 纪律：
 *   1. act 拒绝时绝不调用 fn（测试守住）
 *   2. 规则函数抛错 / 返回形状不对 → 一律按拒绝处理（fail-closed）
 *   3. 这里不做 I/O、不写事件账本；log 只是回调，可被宿主接到 Phase 0B 的事件流
 */
import { evaluate } from './rules.mjs';

const RULE_ERROR = Object.freeze({
  allow: false,
  ruleId: 'SAFETY-RULE-ERROR',
  reason: '安全规则执行异常，默认拒绝',
  severity: 'critical'
});

const RULE_INVALID = Object.freeze({
  allow: false,
  ruleId: 'SAFETY-RULE-INVALID',
  reason: '安全规则返回值非法，默认拒绝',
  severity: 'critical'
});

/** 把规则返回值收敛成严格决定：只有 allow === true 才算放行 */
function normalize(action, raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      allow: false,
      ruleId: RULE_INVALID.ruleId,
      reason: `${RULE_INVALID.reason}（action=${String(action)}）`,
      severity: RULE_INVALID.severity
    };
  }
  return {
    allow: raw.allow === true,
    ruleId: typeof raw.ruleId === 'string' && raw.ruleId ? raw.ruleId : 'SAFETY-NO-RULE-ID',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    severity: raw.severity === 'info' ? 'info' : 'critical'
  };
}

/**
 * @param {{rules?: (action:string, ctx?:object)=>object, log?: (event:any)=>void}} [opts]
 */
export function createSafetyGate({ rules = evaluate, log = () => {} } = {}) {
  const ruleFn = typeof rules === 'function' ? rules : evaluate;
  const sink = typeof log === 'function' ? log : () => {};

  /** 评估并归一化决定（不记为已执行） */
  function guard(action, ctx = {}) {
    let raw;
    try {
      raw = ruleFn(action, ctx);
    } catch (e) {
      raw = {
        allow: false,
        ruleId: RULE_ERROR.ruleId,
        reason: `${RULE_ERROR.reason}：${e && e.message ? e.message : String(e)}`,
        severity: RULE_ERROR.severity
      };
    }
    return normalize(action, raw);
  }

  /**
   * 允许才执行 fn；拒绝返回 blocked 结果且不调用 fn。
   * @returns {Promise<any>} 允许 → fn 的返回值；拒绝 → { blocked:true, allow:false, action, ruleId, reason, severity }
   */
  async function act(action, ctx = {}, fn) {
    if (typeof fn !== 'function') throw new TypeError('safety.act 需要执行函数 fn');
    const decision = guard(action, ctx);
    if (!decision.allow) {
      const blocked = {
        blocked: true,
        allow: false,
        action,
        ruleId: decision.ruleId,
        reason: decision.reason,
        severity: decision.severity
      };
      try {
        sink({ type: 'safety.blocked', ...blocked, at: new Date().toISOString() });
      } catch (_) { /* 日志失败不能改变安全决定，也不能复活被拒绝的动作 */ }
      return blocked;
    }
    return fn(decision);
  }

  return { guard, act };
}

export default createSafetyGate;
