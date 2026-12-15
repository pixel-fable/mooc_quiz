/**
 * quizauto/tests/media-text-runner.test.mjs —— media/text 真实 runner 工厂 + 外部进程 host
 *
 * 离线、无网络、无浏览器、不真的执行 Python / PowerShell：
 *   - 媒体抓取：fake page/extension bridge 读取 window.__moocMedia，过滤/去重/规范化；
 *   - 转写：fake process host 验证 faster-whisper 命令构造、解析、证据；
 *   - OCR：fake process host 验证 Windows OCR 命令构造、解析、证据；
 *   - 翻译：只通过注入 translator/page bridge，缺注入 fail-closed，不假装成功；
 *   - 失败分类：非零退出 / 超时 / 缺工具 / 坏 JSON 按 retryable/human/fatal 分类，不伪造产物；
 *   - process host：args 数组、shell:false、超时 kill、输出上限、不自动重试；
 *   - 静态护栏：media-text*.mjs 不 import child_process/fs、不直接 spawn/exec。
 */
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createMediaTextAdapter } from '../../packages/capabilities/media-text.mjs';
import {
  MEDIA_HOOK_EXPRESSION,
  createMediaHarvestRunner,
  createTranscribeRunner,
  createOcrRunner,
  createTranslateRunner,
  createMediaTextRunner
} from '../../packages/capabilities/media-text-runners.mjs';
import * as capabilitiesIndex from '../../packages/capabilities/index.mjs';
import { createProcessHost } from '../../packages/hosts/process.mjs';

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
function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function makeRunResult(overrides = {}) {
  return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, ...overrides };
}
function createFakeHost({ result, runImpl, hasCommand = true } = {}) {
  const runs = [];
  const probes = [];
  return {
    runs,
    probes,
    async hasCommand(command) {
      probes.push(command);
      return typeof hasCommand === 'function' ? hasCommand(command) : hasCommand;
    },
    async run(command, args, options) {
      runs.push({ command, args, options });
      if (typeof runImpl === 'function') {
        const out = await runImpl({ command, args, options });
        return isObject(out) ? makeRunResult(out) : out;
      }
      if (typeof result === 'function') {
        const out = await result({ command, args, options });
        return isObject(out) ? makeRunResult(out) : out;
      }
      return makeRunResult(isObject(result) ? result : {});
    }
  };
}
function fakeChild(plan) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = [];
  child.kill = signal => { child.killCalls.push(signal === undefined ? null : signal); return true; };
  if (typeof plan === 'function') queueMicrotask(() => plan(child));
  return child;
}
function spawnPlan(plan) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = fakeChild(plan);
    calls.push({ command, args, options, child });
    return child;
  };
  return { spawnImpl, calls };
}

const mediaTextSrc = fs.readFileSync(fileURLToPath(new URL('../../packages/capabilities/media-text.mjs', import.meta.url)), 'utf8');
const runnersSrc = fs.readFileSync(fileURLToPath(new URL('../../packages/capabilities/media-text-runners.mjs', import.meta.url)), 'utf8');
const processSrc = fs.readFileSync(fileURLToPath(new URL('../../packages/hosts/process.mjs', import.meta.url)), 'utf8');
const childImportRe = /(?:from\s+|require\s*\(\s*)['"](?:node:)?child_process['"]/;
const fsImportRe = /(?:from\s+|require\s*\(\s*)['"](?:node:)?fs['"]/;
// 允许 RegExp 的 .exec(...)，但不能出现 child_process 的直接调用。
const directSpawnRe = /(?<!\.)\b(?:spawn|spawnSync|execFileSync|execFile|execSync|exec)\s*\(/;

console.log('\n[1] 静态护栏与导出');
{
  ok('media-text.mjs 不 import child_process', !childImportRe.test(mediaTextSrc));
  ok('media-text.mjs 不 import fs', !fsImportRe.test(mediaTextSrc));
  ok('media-text.mjs 不直接 spawn/exec', !directSpawnRe.test(mediaTextSrc));
  ok('media-text-runners.mjs 不 import child_process', !childImportRe.test(runnersSrc));
  ok('media-text-runners.mjs 不 import fs', !fsImportRe.test(runnersSrc));
  ok('media-text-runners.mjs 不直接 spawn/exec', !directSpawnRe.test(runnersSrc));
  ok('process host 是 child_process 使用者', childImportRe.test(processSrc));
  ok('process host 显式 shell:false', /shell:\s*false/.test(processSrc) && !/shell:\s*true/.test(processSrc));
  ok('process host 用 spawn 而非 exec', /\bspawn\b/.test(processSrc) && !/\bexec(?:Sync|File)?\s*\(/.test(processSrc));
  ok('process host 原样传 args 数组', /args\.slice\(\)/.test(processSrc));

  ok('index 导出 MEDIA_HOOK_EXPRESSION', typeof capabilitiesIndex.MEDIA_HOOK_EXPRESSION === 'string');
  ok('MEDIA_HOOK_EXPRESSION 读取 window.__moocMedia', MEDIA_HOOK_EXPRESSION.includes('window.__moocMedia'));
  for (const name of [
    'createMediaHarvestRunner', 'createTranscribeRunner', 'createOcrRunner',
    'createTranslateRunner', 'createMediaTextRunner'
  ]) {
    ok(`index 导出 ${name}`, typeof capabilitiesIndex[name] === 'function');
  }
  ok('index 保留旧导出 createMediaTextAdapter', typeof capabilitiesIndex.createMediaTextAdapter === 'function');
  ok('index 保留旧导出 MEDIA_TEXT_SPECS', isObject(capabilitiesIndex.MEDIA_TEXT_SPECS));
}

console.log('\n[2] media.harvest：bridge 读取 window.__moocMedia + 去重/过滤');
{
  const rawUrls = [
    ' https://cdn.example.test/a.m3u8?token=1 ',
    'https://cdn.example.test/a.m3u8?token=1',
    'http://cdn.example.test/b.mp4',
    'https://cdn.example.test/not-media.html',
    'https://cdn.example.test/audio.mp3',
    'not-a-url',
    '',
    '   ',
    123,
    null,
    'javascript:alert(1)',
    'file:///C:/x.mp4'
  ];
  const bridgeCalls = [];
  const bridge = {
    async readMediaUrls(ctx) {
      bridgeCalls.push(ctx);
      return rawUrls;
    }
  };
  const runner = createMediaHarvestRunner({ pageBridge: bridge });
  const adapter = createMediaTextAdapter({ runner });
  const task = { source: 'window.__moocMedia', unit: 1 };
  const before = JSON.stringify(task);
  const r = await adapter.harvest(task);
  eq('harvest ok', r.ok, true);
  eq('harvest status done', r.status, 'done');
  eq('harvest host', r.host, 'extension');
  eq('harvest urls 规范化/去重/过滤', r.output.urls, [
    'https://cdn.example.test/a.m3u8?token=1',
    'http://cdn.example.test/b.mp4',
    'https://cdn.example.test/audio.mp3'
  ]);
  eq('harvest 证据数=URL 数', r.evidence.length, 3);
  ok('harvest 证据全为 url', r.evidence.every(e => e.kind === 'url' && typeof e.url === 'string'));
  eq('harvest 证据 url 原样规范化', r.evidence[0].url, 'https://cdn.example.test/a.m3u8?token=1');
  eq('harvest bridge 调用 1 次', bridgeCalls.length, 1);
  eq('harvest task 未修改', JSON.stringify(task), before);
  ok('harvest bridge 收到 capabilityId/input', bridgeCalls[0].capabilityId === 'media.harvest'
    && bridgeCalls[0].input.source === 'window.__moocMedia');

  const evalCalls = [];
  const evalRunner = createMediaHarvestRunner({
    pageBridge: {
      async evaluate(expr) {
        evalCalls.push(expr);
        return ['https://cdn.example.test/v.m3u8'];
      }
    }
  });
  const er = await evalRunner.run({ capabilityId: 'media.harvest', input: { source: 'x' }, options: {} });
  eq('evaluate bridge 表达式命中 __moocMedia', evalCalls[0], MEDIA_HOOK_EXPRESSION);
  eq('evaluate bridge 成功', er.ok, true);
  eq('evaluate bridge 证据', er.evidence[0], { kind: 'url', url: 'https://cdn.example.test/v.m3u8' });

  let fnBridgeCalls = 0;
  const fnRunner = createMediaHarvestRunner({
    pageBridge: async ctx => {
      fnBridgeCalls++;
      return { urls: ['https://cdn.example.test/from-fn.mp4'], source: ctx.input.source };
    }
  });
  const fr = await fnRunner.run({ capabilityId: 'media.harvest', input: { source: 'fn' }, options: {} });
  eq('函数型 bridge 可用', fr.ok, true);
  eq('函数型 bridge 被调用 1 次', fnBridgeCalls, 1);

  const emptyBridgeRunner = createMediaHarvestRunner({ pageBridge: { readMediaUrls: async () => [] } });
  const er2 = await createMediaTextAdapter({ runner: emptyBridgeRunner }).harvest({ source: 'empty' });
  eq('bridge 空结果 → failed', er2.status, 'failed');
  eq('bridge 空结果 → empty-output', er2.reason, 'empty-output');
  eq('bridge 空结果 → fatal', er2.failure.kind, 'fatal');
  eq('bridge 空结果 → 不伪造证据', er2.evidence, []);
  eq('bridge 空结果 → output=null', er2.output, null);

  const invalidBridgeRunner = createMediaHarvestRunner({ pageBridge: { getMediaUrls: async () => 42 } });
  const ir = await createMediaTextAdapter({ runner: invalidBridgeRunner }).harvest({ source: 'bad' });
  eq('bridge 坏形状 → invalid-output', ir.reason, 'invalid-output');
  eq('bridge 坏形状 → fatal', ir.failure.kind, 'fatal');
  eq('bridge 坏形状 → 无证据', ir.evidence, []);

  const noBridgeAdapter = createMediaTextAdapter({ runner: createMediaHarvestRunner({}) });
  const nr = await noBridgeAdapter.harvest({ source: 'none' });
  eq('未注入 bridge → blocked', nr.status, 'blocked');
  eq('未注入 bridge → tool-missing', nr.reason, 'tool-missing');
  eq('未注入 bridge → human blocked', [nr.failure.kind, nr.failure.blocked], ['human', true]);
  eq('未注入 bridge → 无证据', nr.evidence, []);
  const directMissing = await createMediaHarvestRunner({}).run({ capabilityId: 'media.harvest', input: { source: 'x' } });
  eq('未注入 bridge 直接 run 也 fail-closed', [directMissing.ok, directMissing.failure.reason, directMissing.failure.blocked], [false, 'tool-missing', true]);

  const limitRunner = createMediaHarvestRunner({
    pageBridge: {
      readMediaUrls: async () => [
        'https://cdn.example.test/1.m3u8',
        'https://cdn.example.test/2.m3u8',
        'https://cdn.example.test/3.m3u8'
      ]
    }
  });
  const lr = await createMediaTextAdapter({ runner: limitRunner }).harvest({ source: 'x' }, { limit: 2 });
  eq('limit 生效', lr.output.urls, ['https://cdn.example.test/1.m3u8', 'https://cdn.example.test/2.m3u8']);
  eq('limit 后证据数', lr.evidence.length, 2);
  const pr = await createMediaTextAdapter({ runner: limitRunner }).harvest({ source: 'x', pattern: '2\\.m3u8$' });
  eq('pattern 过滤生效', pr.output.urls, ['https://cdn.example.test/2.m3u8']);

  const dlCalls = [];
  const dlRunner = createMediaHarvestRunner({
    pageBridge: bridge,
    downloader: async (url, ctx) => {
      dlCalls.push({ url, ctx });
      return { ok: true, path: 'captures/' + (url.includes('a.m3u8') ? 'a.m3u8' : 'b.mp4'), bytes: 12 };
    }
  });
  const dl = await createMediaTextAdapter({ runner: dlRunner })
    .harvest({ source: 'window.__moocMedia' }, {}, { maxDownloads: 2 });
  eq('downloader 产出 file 证据', dl.evidence.length, 5);
  eq('file 证据路径原样', dl.evidence[3].path, 'captures/a.m3u8');
  eq('第二个 file 证据路径原样', dl.evidence[4].path, 'captures/b.mp4');
  eq('downloader 收到规范化 URL', dlCalls[0].url, 'https://cdn.example.test/a.m3u8?token=1');
  eq('downloader 调用次数=maxDownloads', dlCalls.length, 2);
  eq('harvest 输出 files', dl.output.files, ['captures/a.m3u8', 'captures/b.mp4']);

  const dlDefault = await createMediaTextAdapter({ runner: dlRunner }).harvest({ source: 'window.__moocMedia' });
  eq('downloader 默认只下一个', dlDefault.evidence.filter(e => e.kind === 'file').length, 1);

  let dlFailCalls = 0;
  const dlFailRunner = createMediaHarvestRunner({
    pageBridge: bridge,
    downloader: async () => {
      dlFailCalls++;
      return { ok: false, reason: '429 rate limit' };
    }
  });
  const dr = await createMediaTextAdapter({ runner: dlFailRunner }).harvest({ source: 'x' });
  eq('downloader 失败 → wait/rate-limited', [dr.failure.kind, dr.reason], ['wait', 'rate-limited']);
  eq('downloader 失败 → status failed', dr.status, 'failed');
  eq('downloader 失败 → 无伪造 file 证据', dr.evidence, []);
  eq('downloader 失败不重试', dlFailCalls, 1);

  const dlBadRunner = createMediaHarvestRunner({
    pageBridge: bridge,
    downloader: async () => ({ ok: true })
  });
  const dbr = await createMediaTextAdapter({ runner: dlBadRunner }).harvest({ source: 'x' });
  eq('downloader 无路径 → invalid-output', dbr.reason, 'invalid-output');
  eq('downloader 无路径 → fatal', dbr.failure.kind, 'fatal');
  eq('downloader 无路径 → 无证据', dbr.evidence, []);
}

console.log('\n[3] text.transcribe：fake process host 调 faster-whisper');
{
  const transcriptStdout = [
    '[   0.00-   2.50] Hello world',
    '[   2.50-   5.00] Second line',
    '# done small 1.2s -> captures/transcript U1.txt',
    ''
  ].join('\n');
  const host = createFakeHost({ result: { stdout: transcriptStdout } });
  const runner = createTranscribeRunner({
    processHost: host,
    scriptPath: 'tools/_whisper.py',
    model: 'small',
    outputPath: 'captures/transcript U1.txt',
    timeoutMs: 12345
  });
  const adapter = createMediaTextAdapter({ runner });
  const r = await adapter.transcribe({ media: 'audio/demo.wav', language: 'en' });
  eq('transcribe ok', r.ok, true);
  eq('transcribe status done', r.status, 'done');
  eq('host.run 调用 1 次', host.runs.length, 1);
  eq('transcribe 命令', host.runs[0].command, 'py');
  eq('transcribe 参数数组（不拼 shell）', host.runs[0].args, [
    '-3.13', '-X', 'utf8', 'tools/_whisper.py',
    'audio/demo.wav', 'small', 'captures/transcript U1.txt'
  ]);
  eq('transcribe host timeout', host.runs[0].options.timeoutMs, 12345);
  ok('transcribe host maxOutputBytes 为正', host.runs[0].options.maxOutputBytes > 0);
  eq('transcribe 探测命令', host.probes, ['py']);
  eq('transcribe output.text', r.output.text, 'Hello world\nSecond line');
  eq('transcribe segments 数', r.output.segments.length, 2);
  eq('transcribe 第一段', r.output.segments[0], { start: 0, end: 2.5, text: 'Hello world' });
  eq('transcribe 证据 kind', r.evidence[0].kind, 'file');
  eq('transcribe 证据路径含空格原样', r.evidence[0].path, 'captures/transcript U1.txt');

  const hostRep = createFakeHost({
    result: {
      stdout: [
        '[   0.00-   1.00] 第一句',
        '# done small 0.5s -> captures/转写 结果.txt',
        ''
      ].join('\n')
    }
  });
  const repRunner = createTranscribeRunner({
    processHost: hostRep,
    outputPath: 'captures/ignored-request.txt'
  });
  const rep = await createMediaTextAdapter({ runner: repRunner }).transcribe({ media: 'audio/a.wav' });
  eq('证据用工具确认的路径而非命令写入路径', rep.evidence[0].path, 'captures/转写 结果.txt');
  eq('transcribe 中文文本', rep.output.text, '第一句');

  const jsonHost = createFakeHost({
    result: {
      stdout: JSON.stringify({
        text: '你好世界',
        segments: [{ start: 0, end: 1, text: '你好世界' }],
        outputFile: 'captures/json-transcript.txt'
      })
    }
  });
  const jsonRunner = createTranscribeRunner({ processHost: jsonHost, outputFormat: 'json' });
  const jr = await createMediaTextAdapter({ runner: jsonRunner }).transcribe({ media: 'audio/a.wav' });
  eq('JSON 模式成功', jr.ok, true);
  eq('JSON 模式文本', jr.output.text, '你好世界');
  eq('JSON 模式证据路径', jr.evidence[0].path, 'captures/json-transcript.txt');

  const badJsonHost = createFakeHost({ result: { stdout: '{not valid json' } });
  const badJsonRunner = createTranscribeRunner({ processHost: badJsonHost, outputFormat: 'json' });
  const bjr = await createMediaTextAdapter({ runner: badJsonRunner }).transcribe({ media: 'audio/a.wav' });
  eq('坏 JSON → failed', bjr.status, 'failed');
  eq('坏 JSON → invalid-output', bjr.reason, 'invalid-output');
  eq('坏 JSON → fatal', bjr.failure.kind, 'fatal');
  eq('坏 JSON → 无证据', bjr.evidence, []);
  eq('坏 JSON → output=null', bjr.output, null);

  const exitHost = createFakeHost({ result: { ok: false, code: 1, stderr: 'boom' } });
  const exitRunner = createTranscribeRunner({ processHost: exitHost });
  const exr = await createMediaTextAdapter({ runner: exitRunner }).transcribe({ media: 'audio/a.wav' });
  eq('非零退出 → failed', exr.status, 'failed');
  eq('非零退出 → exit-nonzero', exr.reason, 'exit-nonzero');
  eq('非零退出 → retryable', exr.failure.kind, 'retryable');
  eq('非零退出不重试', exitHost.runs.length, 1);
  eq('非零退出 → 无证据', exr.evidence, []);

  const humanHost = createFakeHost({ result: { ok: false, code: 1, stderr: 'login required' } });
  const hr = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: humanHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('登录提示 → human/needs-human', [hr.failure.kind, hr.reason], ['human', 'needs-human']);

  const unsupportedHost = createFakeHost({ result: { ok: false, code: 1, stderr: 'unsupported codec' } });
  const ur = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: unsupportedHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('不支持编码 → fatal/unsupported', [ur.failure.kind, ur.reason], ['fatal', 'unsupported']);

  const missingModuleHost = createFakeHost({ result: { ok: false, code: 1, stderr: "ModuleNotFoundError: No module named 'faster_whisper'" } });
  const mmr = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: missingModuleHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('缺 faster_whisper 模块 → blocked', mmr.status, 'blocked');
  eq('缺 faster_whisper 模块 → tool-missing', mmr.reason, 'tool-missing');
  eq('缺模块 → human blocked', [mmr.failure.kind, mmr.failure.blocked], ['human', true]);

  const timeoutHost = createFakeHost({ result: { ok: false, code: null, timedOut: true } });
  const tr = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: timeoutHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('转写超时 → retryable/timeout', [tr.failure.kind, tr.reason], ['retryable', 'timeout']);
  eq('转写超时 → 无证据', tr.evidence, []);

  const notAvailHost = createFakeHost({ hasCommand: false });
  const nar = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: notAvailHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('hasCommand=false → blocked tool-missing', [nar.status, nar.reason], ['blocked', 'tool-missing']);
  eq('hasCommand=false → 不 run', notAvailHost.runs.length, 0);

  const probeThrowHost = createFakeHost({
    hasCommand: () => { throw new Error('probe boom'); }
  });
  const ptr = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: probeThrowHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('探测异常 → blocked tool-probe-failed', [ptr.status, ptr.reason], ['blocked', 'tool-probe-failed']);
  eq('探测异常 → 不 run', probeThrowHost.runs.length, 0);

  const enoentHost = createFakeHost({
    result: {
      ok: false, code: null, stderr: '', stdout: '', timedOut: false,
      error: { code: 'ENOENT', message: 'spawn py ENOENT' }
    }
  });
  const enr = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: enoentHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('spawn ENOENT → blocked tool-missing', [enr.status, enr.reason], ['blocked', 'tool-missing']);

  const emptyHost = createFakeHost({ result: { stdout: '# done small 1.2s -> captures/empty.txt' } });
  const empt = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: emptyHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('空转写 → fatal/empty-output', [empt.failure.kind, empt.reason], ['fatal', 'empty-output']);
  eq('空转写 → 无证据', empt.evidence, []);

  const unconfirmedHost = createFakeHost({ result: { stdout: '[   0.00-   1.00] hi' } });
  const unc = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: unconfirmedHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('工具未确认输出文件 → failed', unc.status, 'failed');
  eq('工具未确认输出文件 → unconfirmed-output', unc.reason, 'unconfirmed-output');
  eq('工具未确认输出文件 → 不伪造证据', unc.evidence, []);

  const relaxedHost = createFakeHost({ result: { stdout: '[   0.00-   1.00] hi' } });
  const relaxedRunner = createTranscribeRunner({
    processHost: relaxedHost,
    outputPath: 'captures/relaxed.txt',
    requireConfirmedOutput: false
  });
  const rel = await createMediaTextAdapter({ runner: relaxedRunner }).transcribe({ media: 'audio/a.wav' });
  eq('requireConfirmedOutput=false 使用配置路径', rel.evidence[0].path, 'captures/relaxed.txt');

  const limitHost = createFakeHost({
    result: { ok: false, code: null, timedOut: false, outputLimitExceeded: true }
  });
  const lim = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: limitHost }) })
    .transcribe({ media: 'audio/a.wav' });
  eq('输出超限 → fatal/output-limit', [lim.failure.kind, lim.reason], ['fatal', 'output-limit']);

  const maxSecHost = createFakeHost({ result: { stdout: 'x' } });
  const msr = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: maxSecHost }) })
    .transcribe({ media: 'audio/a.wav', maxSeconds: 30 });
  eq('maxSeconds 不支持 → fatal/unsupported', [msr.failure.kind, msr.reason], ['fatal', 'unsupported']);
  eq('maxSeconds 不支持 → 不 run', maxSecHost.runs.length, 0);

  const langHost = createFakeHost({ result: { stdout: 'x' } });
  const lgr = await createMediaTextAdapter({ runner: createTranscribeRunner({ processHost: langHost }) })
    .transcribe({ media: 'audio/a.wav', language: 'zh' });
  eq('非支持语言 → fatal/unsupported', [lgr.failure.kind, lgr.reason], ['fatal', 'unsupported']);
  eq('非支持语言 → 不 run', langHost.runs.length, 0);

  const noHostAdapter = createMediaTextAdapter({ runner: createTranscribeRunner({}) });
  const nhr = await noHostAdapter.transcribe({ media: 'audio/a.wav' });
  eq('未注入 process host → blocked', [nhr.status, nhr.reason], ['blocked', 'tool-missing']);
}

console.log('\n[4] text.ocr：fake process host 调 Windows OCR');
{
  const oneFrameStdout = [
    'OCR lines: 2  chars: 11',
    'saved -> shots/mid/m01_2.0s.ocr.txt',
    '---- text ----',
    'Hello',
    'world',
    ''
  ].join('\n');
  const host = createFakeHost({ result: { stdout: oneFrameStdout } });
  const runner = createOcrRunner({ processHost: host, scriptPath: 'ocr.ps1' });
  const adapter = createMediaTextAdapter({ runner });
  const r = await adapter.ocr({ frames: ['shots/mid/m01_2.0s.png'] });
  eq('ocr ok', r.ok, true);
  eq('ocr status done', r.status, 'done');
  eq('ocr 命令', host.runs[0].command, 'powershell.exe');
  eq('ocr 参数数组', host.runs[0].args, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', 'ocr.ps1', '-Path', 'shots/mid/m01_2.0s.png'
  ]);
  eq('ocr 探测命令', host.probes, ['powershell.exe']);
  eq('ocr output.text', r.output.text, 'Hello\nworld');
  eq('ocr frames 路径', r.output.frames[0].path, 'shots/mid/m01_2.0s.png');
  eq('ocr frames ocrFile', r.output.frames[0].ocrFile, 'shots/mid/m01_2.0s.ocr.txt');
  eq('ocr 证据数（帧+文本文件）', r.evidence.length, 2);
  eq('ocr 帧证据路径原样', r.evidence[0].path, 'shots/mid/m01_2.0s.png');
  eq('ocr 文本文件证据路径原样', r.evidence[1].path, 'shots/mid/m01_2.0s.ocr.txt');
  ok('ocr 证据全为 file', r.evidence.every(e => e.kind === 'file'));

  const multiCalls = [];
  const multiHost = createFakeHost({
    runImpl: ({ args }) => {
      multiCalls.push(args);
      const frame = args[args.length - 1];
      const ocrFile = frame.replace(/\.png$/, '.ocr.txt');
      return { stdout: `saved -> ${ocrFile}\n---- text ----\nOCR ${args[args.length - 1].length}` };
    }
  });
  const multiRunner = createOcrRunner({ processHost: multiHost });
  const mr = await createMediaTextAdapter({ runner: multiRunner }).ocr({
    frames: ['shots/第 一帧.png', 'shots/b.png']
  });
  eq('多帧 ok', mr.ok, true);
  eq('多帧 host 调用数', multiHost.runs.length, 2);
  eq('多帧顺序 1', multiHost.runs[0].args[multiHost.runs[0].args.length - 1], 'shots/第 一帧.png');
  eq('多帧顺序 2', multiHost.runs[1].args[multiHost.runs[1].args.length - 1], 'shots/b.png');
  eq('多帧 frames 数', mr.output.frames.length, 2);
  eq('多帧证据含帧+OCR 4 条', mr.evidence.length, 4);
  eq('多帧中文带空格帧路径原样', mr.evidence[0].path, 'shots/第 一帧.png');
  eq('多帧 OCR 路径原样', mr.evidence[1].path, 'shots/第 一帧.ocr.txt');

  const noEngineHost = createFakeHost({ result: { ok: false, code: 1, stdout: 'NO OCR ENGINE' } });
  const ner = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: noEngineHost }) })
    .ocr({ frames: ['shots/a.png'] });
  eq('NO OCR ENGINE → blocked tool-missing', [ner.status, ner.reason], ['blocked', 'tool-missing']);
  eq('NO OCR ENGINE → human blocked', [ner.failure.kind, ner.failure.blocked], ['human', true]);

  const exitHost = createFakeHost({ result: { ok: false, code: 1, stderr: 'boom' } });
  const exr = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: exitHost }) })
    .ocr({ frames: ['shots/a.png'] });
  eq('OCR 非零退出 → retryable', [exr.failure.kind, exr.reason], ['retryable', 'exit-nonzero']);
  eq('OCR 非零退出不重试', exitHost.runs.length, 1);

  const timeoutHost = createFakeHost({ result: { ok: false, code: null, timedOut: true } });
  const to = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: timeoutHost }) })
    .ocr({ frames: ['shots/a.png'] });
  eq('OCR 超时 → retryable/timeout', [to.failure.kind, to.reason], ['retryable', 'timeout']);

  const emptyHost = createFakeHost({
    result: { stdout: 'OCR lines: 0  chars: 0\nsaved -> shots/a.ocr.txt\n---- text ----\n' }
  });
  const em = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: emptyHost }) })
    .ocr({ frames: ['shots/a.png'] });
  eq('OCR 空文本 → fatal/empty-output', [em.failure.kind, em.reason], ['fatal', 'empty-output']);
  eq('OCR 空文本 → 无证据', em.evidence, []);
  eq('OCR 空文本 → output=null', em.output, null);

  const urlHost = createFakeHost({ result: { stdout: 'x' } });
  const urlr = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: urlHost }) })
    .ocr({ url: 'https://example.test/video.mp4' });
  eq('仅 URL 输入 → fatal/unsupported', [urlr.failure.kind, urlr.reason], ['fatal', 'unsupported']);
  eq('仅 URL 输入 → 不 run', urlHost.runs.length, 0);

  const videoHost = createFakeHost({ result: { stdout: 'x' } });
  const vr = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: videoHost }) })
    .ocr({ media: 'video/lesson.mp4' });
  eq('仅视频路径输入 → fatal/unsupported', [vr.failure.kind, vr.reason], ['fatal', 'unsupported']);
  eq('仅视频路径输入 → 不 run', videoHost.runs.length, 0);

  const notAvailHost = createFakeHost({ hasCommand: false });
  const nar = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: notAvailHost }) })
    .ocr({ frames: ['shots/a.png'] });
  eq('OCR hasCommand=false → blocked', [nar.status, nar.reason], ['blocked', 'tool-missing']);
  eq('OCR hasCommand=false → 不 run', notAvailHost.runs.length, 0);

  const langHost = createFakeHost({ result: { stdout: 'x' } });
  const lgr = await createMediaTextAdapter({ runner: createOcrRunner({ processHost: langHost }) })
    .ocr({ frames: ['shots/a.png'], language: 'zh' });
  eq('OCR 非支持语言 → fatal/unsupported', [lgr.failure.kind, lgr.reason], ['fatal', 'unsupported']);
  eq('OCR 非支持语言 → 不 run', langHost.runs.length, 0);

  const noHost = await createMediaTextAdapter({ runner: createOcrRunner({}) })
    .ocr({ frames: ['shots/a.png'] });
  eq('OCR 未注入 process host → blocked', [noHost.status, noHost.reason], ['blocked', 'tool-missing']);
}

console.log('\n[5] text.translate：只借思想，注入式且 fail-closed');
{
  const noRunner = createTranslateRunner({});
  const direct = await noRunner.run({ capabilityId: 'text.translate', input: { text: 'hello' }, options: {} });
  eq('未注入 translator → blocked', [direct.ok, direct.failure.kind, direct.failure.reason, direct.failure.blocked],
    [false, 'human', 'tool-missing', true]);
  eq('未注入 translator → 无证据', direct.evidence, []);
  const nra = await createMediaTextAdapter({ runner: noRunner }).translate({ text: 'hello' });
  eq('适配器未注入 translator → blocked tool-missing', [nra.status, nra.reason], ['blocked', 'tool-missing']);
  eq('适配器未注入 translator → 无证据', nra.evidence, []);

  const calls = [];
  const translator = async payload => {
    calls.push(payload);
    return { text: '你好', evidence: [] };
  };
  const runner = createTranslateRunner({ translator });
  const adapter = createMediaTextAdapter({ runner });
  const task = { text: 'hello', targetLang: 'zh', sourceLang: 'en' };
  const before = JSON.stringify(task);
  const t = await adapter.translate(task);
  eq('translate ok', t.ok, true);
  eq('translate status done', t.status, 'done');
  eq('translate 文本', t.output.text, '你好');
  eq('translate 调用 translator 1 次', calls.length, 1);
  eq('translator 收到 text', calls[0].text, 'hello');
  eq('translator 收到 sourceLang/targetLang', [calls[0].sourceLang, calls[0].targetLang], ['en', 'zh']);
  eq('translate task 未修改', JSON.stringify(task), before);

  const objTranslatorCalls = [];
  const objRunner = createTranslateRunner({
    translator: {
      translate(payload) {
        objTranslatorCalls.push(payload);
        return { translated: '译文', segments: ['译文'] };
      }
    }
  });
  const objr = await createMediaTextAdapter({ runner: objRunner }).translate({ text: 'source' });
  eq('对象 translator.translate 可用', objr.ok, true);
  eq('对象 translator 输出文本', objr.output.text, '译文');
  eq('对象 translator 调用 1 次', objTranslatorCalls.length, 1);

  const pageBridge = { translate: async () => '页面译文' };
  const bridgeRunner = createTranslateRunner({ pageBridge });
  const br = await createMediaTextAdapter({ runner: bridgeRunner }).translate({ text: 'page' });
  eq('pageBridge.translate 可用', br.ok, true);
  eq('pageBridge 译文', br.output.text, '页面译文');

  const echoRunner = createTranslateRunner({ translator: async () => 'hello' });
  const er = await createMediaTextAdapter({ runner: echoRunner }).translate({ text: 'hello' });
  eq('translator 原样返回源文本 → failed', er.status, 'failed');
  eq('回显源文本 → fatal invalid-output', [er.failure.kind, er.reason], ['fatal', 'invalid-output']);
  eq('回显源文本 → 无证据', er.evidence, []);
  eq('回显源文本 → output=null', er.output, null);

  const emptyRunner = createTranslateRunner({ translator: async () => '' });
  const em = await createMediaTextAdapter({ runner: emptyRunner }).translate({ text: 'hello' });
  eq('空翻译 → fatal', [em.failure.kind, em.reason], ['fatal', 'invalid-result']);
  eq('空翻译 → 无证据', em.evidence, []);

  const nullRunner = createTranslateRunner({ translator: async () => null });
  const nu = await createMediaTextAdapter({ runner: nullRunner }).translate({ text: 'hello' });
  eq('null 结果 → fatal/empty-result', [nu.failure.kind, nu.reason], ['fatal', 'empty-result']);

  const noOutputRunner = createTranslateRunner({ translator: async () => ({ ok: true }) });
  const no = await createMediaTextAdapter({ runner: noOutputRunner }).translate({ text: 'hello' });
  eq('无译文无证据 → fatal/empty-output', [no.failure.kind, no.reason], ['fatal', 'empty-output']);

  const failRunner = createTranslateRunner({ translator: async () => ({ ok: false, reason: '429 rate limit' }) });
  const fr = await createMediaTextAdapter({ runner: failRunner }).translate({ text: 'hello' });
  eq('translator 限流 → wait', [fr.failure.kind, fr.reason], ['wait', 'rate-limited']);

  const throwRunner = createTranslateRunner({ translator: async () => { throw new Error('unsupported target'); } });
  const thr = await createMediaTextAdapter({ runner: throwRunner }).translate({ text: 'hello' });
  eq('translator 抛不支持 → fatal/unsupported', [thr.failure.kind, thr.reason], ['fatal', 'unsupported']);

  const domRunner = createTranslateRunner({
    translator: async () => ({ evidence: [{ kind: 'dom', url: 'https://example.test/learn' }] })
  });
  const dom = await createMediaTextAdapter({ runner: domRunner }).translate({ text: 'hello' });
  eq('仅 DOM 证据 → ok', dom.ok, true);
  eq('DOM 证据保留', dom.evidence[0].kind, 'dom');

  const fileRunner = createTranslateRunner({
    translator: async () => ({ text: '译文', evidence: [{ kind: 'file', path: 'captures/translate.txt' }] })
  });
  const fres = await createMediaTextAdapter({ runner: fileRunner }).translate({ text: 'hello' });
  eq('translate 文件证据路径原样', fres.evidence[0].path, 'captures/translate.txt');

  const segRunner = createTranslateRunner({
    translator: async () => ({ segments: [{ text: '第一句' }, { text: '第二句' }] })
  });
  const segr = await createMediaTextAdapter({ runner: segRunner }).translate({
    segments: ['one', 'two']
  });
  eq('segments-only 输出拼出 text', segr.output.text, '第一句\n第二句');
  eq('segments 归一化为字符串数组', segr.output.segments, ['第一句', '第二句']);

  const gplNote = /GPL-3\.0/.test(runnersSrc) && !/FluentRead\s*\/\s*FluentRead/.test(runnersSrc);
  ok('translate 实现注明只借思想且未复制上游代码', gplNote);
}

console.log('\n[6] 外部进程 host：参数数组 / 超时 / 输出上限 / 无 shell / 不重试');
{
  const plan = child => {
    child.stdout.emit('data', Buffer.from('hello '));
    child.stdout.emit('data', 'world');
    child.stderr.emit('data', Buffer.from('warn'));
    child.emit('close', 0, null);
  };
  const good = spawnPlan(plan);
  const host = createProcessHost({ spawnImpl: good.spawnImpl });
  const res = await host.run('python', ['-c', 'print("a; rm -rf")', 'arg with space'], { timeoutMs: 1000 });
  eq('host 成功 ok', res.ok, true);
  eq('host 成功 code', res.code, 0);
  eq('host 成功 stdout', res.stdout, 'hello world');
  eq('host 成功 stderr', res.stderr, 'warn');
  eq('host 成功 timedOut', res.timedOut, false);
  eq('spawn 调用 1 次', good.calls.length, 1);
  eq('spawn command 原样', good.calls[0].command, 'python');
  eq('spawn args 原样数组（含分号/空格）', good.calls[0].args, ['-c', 'print("a; rm -rf")', 'arg with space']);
  eq('spawn shell=false', good.calls[0].options.shell, false);
  eq('spawn windowsHide', good.calls[0].options.windowsHide, true);
  eq('spawn stdio', good.calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);

  const badPlan = spawnPlan(child => child.emit('close', 2, null));
  const badHost = createProcessHost({ spawnImpl: badPlan.spawnImpl });
  const badRes = await badHost.run('py', ['x'], { timeoutMs: 1000 });
  eq('非零退出 ok=false', badRes.ok, false);
  eq('非零退出 code', badRes.code, 2);
  eq('非零退出 reason', badRes.reason, 'exit-nonzero');
  eq('非零退出不自动重试', badPlan.calls.length, 1);

  const slow = spawnPlan();
  const slowHost = createProcessHost({ spawnImpl: slow.spawnImpl });
  const slowRes = await slowHost.run('py', ['slow'], { timeoutMs: 20 });
  eq('超时 timedOut=true', slowRes.timedOut, true);
  eq('超时 ok=false', slowRes.ok, false);
  eq('超时 reason=timeout', slowRes.reason, 'timeout');
  eq('超时 code=null', slowRes.code, null);
  ok('超时会 kill 子进程', slow.calls[0].child.killCalls.length >= 1);
  eq('超时不再重试', slow.calls.length, 1);

  const big = spawnPlan(child => {
    child.stdout.emit('data', Buffer.from('x'.repeat(100)));
  });
  const bigHost = createProcessHost({ spawnImpl: big.spawnImpl });
  const bigRes = await bigHost.run('py', ['big'], { timeoutMs: 1000, maxOutputBytes: 10 });
  eq('输出上限 ok=false', bigRes.ok, false);
  eq('输出上限 outputLimitExceeded', bigRes.outputLimitExceeded, true);
  eq('输出上限 truncated', bigRes.truncated, true);
  eq('输出上限 stdout 被截断', bigRes.stdout.length, 10);
  eq('输出上限 reason', bigRes.reason, 'output-limit');
  ok('输出超限会 kill 子进程', big.calls[0].child.killCalls.length >= 1);

  let spawnCalls = 0;
  const throwingHost = createProcessHost({
    spawnImpl: () => {
      spawnCalls++;
      const err = new Error('spawn ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
  });
  const th = await throwingHost.run('missing-tool', [], { timeoutMs: 1000 });
  eq('spawn 异常不抛出', th.ok, false);
  eq('spawn 异常 error.code', th.error.code, 'ENOENT');
  eq('spawn 异常 reason', th.reason, 'spawn-failed');
  eq('spawn 异常不重试', spawnCalls, 1);

  const errorPlan = spawnPlan(child => {
    const err = new Error('spawn ENOENT');
    err.code = 'ENOENT';
    child.emit('error', err);
  });
  const errorHost = createProcessHost({ spawnImpl: errorPlan.spawnImpl });
  const errRes = await errorHost.run('nope', [], { timeoutMs: 1000 });
  eq('子进程 error 事件 → ok=false', errRes.ok, false);
  eq('子进程 error 事件 → error.code', errRes.error.code, 'ENOENT');
  eq('子进程 error 事件 → reason', errRes.reason, 'spawn-failed');

  let invalidSpawnCalls = 0;
  const invalidHost = createProcessHost({ spawnImpl: () => { invalidSpawnCalls++; return fakeChild(); } });
  const ic = await invalidHost.run('', [], {});
  eq('空命令 → invalid-command', [ic.ok, ic.reason], [false, 'invalid-command']);
  const ia = await invalidHost.run('py', 'not-an-array', {});
  eq('args 非数组 → invalid-args', [ia.ok, ia.reason], [false, 'invalid-args']);
  const is = await invalidHost.run('py', ['ok', 42], {});
  eq('args 含非字符串 → invalid-args', [is.ok, is.reason], [false, 'invalid-args']);
  eq('非法调用不 spawn', invalidSpawnCalls, 0);

  const whereFoundPlan = spawnPlan(child => child.emit('close', 0, null));
  const whereHost = createProcessHost({ spawnImpl: whereFoundPlan.spawnImpl, platform: 'win32' });
  const found = await whereHost.hasCommand('py');
  eq('hasCommand 找到 → true', found, true);
  eq('hasCommand 用 where.exe', whereFoundPlan.calls[0].command, 'where.exe');
  eq('hasCommand 参数是命令名', whereFoundPlan.calls[0].args, ['py']);
  eq('hasCommand 也不走 shell', whereFoundPlan.calls[0].options.shell, false);

  const whereMissPlan = spawnPlan(child => child.emit('close', 1, null));
  const whereMissHost = createProcessHost({ spawnImpl: whereMissPlan.spawnImpl, platform: 'win32' });
  const missing = await whereMissHost.hasCommand('nope');
  eq('hasCommand 未找到 → false', missing, false);
  eq('hasCommand 未找到不重试', whereMissPlan.calls.length, 1);
  eq('hasCommand 空命令 → false', await whereMissHost.hasCommand(''), false);
}

console.log('\n[7] 组合 runner 与适配器端到端（fake host / fake bridge）');
{
  const host = createFakeHost({
    runImpl: ({ command, args }) => {
      if (command === 'py') {
        return {
          stdout: '[   0.00-   1.00] hi\n# done small 0.4s -> captures/transcript.txt\n'
        };
      }
      if (command === 'powershell.exe') {
        return {
          stdout: `saved -> ${args[args.length - 1].replace(/\.png$/, '.ocr.txt')}\n---- text ----\nOCR text`
        };
      }
      return { stdout: '' };
    }
  });
  const bridge = {
    readMediaUrls: async () => ['https://cdn.example.test/course.m3u8']
  };
  const runner = createMediaTextRunner({
    processHost: host,
    pageBridge: bridge,
    translator: async payload => ({ text: payload.text === 'hello' ? '你好' : '译文' })
  });
  const adapter = createMediaTextAdapter({ runner });

  const h = await adapter.harvest({ source: 'window.__moocMedia' });
  eq('组合 harvest ok', h.ok, true);
  eq('组合 harvest url', h.output.urls, ['https://cdn.example.test/course.m3u8']);

  const t = await adapter.transcribe({ media: 'audio/a.wav' });
  eq('组合 transcribe ok', t.ok, true);
  eq('组合 transcribe 证据', t.evidence[0].path, 'captures/transcript.txt');

  const o = await adapter.ocr({ frames: ['shots/frame.png'] });
  eq('组合 ocr ok', o.ok, true);
  eq('组合 ocr 文本', o.output.text, 'OCR text');

  const tr = await adapter.translate({ text: 'hello' });
  eq('组合 translate ok', tr.ok, true);
  eq('组合 translate 文本', tr.output.text, '你好');

  eq('组合 hasTool media-hook', await runner.hasTool('media-hook'), true);
  eq('组合 hasTool faster-whisper', await runner.hasTool('faster-whisper'), true);
  eq('组合 hasTool windows-ocr', await runner.hasTool('windows-ocr'), true);
  eq('组合 hasTool translate', await runner.hasTool('translate'), true);
  eq('组合 hasTool 未知', await runner.hasTool('nope'), false);

  const unknown = await runner.run({ capabilityId: 'text.unknown', input: {}, options: {} });
  eq('组合未知能力 → fatal/unknown-capability', [unknown.ok, unknown.failure.kind, unknown.reason],
    [false, 'fatal', 'unknown-capability']);
  eq('组合未知能力 → 无证据', unknown.evidence, []);

  const partial = createMediaTextRunner({});
  eq('空组合 translate 被 hasTool 挡住', await partial.hasTool('translate'), false);
  const p = await createMediaTextAdapter({ runner: partial }).translate({ text: 'x' });
  eq('空组合 translate → blocked tool-missing', [p.status, p.reason], ['blocked', 'tool-missing']);

  const overrideCalls = [];
  const overrideRunner = createMediaTextRunner({
    runners: {
      'text.translate': async req => {
        overrideCalls.push(req.capabilityId);
        return { ok: true, output: { text: 'override' }, evidence: [] };
      }
    }
  });
  const ov = await createMediaTextAdapter({ runner: overrideRunner }).translate({ text: 'x' });
  eq('runners 覆盖生效', ov.ok, true);
  eq('覆盖 runner 被调用', overrideCalls, ['text.translate']);
}

console.log(`\n===== media-text-runner：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
}
