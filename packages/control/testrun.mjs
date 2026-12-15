/**
 * packages/control/testrun.mjs —— 测试账号 / 本次运行专用的 opt-in 授权（ADR-0014）
 *
 * 用户 2026-12-15 最新授权：仅当前登录的测试账号 + 本课程 + 本次运行，可以自动开始/提交
 * 单元测验与课程考试；每个任务每个动作只用一次；失败/结果不确定不重试。
 *
 * 设计：
 *   - 授权文件（JSON，落盘）绑定 account.id / course.key+tid / runId / allowedActions / expiresAt；
 *   - 每次使用都重新读文件并校验；通过 SafetyGate 的 testrun.* 规则后，在真正动作前
 *     **一次性消费**（uses["action|taskKey"] += 1，原子写回），第二次必拒；
 *   - 传进 SafetyGate 的对象带进程内 Symbol 封条 TEST_RUN_SEAL；普通/伪造对象一律被规则拒绝；
 *   - 旧的 quiz.start/IL-01、quiz.submit/IL-02 规则完全没改。
 *
 * 本模块不做任何页面点击；点击由 caller 的 fn 完成。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_RUN_SEAL } from '../safety/rules.mjs';

export const TESTRUN_ACTIONS = Object.freeze({
  QUIZ_START: 'testrun.quiz.start',
  QUIZ_SUBMIT: 'testrun.quiz.submit',
  EXAM_START: 'testrun.exam.start',
  EXAM_SUBMIT: 'testrun.exam.submit'
});
export const ALL_TESTRUN_ACTIONS = Object.freeze(Object.values(TESTRUN_ACTIONS));
export const TESTRUN_KIND = 'mooc-test-account-run';

function toMs(now) {
  try {
    const v = typeof now === 'function' ? now() : now;
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const ms = Date.parse(String(v));
    return Number.isFinite(ms) ? ms : Date.now();
  } catch (_) { return Date.now(); }
}
function iso(ms) { return new Date(ms).toISOString(); }
function writeAtomic(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}
export function sha256Hex(v) {
  return crypto.createHash('sha256').update(String(v == null ? '' : v)).digest('hex');
}

/**
 * 写一份“本次运行”授权文件。已存在则拒绝覆盖（一次性授权不能被脚本重写刷新）。
 * @returns {{ok:boolean, file?:string, reason?:string, state?:object}}
 */
export function grantTestRunAuthorization({
  file, accountId, nickname = '', courseKey, courseTid = '', runId,
  allowedActions = ALL_TESTRUN_ACTIONS, grantedBy = 'user', grantedVia = '', sourcePath = '', ttlMs = 8 * 3600 * 1000,
  now = () => new Date(), overwrite = false
} = {}) {
  if (!file) return { ok: false, reason: 'missing-file' };
  if (!accountId || !courseKey || !runId) return { ok: false, reason: 'missing-account-course-run' };
  const filePath = path.resolve(String(file));
  if (fs.existsSync(filePath) && overwrite !== true) return { ok: false, reason: 'already-exists', file: filePath };
  const ms = toMs(now);
  const actions = Array.from(new Set((Array.isArray(allowedActions) ? allowedActions : []).map(String)))
    .filter(a => ALL_TESTRUN_ACTIONS.includes(a));
  if (!actions.length) return { ok: false, reason: 'no-allowed-actions' };
  let sourceSha256 = '';
  if (sourcePath) { try { sourceSha256 = sha256Hex(fs.readFileSync(sourcePath, 'utf8')); } catch (_) { sourceSha256 = ''; } }
  const state = {
    version: 1,
    kind: TESTRUN_KIND,
    authorizationId: 'testrun-' + ms.toString(36) + '-' + crypto.randomBytes(4).toString('hex'),
    grantedBy: String(grantedBy || 'user'),
    grantedVia: String(grantedVia || ''),
    grantedAt: iso(ms),
    expiresAt: iso(ms + (Number(ttlMs) > 0 ? Number(ttlMs) : 8 * 3600 * 1000)),
    account: { id: String(accountId), nickname: String(nickname || '') },
    course: { key: String(courseKey), tid: String(courseTid || '') },
    runId: String(runId),
    allowedActions: actions,
    maxUsesPerTaskAction: 1,
    source: { path: String(sourcePath || ''), sha256: sourceSha256 },
    uses: {},
    history: []
  };
  try { writeAtomic(filePath, state); } catch (e) { return { ok: false, reason: 'write-failed', error: String(e && e.message || e) }; }
  return { ok: true, file: filePath, state };
}

/**
 * @param {{file:string, now?:()=>any, maxUsesPerTaskAction?:number}} opts
 */
export function createTestRunAuthorization({ file, now = () => new Date(), maxUsesPerTaskAction = 1 } = {}) {
  if (!file) throw new Error('createTestRunAuthorization: file 必填');
  const filePath = path.resolve(String(file));
  const maxUses = Number.isFinite(Number(maxUsesPerTaskAction)) && Number(maxUsesPerTaskAction) > 0 ? Number(maxUsesPerTaskAction) : 1;

  function load() {
    let st;
    try { st = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); }
    catch (e) { return { ok: false, reason: 'auth-unreadable' }; }
    if (!st || st.kind !== TESTRUN_KIND || !st.authorizationId) return { ok: false, reason: 'auth-invalid' };
    if (!st.account || !st.account.id || !st.course || !st.course.key || !st.runId) return { ok: false, reason: 'auth-incomplete' };
    if (st.revokedAt) return { ok: false, reason: 'revoked' };
    return { ok: true, state: st };
  }

  function sealed(st) {
    return Object.freeze({
      seal: TEST_RUN_SEAL,
      kind: TESTRUN_KIND,
      authorizationId: st.authorizationId,
      accountId: st.account.id,
      courseKey: st.course.key,
      courseTid: st.course.tid || '',
      runId: st.runId,
      allowedActions: Object.freeze(st.allowedActions.slice()),
      expiresAt: st.expiresAt
    });
  }

  function check({ action, taskKey, accountId, courseKey, runId } = {}) {
    const l = load();
    if (!l.ok) return { ok: false, reason: l.reason };
    const st = l.state;
    const ms = toMs(now);
    if (!st.expiresAt || !(Date.parse(st.expiresAt) > ms)) return { ok: false, reason: 'expired' };
    if (!Array.isArray(st.allowedActions) || !st.allowedActions.includes(action)) return { ok: false, reason: 'action-not-allowed' };
    if (!accountId || !courseKey || !runId) return { ok: false, reason: 'context-missing' };
    if (String(accountId) !== st.account.id) return { ok: false, reason: 'account-mismatch' };
    if (String(courseKey) !== st.course.key) return { ok: false, reason: 'course-mismatch' };
    if (String(runId) !== st.runId) return { ok: false, reason: 'run-mismatch' };
    if (!taskKey) return { ok: false, reason: 'task-key-missing' };
    const key = String(action) + '|' + String(taskKey);
    const used = Number(st.uses && st.uses[key]) || 0;
    if (used >= maxUses) return { ok: false, reason: 'already-used' };
    return { ok: true, key, used, remaining: maxUses - used, permit: sealed(st), state: st };
  }

  function consume({ action, taskKey, accountId, courseKey, runId, note = '' } = {}) {
    const c = check({ action, taskKey, accountId, courseKey, runId });
    if (!c.ok) return c;
    const st = c.state;
    const ms = toMs(now);
    st.uses = st.uses && typeof st.uses === 'object' ? st.uses : {};
    st.uses[c.key] = c.used + 1;
    st.history = Array.isArray(st.history) ? st.history : [];
    st.history.push({ at: iso(ms), action, taskKey, uses: st.uses[c.key], note: String(note || '') });
    if (st.history.length > 500) st.history = st.history.slice(st.history.length - 500);
    st.updatedAt = iso(ms);
    try { writeAtomic(filePath, st); }
    catch (e) { return { ok: false, reason: 'persist-failed', error: String(e && e.message || e) }; }
    return { ok: true, key: c.key, uses: st.uses[c.key], permit: sealed(st) };
  }

  const blocked = (reason, action, taskKey) => ({
    blocked: true, allow: false, action, taskKey: taskKey || '', ruleId: 'TESTRUN-01', reason, severity: 'critical'
  });

  /**
   * 通过同一个 SafetyGate 执行一次受控动作：授权校验 → gate.act（testrun.* 规则）→ 一次性消费 → fn。
   * @param {{act:Function, guard?:Function}} gate SafetyGate 实例
   * @param {{action:string, taskKey:string, accountId:string, courseKey:string, runId:string, note?:string}} ctx
   * @param {Function} fn 真正动作（只在授权有效且消费成功时执行）
   */
  async function act(gate, { action, taskKey, accountId, courseKey, runId, note = '' } = {}, fn) {
    const c = check({ action, taskKey, accountId, courseKey, runId });
    if (!c.ok) {
      return blocked(`测试运行授权拒绝（${c.reason}）`, action, taskKey);
    }
    const nowMs = toMs(now);
    return gate.act(action, {
      testRunPermit: c.permit, permitOk: true, accountId, courseKey, runId, taskKey, nowMs
    }, async (decision) => {
      const used = consume({ action, taskKey, accountId, courseKey, runId, note });
      if (!used.ok) return blocked(`测试运行授权一次性消费失败（${used.reason}）`, action, taskKey);
      return fn ? fn(decision, used) : used;
    });
  }

  function snapshot() {
    const l = load();
    if (!l.ok) return { ok: false, reason: l.reason, file: filePath };
    return { ok: true, file: filePath, state: { ...l.state, uses: { ...(l.state.uses || {}) } } };
  }

  return { file: filePath, check, consume, act, snapshot, load };
}

export default { TESTRUN_ACTIONS, ALL_TESTRUN_ACTIONS, grantTestRunAuthorization, createTestRunAuthorization };
