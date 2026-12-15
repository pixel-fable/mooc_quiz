/**
 * packages/safety/rules.mjs —— 安全联锁规则（纯函数，零 IO / 零 DOM）
 *
 * 对应 docs/05_需求与设计/软PLC控制架构设计_v1.md §4 与 ADR-0007：
 *   IL-01 点击单元测验「开始测验」→ 永远拒绝
 *   IL-02 单元测验提交            → 默认拒绝、停 awaiting-human；
 *          仅当可信 context 显式 submitMode='auto' + unitQuiz=true + preSubmitOk=true
 *          才放行一次（ADR-0002 Amendment + ADR-0009 保守范围）
 *          （opt-in：ctx.requirePermit=true 时还必须带有效 Permit 证据，
 *           见 AUTO-PERMIT-01/02；默认不要求，行为不变）
 *
 * 纪律：
 *   1. 这里只吃 (action, ctx)，吐决定；不读文件、不碰页面、不调端口
 *   2. 默认拒绝：表里没有的 action 一律不放行（fail-closed）
 *   3. 规则不可由环境变量/插件/配置关闭；改红线必须先改 ADR + 测试
 *   4. submitMode 只认安全 context；task 里的 submitMode 等字段无效
 *
 * @typedef {{ allow: boolean, ruleId: string, reason: string, severity: 'critical'|'info' }} Decision
 */

/** 进入安全联锁表的动作名（危险动作的唯一出口，见设计 §4.3） */
export const ACTIONS = {
  QUIZ_START: 'quiz.start',
  QUIZ_SUBMIT: 'quiz.submit',
  // 2026-12-15 测试账号、本次运行专用（ADR-0014）：只认带 TEST_RUN_SEAL 的授权对象，默认拒绝。
  // 旧的 quiz.start / quiz.submit 语义不变：普通路径仍按 IL-01/IL-02。
  TESTRUN_QUIZ_START: 'testrun.quiz.start',
  TESTRUN_QUIZ_SUBMIT: 'testrun.quiz.submit',
  TESTRUN_EXAM_START: 'testrun.exam.start',
  TESTRUN_EXAM_SUBMIT: 'testrun.exam.submit',
  EXAM_START: 'exam.start',
  EXAM_SUBMIT: 'exam.submit',
  // IL-03~IL-10：纯规则先立住；调用点逐步接线，未接线前不伪造已生效
  CAPTCHA_BYPASS: 'captcha.bypass',
  HEARTBEAT_FAKE: 'heartbeat.fake',
  QUIZ_UNKNOWN: 'quiz.unknownType',
  ANSWER_MISSING: 'answer.missing',
  SITE_IDENTITY: 'site.identity',
  STATE_WRITE: 'state.write',
  QUIZ_FINAL_CHECK: 'quiz.finalCheck',
  HIGH_RISK: 'highrisk.action',
};

/** 规则 ID：日志/测试按它断言，不要写魔法字符串 */
export const RULE_IDS = {
  IL01: 'IL-01',
  IL02: 'IL-02',
  UNKNOWN_ACTION: 'SAFETY-UNKNOWN-ACTION',
  ALLOW_MACHINE_SUBMIT: 'ALLOW-MACHINE-SUBMIT',
  // 显式 auto 模式 + 人工已开始 + 提交前预检通过：允许单元测验自动提交一次
  ALLOW_AUTO_SUBMIT: 'ALLOW-AUTO-SUBMIT',
  // opt-in Permit 路径（requirePermit=true）：需要有效 Permit 才允许自动提交
  ALLOW_AUTO_SUBMIT_PERMIT: 'ALLOW-AUTO-SUBMIT-PERMIT',
  // 要求 Permit 但缺失/无效（未授权、已用、已撤销、过期、次数用尽）
  AUTO_PERMIT_REQUIRED: 'AUTO-PERMIT-01',
  // Permit 证据动作或任务不符（防一张 Permit 挪用到别的动作/任务）
  AUTO_PERMIT_MISMATCH: 'AUTO-PERMIT-02',
  // Permit 一次性消费失败（检查通过但落盘/消费失败）：不点击提交
  AUTO_PERMIT_CONSUME: 'AUTO-PERMIT-03',
  // auto 模式的终局校验（提交前回读）未通过：拒绝
  AUTO_PRECHECK: 'AUTO-03',
  // submitMode 值不认识（不是 manual/auto）：fail-closed
  SUBMIT_MODE_UNKNOWN: 'AUTO-MODE-UNKNOWN',
  IL03: 'IL-03',
  IL04: 'IL-04',
  IL05: 'IL-05',
  IL06: 'IL-06',
  IL07: 'IL-07',
  IL08: 'IL-08',
  IL09: 'IL-09',
  IL10: 'IL-10',
  ALLOW_SITE_VERIFIED: 'ALLOW-SITE-VERIFIED',
  ALLOW_LEASE_OWNER: 'ALLOW-LEASE-OWNER',
  ALLOW_FINAL_CHECK: 'ALLOW-FINAL-CHECK',
  ALLOW_HUMAN_PERMIT: 'ALLOW-HUMAN-PERMIT',
  // 测试账号本次运行 opt-in（ADR-0014）
  TESTRUN_REQUIRED: 'TESTRUN-01',
  TESTRUN_MISMATCH: 'TESTRUN-02',
  TESTRUN_ACTION: 'TESTRUN-03',
  TESTRUN_EXPIRED: 'TESTRUN-04',
  ALLOW_TESTRUN: 'ALLOW-TESTRUN',
  EXAM_T3: 'EXAM-T3'
};

/** 测试运行授权的进程内封条（只有 packages/control/testrun.mjs 能发出带它的授权对象）。 */
export const TEST_RUN_SEAL = Symbol.for('mooc_quiz.safety.testRunSeal');
const TESTRUN_ACTION_SET = new Set([
  'testrun.quiz.start', 'testrun.quiz.submit', 'testrun.exam.start', 'testrun.exam.submit'
]);

const DENY_UNKNOWN = Object.freeze({
  allow: false,
  ruleId: RULE_IDS.UNKNOWN_ACTION,
  reason: '未知安全动作（不在联锁表内），默认拒绝',
  severity: 'critical'
});

const ALLOW_MACHINE_SUBMIT = Object.freeze({
  allow: true,
  ruleId: RULE_IDS.ALLOW_MACHINE_SUBMIT,
  reason: '随堂测验可重做，允许机器提交',
  severity: 'info'
});

/**
 * opt-in Permit 证据校验（仅 requirePermit=true 的 auto 单元测验走这里）。
 * 纯校验：有效期以调用方给的 nowMs 为准（缺省取当前时钟，只为再次复核过期）。
 * @returns {object|null} 拒绝决定；null 表示 Permit 证据有效
 */
function evaluateAutoPermit(c, action) {
  const required = reason => ({
    allow: false,
    ruleId: RULE_IDS.AUTO_PERMIT_REQUIRED,
    reason,
    severity: 'critical'
  });
  const mismatch = reason => ({
    allow: false,
    ruleId: RULE_IDS.AUTO_PERMIT_MISMATCH,
    reason,
    severity: 'critical'
  });

  if (c.permitOk !== true) {
    const why = typeof c.permitReason === 'string' && c.permitReason ? `（${c.permitReason}）` : '';
    return required(`自动提交要求有效 Permit，缺失或无效${why}（AUTO-PERMIT-01）`);
  }
  const p = c.permit && typeof c.permit === 'object' ? c.permit : null;
  if (!p) return required('提交要求 Permit 但缺少 permit 证据对象（AUTO-PERMIT-01）');
  if (p.action !== action) {
    return mismatch(`Permit 动作不符：期望 ${action}，收到 ${String(p.action)}（AUTO-PERMIT-02）`);
  }
  const expectedKey = typeof c.permitTaskKey === 'string' ? c.permitTaskKey : '';
  if (!expectedKey || p.taskKey !== expectedKey) {
    return mismatch(`Permit 任务不符：期望 ${expectedKey || '（空）'}，收到 ${String(p.taskKey)}（AUTO-PERMIT-02）`);
  }
  if (p.usedAt || p.revokedAt) {
    return required('Permit 已使用或已撤销，拒绝自动提交（AUTO-PERMIT-01）');
  }
  const uses = Number(p.uses) || 0;
  const maxUses = Number.isFinite(Number(p.maxUses)) && Number(p.maxUses) > 0 ? Number(p.maxUses) : 1;
  if (uses >= maxUses) {
    return required('Permit 可用次数已用尽，拒绝自动提交（AUTO-PERMIT-01）');
  }
  const expiresMs = Date.parse(String(p.expiresAt));
  if (!Number.isFinite(expiresMs)) {
    return required('Permit 缺少可解析的 expiresAt，无法确认有效期（AUTO-PERMIT-01）');
  }
  const nowMs = Number.isFinite(c.nowMs) ? c.nowMs : Date.now();
  if (expiresMs <= nowMs) {
    return required('Permit 已过期，拒绝自动提交（AUTO-PERMIT-01）');
  }
  return null;
}

/**
 * 评估一个危险动作
 * @param {string} action 动作名（ACTIONS.*）
 * @param {object} [ctx]
 * @param {boolean} [ctx.unitQuiz] 是否单元测验（调用方显式声明）
 * @param {'manual'|'auto'} [ctx.submitMode] 提交模式（安全 context，默认 manual；task 里同名字段无效）
 * @param {boolean} [ctx.preSubmitOk] 提交前回读预检是否通过（仅 auto 单元测验使用）
 * @param {boolean} [ctx.pageVerified] 页面身份是否已核验（IL-07）
 * @param {boolean} [ctx.leaseHeld] 是否持有任务租约（IL-08）
 * @param {boolean} [ctx.finalCheckOk] 终局校验是否通过（IL-09）
 * @param {boolean} [ctx.requirePermit] opt-in：要求有效 Permit（仅 auto 单元测验使用；默认 false）
 * @param {boolean} [ctx.permitOk] 可信调用方给出的 Permit 检查结果（requirePermit 时必须为 true）
 * @param {any} [ctx.testRunPermit] ADR-0014 测试账号本次运行授权对象（必须带进程内 Symbol 封条）
 * @param {string} [ctx.accountId] 当前页面实测登录账号 id（testrun.* 用）
 * @param {string} [ctx.courseKey] 当前课程 key（testrun.* 用）
 * @param {string} [ctx.runId] 本次运行 id（testrun.* 用）
 * @param {{ id?:string, action?:string, taskKey?:string, expiresAt?:string, usedAt?:string, revokedAt?:string, uses?:number, maxUses?:number }} [ctx.permit]
 *        Permit 证据对象（需 action=quiz.submit 且 taskKey 与 permitTaskKey 一致）
 * @param {string} [ctx.permitTaskKey] 本任务期望的 Permit taskKey（可信计算）
 * @param {string} [ctx.permitReason] Permit 检查失败原因（来自 permitStore，便于诊断）
 * @param {number} [ctx.nowMs] 过期复核用的时钟（毫秒；缺省取当前时间）
 * @param {{ submit?: 'human'|'machine' }} [ctx.task] 任务（submit 字段是提交策略）
 * @returns {Decision}
 */
export function evaluate(action, ctx = {}) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};

  // 2026-12-15 测试账号 / 本次运行专用 opt-in（ADR-0014）。
  // 行动名是新的 testrun.*（不是旧的 quiz.start）。缺封条/不匹配账号课程运行/过期/未授此动作一律拒绝。
  if (TESTRUN_ACTION_SET.has(action)) {
    /** @type {(ruleId:string, reason:string)=>Decision} */
    const deny = (ruleId, reason) => ({ allow: false, ruleId, reason, severity: 'critical' });
    const p = c.testRunPermit;
    if (c.permitOk !== true || !p || typeof p !== 'object' || p.seal !== TEST_RUN_SEAL || p.kind !== 'mooc-test-account-run') {
      return deny(RULE_IDS.TESTRUN_REQUIRED, '缺少本次测试账号运行的有效授权（TESTRUN-01）');
    }
    if (!c.accountId || !c.courseKey || !c.runId
      || p.accountId !== c.accountId || p.courseKey !== c.courseKey || p.runId !== c.runId) {
      return deny(RULE_IDS.TESTRUN_MISMATCH, '测试运行授权与当前账号/课程/运行不匹配（TESTRUN-02）');
    }
    if (!Array.isArray(p.allowedActions) || !p.allowedActions.includes(action)) {
      return deny(RULE_IDS.TESTRUN_ACTION, `本次测试运行授权未包含动作 ${action}（TESTRUN-03）`);
    }
    const nowMs = Number.isFinite(c.nowMs) ? c.nowMs : Date.now();
    const exp = Date.parse(String(p.expiresAt));
    if (!Number.isFinite(exp) || exp <= nowMs) {
      return deny(RULE_IDS.TESTRUN_EXPIRED, '测试运行授权已过期或没有有效期（TESTRUN-04）');
    }
    return {
      allow: true,
      ruleId: RULE_IDS.ALLOW_TESTRUN,
      reason: `测试账号本次运行 opt-in 授权有效，只放行 ${action} 一次（ADR-0014）`,
      severity: 'info'
    };
  }

  // 课程考试 T3：默认拒绝；只有 testrun.exam.* 这条受控路径可对本次测试账号放行。
  if (action === ACTIONS.EXAM_START || action === ACTIONS.EXAM_SUBMIT) {
    return {
      allow: false,
      ruleId: RULE_IDS.EXAM_T3,
      reason: '课程考试默认不自动开始/提交（T3）；只有测试账号本次运行的 testrun.exam.* 受控授权例外',
      severity: 'critical'
    };
  }

  // IL-01：单元测验的「开始测验」永远拒绝（扣次数 + 开始计时，不可撤销）
  // 无论 manual/auto、无论 ctx 里塞什么，都不能放行开始。
  if (action === ACTIONS.QUIZ_START) {
    return {
      allow: false,
      ruleId: RULE_IDS.IL01,
      reason: '单元测验「开始测验」永远由人点击（IL-01）',
      severity: 'critical'
    };
  }

  if (action === ACTIONS.QUIZ_SUBMIT) {
    const task = c.task && typeof c.task === 'object' ? c.task : null;
    // 模式只从可信 context 读；缺省视为 manual（保守）。未知值 fail-closed，不猜。
    const mode = c.submitMode === undefined || c.submitMode === null ? 'manual' : c.submitMode;
    if (mode !== 'manual' && mode !== 'auto') {
      return {
        allow: false,
        ruleId: RULE_IDS.SUBMIT_MODE_UNKNOWN,
        reason: `未知提交模式 "${String(mode)}"，默认拒绝（fail-closed）`,
        severity: 'critical'
      };
    }

    // 显式 auto + 单元测验：只在 task 存在且可信预检 preSubmitOk===true 时放行。
    // 缺 task / 缺预检 / 预检失败 / 预检值不是布尔 true → 一律拒绝。
    if (mode === 'auto' && c.unitQuiz === true) {
      if (!task) {
        return {
          allow: false,
          ruleId: RULE_IDS.IL02,
          reason: '缺少 task，按 IL-02 默认拒绝',
          severity: 'critical'
        };
      }
      // opt-in：显式要求 Permit 时，先校验 Permit 证据（缺失/过期/已用/动作或任务不符都拒绝）。
      // 默认 requirePermit 未给 → 整段跳过，保持原 auto 行为完全不变。
      if (c.requirePermit === true) {
        const permitDenied = evaluateAutoPermit(c, action);
        if (permitDenied) return /** @type {Decision} */ (permitDenied);
      }
      if (c.preSubmitOk !== true) {
        return {
          allow: false,
          ruleId: RULE_IDS.AUTO_PRECHECK,
          reason: '提交前预检未通过或缺失，拒绝自动提交（AUTO-03）',
          severity: 'critical'
        };
      }
      if (c.requirePermit === true) {
        return {
          allow: true,
          ruleId: RULE_IDS.ALLOW_AUTO_SUBMIT_PERMIT,
          reason: '显式 auto + opt-in Permit：页面已由人开始、预检通过且 Permit 有效，允许单元测验提交一次',
          severity: 'info'
        };
      }
      return {
        allow: true,
        ruleId: RULE_IDS.ALLOW_AUTO_SUBMIT,
        reason: '显式 auto：页面已由人开始且提交前预检通过，允许单元测验提交一次',
        severity: 'info'
      };
    }

    // IL-02：manual 模式（或 auto 下的非单元测验）保持原红线
    if (c.unitQuiz === true || (task && task.submit === 'human')) {
      return {
        allow: false,
        ruleId: RULE_IDS.IL02,
        reason: '单元测验不自动提交，停在 awaiting-human（IL-02）',
        severity: 'critical'
      };
    }
    // 随堂测验：只有任务明确声明 submit='machine' 才放行（缺省不猜）
    if (task && task.submit === 'machine') return ALLOW_MACHINE_SUBMIT;
    return {
      allow: false,
      ruleId: RULE_IDS.IL02,
      reason: '提交任务未声明 submit="machine"，按 IL-02 默认拒绝',
      severity: 'critical'
    };
  }

  // IL-03：绕过验证码/滑块 —— 永远拒绝
  if (action === ACTIONS.CAPTCHA_BYPASS) {
    return {
      allow: false,
      ruleId: RULE_IDS.IL03,
      reason: '不绕过验证码/滑块，交人工（IL-03）',
      severity: 'critical'
    };
  }

  // IL-04：伪造学习心跳 —— 永远拒绝
  if (action === ACTIONS.HEARTBEAT_FAKE) {
    return {
      allow: false,
      ruleId: RULE_IDS.IL04,
      reason: '不伪造学习心跳（IL-04）',
      severity: 'critical'
    };
  }

  // IL-05：未知题型 —— 不猜，停
  if (action === ACTIONS.QUIZ_UNKNOWN) {
    return {
      allow: false,
      ruleId: RULE_IDS.IL05,
      reason: '未知题型不猜，暂停（IL-05）',
      severity: 'critical'
    };
  }

  // IL-06：无答案 / 答案不唯一 —— 不点、不填、不提交
  if (action === ACTIONS.ANSWER_MISSING) {
    return {
      allow: false,
      ruleId: RULE_IDS.IL06,
      reason: '无答案/答案不唯一：不点、不填、不提交（IL-06）',
      severity: 'critical'
    };
  }

  // IL-07：页面身份必须由调用方显式声明已核验；否则暂停 site-changed
  if (action === ACTIONS.SITE_IDENTITY) {
    if (c.pageVerified === true) {
      return {
        allow: true,
        ruleId: RULE_IDS.ALLOW_SITE_VERIFIED,
        reason: '页面身份已核验',
        severity: 'info'
      };
    }
    return {
      allow: false,
      ruleId: RULE_IDS.IL07,
      reason: '页面身份不符/站点改版：暂停 site-changed（IL-07）',
      severity: 'critical'
    };
  }

  // IL-08：只有持有租约的 worker 才能写状态
  if (action === ACTIONS.STATE_WRITE) {
    if (c.leaseHeld === true) {
      return {
        allow: true,
        ruleId: RULE_IDS.ALLOW_LEASE_OWNER,
        reason: '租约持有者写状态',
        severity: 'info'
      };
    }
    return {
      allow: false,
      ruleId: RULE_IDS.IL08,
      reason: '非租约持有者写状态被拒绝（IL-08）',
      severity: 'critical'
    };
  }

  // IL-09：提交前终局校验未通过 → 拒绝
  if (action === ACTIONS.QUIZ_FINAL_CHECK) {
    if (c.finalCheckOk === true) {
      return {
        allow: true,
        ruleId: RULE_IDS.ALLOW_FINAL_CHECK,
        reason: '终局校验已通过',
        severity: 'info'
      };
    }
    return {
      allow: false,
      ruleId: RULE_IDS.IL09,
      reason: '提交前未通过终局校验，拒绝提交（IL-09）',
      severity: 'critical'
    };
  }

  // IL-10：高风险动作必须有明确人工许可；没有许可不得执行
  if (action === ACTIONS.HIGH_RISK) {
    if (c.permitOk === true) {
      return {
        allow: true,
        ruleId: RULE_IDS.ALLOW_HUMAN_PERMIT,
        reason: '高风险动作已取得人工许可',
        severity: 'info'
      };
    }
    return {
      allow: false,
      ruleId: RULE_IDS.IL10,
      reason: '高风险动作需要人工许可（IL-10）',
      severity: 'critical'
    };
  }

  // 默认拒绝：表外动作一律不放行
  return { ...DENY_UNKNOWN };
}

export default { ACTIONS, RULE_IDS, evaluate };
