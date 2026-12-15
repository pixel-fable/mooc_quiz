'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = globalThis;
const root = path.resolve(__dirname, '..');
for (const file of ['00-core.js', '10-humanizer.js', '20-question-bank.js', '27-answer-providers.js', '25-option-resolver.js', '35-hud.js', '38-plugin-policy.js', '40-engine.js']) {
  vm.runInThisContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), { filename: file });
}

const QA = globalThis.QuizAutomation;
const assert = require('assert');

(async () => {
  const bank = new QA.QuestionBank({
    '多选题': 'ABD',
    '判断题': 'Y',
    '单选题': 'B'
  });
  const provider = new QA.BankProvider(bank);
  const multi = await provider.resolve({ question: { text: '多选题' }, options: [] });
  assert.deepStrictEqual(multi.answers, ['A', 'B', 'D']);
  const judge = await provider.resolve({ question: { text: '判断题' }, options: [] });
  assert.deepStrictEqual(judge.answers, ['Y']);
  assert.strictEqual(await provider.resolve({ question: { text: '没有的题' }, options: [] }), null);

  const resolver = new QA.OptionResolver();
  const options = ['A', 'B', 'C', 'D'].map((value, index) => ({
    text: String.fromCharCode(65 + index) + '. 选项',
    value: value,
    disabled: false
  }));
  assert.deepStrictEqual(resolver.pick(options, multi.answers).map(o => o.value), ['A', 'B', 'D']);

  const events = [];
  const fakeEngine = {
    config: { hud: true },
    on: (name, fn) => { events.push([name, typeof fn]); return () => {}; },
    off: () => {},
    status: () => ({ state: 'running' }),
    report: () => ({ ok: true }),
    log: () => {},
    stop: () => {}
  };
  const policy = new QA.PluginPolicy({ allowElevated: false, allowedPlugins: ['good'], allowStop: true });
  const readOnly = policy.restrict(fakeEngine, policy.inspect({ name: 'good', capabilities: ['events'] }, {}));
  readOnly.on('answer', () => {});
  assert.strictEqual(events.length, 1);
  assert.throws(() => { readOnly.resolver = {}; }, /may not mutate|not available/);
  assert.throws(() => policy.inspect({ name: 'not-allowed' }, {}), /allowedPlugins/);
  const elevatedGate = new QA.PluginPolicy({ allowElevated: false, allowedPlugins: ['bad'] });
  assert.throws(() => elevatedGate.inspect({ name: 'bad', elevated: true }, {}), /allowElevated/);

  const elevatedPolicy = new QA.PluginPolicy({ allowElevated: true, allowedPlugins: [] });
  const elevated = elevatedPolicy.restrict(fakeEngine, elevatedPolicy.inspect({ name: 'core-plugin', elevated: true }, {}));
  assert.strictEqual(elevated, fakeEngine);

  const fakeAdapter = {
    getQuestion: () => null,
    getOptions: () => [],
    signature: () => '',
    snapshot: () => null,
    hasChanged: () => false,
    findNext: () => null,
    isSubmit: () => false,
    isBlockingModal: () => null
  };
  const engine = new QA.Engine({
    adapter: fakeAdapter,
    data: {},
    hud: false,
    preset: 'fast',
    config: { pluginPolicy: { allowElevated: false, allowedPlugins: [] } }
  });
  assert.throws(() => engine.use({
    name: 'bad-mutator',
    install(scope) { scope.resolver = {}; }
  }), /may not mutate|not available/);
  let observed = false;
  engine.use({
    name: 'good-events',
    install(scope) { scope.on('answer', () => { observed = true; }); }
  });
  engine.emit('answer', {});
  assert.strictEqual(observed, true);
  assert.throws(() => engine.use({ name: 'elevated-try', elevated: true, install() {} }), /allowElevated/);

  console.log('PASS provider/policy tests');
})().catch(err => {
  console.error(err);
  process.exit(1);
});
