/**
 * mooc-runner.test.js —— 测 32-mooc-runner.js 的纯逻辑部分（不需要浏览器）
 *
 * 覆盖最容易错的三件事：
 *   1) 按题号取答案（本项目 answer_bank.json 是位置组织的）
 *   2) 按题干文本取答案（题库按文本组织时优先命中）
 *   3) 判断题 T/F → 选项字母的映射，选择题字母 → 选项
 *
 * 跑法：node tests/mooc-runner.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = __dirname;
const src = path.join(root, '..', 'src');

// 最小宿主：runner 只用到 window / document（answerOf 不碰 document）
global.window = global;
global.document = { querySelectorAll: () => [], querySelector: () => null, documentElement: { contains: () => true } };
global.location = { href: 'https://www.icourse163.org/learn/x#/learn/quiz?id=1' };

const load = file => new Function(fs.readFileSync(path.join(src, file), 'utf8'))();
load('00-core.js');
load('20-question-bank.js');
load('25-option-resolver.js');

const QA = global.QuizAutomation;
assert.ok(QA && QA.util, 'core 未加载');

// Humanizer 需要真实 DOM，这里替身掉（本测试不点任何东西）
QA.Humanizer = class {
  constructor() {}
  async click() { return true; }
};

load('32-mooc-runner.js');
assert.strictEqual(typeof QA.MoocRunner, 'function', 'MoocRunner 未注册');
assert.strictEqual(typeof QA.startMooc, 'function', 'startMooc 未注册');

console.log('PASS  runner 已注册');

/* ---------------- ① 按题号取答案 ---------------- */

const r1 = new QA.MoocRunner({
  byNumber: { '1': 'C', '11': 'T', '13': 'F', '16': 'evenly spread' },
  config: { answerDelay: [0, 0], stepDelay: [0, 0], fillDelay: [0, 0] }
});

assert.deepStrictEqual(r1.answerOf({ no: 1, text: '任意题干' }), { answers: ['C'], source: 'number' });
assert.deepStrictEqual(r1.answerOf({ no: 11, text: '判断题' }).answers, ['T']);
assert.deepStrictEqual(r1.answerOf({ no: 13, text: '判断题' }).answers, ['F']);
assert.deepStrictEqual(r1.answerOf({ no: 16, text: '填空题' }).answers, ['evenly spread']);
assert.strictEqual(r1.answerOf({ no: 99, text: '没有这题' }), null, '不存在的题号应返回 null');
console.log('PASS  按题号取答案（含 T/F、含空格填空）');

/* ---------------- ② 题干文本优先于题号 ---------------- */

const r2 = new QA.MoocRunner({
  data: { '据真实题干取到的题': 'B' },
  byNumber: { '1': 'D' },
  config: { answerDelay: [0, 0] }
});
const byText = r2.answerOf({ no: 1, text: '据真实题干取到的题' });
assert.strictEqual(byText.source, 'text', '题库按文本组织时应优先走文本');
assert.deepStrictEqual(byText.answers, ['B']);
// 文本没命中 → 回落到题号
const fallback = r2.answerOf({ no: 1, text: '题库里没有的题干' });
assert.strictEqual(fallback.source, 'number');
assert.deepStrictEqual(fallback.answers, ['D']);
console.log('PASS  文本优先、题号兜底');

/* ---------------- ③ 判断题 / 选择题的选项映射 ---------------- */

const resolver = new QA.OptionResolver({});

// 判断题：把语义写进 text（T/F），value 是字母
const judgeOpts = [
  { index: 0, letter: 'A', text: 'T', value: 'A', disabled: false },
  { index: 1, letter: 'B', text: 'F', value: 'B', disabled: false }
];
assert.deepStrictEqual(resolver.pick(judgeOpts, ['T']).map(o => o.letter), ['A'], 'T 应落到 A');
assert.deepStrictEqual(resolver.pick(judgeOpts, ['F']).map(o => o.letter), ['B'], 'F 应落到 B');

// 选择题：题库给字母，value === target 直接 1 分
const choiceOpts = ['A', 'B', 'C', 'D'].map((L, i) => ({ index: i, letter: L, text: '选项' + L, value: L, disabled: false }));
assert.deepStrictEqual(resolver.pick(choiceOpts, ['C']).map(o => o.letter), ['C']);
assert.deepStrictEqual(resolver.pick(choiceOpts, ['D']).map(o => o.letter), ['D']);
console.log('PASS  判断 T/F 与选择字母映射');

/* ---------------- ④ 受控输入框必须用原型 setter ---------------- */

// 模拟 React/Vue：实例上自带 value setter，会吞掉普通赋值
const inputProto = {
  get value() { return this._native || ''; },
  set value(v) { this._native = v; }
};
global.HTMLInputElement = function HTMLInputElement() {};
global.HTMLInputElement.prototype = inputProto;
global.HTMLTextAreaElement = function HTMLTextAreaElement() {};
global.HTMLTextAreaElement.prototype = inputProto;

const r4 = new QA.MoocRunner({ config: { fillDelay: [0, 0] } });
const fakeInput = Object.create(inputProto);
Object.defineProperty(fakeInput, 'value', {
  get() { return this._hijacked || ''; },
  set() { this._hijacked = 'HIJACKED'; }   // 普通赋值被劫持
});

r4.setNativeValue(fakeInput, 'evenly spread');

// 关键断言：写入走的是原型 setter，没被实例 setter 劫持
assert.strictEqual(fakeInput._native, 'evenly spread', '应走原型 setter');
assert.strictEqual(fakeInput._hijacked, undefined, '实例 setter 不应被触发');
console.log('PASS  受控输入框走原型 setter（绕开实例 value 劫持）');

console.log('\n全部通过');
