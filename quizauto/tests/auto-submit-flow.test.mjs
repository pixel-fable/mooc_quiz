/**
 * tests/auto-submit-flow.test.mjs —— Phase 3B 自动提交后继续 verify（0 浏览器离线）
 *
 * 守住任务卡 §3：
 *   1. bin/mooc.mjs 把 CLI submitMode 作为可信 policy 字段传给 framework
 *      （默认与 controller 两条路径都生效）；
 *   2. needsHumanSubmit(task, policy)：policy.submitMode==='auto' 且
 *      task.kind==='unit-quiz' 时返回 false；其他情况保持原判断；
 *   3. manual 单元测验：submit ok → awaiting-human；随堂 machine 仍 verify/done；
 *   4. auto 单元测验：submit ok → verify → done；
 *   5. auto 下提交端口 declined / 预检失败 → awaiting-human，不 verify；
 *   6. auto 策略不能放行未开始（read=needsHumanStart）/预检失败（3A 端口配合）；
 *   7. 不自动开始（无「开始测验」点击）；
 *   8. isIrreversibleTask 对 auto 单元测验仍为 true；
 *   9. task payload 不能伪造 submitMode / autoSubmit。
 *
 * 跑：node tests/auto-submit-flow.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { needsHumanSubmit, driveTask } from '../../packages/core/runner.mjs';
import { createUnitQuizPorts } from '../../packages/site-icourse163/unitquiz.mjs';
import { isIrreversibleTask, prepareControllerTasks } from '../../packages/control/worker.mjs';
import { createJournal, createController } from '../../packages/control/index.mjs';
import { runFramework } from '../../bin/mooc.mjs';

let pass = 0, fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}${extra == null ? '' : `  ${extra}`}`); }
}

const unitTask = (extra = {}) => ({
  unit: 1, type: 'quiz', kind: 'unit-quiz', cid: 'u1q', title: 'Unit 1', submit: 'human', ...extra
});
const lessonTask = (extra = {}) => ({
  unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'l1q', title: 'Lesson 1', submit: 'machine', ...extra
});

/** 假端口：形状与真端口一致；测试按需覆盖 submit/verify 等 */
function quizPorts(overrides = {}) {
  return {
    locate: () => 'found',
    read: () => 'ok',
    answer: () => ({ event: 'ok', answer: 'A' }),
    fill: () => 'ok',
    submit: () => 'ok',
    verify: () => 'ok',
    ...overrides
  };
}
const lastHistory = r => r.history[r.history.length - 1];
const startClicks = exprs => exprs.filter(e => /开始测验|开始答题|j-startBtn|j-agreeCt|#agreeCheck/.test(e)).length;
const submitClicks = exprs => exprs.filter(e => e.includes('NO_SUBMIT')).length;

console.log('\n[1] needsHumanSubmit：auto 只对可信 policy + 单元测验放开');
{
  eq('默认 policy（manual）：单元测验仍等人', needsHumanSubmit(unitTask(), {}), true);
  eq('manual policy：单元测验仍等人', needsHumanSubmit(unitTask(), { submitMode: 'manual', submitUnitQuiz: 'human' }), true);
  eq('manual policy submitUnitQuiz=machine 但 task.submit=human → 仍等人',
    needsHumanSubmit(unitTask(), { submitMode: 'manual', submitUnitQuiz: 'machine' }), true);
  eq('auto + unit-quiz → 不等人（允许继续 verify）',
    needsHumanSubmit(unitTask(), { submitMode: 'auto', submitUnitQuiz: 'human' }), false);
  eq('auto 只放 unit-quiz：随堂 human 仍等人',
    needsHumanSubmit(lessonTask({ submit: 'human' }), { submitMode: 'auto' }), true);
  eq('auto 随堂 machine 仍机器交',
    needsHumanSubmit(lessonTask(), { submitMode: 'auto' }), false);
  eq('auto 非 unit-quiz（缺 kind）human 仍等人',
    needsHumanSubmit({ unit: 1, type: 'quiz', submit: 'human' }, { submitMode: 'auto' }), true);
  eq('policy submitMode 非法（AUTO）不放开',
    needsHumanSubmit(unitTask(), { submitMode: 'AUTO' }), true);

  const t = unitTask();
  needsHumanSubmit(t, { submitMode: 'auto' });
  eq('needsHumanSubmit 不改写 task.submit', t.submit, 'human');
}

console.log('\n[2] task payload 不能伪造 submitMode / autoSubmit');
{
  eq('task.submitMode=auto + 默认 policy → 仍等人',
    needsHumanSubmit(unitTask({ submitMode: 'auto' }), {}), true);
  eq('task.autoSubmit=true + manual policy → 仍等人',
    needsHumanSubmit(unitTask({ autoSubmit: true }), { submitMode: 'manual' }), true);
  eq('manual policy + 双伪造 → 仍等人',
    needsHumanSubmit(unitTask({ submitMode: 'auto', autoSubmit: true }), { submitMode: 'manual' }), true);

  // driveTask 全链路：manual + 伪造 payload + 端口 submit ok → 停 awaiting-human、不 verify
  let verifyCalls = 0;
  const r = await driveTask({
    task: unitTask({ submitMode: 'auto', autoSubmit: true }),
    policy: { submitMode: 'manual' },
    ports: quizPorts({ verify: () => { verifyCalls++; return 'ok'; } })
  });
  eq('driveTask manual + 伪造 payload → awaiting-human', r.state, 'awaiting-human');
  eq('driveTask manual + 伪造 payload：verify 0 次', verifyCalls, 0);
  eq('driveTask manual 最后一步 submit→awaiting-human',
    [lastHistory(r).from, lastHistory(r).event, lastHistory(r).to], ['submit', 'ok', 'awaiting-human']);
}

console.log('\n[3] driveTask 状态机：manual 停下 / auto 继续 verify→done');
{
  let verifyCalls = 0;
  const manual = await driveTask({
    task: unitTask(),
    policy: {},
    ports: quizPorts({ verify: () => { verifyCalls++; return 'ok'; } })
  });
  eq('manual 单元测验 submit ok → awaiting-human', manual.state, 'awaiting-human');
  eq('manual 单元测验不调用 verify', verifyCalls, 0);
  eq('manual 最后一步 submit→awaiting-human',
    [lastHistory(manual).from, lastHistory(manual).event, lastHistory(manual).to], ['submit', 'ok', 'awaiting-human']);

  let verifyCalls2 = 0;
  const auto = await driveTask({
    task: unitTask(),
    policy: { submitMode: 'auto' },
    ports: quizPorts({ verify: () => { verifyCalls2++; return 'ok'; } })
  });
  eq('auto + 可信 policy 单元测验 submit ok → verify → done', auto.state, 'done');
  eq('auto 单元测验 verify 1 次', verifyCalls2, 1);
  ok('auto history 含 submit→verify 与 verify→done',
    auto.history.some(h => h.from === 'submit' && h.to === 'verify')
    && auto.history.some(h => h.from === 'verify' && h.to === 'done'),
    JSON.stringify(auto.history));

  let verifyCalls3 = 0;
  const declined = await driveTask({
    task: unitTask(),
    policy: { submitMode: 'auto' },
    ports: quizPorts({ submit: () => 'declined', verify: () => { verifyCalls3++; return 'ok'; } })
  });
  eq('auto + submit declined → awaiting-human', declined.state, 'awaiting-human');
  eq('auto + submit declined 不 verify', verifyCalls3, 0);
  eq('auto declined 最后一步 submit→awaiting-human',
    [lastHistory(declined).from, lastHistory(declined).event, lastHistory(declined).to], ['submit', 'declined', 'awaiting-human']);

  let verifyCalls4 = 0;
  const failed = await driveTask({
    task: unitTask(),
    policy: { submitMode: 'auto' },
    ports: quizPorts({ verify: () => { verifyCalls4++; return 'mismatch'; } })
  });
  eq('auto + verify mismatch → failed', failed.state, 'failed');
  eq('auto + verify mismatch 只调用 verify 1 次', verifyCalls4, 1);
}

console.log('\n[4] 随堂 machine 行为不变（manual / auto 都 verify→done）');
{
  for (const mode of ['manual', 'auto']) {
    let verifyCalls = 0;
    const r = await driveTask({
      task: lessonTask(),
      policy: { submitMode: mode },
      ports: quizPorts({ verify: () => { verifyCalls++; return 'ok'; } })
    });
    eq(`${mode} 随堂 machine → done`, r.state, 'done');
    eq(`${mode} 随堂 machine verify 1 次`, verifyCalls, 1);
  }
}

console.log('\n[5] auto 策略不能放行未开始（3A 端口 read=needsHumanStart）');
{
  const exprs = [];
  const cdp = {
    async send() { return {}; },
    async ev(expr) { exprs.push(expr); return 1; },
    async waitFor() { return { ok: true }; },
    async blockInfo() { return []; },
    async clickText() { return 'OK'; },
    async rows() { return []; }
  };
  const logs = [];
  const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
  let submitCalls = 0;
  let verifyCalls = 0;
  const ports = {
    ...uq,
    submit: (...a) => { submitCalls++; return uq.submit(...a); },
    verify: (...a) => { verifyCalls++; return uq.verify(...a); }
  };
  const r = await driveTask({
    task: unitTask(),
    policy: { submitMode: 'auto' },
    ports
  });
  eq('auto 未开卷（无题块）→ awaiting-human', r.state, 'awaiting-human');
  eq('auto 未开卷：last ready→awaiting-human',
    [lastHistory(r).from, lastHistory(r).event, lastHistory(r).to], ['ready', 'needsHumanStart', 'awaiting-human']);
  eq('auto 未开卷：submit 0 次', submitCalls, 0);
  eq('auto 未开卷：verify 0 次', verifyCalls, 0);
  eq('auto 未开卷：没有任何「开始测验」点击表达式', startClicks(exprs), 0);
  ok('auto 未开卷：日志说明等人工开始', logs.some(l => /等人工点/.test(l)), logs.join(' | '));
}

console.log('\n[6] auto 策略不能跳过预检：3A 端口预检失败 → declined → awaiting-human');
{
  const exprs = [];
  const cdp = {
    async ev(expr) {
      exprs.push(expr);
      if (expr.includes('missFill') && expr.includes('u-questionItem')) {
        return JSON.stringify({ blocks: 1, missFill: 1, missPick: 0 });
      }
      if (expr.includes('NO_SUBMIT')) return 'OK';
      if (expr.includes('NO_CONFIRM')) return 'NO_MODAL';
      return 1;
    },
    async waitFor() { return { ok: true }; },
    async send() { return {}; },
    async clickText() { return 'OK'; },
    async rows() { return []; },
    async blockInfo() { return []; }
  };
  const logs = [];
  const uq = createUnitQuizPorts(cdp, { pace: 0, submitMode: 'auto', log: (...a) => logs.push(a.join(' ')) });
  let verifyCalls = 0;
  const r = await driveTask({
    task: unitTask(),
    policy: { submitMode: 'auto' },
    ports: {
      locate: () => 'found',
      read: () => ({ event: 'ok', question: { blocks: [{ i: 0 }] } }),
      answer: () => ({ event: 'ok', answer: 'A' }),
      fill: () => 'ok',
      submit: () => uq.submit(unitTask()),
      verify: () => { verifyCalls++; return 'ok'; }
    }
  });
  eq('auto + 预检失败：declined → awaiting-human', r.state, 'awaiting-human');
  eq('auto + 预检失败：0 次提交点击', submitClicks(exprs), 0);
  eq('auto + 预检失败：不 verify', verifyCalls, 0);
  eq('auto + 预检失败：最后一步 submit(declined)→awaiting-human',
    [lastHistory(r).from, lastHistory(r).event, lastHistory(r).to], ['submit', 'declined', 'awaiting-human']);
  ok('auto + 预检失败：日志写明预检未通过', logs.some(l => /预检未通过/.test(l)), logs.join(' | '));
  ok('auto + 预检失败：日志带 AUTO-03 ruleId', logs.some(l => /AUTO-03/.test(l)), logs.join(' | '));
  eq('auto + 预检失败：没有任何「开始测验」点击表达式', startClicks(exprs), 0);
}

console.log('\n[7] isIrreversibleTask：auto 单元测验仍不可逆');
{
  eq('isIrreversibleTask auto 单元测验 → true', isIrreversibleTask(unitTask(), { submitMode: 'auto' }), true);
  eq('isIrreversibleTask manual 单元测验 → true', isIrreversibleTask(unitTask(), { submitMode: 'manual' }), true);
  eq('isIrreversibleTask auto 随堂 machine → false', isIrreversibleTask(lessonTask(), { submitMode: 'auto' }), false);

  const prepAuto = prepareControllerTasks({ tasks: [unitTask()], policy: { submitMode: 'auto' } });
  eq('prepareControllerTasks auto 单元测验 pending=1', prepAuto.pending.length, 1);
  eq('prepareControllerTasks auto 单元测验 irreversible=true', prepAuto.pending[0].irreversible, true);
  const prepManual = prepareControllerTasks({ tasks: [unitTask()], policy: { submitMode: 'manual' } });
  eq('prepareControllerTasks manual 单元测验 irreversible=true', prepManual.pending[0].irreversible, true);
}

console.log('\n[8] CLI/framework 接线：默认与 controller 两条路径都传可信 submitMode');
{
  const temps = [];
  const tempDir = prefix => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; };
  const course = {
    name: '测试课程（离线）',
    config: {
      baseUrl: 'http://127.0.0.1:1/not-used',
      courseKey: 'TEST',
      policy: { submitUnitQuiz: 'human', pace: 0, maxPerRun: 99 }
    }
  };
  function depsFor({ tasks, ports, root, seen }) {
    return {
      connect: async () => ({ close() {} }),
      discover: async () => tasks.map(t => ({ ...t })),
      discoverUnitQuizzes: async () => tasks.map(t => ({ ...t })),
      createPorts: (cdp, opts) => { if (seen) seen.push({ port: 'ports', ...opts }); return ports; },
      createUnitQuizPorts: (cdp, opts) => { if (seen) seen.push({ port: 'unitquiz', ...opts }); return ports; },
      createJournal: options => createJournal({ ...options, runsDir: path.join(root, 'runs') }),
      createController: options => createController({ ...options, warn: () => {} }),
      createObserver: () => ({ onEvent() {}, ok() { return true; }, render() { return ''; } })
    };
  }

  // 默认路径：auto → submit ok → verify → done
  const rootA = tempDir('auto-flow-default-auto-');
  const seenA = [];
  const reportA = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootA, 'state.json'), submitMode: 'auto', course,
    deps: depsFor({ tasks: [unitTask()], ports: quizPorts(), root: rootA, seen: seenA })
  });
  eq('默认路径 auto：report.done=1', reportA.done, 1);
  eq('默认路径 auto：report.awaitingHuman=0', reportA.awaitingHuman, 0);
  eq('默认路径 auto：results[0].state=done', reportA.results[0].state, 'done');
  eq('默认路径 auto：ports 收到 submitMode=auto', seenA[0] && seenA[0].submitMode, 'auto');

  // 默认路径：manual（默认）→ awaiting-human；task payload 伪造无效
  const rootB = tempDir('auto-flow-default-manual-');
  const seenB = [];
  const reportB = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootB, 'state.json'), course,
    deps: depsFor({
      tasks: [unitTask({ submitMode: 'auto', autoSubmit: true })],
      ports: quizPorts(), root: rootB, seen: seenB
    })
  });
  eq('默认路径 manual：report.awaitingHuman=1', reportB.awaitingHuman, 1);
  eq('默认路径 manual：report.done=0', reportB.done, 0);
  eq('默认路径 manual + 伪造 payload：results[0].state=awaiting-human', reportB.results[0].state, 'awaiting-human');
  eq('默认路径 manual：ports 收到 submitMode=manual（不读 task）', seenB[0] && seenB[0].submitMode, 'manual');

  // controller 路径：auto → done
  const rootC = tempDir('auto-flow-controller-auto-');
  const seenC = [];
  const reportC = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootC, 'state.json'), submitMode: 'auto', course,
    controller: true,
    deps: depsFor({ tasks: [unitTask()], ports: quizPorts(), root: rootC, seen: seenC })
  });
  eq('controller 路径 auto：report.done=1', reportC.done, 1);
  eq('controller 路径 auto：report.awaitingHuman=0', reportC.awaitingHuman, 0);
  eq('controller 路径 auto：results[0].state=done', reportC.results[0].state, 'done');
  eq('controller 路径 auto：ports 收到 submitMode=auto', seenC[0] && seenC[0].submitMode, 'auto');
  ok('controller 路径 auto：确实走了 controller', !!(reportC.controller && reportC.controller.runId),
    JSON.stringify(reportC.controller));

  // controller 路径：manual → awaiting-human
  const rootD = tempDir('auto-flow-controller-manual-');
  const reportD = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootD, 'state.json'), course,
    controller: true,
    deps: depsFor({ tasks: [unitTask()], ports: quizPorts(), root: rootD })
  });
  eq('controller 路径 manual：report.awaitingHuman=1', reportD.awaitingHuman, 1);
  eq('controller 路径 manual：report.done=0', reportD.done, 0);
  eq('controller 路径 manual：results[0].state=awaiting-human', reportD.results[0].state, 'awaiting-human');

  // controller 路径：auto + 端口 declined → awaiting-human（不 verify）
  const rootE = tempDir('auto-flow-controller-declined-');
  let verifyCalls = 0;
  const reportE = await runFramework({
    units: [1], max: 1, dry: false, pace: 0, task: 'unit-quiz',
    stateFile: path.join(rootE, 'state.json'), submitMode: 'auto', course,
    controller: true,
    deps: depsFor({
      tasks: [unitTask()],
      ports: quizPorts({ submit: () => 'declined', verify: () => { verifyCalls++; return 'ok'; } }),
      root: rootE
    })
  });
  eq('controller 路径 auto + declined：report.awaitingHuman=1', reportE.awaitingHuman, 1);
  eq('controller 路径 auto + declined：report.done=0', reportE.done, 0);
  eq('controller 路径 auto + declined：verify 0 次', verifyCalls, 0);

  for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器；manual 停 awaiting-human / 显式 auto 继续 verify）');
}
