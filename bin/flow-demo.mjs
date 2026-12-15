/**
 * bin/flow-demo.mjs —— 三层框架的离线演示（不碰浏览器、不碰真账号）
 *
 *   Reconcile（还剩什么） → FSM（走到哪） → Middleware（怎么安全地做）
 *
 * 跑：node bin/flow-demo.mjs
 * 输出：每个任务的状态迁移 + 事件流 + 最终报表
 */

import { runPipeline } from '../packages/core/runner.mjs';
import { taskKey } from '../packages/core/reconcile.mjs';

// 假课程：2 个单元，每单元 1 随堂测验 + 1 视频；再加 1 个单元测验和 1 个未知题型
const tasks = [
  { unit: 1, type: 'quiz', cid: 'q1', title: '随堂测验 A', submit: 'machine' },
  { unit: 1, type: 'video', cid: 'v1', title: '视频 A' },
  { unit: 1, type: 'quiz', cid: 'q2', title: '单元测验', submit: 'human' },
  { unit: 2, type: 'quiz', cid: 'q3', title: '随堂测验（没见过的题型）', submit: 'machine' },
  { unit: 2, type: 'doc', cid: 'd1', title: '文档 A' }
];

const events = [];
let videoTries = 0;

/** 假端口：只实现"这一步会发生什么"，不做任何 IO */
const ports = {
  locate: t => (t.cid ? 'found' : 'missing'),
  read: t => (t.cid === 'q3' ? 'unknownType' : { event: 'ok', question: { stem: '示例题干', options: ['A', 'B'] } }),
  answer: () => ({ event: 'ok', answer: 'B' }),
  fill: () => 'ok',
  submit: () => 'ok',
  verify: () => 'ok',
  play: () => {
    videoTries++;
    if (videoTries === 1) throw new Error('视频卡住（演示重试）');
    return 'ok';
  }
};

const report = await runPipeline({
  tasks,
  state: {},                       // 换成 state.json 就能断点续跑
  policy: { submitUnitQuiz: 'human', retries: 1, pace: 0 },
  ports,
  onEvent: e => events.push(e)
});

// ---- 打印 ----
console.log('\n=== 事件流（秒级横切）===');
for (const e of events) {
  const tag = e.type.padEnd(11);
  const what = e.step ? `${e.step}` : '';
  const extra = e.message ? `  ${e.message}` : (e.ms != null ? `  ${e.ms}ms` : '');
  console.log(`  ${tag} ${String(e.task || '').padEnd(10)} ${what}${extra}`);
}

console.log('\n=== 任务终态（分钟级状态机）===');
for (const r of report.results) {
  const path = r.history.map(h => h.from).join(' → ') + ' → ' + r.state;
  console.log(`  ${r.state.padEnd(15)} ${taskKey(r.task).padEnd(10)} ${path}`);
}

console.log('\n=== 报表 ===');
console.log(`  total=${report.total}  done=${report.done}  awaiting-human=${report.awaitingHuman}  paused=${report.paused}  failed=${report.failed}  skippedDone=${report.skippedDone}`);
console.log(`  ok=${report.ok}`);
console.log('  状态里写回了：' + Object.keys(report.state.done).join(', '));

// 再跑一轮（同一个 state）→ 已完成的不会再做 = 断点续跑的最小证明
const again = await runPipeline({ tasks, state: report.state, policy: { submitUnitQuiz: 'human' }, ports, onEvent: () => {} });
console.log(`\n=== 第二轮（拿第一轮的 state）===`);
console.log(`  本次要做：${again.total} 个（第一轮做完 ${report.total - again.total} 个）`);
