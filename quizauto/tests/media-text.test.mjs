/**
 * quizauto/tests/media-text.test.mjs —— media.harvest / text.* 适配骨架（离线，假 runner）
 *
 * 守住：
 *   - 规格与 definitions.mjs / features/*.json 对齐（steps / hosts / evidence.kind / required）；
 *   - 成功路径：只经注入 runner，输入归一化，output/evidence 原样带出；
 *   - 缺工具 / 无 runner / 工具声明不可用 → blocked（tool-missing / no-runner），不调用 runner；
 *   - 异常按契约四类（retryable / wait / human / fatal）分类；
 *   - 成功但缺证据 / 空产物 / 非法证据 → failed，绝不伪造产物或证据；
 *   - 静态护栏：本模块不 import fs/child_process，不直接 spawn/exec。
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createMediaTextAdapter,
  classifyMediaTextFailure,
  MEDIA_TEXT_CAPABILITY_IDS,
  MEDIA_TEXT_SPECS,
  FAILURE_KINDS
} from '../../packages/capabilities/media-text.mjs';
import { DEFAULT_CAPABILITIES } from '../../packages/capabilities/definitions.mjs';
import { loadFeatureCards } from '../../packages/capabilities/registry.mjs';

let pass = 0, fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}${extra == null ? '' : '  ' + extra}`); }
}

const modulePath = fileURLToPath(new URL('../../packages/capabilities/media-text.mjs', import.meta.url));

console.log('\n[1] 规格与能力契约/功能卡对齐');
{
  eq('能力 id 列表', MEDIA_TEXT_CAPABILITY_IDS, ['media.harvest', 'text.transcribe', 'text.ocr', 'text.translate']);
  eq('失败分类', FAILURE_KINDS, ['retryable', 'wait', 'human', 'fatal']);
  const cards = loadFeatureCards();
  ok('功能卡可装载', cards.ok, cards.errors.join('; '));
  for (const id of MEDIA_TEXT_CAPABILITY_IDS) {
    const spec = MEDIA_TEXT_SPECS[id];
    const cap = DEFAULT_CAPABILITIES.find(c => c.id === id);
    const card = cards.cards.find(c => c.id === id);
    ok(`${id} 有能力定义/功能卡`, !!cap && !!card);
    eq(`${id} interface=steps`, spec.interface, cap ? cap.steps : null);
    ok(`${id} host 在能力 hosts 内`, !!cap && cap.hosts.includes(spec.host));
    eq(`${id} evidence.kind 对齐`, spec.evidenceKinds, cap ? cap.evidence.kind : null);
    eq(`${id} evidence.required 对齐`, spec.evidenceRequired, cap ? cap.evidence.required : null);
    ok(`${id} 有 tool 名`, typeof spec.tool === 'string' && spec.tool.length > 0);
  }
  eq('media.harvest 默认工具', MEDIA_TEXT_SPECS['media.harvest'].tool, 'media-hook');
  eq('text.transcribe 默认工具', MEDIA_TEXT_SPECS['text.transcribe'].tool, 'faster-whisper');
  eq('text.ocr 默认工具', MEDIA_TEXT_SPECS['text.ocr'].tool, 'windows-ocr');
  eq('text.translate 默认工具', MEDIA_TEXT_SPECS['text.translate'].tool, 'translate');
}

console.log('\n[2] 假 runner 成功路径');
{
  const calls = [];
  const runner = async req => {
    calls.push(req);
    return {
      ok: true,
      output: { text: 'hello world', segments: [{ text: 'hello world' }] },
      evidence: [{ kind: 'file', path: 'captures/transcript_demo.txt' }]
    };
  };
  const adapter = createMediaTextAdapter({ runner });
  const task = { unit: 1, type: 'video', media: 'audio/demo.wav' };
  const before = JSON.stringify(task);
  const r = await adapter.transcribe(task, { language: 'en' }, { timeoutMs: 500 });
  eq('transcribe ok', r.ok, true);
  eq('transcribe status', r.status, 'done');
  eq('transcribe state', r.state, 'done');
  eq('transcribe output.text', r.output.text, 'hello world');
  eq('transcribe 证据路径原样保留', r.evidence[0].path, 'captures/transcript_demo.txt');
  eq('transcribe 证据 kind', r.evidence[0].kind, 'file');
  eq('transcribe 调用 runner 1 次', calls.length, 1);
  eq('runner 收到 capabilityId', calls[0].capabilityId, 'text.transcribe');
  eq('runner 收到 tool', calls[0].tool, 'faster-whisper');
  eq('runner 收到 host', calls[0].host, 'python');
  eq('task 字段进入 input', calls[0].input.media, 'audio/demo.wav');
  eq('input 覆盖/并入', calls[0].input.language, 'en');
  eq('runner 收到 evidenceKinds', calls[0].evidenceKinds, ['file']);
  eq('task 未被修改', JSON.stringify(task), before);
  eq('steps 三段', r.steps.map(s => s.step), ['locate', 'run', 'verify']);
  ok('steps 全部 ok', r.steps.every(s => s.ok === true));

  const harvestCalls = [];
  const harvestAdapter = createMediaTextAdapter({
    runner: async req => {
      harvestCalls.push(req);
      return {
        ok: true,
        output: { urls: ['https://example.test/a.m3u8'] },
        evidence: ['https://example.test/a.m3u8']
      };
    }
  });
  const h = await harvestAdapter.harvest({ unit: 2 }, { urls: ['https://example.test/a.m3u8'] });
  eq('media.harvest ok', h.ok, true);
  eq('media.harvest tool', harvestCalls[0].tool, 'media-hook');
  eq('media.harvest host', harvestCalls[0].host, 'extension');
  eq('media.harvest 字符串 url 证据归一化', h.evidence[0], { kind: 'url', url: 'https://example.test/a.m3u8' });
  eq('media.harvest url 输入', harvestCalls[0].input.urls, ['https://example.test/a.m3u8']);

  const ocrCalls = [];
  const ocrAdapter = createMediaTextAdapter({
    runner: async req => {
      ocrCalls.push(req);
      return {
        ok: true,
        output: { text: 'OCR 文本' },
        evidence: [
          { kind: 'file', path: 'shots/mid/m01_2.0s.png' },
          { kind: 'file', path: 'shots/mid/m02_4.0s.png' }
        ]
      };
    }
  });
  const o = await ocrAdapter.ocr({ frames: ['shots/mid/m01_2.0s.png', 'shots/mid/m02_4.0s.png'] });
  eq('text.ocr ok', o.ok, true);
  eq('text.ocr tool', ocrCalls[0].tool, 'windows-ocr');
  eq('text.ocr host', ocrCalls[0].host, 'python');
  eq('text.ocr 证据数', o.evidence.length, 2);
  eq('text.ocr 第二张路径保留', o.evidence[1].path, 'shots/mid/m02_4.0s.png');
  eq('text.ocr frames 输入', ocrCalls[0].input.frames, ['shots/mid/m01_2.0s.png', 'shots/mid/m02_4.0s.png']);

  const trAdapter = createMediaTextAdapter({
    runner: async () => ({
      ok: true,
      output: { text: '译文' },
      evidence: [{ kind: 'dom', url: 'https://example.test/learn' }]
    })
  });
  const t = await trAdapter.translate({ text: 'hello', targetLang: 'zh' });
  eq('text.translate ok', t.ok, true);
  eq('text.translate 证据 dom', t.evidence[0].kind, 'dom');
  eq('text.translate 输出文本', t.output.text, '译文');

  const events = [];
  const evAdapter = createMediaTextAdapter({
    runner: async () => ({ ok: true, output: { text: 'x' } }),
    onEvent: e => events.push(e.type)
  });
  await evAdapter.translate({ text: 'x' });
  ok('成功发出 media-text.done', events.includes('media-text.start') && events.includes('media-text.done'));
}

console.log('\n[3] 缺工具 / 无 runner → blocked，绝不调用 runner');
{
  let calls = 0;
  const counting = async () => {
    calls++;
    return { ok: true, output: { text: '不该出现' }, evidence: [{ kind: 'file', path: 'captures/never.txt' }] };
  };

  const declaredMissing = createMediaTextAdapter({ runner: counting, tools: ['media-hook'] });
  const r1 = await declaredMissing.transcribe({ media: 'audio/demo.wav' });
  eq('工具未声明 → blocked', r1.status, 'blocked');
  eq('工具未声明 → ok=false', r1.ok, false);
  eq('工具未声明 → reason', r1.reason, 'tool-missing');
  eq('工具未声明 → state=failed', r1.state, 'failed');
  eq('工具未声明 → failure.kind=human', r1.failure.kind, 'human');
  eq('工具未声明 → failure.blocked', r1.failure.blocked, true);
  eq('工具未声明 → 不调用 runner', calls, 0);
  eq('工具未声明 → 不伪造证据', r1.evidence, []);
  eq('工具未声明 → output=null', r1.output, null);
  ok('工具未声明 → steps 停在 run', r1.steps.length === 2 && r1.steps[1].reason === 'tool-missing');

  const declaredUnavailable = createMediaTextAdapter({
    runner: counting,
    tools: { 'windows-ocr': { available: false, reason: 'Windows OCR 未安装' } }
  });
  const r2 = await declaredUnavailable.ocr({ frames: ['shots/mid/m01_2.0s.png'] });
  eq('工具声明不可用 → blocked', r2.status, 'blocked');
  eq('工具声明不可用 → 保留 detail', r2.failure.detail, 'Windows OCR 未安装');
  eq('工具声明不可用 → 不调用 runner', calls, 0);

  const noRunner = createMediaTextAdapter({ runner: null });
  const r3 = await noRunner.translate({ text: 'hi' });
  eq('无 runner → blocked', r3.status, 'blocked');
  eq('无 runner → reason', r3.reason, 'no-runner');
  eq('无 runner → failure.human', r3.failure.kind, 'human');
  eq('无 runner → 无证据', r3.evidence, []);

  const resultMissing = createMediaTextAdapter({
    runner: async () => ({ ok: false, reason: 'tool-missing' }),
    tools: ['faster-whisper']
  });
  const r4 = await resultMissing.transcribe({ media: 'audio/demo.wav' });
  eq('runner 自报 tool-missing → blocked', r4.status, 'blocked');
  eq('runner 自报 tool-missing → reason', r4.reason, 'tool-missing');
  eq('runner 自报 tool-missing → 无证据', r4.evidence, []);

  const hasToolRunner = async () => {
    calls++;
    return { ok: true, output: { text: 'x' }, evidence: [{ kind: 'file', path: 'captures/x.txt' }] };
  };
  hasToolRunner.hasTool = async () => false;
  const hasToolAdapter = createMediaTextAdapter({ runner: hasToolRunner });
  const r5 = await hasToolAdapter.transcribe({ media: 'audio/demo.wav' });
  eq('runner.hasTool=false → blocked', r5.status, 'blocked');
  eq('runner.hasTool=false → reason', r5.reason, 'tool-missing');
  eq('runner.hasTool=false → 不调用 run', calls, 0);

  const probeErrorRunner = async () => ({});
  probeErrorRunner.hasTool = async () => { throw new Error('probe boom'); };
  const probeAdapter = createMediaTextAdapter({ runner: probeErrorRunner });
  const r6 = await probeAdapter.ocr({ frames: ['a.png'] });
  eq('工具探测异常 → blocked', r6.status, 'blocked');
  eq('工具探测异常 → reason', r6.reason, 'tool-probe-failed');

  const runnerDeclared = async () => ({
    ok: true, output: { text: 'ok' }, evidence: [{ kind: 'file', path: 'captures/ok.txt' }]
  });
  runnerDeclared.tools = ['faster-whisper'];
  const runnerIndexAdapter = createMediaTextAdapter({ runner: runnerDeclared });
  const r7 = await runnerIndexAdapter.ocr({ frames: ['a.png'] });
  eq('runner.tools 未列该工具 → blocked', r7.status, 'blocked');
  eq('runner.tools 未列该工具 → reason', r7.reason, 'tool-missing');
  const r8 = await runnerIndexAdapter.transcribe({ media: 'audio/demo.wav' });
  eq('runner.tools 已列该工具 → 放行', r8.ok, true);

  const explicitWinsRunner = async () => ({
    ok: true, output: { text: 'ok' }, evidence: [{ kind: 'file', path: 'captures/ok.txt' }]
  });
  explicitWinsRunner.tools = ['faster-whisper'];
  const overrideAdapter = createMediaTextAdapter({ runner: explicitWinsRunner, tools: ['media-hook'] });
  const r9 = await overrideAdapter.transcribe({ media: 'audio/demo.wav' });
  eq('显式 tools 覆盖 runner.tools → blocked', r9.status, 'blocked');
}

console.log('\n[4] 异常与失败分类（契约四类）');
{
  const makeThrower = err => {
    const fn = async () => { throw err; };
    fn.hasTool = async () => true;
    return fn;
  };
  const runThrow = async err => createMediaTextAdapter({ runner: makeThrower(err) })
    .transcribe({ media: 'audio/demo.wav' });

  const timeoutErr = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
  const f1 = await runThrow(timeoutErr);
  eq('超时 → failed', f1.status, 'failed');
  eq('超时 → reason', f1.reason, 'timeout');
  eq('超时 → kind', f1.failure.kind, 'retryable');
  eq('超时 → retryable', f1.failure.retryable, true);
  eq('超时 → 无证据', f1.evidence, []);

  const f2 = await runThrow(new Error('429 rate limit'));
  eq('限流 → kind', f2.failure.kind, 'wait');
  eq('限流 → reason', f2.reason, 'rate-limited');

  const f3 = await runThrow(new Error('boom'));
  eq('普通异常 → kind', f3.failure.kind, 'retryable');
  eq('普通异常 → reason', f3.reason, 'runner-exception');

  const f4 = await runThrow(new Error('login required'));
  eq('登录 → kind', f4.failure.kind, 'human');
  eq('登录 → reason', f4.reason, 'needs-human');
  eq('登录 → blocked=false', f4.failure.blocked, false);
  eq('登录 → status=failed', f4.status, 'failed');

  const f5 = await runThrow(new Error('unsupported codec'));
  eq('不支持 → kind', f5.failure.kind, 'fatal');
  eq('不支持 → reason', f5.reason, 'unsupported');

  const f6 = await runThrow(new Error('bad input'));
  eq('非法输入 → kind', f6.failure.kind, 'fatal');
  eq('非法输入 → reason', f6.reason, 'invalid-input');

  const f7 = await runThrow(new Error('tool not installed'));
  eq('异常自报工具缺失 → blocked', f7.status, 'blocked');
  eq('异常自报工具缺失 → reason', f7.reason, 'tool-missing');

  const slow = createMediaTextAdapter({ runner: async () => new Promise(() => {}) });
  const started = Date.now();
  const f8 = await slow.transcribe({ media: 'audio/demo.wav' }, {}, { timeoutMs: 20 });
  const elapsed = Date.now() - started;
  eq('runner 超时不返回 → failed/timeout', f8.reason, 'timeout');
  eq('runner 超时不返回 → kind', f8.failure.kind, 'retryable');
  ok('超时及时返回', elapsed < 1000, `elapsed=${elapsed}`);

  const explicitFailure = createMediaTextAdapter({
    runner: async () => ({ ok: false, failure: { kind: 'wait', reason: 'quota' } }),
    tools: ['faster-whisper']
  });
  const f9 = await explicitFailure.transcribe({ media: 'audio/demo.wav' });
  eq('runner 显式 failure → kind 尊重', f9.failure.kind, 'wait');
  eq('runner 显式 failure → reason', f9.reason, 'quota');

  const c1 = classifyMediaTextFailure(new Error('tool not installed'));
  eq('分类函数：缺工具', [c1.kind, c1.reason, c1.blocked], ['human', 'tool-missing', true]);
  const c2 = classifyMediaTextFailure({ reason: 'only-unknown' }, { defaultReason: 'runner-failed' });
  eq('分类函数：默认兜底', [c2.kind, c2.reason], ['retryable', 'runner-failed']);
}

console.log('\n[5] 不伪造产物：证据/输出校验');
{
  const adapterWith = result => createMediaTextAdapter({
    runner: async () => result,
    tools: ['faster-whisper', 'media-hook', 'windows-ocr', 'translate']
  });

  const noEvidence = await adapterWith({ ok: true, output: { text: '有文本但无证据' } })
    .transcribe({ media: 'audio/demo.wav' });
  eq('transcribe 缺必需证据 → failed', noEvidence.status, 'failed');
  eq('transcribe 缺必需证据 → reason', noEvidence.reason, 'missing-evidence');
  eq('transcribe 缺必需证据 → 不伪造证据', noEvidence.evidence, []);
  eq('transcribe 缺必需证据 → output=null', noEvidence.output, null);

  const fileOnly = await adapterWith({
    ok: true,
    evidence: [{ kind: 'file', path: 'captures/transcript_file_only.txt' }]
  }).transcribe({ media: 'audio/demo.wav' });
  eq('仅文件证据也算产物（文本在文件里）', fileOnly.ok, true);
  eq('仅文件证据路径保留', fileOnly.evidence[0].path, 'captures/transcript_file_only.txt');

  const badKind = await adapterWith({
    ok: true, output: { text: 'x' }, evidence: [{ kind: 'video', path: 'captures/x.mp4' }]
  }).transcribe({ media: 'audio/demo.wav' });
  eq('证据 kind 不在能力允许范围 → failed', badKind.reason, 'invalid-evidence');
  eq('证据 kind 非法 → 不保留证据', badKind.evidence, []);

  const noPath = await adapterWith({
    ok: true, output: { text: 'x' }, evidence: [{ kind: 'file' }]
  }).transcribe({ media: 'audio/demo.wav' });
  eq('file 证据缺 path → invalid-evidence', noPath.reason, 'invalid-evidence');

  const noKind = await adapterWith({
    ok: true, output: { text: 'x' }, evidence: [{ path: 'captures/x.txt' }]
  }).transcribe({ media: 'audio/demo.wav' });
  eq('证据缺 kind → invalid-evidence', noKind.reason, 'invalid-evidence');

  const harvestNoEvidence = await adapterWith({ ok: true, output: { urls: ['https://example.test/a.m3u8'] } })
    .harvest({ urls: ['https://example.test/a.m3u8'] });
  eq('media.harvest 缺必需证据 → failed', harvestNoEvidence.status, 'failed');
  eq('media.harvest 缺必需证据 → reason', harvestNoEvidence.reason, 'missing-evidence');

  const emptyTranslate = await adapterWith({ ok: true, output: {} })
    .translate({ text: 'hello' });
  eq('translate 无文本无证据 → empty-output', emptyTranslate.reason, 'empty-output');

  const domTranslate = await adapterWith({
    ok: true, output: {}, evidence: [{ kind: 'dom', url: 'https://example.test/learn' }]
  }).translate({ text: 'hello' });
  eq('translate 仅 DOM 证据也在 DOM 侧有产物', domTranslate.ok, true);
  eq('translate DOM 证据保留', domTranslate.evidence[0].kind, 'dom');

  const undef = await adapterWith(undefined).translate({ text: 'hi' });
  eq('runner 返回 undefined → failed', undef.reason, 'empty-result');
  eq('runner 返回 undefined → output=null', undef.output, null);

  const nil = await adapterWith(null).translate({ text: 'hi' });
  eq('runner 返回 null → failed', nil.reason, 'empty-result');

  const num = await adapterWith(42).translate({ text: 'hi' });
  eq('runner 返回非对象/字符串 → invalid-result', num.reason, 'invalid-result');

  const withSpace = await adapterWith({
    ok: true,
    evidence: [{ kind: 'file', path: 'captures/transcript U1 第2节.txt', bytes: 1234 }]
  }).transcribe({ media: 'audio/demo.wav' });
  eq('证据路径含空格/中文原样保留', withSpace.evidence[0].path, 'captures/transcript U1 第2节.txt');
  eq('证据附加元数据保留', withSpace.evidence[0].bytes, 1234);
}

console.log('\n[6] 输入校验与未知能力');
{
  let calls = 0;
  const runner = async () => {
    calls++;
    return { ok: true, output: { text: 'x' }, evidence: [{ kind: 'file', path: 'captures/x.txt' }] };
  };
  const adapter = createMediaTextAdapter({ runner });

  const missing = await adapter.transcribe({});
  eq('缺媒体输入 → invalid-input', missing.reason, 'invalid-input');
  eq('缺媒体输入 → fatal', missing.failure.kind, 'fatal');
  eq('缺媒体输入 → 不调用 runner', calls, 0);

  const emptyUrls = await adapter.harvest({ urls: [] });
  eq('空 urls → invalid-input', emptyUrls.reason, 'invalid-input');

  const unknown = await adapter.run({ capabilityId: 'text.unknown', task: {} });
  eq('未知能力 → unknown-capability', unknown.reason, 'unknown-capability');
  eq('未知能力 → fatal', unknown.failure.kind, 'fatal');
  eq('未知能力 → 不调用 runner', calls, 0);

  const fromTask = await adapter.harvest({ urls: ['https://example.test/from-task.m3u8'] });
  eq('task 提供 urls 可成功', fromTask.ok, true);

  let capturedInput = null;
  const capAdapter = createMediaTextAdapter({
    runner: async req => {
      capturedInput = req.input;
      return { ok: true, output: { text: 'x' }, evidence: [{ kind: 'file', path: 'captures/x.txt' }] }
    }
  });
  await capAdapter.transcribe({ language: 'en', media: 'audio/a.wav' }, { language: 'zh' });
  eq('input 优先于 task', capturedInput.language, 'zh');
  eq('task 其余字段仍并入', capturedInput.media, 'audio/a.wav');
}

console.log('\n[7] 适配器元信息与静态护栏');
{
  const adapter = createMediaTextAdapter({});
  eq('supports 已知能力', adapter.supports('text.ocr'), true);
  eq('supports 未知能力', adapter.supports('text.nope'), false);
  eq('toolFor', adapter.toolFor('text.transcribe'), 'faster-whisper');
  eq('toolFor 未知', adapter.toolFor('text.nope'), null);
  eq('capabilities 列表', adapter.capabilities(), MEDIA_TEXT_CAPABILITY_IDS);
  const ts = await adapter.toolStateFor('text.translate');
  eq('未声明工具时 state=unknown', ts.state, 'unknown');

  const src = fs.readFileSync(modulePath, 'utf8');
  ok('不 import child_process', !/(?:from|require\s*\()\s*['"]node:child_process['"]|from\s+['"]child_process['"]/.test(src));
  ok('不 import node:fs', !/from\s+['"]node:fs['"]/.test(src));
  ok('不直接 spawn/exec 外部命令', !/\b(?:spawn|spawnSync|execFileSync|execFile|execSync)\s*\(/.test(src));
  ok('不直接写 process.argv 启动 Python', !/process\.argv|python(?:3)?\s+[-\w.]/.test(src));
  ok('导出 createMediaTextAdapter', typeof createMediaTextAdapter === 'function');
  ok('导出 classifyMediaTextFailure', typeof classifyMediaTextFailure === 'function');
}

console.log(`\n===== media-text：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败断言:', failures.join('; ')); process.exitCode = 1; }
