/**
 * packages/core/index.test.mjs —— 入口冒烟测试
 *
 * 防的是这一类错：index.mjs 再导出了 flow.mjs 里不存在的名字（曾把 STEPS 当导出），
 * 结果 `import ... from './index.mjs'` 直接 SyntaxError，而单元测试只 import 子模块，发现不了。
 */
import * as core from './index.mjs';

let pass = 0, fail = 0;
const fails = [];
const ok = (label, cond, extra) => {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; fails.push(label); console.log(`  ❌ ${label} ${extra ?? ''}`); }
};

console.log('[1] index.mjs 能加载且导出齐全');
ok('默认导出可访问', core != null);
for (const name of ['resolve', 'RESOLVERS', 'start', 'transition', 'isTerminal', 'QUIZ_STEPS', 'MEDIA_STEPS', 'TERMINAL',
                    'compose', 'pace', 'retry', 'events', 'reconcile', 'markDone', 'taskKey',
                    'runPipeline', 'driveTask', 'flowOf', 'needsHumanSubmit', 'createRunner']) {
  ok(`导出 ${name}`, typeof core[name] !== 'undefined', typeof core[name]);
}

console.log('\n[2] 关键形状');
ok('QUIZ_STEPS 是数组', Array.isArray(core.QUIZ_STEPS), typeof core.QUIZ_STEPS);
ok('QUIZ_STEPS 首项是 locate', core.QUIZ_STEPS && core.QUIZ_STEPS[0] === 'locate');
ok('RESOLVERS 有 4 种题型', core.RESOLVERS && Object.keys(core.RESOLVERS).length === 4);
ok('TERMINAL 含 done', core.TERMINAL && core.TERMINAL.has('done'));

console.log('\n[3] 端到端形状（假端口，不碰浏览器）');
{
  const calls = [];
  const ports = {
    locate: () => { calls.push('locate'); return 'found'; },
    read: () => { calls.push('read'); return { event: 'ok', question: { blocks: [] } }; },
    answer: () => { calls.push('answer'); return { event: 'ok', answer: { items: [] } }; },
    fill: () => { calls.push('fill'); return 'ok'; },
    submit: () => { calls.push('submit'); return 'ok'; },
    verify: () => { calls.push('verify'); return 'ok'; }
  };
  const r = await core.driveTask({ task: { unit: 1, type: 'quiz', cid: 'x', submit: 'machine' }, ports, policy: {} });
  ok('状态机走完到 done', r.state === 'done', r.state);
  ok('六道工序都执行了', calls.join(',') === 'locate,read,answer,fill,submit,verify', calls.join(','));
}

console.log('\n[4] 人交语义：submit 成功后进 awaiting-human');
{
  const ports = {
    locate: () => 'found', read: () => 'ok', answer: () => 'ok',
    fill: () => 'ok', submit: () => 'ok', verify: () => 'ok'
  };
  const r = await core.driveTask({ task: { unit: 3, type: 'quiz', cid: 'y' }, ports, policy: { submitUnitQuiz: 'human' } });
  ok('单元测验停在 awaiting-human', r.state === 'awaiting-human', r.state);
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败项:', fails.join('; ')); process.exitCode = 1; }
else console.log('全部通过（入口可加载 + 六工序齐全 + 人交语义）');
