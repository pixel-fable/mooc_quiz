/**
 * packages/site-icourse163/unitquiz.mjs —— 单元测验端口（工序⑥）
 *
 * 按《设计总纲》§3.2 的 IO 表落：
 *   ⑥ 单元测验：「测验与作业」→ 读规则（次数/限时）→ 勾诚信 → **交给人点开始** → 逐题作答 → **不提交**
 *
 * 纪律（三条，缺一条这端口就不该合进来）：
 *   1. submit 默认 declined → FSM 停在 awaiting-human（结构上交不出去）；
 *      仅显式 auto 模式下，页面已由人开始 + 提交前预检通过，才交给 base 提交一次
 *   2. answer / fill / verify 复用 posts.mjs 的实现（判断题按图标、选择题按原文）
 *   3. locate/read 只负责进测验页/读题，**绝不点「开始测验」**——那是不可撤销的（扣次数+开始计时）
 */
import { sleep, BASE } from './cdp.mjs';
import { createPorts, createSubmitModeReader, MIN_PACE_MS } from './ports.mjs';
import { classify } from '../core/tasks.mjs';
import { ACTIONS, RULE_IDS, createSafetyGate } from '../safety/index.mjs';
import { verifyPageIdentity } from './site.mjs';
import { TESTRUN_ACTIONS } from '../control/testrun.mjs';

/**
 * 单元测验 Permit 的任务键（grant / check / consume 三处必须用同一个键）。
 * 形如 `u1:quiz:u1q`（沿用既有 permit 测试约定）；无 cid 时退回 'unit'。
 */
export function unitQuizPermitTaskKey(task) {
  const unit = task && task.unit != null && task.unit !== '' ? String(task.unit) : '0';
  const id = task && task.cid != null && String(task.cid) !== '' ? String(task.cid) : 'unit';
  return `u${unit}:quiz:${id}`;
}

/** Permit 检查（只读）；缺 store / 抛错 / 形状不对一律 fail-closed 返回 { ok:false, reason } */
function checkPermit(store, { action, taskKey }) {
  if (!store || typeof store.check !== 'function') return { ok: false, reason: 'permit-store-missing' };
  try {
    const d = store.check({ action, taskKey });
    if (!d || typeof d !== 'object') return { ok: false, reason: 'permit-check-invalid' };
    if (d.ok !== true) return { ok: false, reason: String(d.reason || 'permit-denied') };
    if (!d.permit || typeof d.permit !== 'object') return { ok: false, reason: 'permit-evidence-missing' };
    return { ok: true, permit: { ...d.permit } };
  } catch (_) {
    return { ok: false, reason: 'permit-check-error' };
  }
}

/** Permit 一次性消费；失败不抛出、不点击，交给上层按拒绝处理 */
function consumePermit(store, { action, taskKey }) {
  if (!store || typeof store.consume !== 'function') return { ok: false, reason: 'permit-store-missing' };
  try {
    const d = store.consume({ action, taskKey });
    if (!d || typeof d !== 'object') return { ok: false, reason: 'permit-consume-invalid' };
    if (d.ok !== true) return { ok: false, reason: String(d.reason || 'permit-denied') };
    if (!d.permit || typeof d.permit !== 'object') return { ok: false, reason: 'permit-evidence-missing' };
    return { ok: true, permit: { ...d.permit } };
  } catch (_) {
    return { ok: false, reason: 'permit-consume-error' };
  }
}

/**
 * 给 base 一个「可选 Permit 前置门」的安全出口包装：
 *   - requirePermit !== true：原样返回 safetyGate（默认行为零变化）
 *   - requirePermit === true：只在 auto 单元测验提交时检查/消费 Permit，
 *     并把可信字段（requirePermit/permitOk/permit/permitTaskKey）补进安全 ctx；
 *     规则本身仍由 SafetyGate 评估，缺失/不符/过期/已用由规则拒绝（不静默放行）。
 *     消费发生在规则放行之后、真正点击之前；规则拒绝（如预检失败）时不消费。
 */
function createPermitGatedSafety({ safetyGate, permitStore, taskKeyOf, log, requirePermit }) {
  if (requirePermit !== true) return safetyGate;
  return {
    guard(action, ctx) { return safetyGate.guard(action, ctx); },
    async act(action, ctx = {}, fn) {
      const c = ctx && typeof ctx === 'object' ? ctx : {};
      const gated = action === ACTIONS.QUIZ_SUBMIT && c.submitMode === 'auto' && c.unitQuiz === true;
      if (!gated) return safetyGate.act(action, ctx, fn);

      const taskKey = taskKeyOf(c.task);
      const checked = checkPermit(permitStore, { action, taskKey });
      if (!checked.ok) {
        return safetyGate.act(action, {
          ...c,
          requirePermit: true,
          permitOk: false,
          permitReason: checked.reason,
          permitTaskKey: taskKey
        }, fn);
      }
      return safetyGate.act(action, {
        ...c,
        requirePermit: true,
        permitOk: true,
        permit: checked.permit,
        permitTaskKey: taskKey,
        nowMs: Date.now()
      }, async (decision) => {
        const consumed = consumePermit(permitStore, { action, taskKey });
        if (!consumed.ok) {
          const reason = `Permit 一次性消费失败（${consumed.reason}），拒绝自动提交（${RULE_IDS.AUTO_PERMIT_CONSUME}）`;
          log(`    单元测验：${reason}`);
          return {
            blocked: true,
            allow: false,
            action,
            ruleId: RULE_IDS.AUTO_PERMIT_CONSUME,
            reason,
            severity: 'critical'
          };
        }
        log(`    单元测验：Permit 已核验并一次性消费（${consumed.permit && consumed.permit.id ? consumed.permit.id : 'unknown'}）`);
        return fn(decision);
      });
    }
  };
}

/**
 * 把 testlist 的原始行映射成任务（纯函数，便于断言）
 * cid 必须是 testlist 里的真实 quiz id：reconcile 靠它做幂等，且 locate 靠它直达测验页
 */
export function toUnitQuizTasks(rows, units = [1]) {
  const seen = new Set();
  return rows
    .filter(r => r && units.includes(r.unit) && !seen.has(r.unit) && seen.add(r.unit))
    .map(r => ({
      unit: r.unit,
      type: 'quiz',
      kind: 'unit-quiz',
      cid: r.qid || null,
      title: String(r.title || '').slice(0, 60),
      submit: 'human'      // 红线：单元测验由人提交
    }));
}

/**
 * 盘点「测验与作业」里的 Unit Review（只读，不点进去）
 * @returns {Promise<Array>} tasks（kind='unit-quiz'，submit='human'）
 */
export async function discoverUnitQuizzes(cdp, { units = [1] } = {}) {
  await cdp.send('Page.navigate', { url: BASE + '#/learn/testlist' });
  await sleep(6000);

  const raw = await cdp.ev(`(() => {
    const out = [];
    for (const item of [].slice.call(document.querySelectorAll('.m-chapterQuizHwItem'))) {
      const titleEl = item.querySelector('.j-titleName');
      const title = titleEl ? (titleEl.innerText || '').replace(/\\s+/g, ' ').trim() : '';
      const m = title.match(/^Unit\\s*(\\d+)/i);
      if (!m) continue;
      // 只取有「前往测验」的条目（同一单元里还有「前往作业」）
      const hasQuiz = [].slice.call(item.querySelectorAll('a.j-quizBtn'))
        .some(a => (a.innerText || '').trim() === '前往测验');
      if (!hasQuiz) continue;
      // quiz id 在答卷的「查看」链接里（quizscore?id=<quizId>&aid=<attemptId>）
      const link = [].slice.call(item.querySelectorAll('a[href*="quizscore?id="]'))
        .map(a => (a.getAttribute('href') || '').match(/quizscore\\?id=(\\d+)/))
        .filter(Boolean)[0];
      out.push({ unit: Number(m[1]), qid: link ? link[1] : null, title: title.slice(0, 60) });
    }
    return JSON.stringify(out);
  })()`);

  let rows = [];
  try { rows = JSON.parse(String(raw || '[]')); } catch (_) { rows = []; }
  return toUnitQuizTasks(rows, units);
}

/**
 * 六工序端口（单元测验版）
 * 与 posts.mjs 同一契约：locate/read/answer/fill/submit/verify
 */
export function createUnitQuizPorts(cdp, {
  pace = MIN_PACE_MS,
  log = () => {},
  record = false,
  base,
  submitMode = 'manual',
  modeSource,
  safety,
  safetyGate,
  gate,
  // opt-in Permit：默认不要求（不传 permitStore / requirePermit 时行为完全不变）
  permitStore,
  requirePermit = false,
  permitTaskKey,
  // 2026-12-15 用户授权：只对当前测试账号 + 本课程 + 本次运行有效的 opt-in 授权
  // （createTestRunAuthorization() 的返回值）。不传时行为与之前完全一致。
  testRunAuth = null
} = {}) {
  if (typeof requirePermit !== 'boolean') {
    throw new TypeError(`requirePermit 只接受 boolean（收到 ${JSON.stringify(requirePermit)}）`);
  }
  const permitEnabled = requirePermit === true;
  const testRun = testRunAuth && typeof testRunAuth === 'object' && typeof testRunAuth.snapshot === 'function' ? testRunAuth : null;
  const taskKeyOf = typeof permitTaskKey === 'function' ? permitTaskKey : unitQuizPermitTaskKey;
  // 运行期可信模式源（Phase 1B2b）：优先 modeSource，未给时退回显式 submitMode。
  const submitModeReader = createSubmitModeReader({ submitMode, modeSource });
  // 危险动作唯一出口：默认接项目自己的 SafetyGate；测试可注入假 gate。
  const safetyGateImpl = safety || safetyGate || gate || createSafetyGate({
    log: ev => { if (ev && ev.type === 'safety.blocked') log(`    安全联锁拒绝（${ev.ruleId}）：${ev.reason}`); }
  });
  const BASE_URL = base || (cdp && cdp.base) || BASE;

  /** 读授权文件里的账号/课程/运行绑定（不信任任何 task payload）。 */
  function testRunContext() {
    if (!testRun) return null;
    try {
      const s = testRun.snapshot();
      if (!s || !s.ok || !s.state || !s.state.account || !s.state.course) return null;
      return { accountId: String(s.state.account.id), courseKey: String(s.state.course.key), runId: String(s.state.runId) };
    } catch (_) { return null; }
  }

  /** 实时读页面 window.webUser.id：授权账号必须与当前登录一致（不是只看文件）。 */
  async function liveAccountMatches(expectedId) {
    try {
      const raw = await cdp.ev(`JSON.stringify(window.webUser ? { id: window.webUser.id, nickName: window.webUser.nickName } : null)`);
      const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return !!(o && String(o.id) === String(expectedId));
    } catch (_) { return false; }
  }

  /** IL-07：页面身份核验；真实 cdp 有 pageIdentity() 才核验，旧假 cdp 跳过。 */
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
      return {
        ok: false,
        pageVerified: false,
        ruleId: decision.ruleId,
        reason: decision.reason,
        detail: v.reason
      };
    }
    return { ok: true, pageVerified: true, reason: v.reason };
  }

  /** IL-03：只读识别验证码/滑块；检测到就按 CAPTCHA_BYPASS 拒绝绕过并交人工。 */
  async function captchaDetected(task) {
    if (!cdp || typeof cdp.captchaState !== 'function') return false;
    let st = null;
    try { st = await cdp.captchaState(); } catch (_) { st = null; }
    if (!st || st.present !== true) return false;
    const decision = safetyGateImpl.guard(ACTIONS.CAPTCHA_BYPASS, {
      task,
      slider: st.slider === true,
      selectors: Array.isArray(st.selectors) ? st.selectors : []
    });
    log(`    检测到验证码/滑块（slider=${st.slider === true}）：按 ${decision.ruleId} 拒绝绕过，交人工（不点击求解）`);
    return true;
  }

  // base 也必须过 Permit 门：只给 unitquiz 外面加检查、base 里面绕过是不行的。
  const baseSafety = createPermitGatedSafety({
    safetyGate: safetyGateImpl,
    permitStore,
    taskKeyOf,
    log,
    requirePermit: permitEnabled
  });
  const basePorts = createPorts(cdp, { pace, log, record, safety: baseSafety, submitMode, modeSource, base });

  return {
    /** ① 定位：只进测验页（有 cid 直达；没有才回 testlist 按 Unit 找），不点开始 */
    async locate(task) {
      const idBefore = await checkPageIdentity(task, { requireCid: false });
      if (!idBefore.ok) {
        log(`    locate 失败：页面身份不符 site-changed（${idBefore.detail || idBefore.reason}）`);
        return 'missing';
      }
      if (task && task.cid) {
        // 有真实 quiz id 就直接进卷前页（不消耗次数；「开始测验」仍由人点）
        await cdp.send('Page.navigate', { url: BASE + '#/learn/quiz?id=' + task.cid });
      } else {
        await cdp.send('Page.navigate', { url: BASE + '#/learn/testlist' });
        await sleep(4000);

        const hit = await cdp.ev(`(() => {
          for (const b of [].slice.call(document.querySelectorAll('a,button,div,span'))) {
            if ((b.innerText || '').trim() !== '前往测验' || !b.getClientRects().length) continue;
            let n = b, t = '';
            for (let i = 0; i < 12 && n; i++) {
              t = (n.innerText || '').replace(/\\s+/g, ' ');
              if (/Unit\\s*${task.unit}\\b/i.test(t)) { b.click(); return 'OK'; }
              n = n.parentElement;
            }
          }
          return 'NO_TARGET';
        })()`);
        if (hit !== 'OK') { log('    locate 失败：找不到 Unit ' + task.unit + ' 的「前往测验」'); return 'missing'; }
      }

      const ok = await cdp.waitFor('(document.body.innerText||"").indexOf("开始测验")>=0 || document.querySelectorAll(".u-questionItem").length>0', 20000);
      if (!ok.ok) { log('    locate 失败：测验页没打开'); return 'missing'; }
      const idAfter = await checkPageIdentity(task, { requireCid: !!task.cid });
      if (!idAfter.ok) {
        log(`    locate 失败：页面身份不符 site-changed（${idAfter.detail || idAfter.reason}）`);
        return 'missing';
      }
      log(`    located U${task.unit} Unit Review（cid=${task.cid || '无'}）`);
      return 'found';
    },

    /** ② 可作答：只读规则 + 勾诚信；题块不在就交回人工点开始（机器绝不点） */
    async read(task) {
      if (await captchaDetected(task)) {
        log('    read：检测到验证码/滑块，停给人工（不点击、不求解）');
        return 'needsHumanStart';
      }
      const idCheck = await checkPageIdentity(task, { requireCid: !!(task && task.cid) });
      if (!idCheck.ok) {
        log(`    read：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}），停给人工`);
        return 'needsHumanStart';
      }
      // 规则横幅（次数/限时）——读到就记，读不到也继续
      const rules = String(await cdp.ev(`(() => {
        const t = document.body ? document.body.innerText : '';
        const m = t.match(/(可尝试次数|可以尝试)[^\\n]{0,40}/) || t.match(/测验限时[^\\n]{0,20}/);
        return m ? m[0] : '';
      })()`) || '');
      if (rules) log('    规则: ' + rules);

      // 勾诚信（若有）
      await cdp.ev(`(() => {
        const cb = document.querySelector('input[type=checkbox].j-agree, .j-agree input, input[type=checkbox]');
        if (cb && !cb.checked) cb.click();
        return 1;
      })()`);

      // 红线：这里绝不点「开始测验」（扣次数 + 开始计时，不可撤销）。
      // 题块已经在（说明人已经点过开始）就继续读；否则把开始权交回人。
      let info = await cdp.blockInfo();
      // 2026-12-15：只对本次测试账号/本次运行，用 opt-in 授权自动点一次「开始测验」。
      // 没有传入 testRunAuth 时这段不进入，旧的 IL-01（永远由人点）路径原样不变。
      if (!info.length && testRun) {
        const tctx = testRunContext();
        if (tctx && await liveAccountMatches(tctx.accountId)) {
          const taskKey = taskKeyOf(task);
          const clicked = await testRun.act(safetyGateImpl, {
            action: TESTRUN_ACTIONS.QUIZ_START, taskKey, ...tctx,
            note: `unit-quiz auto start U${task.unit} cid=${task.cid || ''}`
          }, async () => {
            const r = await cdp.ev(`(() => {
              const vis = e => !!(e && e.getClientRects && e.getClientRects().length);
              const txt = e => (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim();
              const dis = e => !!e.disabled || /(^|\\s)dis(on)?(abled)?(\\s|$)/.test(String(e.className || ''));
              const start = [].slice.call(document.querySelectorAll('a.j-startBtn, a.u-btn, button, a, span'))
                .find(e => vis(e) && !dis(e) && e.children.length === 0 && txt(e) === '开始测验');
              if (!start) return 'NO_START_BUTTON';
              const cb = document.querySelector('input[type=checkbox].j-agree, .j-agree input, input[type=checkbox]');
              if (cb && !cb.checked) cb.click();
              start.click();
              return 'CLICKED';
            })()`);
            return r;
          });
          if (clicked === 'CLICKED') {
            log('    单元测验：测试账号本次运行 opt-in 授权已用一次 → 已点「开始测验」（不重试）');
            const started = await cdp.waitFor('document.querySelectorAll(".u-questionItem").length>0', 20000);
            if (!started.ok) {
              log('    单元测验：点开始后题块 20s 内未出现（结果不确定，不重点，停给人工）');
              return 'needsHumanStart';
            }
            info = await cdp.blockInfo();
          } else if (clicked && clicked.blocked) {
            log(`    单元测验：自动开始被拒（${clicked.ruleId || 'TESTRUN-01'}：${clicked.reason || ''}），停给人工`);
            return 'needsHumanStart';
          } else {
            log('    单元测验：点开始未成功（' + String(clicked) + '），不重试，停给人工');
            return 'needsHumanStart';
          }
        } else if (tctx) {
          log('    单元测验：testRun 授权账号与当前页面登录不符 → 拒绝自动开始');
          return 'needsHumanStart';
        } else {
          log('    单元测验：testRun 授权文件不可读/无效 → 拒绝自动开始');
          return 'needsHumanStart';
        }
      }
      if (!info.length) {
        log('    单元测验：等人工点「开始测验」（机器绝不点）');
        return 'needsHumanStart';
      }
      const weird = info.filter(b => !b.hasBlank && b.radios === 0 && b.checks === 0);
      if (weird.length) {
        const decision = safetyGateImpl.guard(ACTIONS.QUIZ_UNKNOWN, {
          task,
          weird: weird.length,
          blocks: info.length
        });
        log('    read 未知题型：第 ' + weird.map(b => b.i + 1).join(',') + ' 题无输入控件；按 '
          + decision.ruleId + ' 暂停（不猜）');
        return 'unknownType';
      }
      return { event: 'ok', question: { blocks: info } };
    },

    /** ③④⑥ 复用随堂测验的实现（判断题按图标、选择题按原文、校验未填未选） */
    answer: basePorts.answer,
    fill: basePorts.fill,
    verify: basePorts.verify,
    fakeHeartbeat: basePorts.fakeHeartbeat,

    /**
     * ⑤ 提交：manual 永远 declined（红线）；auto 交给 base（先回读预检 → SafetyGate → 提交）。
     * 无论哪种模式，这里都绝不点「开始测验」。
     */
    async submit(task) {
      // 每次提交都重新读取运行期可信源；Worker 只在任务边界切换，本任务内保持稳定。
      const mode = submitModeReader.read();
      const idCheck = await checkPageIdentity(task, { requireCid: !!(task && task.cid) });
      if (!idCheck.ok) {
        log(`    单元测验：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}），拒绝提交（停在 awaiting-human）`);
        return 'declined';
      }
      // 单元测验端口知道自己就是单元测验：即使调用方没带 kind，也补上 kind 给 base 判定，
      // 避免 base 把它误当随堂测验。
      const unitTask = task && task.kind === 'unit-quiz'
        ? task
        : { ...(task && typeof task === 'object' ? task : {}), kind: 'unit-quiz' };

      if (mode === 'auto') {
        // 2026-12-15 用户授权的测试账号本次运行路径：外层 testrun.quiz.submit 一次性授权，
        // 消费成功后仍调用 basePorts.submit（它自带 auto + 预检 + SafetyGate + 点击一次）。
        if (testRun) {
          const tctx = testRunContext();
          if (!tctx || !(await liveAccountMatches(tctx.accountId))) {
            log('    单元测验：testRun 授权不可读或账号不符 → 拒绝自动提交（停 awaiting-human）');
            return 'declined';
          }
          const taskKey = taskKeyOf(unitTask);
          const out = await testRun.act(safetyGateImpl, {
            action: TESTRUN_ACTIONS.QUIZ_SUBMIT, taskKey, ...tctx,
            note: `unit-quiz auto submit U${task.unit} cid=${task.cid || ''}`
          }, async () => basePorts.submit(unitTask));
          if (out === 'ok' || out === 'declined') return out;
          log(`    单元测验：testRun 自动提交被拒（${out && out.ruleId ? out.ruleId : 'TESTRUN-01'}：${out && out.reason ? out.reason : ''}），停 awaiting-human`);
          return 'declined';
        }
        if (permitEnabled) {
          // 先只读检查：缺失/过期/已用/动作或任务不符 → 连 base 的预检 DOM 都不读，直接拒绝。
          const taskKey = taskKeyOf(unitTask);
          const checked = checkPermit(permitStore, { action: ACTIONS.QUIZ_SUBMIT, taskKey });
          if (!checked.ok) {
            log(`    单元测验：自动提交缺少有效 Permit（${checked.reason}），按 ${RULE_IDS.AUTO_PERMIT_REQUIRED} 拒绝，停在 awaiting-human`);
            const out = await safetyGateImpl.act(ACTIONS.QUIZ_SUBMIT, {
              task: unitTask,
              unitQuiz: true,
              submitMode: mode,
              preSubmitOk: false,
              requirePermit: true,
              permitOk: false,
              permitReason: checked.reason,
              permitTaskKey: taskKey
            }, async () => 'declined');
            if (!(out && out.blocked) && out !== 'declined') {
              log('    单元测验：Permit 门异常返回，按拒绝处理（停在 awaiting-human）');
            }
            return 'declined';
          }
        }
        // 页面未由人开始 → 没有题块 → base 的提交前预检 blocks=0 不通过 → declined 且不点击。
        // 不重试、不点开始；结果语义仍沿用 base 的确认层 / ok。
        return basePorts.submit(unitTask);
      }

      // manual：保持原红线；无论注入什么 gate，这里都不点提交。
      const out = await safetyGateImpl.act(ACTIONS.QUIZ_SUBMIT, { task, unitQuiz: true, submitMode: mode, preSubmitOk: false }, async () => {
        log('    单元测验：不自动提交，停在 awaiting-human');
        return 'declined';
      });
      if (out === 'declined' || out === 'ok') return 'declined';
      log(`    单元测验：安全联锁拒绝提交（${out && out.ruleId ? out.ruleId : 'unknown'}），停在 awaiting-human`);
      return 'declined';
    }
  };
}

export { classify };
