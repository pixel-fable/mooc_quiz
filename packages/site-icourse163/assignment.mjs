/**
 * packages/site-icourse163/assignment.mjs —— 单元作业（书面/口头）能力端口（fail-closed 骨架）
 *
 * 2026-12-15 assignment-cap 有限检索结论：
 *   - 本仓与旧桌面 MOOC 归档里**没有**「书面/口头单元作业」的自动填写/附件上传/提交实现。
 *     旧 quizauto 的 zip、quiz_auto_runner.js、35-quiz-lite.js 只把作业页当「非随堂测验」挡掉；
 *     `_ref/hwklr`（Apache-2.0）只把作业当客观题测验，无附件/主观题提交。
 *   - 本文件只使用已真机核实过的「页面外壳」事实，不写任何未核实的作答/上传/提交选择器。
 *
 * 真机来源（本仓）：
 *   - 作业详情路由 `#/learn/hw?id=<hwId>`：docs/04_解释/平台事实_icourse163.md:381（H2）
 *   - 列表入口 `.u-quizHwListItem` 内 `a.j-quizBtn`，文本「前往作业」：
 *     平台事实_icourse163.md:99（S15）；_探针/g0_review_state.json:9-16；_探针/b2_testlist_hw.js
 *   - 阶段条 `.j-jd` / 阶段页签 `.jdtab`（提交作业/互评作业/自评作业/查看成绩）：
 *     _探针/g0_review_state.json:13-20；平台事实_icourse163.md:382-385（H3/H4）
 *
 * 明确未知（禁止猜）：作业正文输入框、附件上传控件、提交/确认按钮、提交成功回读。
 * 所以本端口：
 *   locate  → found | missing（只读，不导航、不点击）
 *   compose → awaiting-human | missing（绝不写 DOM、绝不上传）
 *   submit  → declined（永远不点击；不看 task.live/submitMode/permit）
 *   verify  → mismatch（没有可核实的平台回读，绝不把「未知」当 ok）
 *
 * 端口接口对齐 features/assignment.submit.json（locate/compose/submit/verify）。
 */

export const ASSIGNMENT_CAPABILITY_ID = 'assignment.submit';

/** 只包含已真机核实的页面外壳选择器（不是作答/提交选择器）。 */
export const OBSERVED_SHELL_SELECTORS = Object.freeze({
  entryRow: '.u-quizHwListItem',
  entryButton: 'a.j-quizBtn',
  stageBar: '.j-jd',
  stageTab: '.jdtab'
});

/** 文档化的事实来源与未验证项，供诊断/报告使用。 */
export const ASSIGNMENT_FACTS = Object.freeze({
  verified: Object.freeze([
    'route: #/learn/hw?id=<hwId> (平台事实 H2, 真机 M-19)',
    'entry: .u-quizHwListItem > a.j-quizBtn 文本「前往作业」(S15 / g0_review_state)',
    'stage: .j-jd / .jdtab 阶段条 (H3/H4 / g0_review_state)'
  ]),
  unknown: Object.freeze([
    'compose: 正文输入框/附件上传控件',
    'submit: 提交与确认按钮',
    'verify: 提交成功后的平台回读/成绩页字段'
  ]),
  noReusableImplementation: Object.freeze([
    'quizauto/src/35-quiz-lite.js:4040-4051 明确不碰单元作业',
    '旧桌面 MOOC 的 quiz-automation-{public,private}.zip / quiz_auto_runner.js 无作业提交实现',
    '_ref/hwklr (Apache-2.0) 的作业仅按客观题测验处理，无附件/主观题提交'
  ])
});

const HW_ROUTE_RE = /#\/learn\/hw\?[^#]*\bid=\d+/;
const TESTLIST_ROUTE_RE = /#\/learn\/testlist(?:$|[?#])/;

/** 当前 hash/URL 是否是作业详情页（只认已核实的路由形状）。 */
export function isAssignmentHash(hashOrUrl) {
  const s = String(hashOrUrl || '');
  return HW_ROUTE_RE.test(s);
}

/** 当前 hash/URL 是否是「测验与作业」列表页（只认已核实路由）。 */
export function isTestListHash(hashOrUrl) {
  const s = String(hashOrUrl || '');
  return TESTLIST_ROUTE_RE.test(s);
}

/** 阶段页签文案 → 粗分类（仅用于诊断，不用于判定当前阶段）。 */
export function classifyStageLabel(label) {
  const t = String(label || '').replace(/\s+/g, ' ').trim();
  if (!t) return 'unknown';
  if (/训练/.test(t)) return 'review-training';
  if (/自评/.test(t)) return 'self-review';
  if (/互评/.test(t)) return 'peer-review';
  if (/成绩/.test(t)) return 'grade';
  if (/提交/.test(t)) return 'submit';
  return 'unknown';
}

/**
 * 纯函数：把只读页面外壳快照判成状态。
 * 只要不是「可确认的作业详情页 + 阶段条」就按 missing；确认后也停在 awaiting-human，
 * 因为填写/上传/提交都需要人工或未来有证据的实现。
 *
 * @param {{url?:string, hash?:string, hasStageBar?:boolean, tabs?:string[], entryRows?:number}} snapshot
 * @returns {{state:'awaiting-human'|'missing', reason:string, stages?:string[], tabs?:string[]}}
 */
export function classifyAssignmentPage(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const url = String(snap.url || '');
  const hash = String(snap.hash || (url.includes('#') ? '#' + url.slice(url.indexOf('#') + 1) : url));
  if (isAssignmentHash(hash) || isAssignmentHash(url)) {
    if (snap.hasStageBar !== true) return { state: 'missing', reason: 'stage-bar-not-found' };
    const tabs = Array.isArray(snap.tabs) ? snap.tabs.map(t => String(t).replace(/\s+/g, ' ').trim()).filter(Boolean) : [];
    if (!tabs.length) return { state: 'missing', reason: 'stage-tabs-not-found' };
    const stages = [...new Set(tabs.map(classifyStageLabel))];
    return { state: 'awaiting-human', reason: 'human-compose-required', stages, tabs };
  }
  if (isTestListHash(hash) || isTestListHash(url)) {
    const n = Number(snap.entryRows);
    if (Number.isFinite(n) && n > 0) return { state: 'missing', reason: 'assignment-entry-found-needs-navigation', entryRows: n };
    return { state: 'missing', reason: 'assignment-entry-not-found' };
  }
  return { state: 'missing', reason: 'not-assignment-detail' };
}

/**
 * 只读页面外壳探针。只查询已核实的选择器；不点击、不输入、不导航。
 * 入口行统计只在「测验与作业」列表页有意义，放进来是为了报告「入口在/不在」。
 */
const READ_ASSIGNMENT_SHELL = `JSON.stringify((() => {
  const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
  let entryRows = 0;
  try {
    entryRows = [].slice.call(document.querySelectorAll('.u-quizHwListItem'))
      .filter(function (r) { return /前往作业/.test(r.innerText || ''); }).length;
  } catch (_) {}
  return {
    url: String(location.href || ''),
    hash: String(location.hash || ''),
    hasStageBar: !!document.querySelector('.j-jd'),
    tabs: [].slice.call(document.querySelectorAll('.jdtab')).map(function (e) { return clean(e.innerText); }).filter(Boolean),
    entryRows: entryRows,
    pageTextPresent: /提交答案/.test(document.body && document.body.innerText || '')
  };
})())`;

/** 只读读取页面外壳；任何异常都归类成明确失败原因。 */
async function readShell(cdp) {
  if (!cdp || typeof cdp.ev !== 'function') {
    return { ok: false, reason: 'cdp-unavailable', snapshot: null };
  }
  let raw;
  try {
    raw = await cdp.ev(READ_ASSIGNMENT_SHELL);
  } catch (e) {
    return { ok: false, reason: 'page-read-failed', detail: String((e && e.message) || e), snapshot: null };
  }
  let snap = raw;
  if (typeof raw === 'string') {
    try {
      snap = JSON.parse(raw);
    } catch (_) {
      return { ok: false, reason: 'snapshot-unparseable', snapshot: null };
    }
  }
  if (!snap || typeof snap !== 'object') {
    return { ok: false, reason: 'snapshot-invalid', snapshot: null };
  }
  return { ok: true, reason: '', snapshot: snap };
}

/**
 * 创建作业能力端口。不接收任何放行开关：`live`/`submitMode`/`permit` 都打不开自动提交。
 * @param {object} cdp 需要 `ev(expr)`（只读调用）
 * @param {{log?:Function}} [opts]
 */
export function createAssignmentPorts(cdp, { log = () => {} } = {}) {
  /** 只读诊断；返回明确状态与原因，不把未知当成功。 */
  async function diagnose() {
    const read = await readShell(cdp);
    const base = {
      capability: ASSIGNMENT_CAPABILITY_ID,
      autoSubmit: false,
      sources: ASSIGNMENT_FACTS
    };
    if (!read.ok) {
      log(`    作业诊断：页面外壳读不出（${read.reason}）→ missing`);
      const out = { ...base, state: 'missing', reason: read.reason, next: 'human-inspect-page' };
      if (read.detail) out.detail = read.detail;
      return out;
    }
    const judged = classifyAssignmentPage(read.snapshot);
    if (judged.state === 'awaiting-human') {
      log(`    作业诊断：已到作业详情页（阶段页签 ${judged.tabs.length} 个）→ awaiting-human（不自动填写/提交）`);
      return {
        ...base,
        state: judged.state,
        reason: judged.reason,
        next: 'human-compose-and-submit',
        stages: judged.stages,
        tabs: judged.tabs,
        page: read.snapshot
      };
    }
    log(`    作业诊断：${judged.reason} → missing`);
    const out = {
      ...base,
      state: judged.state,
      reason: judged.reason,
      next: judged.reason === 'assignment-entry-found-needs-navigation' ? 'human-open-assignment-detail' : 'human-provide-assignment-detail',
      page: read.snapshot
    };
    if (judged.entryRows !== undefined) out.entryRows = judged.entryRows;
    return out;
  }

  return {
    /** 只读诊断（额外方法，不参与四步接口）。 */
    diagnose,

    /** ① 定位：只在当前页是已核实的作业详情外壳时 found；不导航、不点击。 */
    async locate() {
      const d = await diagnose();
      return d.state === 'awaiting-human' ? 'found' : 'missing';
    },

    /**
     * ② 填写：没有核实过的正文/附件控件与内容来源，永远交给人工。
     * 不写 DOM、不调用 Input.insertText、不上传。
     */
    async compose() {
      const d = await diagnose();
      if (d.state === 'missing') return 'missing';
      log('    作业填写：无已核实的填写/上传实现，停在 awaiting-human（不写 DOM）');
      return 'awaiting-human';
    },

    /**
     * ③ 提交：永远 declined。即使调用方伪造 task.live / submitMode=auto / permit，
     * 也不读页面、不点任何按钮。
     */
    async submit() {
      log('    作业提交：未验证的提交实现，永远 declined（不点击、不重试）');
      return 'declined';
    },

    /**
     * ④ 校验：没有可核实的平台成功回读（如「已提交/成绩」字段）→ mismatch。
     * 即使页面文本出现「提交答案/已提交」，也不据此判 ok。
     */
    async verify() {
      return {
        event: 'mismatch',
        value: {
          ok: false,
          reason: 'no-verified-platform-evidence',
          next: 'awaiting-human',
          capability: ASSIGNMENT_CAPABILITY_ID
        }
      };
    }
  };
}

export default { createAssignmentPorts };
