/**
 * tests/observer.test.mjs —— 完成矩阵（packages/core/observer.mjs）的断言
 *
 * 守的规矩：
 *   1. 矩阵只吃 task.start / task.end / step.error，不吃 step.ok（不然一个任务会被数多次）
 *   2. 只看终态，不自造状态；`running` 只表示“还没收到 task.end”
 *   3. 同一个 key 收两次 task.end 不改判定（重跑是正常的），只发 warn
 *   4. 矩阵里不出现 learned（契约 §1.2：它是弱信号，不是完成判定）
 *   5. 真跑 runPipeline 一次，事件流能直接喂 observer（不改 runner 一行）
 *
 * 跑：node tests/observer.test.mjs
 */
import { createObserver, parseTaskKey, KIND_LABEL } from '../../packages/core/observer.mjs';
import { runPipeline, driveTask } from '../../packages/core/runner.mjs';

let pass = 0, fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}  ${extra == null ? '' : extra}`); }
}

console.log('\n[1] parseTaskKey：认 reconcile.mjs 的 taskKey 形状');
{
  eq('u1:discuss:1322373681', parseTaskKey('u1:discuss:1322373681'), { unit: 1, kind: 'discuss', cid: '1322373681' });
  eq('u3:video:无 cid', parseTaskKey('u3:video'), { unit: 3, kind: 'video', cid: '' });
  eq('脏输入不炸', parseTaskKey(null), { unit: null, kind: '', cid: '' });
}

console.log('\n[2] 只吃三种事件：step.ok 不许进矩阵');
{
  let t = 1000;
  const warnings = [];
  const ob = createObserver({ now: () => (t += 10), warn: m => warnings.push(m) });
  ob.onEvent({ type: 'task.start', task: 'u1:discuss:111', flow: 'media', unit: 1, kind: 'discuss' });
  ob.onEvent({ type: 'step.start', step: 'locate', task: 'u1:discuss:111' });
  ob.onEvent({ type: 'step.ok', step: 'locate', task: 'u1:discuss:111' });
  eq('step.ok 被忽略（矩阵里只有 1 个任务）', ob.matrix().total, 1);
  ob.onEvent({ type: 'task.end', task: 'u1:discuss:111', state: 'done' });
  const m = ob.matrix();
  eq('task.end 后 state=done', m.rows[0].state, 'done');
  eq('计数：done=1', m.byState.done, 1);
  ok('耗时被算出来（>0）', m.rows[0].ms > 0, m.rows[0].ms);
}

console.log('\n[3] 重复 task.end 不改判定，只 warn');
{
  const warnings = [];
  const ob = createObserver({ warn: m => warnings.push(m) });
  ob.onEvent({ type: 'task.start', task: 'u2:video:222', flow: 'media', unit: 2, kind: 'video' });
  ob.onEvent({ type: 'task.end', task: 'u2:video:222', state: 'failed' });
  ob.onEvent({ type: 'task.end', task: 'u2:video:222', state: 'done' });
  eq('后到的 done 覆盖前端（runner 只会发一次，重复说明上游改了）', ob.matrix().rows[0].state, 'done');
  ok('重复时说了话', warnings.length === 1, warnings.join(' | '));
}

console.log('\n[4] 完成矩阵：按 (unit, kind) 汇总，终态四栏 + 进行中');
{
  const ob = createObserver();
  let n = 0;
  const feed = (unit, kind, state) => {
    const key = `u${unit}:${kind}:${unit}${kind}${++n}`;   // 每行一个独立 key（cid 不同）
    ob.onEvent({ type: 'task.start', task: key, flow: 'quiz', unit, kind });
    ob.onEvent({ type: 'task.end', task: key, state });
  };
  feed(1, 'lesson-quiz', 'done');
  feed(1, 'lesson-quiz', 'failed');
  feed(1, 'discuss', 'done');
  feed(2, 'video', 'done');
  feed(2, 'doc', 'awaiting-human');
  feed(3, 'quiz', 'paused');
  ob.onEvent({ type: 'task.start', task: 'u3:discuss:333', flow: 'media', unit: 3, kind: 'discuss' });  // 还在跑
  ob.onEvent({ type: 'step.error', step: 'play', task: 'u3:discuss:333', message: 'stalled:no-editor' });

  const m = ob.matrix();
  eq('总数 7', m.total, 7);
  eq('终态计数', [m.byState.done, m.byState.failed, m.byState.paused, m.byState['awaiting-human'], m.byState.running], [3, 1, 1, 1, 1]);
  const u1 = m.grid.find(g => g.unit === 1);
  const u1quiz = u1.kinds.find(k => k.kind === 'lesson-quiz');
  eq('U1 随堂测验：1 完成 1 失败', [u1quiz.done, u1quiz.failed, u1quiz.total], [1, 1, 2]);
  eq('U2 只有 video 和 doc 两栏', m.grid.find(g => g.unit === 2).kinds.map(k => k.kind), ['doc', 'video']);
  eq('byKind.discuss 汇总（含还在跑的）', m.byKind.discuss, { done: 1, 'awaiting-human': 0, paused: 0, failed: 0, running: 1, total: 2 });
  ok('失败归因挂在任务行上', m.rows.find(r => r.key === 'u3:discuss:333').errors[0].includes('no-editor'));
  ok('byState.failed=1 → ok() 为 false', ob.ok() === false);
}

console.log('\n[5] 渲染：中文列名 + 不出现 learned');
{
  const ob = createObserver();
  ob.onEvent({ type: 'task.start', task: 'u1:lesson-quiz:9', flow: 'quiz', unit: 1, kind: 'lesson-quiz' });
  ob.onEvent({ type: 'task.end', task: 'u1:lesson-quiz:9', state: 'done' });
  const s = ob.render();
  ok('表头有「完成」「失败」', /完成/.test(s) && /失败/.test(s), s.split('\n')[0]);
  ok('类型列用中文（随堂测验）', s.includes('随堂测验'), s);
  ok('渲染结果里没有 learned', !/learned/.test(s));
  ok('KIND_LABEL 覆盖讨论/互评', !!KIND_LABEL.discuss && !!KIND_LABEL.review);
}

console.log('\n[6] 真喂 runPipeline：observer 不改 runner 一行就能用');
{
  const ob = createObserver();
  const tasks = [
    { unit: 1, type: 'quiz', kind: 'lesson-quiz', cid: 'q1', title: 'A', learned: false, submit: 'machine' },
    { unit: 1, type: 'video', kind: 'video', cid: 'v1', title: 'B', learned: true, submit: 'machine' }
  ];
  // 假端口：quiz 走到 done；video 的 play 返回 stalled
  const ports = {
    async locate() { return 'found'; },
    async read() { return { event: 'ok', question: { blocks: [{ i: 0, hasBlank: true, radios: 0, checks: 0, icons: [] }] } }; },
    async answer() { return { event: 'ok', answer: { items: [{ i: 0, type: 'completion', text: 'x' }], unresolved: [] } }; },
    async fill() { return 'ok'; },
    async submit() { return 'ok'; },
    async verify(t) { return t.type === 'video' ? 'mismatch' : 'ok'; },
    async play() { return { event: 'stalled', value: { reason: 'no-duration' } }; }
  };
  const report = await runPipeline({ tasks, ports, policy: { pace: 0, retries: 0 }, onEvent: ob.onEvent });
  eq('管线跑完 2 个任务', report.total, 2);
  const m = ob.matrix();
  eq('observer 收到 2 条', m.total, 2);
  eq('quiz 完成、video 失败', [m.byState.done, m.byState.failed], [1, 1]);
  ok('矩阵里没有 learned 字段', !JSON.stringify(m).includes('learned'));
  ok('渲染能出来且带两个任务', ob.render().includes('u1:quiz:q1') && ob.render().includes('u1:video:v1'));
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败断言:', failures.join('; ')); process.exitCode = 1; }
else console.log('全部通过（0 浏览器）');
