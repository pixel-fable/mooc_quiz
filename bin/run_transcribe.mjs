#!/usr/bin/env node
/**
 * tools/run_transcribe.mjs —— text.transcribe 的薄入口（只做参数校验 / 组装 / 调用 / 输出证据）
 *
 * 用法:
 *   node bin/run_transcribe.mjs --input=<wav> [--output=<txt>] [--model=small] [--language=en]
 *
 * 不包含转写算法、不直接 spawn：唯一外部进程路径是
 * createProcessHost -> createTranscribeRunner -> tools/_whisper.py（faster-whisper）。
 * 强制子进程 HF_HUB_OFFLINE=1 / TRANSFORMERS_OFFLINE=1，禁止联网下载模型。
 * 只打印一个 JSON 结果（ok/capabilityId/status/reason/output/evidence/steps + 运行证据）；
 * 成功退出码 0，任何失败/输出文件缺失退出码 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessHost } from '../packages/hosts/process.mjs';
import { createTranscribeRunner } from '../packages/capabilities/media-text-runners.mjs';
import { createMediaTextAdapter } from '../packages/capabilities/media-text.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CAPABILITY_ID = 'text.transcribe';
const DEFAULT_OUTPUT_DIR = path.join(REPO_ROOT, 'artifacts', 'text_runner_20261215');
const OFFLINE_ENV = Object.freeze({
  HF_HUB_OFFLINE: '1',
  TRANSFORMERS_OFFLINE: '1',
  HF_HUB_DISABLE_TELEMETRY: '1',
  HF_HUB_DISABLE_UPDATE_CHECK: '1'
});
const ALLOWED_OPTIONS = new Set(['input', 'output', 'model', 'language']);

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function failClosed(value) {
  process.exitCode = 1;
  printJson(value);
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) return { ok: false, detail: `unexpected positional argument: ${arg}` };
    const eq = arg.indexOf('=');
    let key;
    let value;
    if (eq >= 0) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return { ok: false, detail: `missing value for --${key}` };
      value = next;
      i++;
    }
    if (!ALLOWED_OPTIONS.has(key)) return { ok: false, detail: `unknown option: --${key}` };
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, detail: `empty value for --${key}` };
    }
    options[key] = value;
  }
  if (!options.input) return { ok: false, detail: 'missing required --input=<wav>' };
  return { ok: true, options };
}

function statOutput(outputPath) {
  try {
    const st = fs.statSync(outputPath);
    return { exists: true, isFile: st.isFile(), bytes: st.isFile() ? st.size : null };
  } catch (err) {
    return { exists: false, isFile: false, bytes: null, error: err && err.code ? String(err.code) : String(err) };
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    return failClosed({
      ok: false,
      capabilityId: CAPABILITY_ID,
      status: 'failed',
      reason: 'invalid-arguments',
      detail: parsed.detail + ' | usage: node bin/run_transcribe.mjs --input=<wav> [--output=<txt>] [--model=small] [--language=en]',
      output: null,
      evidence: [],
      steps: [{ step: 'validate-cli', ok: false, reason: 'invalid-arguments' }]
    });
  }
  const opts = parsed.options;

  const inputArg = opts.input.trim();
  const inputPath = path.resolve(process.cwd(), inputArg);
  let inputStat;
  try {
    inputStat = fs.statSync(inputPath);
  } catch (err) {
    return failClosed({
      ok: false,
      capabilityId: CAPABILITY_ID,
      status: 'failed',
      reason: 'invalid-input',
      detail: `input does not exist or is not accessible: ${inputArg} (${err && err.code ? err.code : String(err)})`,
      output: null,
      evidence: [],
      steps: [{ step: 'validate-input', ok: false, reason: 'input-not-found' }]
    });
  }
  if (!inputStat.isFile()) {
    return failClosed({
      ok: false,
      capabilityId: CAPABILITY_ID,
      status: 'failed',
      reason: 'invalid-input',
      detail: `input is not a regular file: ${inputArg}`,
      output: null,
      evidence: [],
      steps: [{ step: 'validate-input', ok: false, reason: 'input-not-file' }]
    });
  }
  if (!(inputStat.size > 0)) {
    return failClosed({
      ok: false,
      capabilityId: CAPABILITY_ID,
      status: 'failed',
      reason: 'invalid-input',
      detail: `input is empty (size=0): ${inputArg}`,
      output: null,
      evidence: [],
      steps: [{ step: 'validate-input', ok: false, reason: 'input-empty' }]
    });
  }

  const model = (opts.model || 'small').trim();
  const language = (opts.language || 'en').trim();
  const outputPath = opts.output
    ? path.resolve(process.cwd(), opts.output.trim())
    : path.join(DEFAULT_OUTPUT_DIR, `${path.basename(inputPath)}.txt`);
  if (path.resolve(outputPath) === path.resolve(inputPath)) {
    return failClosed({
      ok: false,
      capabilityId: CAPABILITY_ID,
      status: 'failed',
      reason: 'invalid-arguments',
      detail: 'output path must not equal input path',
      output: null,
      evidence: [],
      steps: [{ step: 'validate-output', ok: false, reason: 'output-equals-input' }]
    });
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const startedAt = Date.now();
  const hostRuns = [];
  const hostProbes = [];
  const rawHost = createProcessHost({
    env: OFFLINE_ENV,
    defaultCwd: REPO_ROOT
  });
  // 观察者包装：只记录调用与耗时，返回值原样交还给 runner（不改 runner 行为）。
  const processHost = {
    ...rawHost,
    async run(command, args = [], runOpts = {}) {
      const t0 = Date.now();
      const res = await rawHost.run(command, args, runOpts);
      hostRuns.push({
        command,
        args,
        ok: res.ok === true,
        code: res.code === undefined ? null : res.code,
        reason: res.reason === undefined ? null : res.reason,
        timedOut: res.timedOut === true,
        outputLimitExceeded: res.outputLimitExceeded === true,
        truncated: res.truncated === true,
        signal: res.signal === undefined ? null : res.signal,
        error: res.error || null,
        elapsedMs: Date.now() - t0,
        stdout: typeof res.stdout === 'string' ? res.stdout : '',
        stderr: typeof res.stderr === 'string' ? res.stderr : ''
      });
      return res;
    },
    async hasCommand(command, probeOpts = {}) {
      const t0 = Date.now();
      const res = await rawHost.hasCommand(command, probeOpts);
      hostProbes.push({ command, ok: res === true, elapsedMs: Date.now() - t0 });
      return res;
    }
  };

  const runner = createTranscribeRunner({
    processHost,
    cwd: REPO_ROOT,
    model,
    language
  });
  const adapter = createMediaTextAdapter({ runner });

  let result;
  let adapterError = null;
  try {
    result = await adapter.transcribe({}, { media: inputPath }, { outputPath });
  } catch (err) {
    adapterError = err && err.stack ? String(err.stack) : String(err);
  }
  const elapsedMs = Date.now() - startedAt;

  if (!result || typeof result !== 'object') {
    return failClosed({
      ok: false,
      capabilityId: CAPABILITY_ID,
      status: 'failed',
      reason: 'adapter-exception',
      detail: adapterError,
      output: null,
      evidence: [],
      steps: [{ step: 'run', ok: false, reason: 'adapter-exception' }],
      input: inputPath,
      outputPath,
      model,
      language,
      elapsedMs,
      host: { offlineEnv: OFFLINE_ENV, cwd: REPO_ROOT, probes: hostProbes, runs: hostRuns }
    });
  }

  const outputFile = statOutput(outputPath);
  const adapterOk = result.ok === true;
  const outputFileOk = outputFile.exists && outputFile.isFile && typeof outputFile.bytes === 'number' && outputFile.bytes > 0;
  const ok = adapterOk && outputFileOk;
  const text = result.output && typeof result.output.text === 'string' ? result.output.text : '';
  const segments = result.output && Array.isArray(result.output.segments) ? result.output.segments : [];

  const finalResult = {
    ...result,
    ok,
    adapterOk,
    ...(adapterOk && !outputFileOk
      ? {
          status: 'failed',
          reason: 'missing-output-file',
          failure: {
            kind: 'fatal',
            reason: 'missing-output-file',
            retryable: false,
            blocked: false,
            detail: outputFile.exists
              ? `runner returned ok but output file is not a non-empty regular file: ${outputPath}`
              : `runner returned ok but output file does not exist: ${outputPath}`
          },
          evidence: []
        }
      : {}),
    input: inputPath,
    outputPath,
    inputBytes: inputStat.size,
    model,
    language,
    elapsedMs,
    outputFile: { path: outputPath, ...outputFile },
    textChars: text.length,
    segmentCount: segments.length,
    adapterError,
    host: {
      offlineEnv: OFFLINE_ENV,
      cwd: REPO_ROOT,
      python: 'py',
      pythonArgs: ['-3.13', '-X', 'utf8'],
      scriptPath: 'tools/_whisper.py',
      probes: hostProbes,
      runs: hostRuns
    }
  };
  process.exitCode = ok ? 0 : 1;
  printJson(finalResult);
}

try {
  await main();
} catch (err) {
  process.exitCode = 1;
  printJson({
    ok: false,
    capabilityId: CAPABILITY_ID,
    status: 'failed',
    reason: 'entry-exception',
    detail: err && err.stack ? String(err.stack) : String(err),
    output: null,
    evidence: [],
    steps: [{ step: 'entry', ok: false, reason: 'entry-exception' }]
  });
}
