/**
 * packages/core/pipeline.test.mjs —— 三层框架的离线测试（0 依赖，毫秒级）
 * 跑：node packages/core/pipeline.test.mjs
 */
import { start, transition, isTerminal, IllegalTransition } from './flow.mjs';
import { compose, retry, pace } from './middleware.mjs';
import { reconcile, markDone, taskKey } from './reconcile.mjs';
import { runPipeline, driveTask } from './runner.mjs';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
}
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

console.log('\n[1] 状态机：正常工序');
{
  let m = start('quiz');
  eq('起点是 locate', m.step, 'locate');
  for (const ev of ['found', 'ok', 'ok', 'ok', 'ok', 'ok']) m = transition(m, ev);
  eq('六步后到 done', m.step, 'done');
  ok('history 有 6 条', m.history.length === 6, m.history.length);
  ok('done 是终态', isTerminal(m));
}

console.log('\n[2] 状态机：单元测验交给人');
{
  let m = start('quiz');
  for (const ev of ['found', 'ok', 'ok', 'ok']) m = transition(m, ev);
  eq('停在 submit', m.step, 'submit');
  m = transition(m, 'ok', { humanSubmit: true });
  eq('不交给人就直接 awaiting-human', m.step, 'awaiting-human');
  ok('awaiting-human 是终态', isTerminal(m));
}

console.log('\n[3] 状态机：未知题型 / 非法迁移');
{
  let m = start('quiz');
  m = transition(m, 'found');
  m = transition(m, 'unknownType');
  eq('未知题型 → paused（响亮，不静默）', m.step, 'paused');

  let t = null;
  try { transition(start('quiz'), 'ok'); } catch (e) { t = e; }
  ok('locate 收到 ok 必须抛错', t instanceof IllegalTransition, t && t.message);
  let t2 = null;
  try { transition(start('media'), 'found'); } catch (e) { t2 = e; }
  ok('play 之前不接受 verify 之类事件', t2 === null); // found 合法：locate→play
}

console.log('\n[4] 媒体流程');
{
  let m = start('media');
  for (const ev of ['found', 'ok', 'ok']) m = transition(m, ev);
  eq('locate → play → verify → done', m.step, 'done');
}

console.log('\n[5] 中间件：洋葱顺序 + 重试');
{
  const order = [];
  const chain = compose([
    async (c, next) => { order.push('a-in'); await next(); order.push('a-out'); },
    async (c, next) => { order.push('b-in'); await next(); order.push('b-out'); }
  ]);
  await chain({}, async () => { order.push('body'); });
  eq('洋葱进出顺序', order, ['a-in', 'b-in', 'body', 'b-out', 'a-out']);

  let calls = 0;
  const r = compose([retry(2)])({}, async () => {
    calls++;
    if (calls < 3) throw new Error('抖一下');
    return 'ok';
  });
  eq('第 3 次成功', await r, 'ok');
  eq('总共调 3 次', calls, 3);

  let slept = 0;
  await compose([pace(5, async ms => { slept += ms; })])({}, async () => 'x');
  eq('pace 调用了 sleep', slept, 5);
}

console.log('\n[6] 对账：优先级 / 跳过已完成 / maxPerRun');
{
  const tasks = [
    { unit: 2, type: 'doc', cid: 'c2' },
    { unit: 1, type: 'video', cid: 'v1' },
    { unit: 1, type: 'quiz', cid: 'q1' },
    { unit: 1, type: 'doc', cid: 'd1' }
  ];
  const r = reconcile({ tasks });
  eq('测验排在视频前', r.next.type, 'quiz');
  eq('顺序：u1 quiz → u1 video → u1 doc → u2 doc', r.pending.map(t => taskKey(t)), ['u1:quiz:q1', 'u1:video:v1', 'u1:doc:d1', 'u2:doc:c2']);

  const st = markDone({}, tasks[2]);
  const r2 = reconcile({ tasks, state: st });
  eq('已完成的被跳过', r2.next.type, 'video');
  eq('skippedDone 计数', r2.skippedDone, 1);

  const r3 = reconcile({ tasks, policy: { maxPerRun: 2 } });
  eq('maxPerRun 截断', r3.pending.length, 2);
}

console.log('\n[7] 端到端：假端口跑 3 个任务');
{
  const events = [];
  const tasks = [
    { unit: 1, type: 'quiz', cid: 'q1', submit: 'machine' },   // 随堂：机器交 → done
    { unit: 2, type: 'quiz', cid: 'q2', submit: 'human' },     // 单元：人交 → awaiting-human
    { unit: 1, type: 'video', cid: 'v1' }                      // 视频：第一次卡住，重试后 done
  ];
  let playCalls = 0;
  const ports = {
    locate: () => 'found',
    read: () => 'ok',
    answer: () => ({ event: 'ok', answer: 'B' }),
    fill: () => 'ok',
    submit: () => 'ok',
    verify: () => 'ok',
    play: () => { if (++playCalls === 1) throw new Error('视频卡住'); return 'ok'; }
  };

  const rep = await runPipeline({
    tasks,
    state: {},
    policy: { submitUnitQuiz: 'human', retries: 1 },
    ports,
    onEvent: e => events.push(e)
  });

  eq('总数', rep.total, 3);
  eq('done 2 个（随堂 + 视频重试后）', rep.done, 2);
  eq('awaiting-human 1 个', rep.awaitingHuman, 1);
  eq('failed 0 个', rep.failed, 0);
  ok('ok=true', rep.ok === true);
  ok('状态写回了 awaiting-human', !!rep.state.done['u2:quiz:q2'], Object.keys(rep.state.done));
  ok('视频重试了 1 次', playCalls === 2, playCalls);
  ok('事件里能看到 step.error', events.some(e => e.type === 'step.error'), events.map(e => e.type).slice(0, 6));
}

console.log('\n[8] 失败要响亮：fill mismatch → failed');
{
  const rep = await runPipeline({
    tasks: [{ unit: 1, type: 'quiz', cid: 'q1' }],
    state: {},
    policy: {},
    ports: { locate: () => 'found', read: () => 'ok', answer: () => 'ok', fill: () => 'mismatch' }
  });
  eq('failed 1 个', rep.failed, 1);
  eq('ok=false', rep.ok, false);
  const last = rep.results[0].history[rep.results[0].history.length - 1];
  eq('最后一条迁移是 fill→failed', last.to, 'failed');
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
