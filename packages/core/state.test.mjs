/**
 * packages/core/state.test.mjs —— 断点 + 盘点（离线，毫秒级）
 * 跑：node packages/core/state.test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadState, saveState, checkpoint, pending, emptyState } from './state.mjs';
import { classify, buildTasks, unknownTypes } from './tasks.mjs';

let pass = 0, fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ❌ ' + n + (e === undefined ? '' : ' → ' + JSON.stringify(e))); } };
const eq = (n, g, w) => ok(n, JSON.stringify(g) === JSON.stringify(w), { g, w });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
const file = path.join(dir, 'state.json');

console.log('\n[1] 空状态 / 坏文件都不抛');
{
  const s = loadState(file);
  eq('文件不存在 → 空状态', s.done, {});
  fs.writeFileSync(file, '{坏掉', 'utf8');
  const s2 = loadState(file);
  eq('坏文件 → 空状态', s2.done, {});
  eq('version 归一', s2.version, 1);
}

console.log('\n[2] 写读往返 + 原子写不留临时文件');
{
  let s = emptyState();
  s = checkpoint(s, 'u1:quiz:1', { state: 'done' });
  s = checkpoint(s, 'u1:video:2', { state: 'awaiting-human' });
  saveState(s, file);
  const back = loadState(file);
  eq('两条记录', Object.keys(back.done).sort(), ['u1:quiz:1', 'u1:video:2']);
  eq('状态保真', back.done['u1:video:2'].state, 'awaiting-human');
  ok('有时间戳', !!back.done['u1:quiz:1'].at);
  eq('无残留临时文件', fs.readdirSync(dir).filter(n => n.includes('.tmp-')).length, 0);
}

console.log('\n[3] checkpoint 不改入参（纯函数）');
{
  const a = emptyState();
  const b = checkpoint(a, 'x', { state: 'done' });
  eq('原对象没变', Object.keys(a.done).length, 0);
  eq('新对象有记录', Object.keys(b.done).length, 1);
}

console.log('\n[4] pending：还剩哪些');
{
  const s = { version: 1, done: { 'a:1': { at: 't' } }, updatedAt: 't' };
  eq('已完成的剔除', pending(s, ['a:1', 'b:2']), ['b:2']);
}

console.log('\n[5] classify：认得出、认不出都要响亮');
{
  eq('测验', classify('测验：Spot Dictation'), 'quiz');
  eq('Unit Review', classify('Unit Review（Unit 1）'), 'quiz');
  eq('视频', classify('视频：Meet for the First Time'), 'video');
  eq('Video Story', classify('Video Story'), 'video');
  eq('文档', classify('文档：Script.pdf'), 'doc');
  eq('讨论', classify('讨论区'), 'discuss');
  eq('互评', classify('互评作业'), 'review');
  eq('认不出 → unknown', classify('随便一行'), 'unknown');
  eq('空 → unknown', classify(''), 'unknown');
}

console.log('\n[6] buildTasks / unknownTypes');
{
  const tasks = buildTasks(2, [
    { cid: '1', t: '测验：Unit 2' },
    { cid: '2', t: '视频：X' },
    { cid: '3', t: '莫名一行' },
    { cid: '' }
  ]);
  eq('无 cid 的被丢掉', tasks.length, 3);
  eq('类型正确', tasks.map(t => t.type), ['quiz', 'video', 'unknown']);
  eq('unit 是数字', tasks[0].unit, 2);
  eq('unknown 单独报', Object.keys(unknownTypes(tasks)).length, 1);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
