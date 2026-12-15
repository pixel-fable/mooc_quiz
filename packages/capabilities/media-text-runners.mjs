/**
 * packages/capabilities/media-text-runners.mjs —— media/text 真实 runner 工厂
 *
 * 设计仍然是“调用方注入 runner / host”：
 *   - 外部进程（faster-whisper、PowerShell + Windows OCR）只通过注入的 process host 执行；
 *   - 页面/扩展媒体地址只通过注入的 page/extension bridge 读取；
 *   - 下载只通过注入的 downloader；翻译只通过注入的 translator / page bridge；
 *   - 本文件不 import fs / node:child_process，不直接启动任何外部进程或浏览器。
 *
 * 每个 runner 都返回 media-text.mjs 契约的形状：
 *   成功：{ ok: true, output, evidence }
 *   失败：{ ok: false, reason, failure: { kind, reason, retryable, blocked, detail? }, evidence: [] }
 * 绝不补造 URL、文本、文件路径或证据；工具不可用 / 未注入 → blocked/tool-missing。
 *
 * text.translate 只借 FluentRead（GPL-3.0）的“页面文本翻译”思想，没有移植其任何代码；
 * 没有可用的注入 translator/page bridge 时 fail-closed。
 */
import { classifyMediaTextFailure, FAILURE_KINDS } from './media-text.mjs';

/** 在页面 MAIN 世界读取扩展 media_hook.js 写入的 window.__moocMedia。 */
export const MEDIA_HOOK_EXPRESSION = 'Array.isArray(window.__moocMedia) ? window.__moocMedia.slice() : []';

const MEDIA_URL_RE = /\.(m3u8|mp4|mp3|m4a|ts)(\?|#|$)/i;
const MISSING_TOOL_RE = /no module named|modulenotfounderror|cannot find module|no ocr engine|not recognized as the name of|command not found|tool not found|not installed|not recognized as an internal/i;
const VIDEO_LIKE_RE = /\.(mp4|m3u8|ts|mp3|m4a|wav|flv|mkv|mov|webm)(?:[?#]|$)/i;

const DEFAULT_HARVEST_LIMIT = 200;
const HARD_HARVEST_LIMIT = 1000;
const DEFAULT_MAX_DOWNLOADS = 1;
const DEFAULT_WHISPER_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_WHISPER_MAX_OUTPUT = 8 * 1024 * 1024;
const DEFAULT_OCR_TIMEOUT_MS = 60 * 1000;
const DEFAULT_OCR_MAX_OUTPUT = 2 * 1024 * 1024;

const MISSING_BRIDGE = Symbol('missing-bridge');

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function firstString(...values) {
  for (const value of values) {
    if (isNonEmptyString(value)) return value;
  }
  return null;
}

function clip(value, max = 800) {
  const s = String(value == null ? '' : value);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function makeFailure(kind, reason, detail, extra = {}) {
  const out = {
    kind,
    reason,
    retryable: kind === 'retryable' || kind === 'wait',
    blocked: false,
    ...extra
  };
  if (detail) out.detail = clip(detail);
  return out;
}

function fail(kind, reason, detail, extra = {}) {
  return {
    ok: false,
    reason,
    failure: makeFailure(kind, reason, detail, extra),
    evidence: []
  };
}

function failWith(failure) {
  return {
    ok: false,
    reason: failure.reason,
    failure,
    evidence: []
  };
}

function classifyFail(input, opts = {}) {
  return failWith(classifyMediaTextFailure(input, opts));
}

function toolMissing(detail) {
  return fail('human', 'tool-missing', detail, { blocked: true });
}

function invalidConfig(detail) {
  return fail('fatal', 'invalid-config', detail);
}

function invalidInput(detail) {
  return fail('fatal', 'invalid-input', detail);
}

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveLimit(value, fallback, hardMax) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), hardMax);
}

/* ====================================================================== */
/* 外部进程结果解释（transcribe / ocr 共用）                               */
/* ====================================================================== */

function interpretHostResult(result, toolLabel) {
  if (!isObject(result)) {
    return { ok: false, failure: makeFailure('fatal', 'invalid-host-result', `${toolLabel}: host returned non-object`) };
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  if (result.outputLimitExceeded === true || result.reason === 'output-limit') {
    return { ok: false, failure: makeFailure('fatal', 'output-limit', `${toolLabel}: output exceeded limit`) };
  }
  if (result.timedOut === true) {
    return { ok: false, failure: makeFailure('retryable', 'timeout', `${toolLabel}: timed out`) };
  }
  if (result.error || result.reason === 'spawn-failed') {
    const err = isObject(result.error) ? result.error : {};
    const all = [err.code, err.message, stderr, stdout].filter(v => v != null && v !== '').join(' ');
    if (err.code === 'ENOENT' || MISSING_TOOL_RE.test(all)) {
      return {
        ok: false,
        failure: makeFailure('human', 'tool-missing', `${toolLabel}: ${clip(all, 300)}`, { blocked: true })
      };
    }
    return {
      ok: false,
      failure: classifyMediaTextFailure(
        { reason: 'spawn-failed', error: result.error || { message: all } },
        { defaultKind: 'retryable', defaultReason: 'spawn-failed' }
      )
    };
  }
  if (result.code !== 0) {
    const text = [stderr, stdout].filter(Boolean).join('\n');
    if (MISSING_TOOL_RE.test(text)) {
      return {
        ok: false,
        failure: makeFailure('human', 'tool-missing', `${toolLabel}: ${clip(text, 300)}`, { blocked: true })
      };
    }
    return {
      ok: false,
      failure: classifyMediaTextFailure(
        { reason: 'exit-nonzero', error: { message: text || `exit code ${String(result.code)}` } },
        { defaultKind: 'retryable', defaultReason: 'exit-nonzero' }
      )
    };
  }
  return { ok: true, stdout, stderr };
}

async function probeTool(processHost, command, toolLabel) {
  if (!processHost || typeof processHost.hasCommand !== 'function') return { ok: true };
  let available;
  try {
    available = await processHost.hasCommand(command);
  } catch (err) {
    return {
      ok: false,
      failure: makeFailure(
        'human',
        'tool-probe-failed',
        `${toolLabel}: ${clip(err && err.message ? err.message : err, 300)}`,
        { blocked: true }
      )
    };
  }
  const usable = isObject(available)
    ? available.available !== false && available.ok !== false
    : !!available;
  if (!usable) {
    return {
      ok: false,
      failure: makeFailure('human', 'tool-missing', `${toolLabel}: command "${command}" unavailable`, { blocked: true })
    };
  }
  return { ok: true };
}

/* ====================================================================== */
/* media.harvest                                                          */
/* ====================================================================== */

function bridgeContext(req) {
  return {
    capabilityId: req.capabilityId,
    input: req.input,
    task: req.task,
    options: req.options
  };
}

function extractBridgeUrls(raw) {
  if (raw === null || raw === undefined) return { ok: true, urls: [] };
  if (typeof raw === 'string') return { ok: true, urls: [raw] };
  if (Array.isArray(raw)) return { ok: true, urls: raw };
  if (isObject(raw)) {
    for (const key of ['urls', 'media', 'items', 'value', 'result']) {
      if (Array.isArray(raw[key])) return { ok: true, urls: raw[key] };
      if (isObject(raw[key])) {
        for (const inner of ['urls', 'media', 'items', 'value']) {
          if (Array.isArray(raw[key][inner])) return { ok: true, urls: raw[key][inner] };
        }
      }
    }
    return { ok: false };
  }
  return { ok: false };
}

async function callMediaBridge(bridge, req) {
  if (typeof bridge === 'function') return bridge(bridgeContext(req));
  if (isObject(bridge)) {
    const ctx = bridgeContext(req);
    for (const method of ['readMediaUrls', 'getMediaUrls', 'readMedia', 'getMedia', 'getUrls', 'listMediaUrls']) {
      if (typeof bridge[method] === 'function') return bridge[method](ctx);
    }
    if (typeof bridge.evaluate === 'function') return bridge.evaluate(MEDIA_HOOK_EXPRESSION);
  }
  return MISSING_BRIDGE;
}

function normalizeMediaUrls(rawUrls, { pattern, limit }) {
  const seen = new Set();
  const out = [];
  for (const item of rawUrls) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!/^https?:\/\//i.test(trimmed)) continue;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const href = parsed.href;
    if (pattern && !pattern.test(href)) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    out.push(href);
    if (out.length >= limit) break;
  }
  return out;
}

function resolveDownloaderFn(downloader) {
  if (typeof downloader === 'function') return (url, ctx) => downloader(url, ctx);
  if (isObject(downloader)) {
    for (const method of ['download', 'fetch', 'get']) {
      if (typeof downloader[method] === 'function') return (url, ctx) => downloader[method](url, ctx);
    }
  }
  return null;
}

function downloadPathOf(result) {
  if (typeof result === 'string') return result.trim() ? result : null;
  if (!isObject(result)) return null;
  for (const key of ['path', 'file', 'filePath', 'outputPath', 'localPath']) {
    if (isNonEmptyString(result[key])) return result[key];
  }
  return null;
}

async function downloadMediaUrls(urls, targetUrls, req, downloaderFn) {
  const files = [];
  for (const url of targetUrls) {
    let result;
    try {
      result = await downloaderFn(url, {
        urls,
        capabilityId: req.capabilityId,
        input: req.input,
        task: req.task,
        options: req.options
      });
    } catch (err) {
      return {
        ok: false,
        failure: classifyMediaTextFailure(
          { reason: 'download-failed', error: { message: err && err.message ? err.message : String(err) } },
          { defaultKind: 'retryable', defaultReason: 'download-failed' }
        )
      };
    }
    if (isObject(result) && (result.ok === false || result.blocked === true)) {
      return {
        ok: false,
        failure: classifyMediaTextFailure(result, { defaultKind: 'retryable', defaultReason: 'download-failed' })
      };
    }
    const path = downloadPathOf(result);
    if (!path) {
      return {
        ok: false,
        failure: makeFailure('fatal', 'invalid-output', 'downloader returned no file path')
      };
    }
    files.push({ kind: 'file', path });
  }
  return { ok: true, files };
}

/**
 * media.harvest runner：读取注入 bridge 的 window.__moocMedia，规范化/去重为 URL 证据；
 * 注入 downloader 时再产出 file 证据。
 */
export function createMediaHarvestRunner({
  pageBridge,
  downloader,
  limit = DEFAULT_HARVEST_LIMIT,
  maxDownloads = DEFAULT_MAX_DOWNLOADS,
  mediaPattern = MEDIA_URL_RE
} = {}) {
  async function run(req = {}) {
    const input = isObject(req.input) ? req.input : {};
    const options = isObject(req.options) ? req.options : {};

    if (pageBridge == null) {
      return toolMissing('media-hook: no injected page/extension bridge');
    }

    let pattern = mediaPattern;
    if (input.pattern !== undefined) {
      if (!isNonEmptyString(input.pattern)) return invalidInput('pattern must be a non-empty string');
      try {
        pattern = new RegExp(input.pattern, 'i');
      } catch (err) {
        return invalidInput('pattern is not a valid regular expression: ' + clip(err && err.message ? err.message : err, 200));
      }
    }

    let raw;
    try {
      raw = await callMediaBridge(pageBridge, req);
    } catch (err) {
      return classifyFail(
        { error: err },
        { defaultKind: 'retryable', defaultReason: 'bridge-failed' }
      );
    }
    if (raw === MISSING_BRIDGE) {
      return toolMissing('media-hook: page/extension bridge has no readable media method');
    }

    const extracted = extractBridgeUrls(raw);
    if (!extracted.ok) {
      return fail('fatal', 'invalid-output', 'media bridge returned an unsupported shape');
    }

    const urlLimit = resolveLimit(
      input.limit !== undefined ? input.limit : options.limit,
      resolveLimit(limit, DEFAULT_HARVEST_LIMIT, HARD_HARVEST_LIMIT),
      HARD_HARVEST_LIMIT
    );
    const urls = normalizeMediaUrls(extracted.urls, { pattern, limit: urlLimit });
    if (urls.length === 0) {
      return fail('fatal', 'empty-output', 'no valid media urls from window.__moocMedia');
    }

    const evidence = urls.map(url => ({ kind: 'url', url }));
    const downloaderFn = resolveDownloaderFn(downloader);
    let downloadedFiles = [];
    if (downloaderFn) {
      const dLimit = resolveLimit(
        options.maxDownloads !== undefined ? options.maxDownloads : maxDownloads,
        resolveLimit(maxDownloads, DEFAULT_MAX_DOWNLOADS, HARD_HARVEST_LIMIT),
        urls.length
      );
      const targets = urls.slice(0, Math.max(1, dLimit));
      const downloaded = await downloadMediaUrls(urls, targets, req, downloaderFn);
      if (!downloaded.ok) return failWith(downloaded.failure);
      downloadedFiles = downloaded.files;
      evidence.push(...downloadedFiles);
    }

    return {
      ok: true,
      output: {
        urls,
        count: urls.length,
        ...(downloadedFiles.length ? { files: downloadedFiles.map(f => f.path) } : {})
      },
      evidence
    };
  }

  function hasTool(name) {
    return name === 'media-hook' ? pageBridge != null : false;
  }

  return { run, hasTool, tool: 'media-hook' };
}

/* ====================================================================== */
/* text.transcribe                                                        */
/* ====================================================================== */

function parseWhisperText(stdout) {
  const textOut = String(stdout == null ? '' : stdout).replace(/\r\n?/g, '\n');
  const segments = [];
  const plain = [];
  let outputPath = null;
  for (const rawLine of textOut.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const done = line.match(/^#\s*done\b.*?->\s*(.+?)\s*$/i);
    if (done) {
      if (done[1].trim()) outputPath = done[1].trim();
      continue;
    }
    const seg = line.match(/^\[\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*\]\s*(.*)$/);
    if (seg) {
      const text = seg[3].trim();
      if (text) segments.push({ start: Number(seg[1]), end: Number(seg[2]), text });
      continue;
    }
    if (line.trimStart().startsWith('#')) continue;
    const text = line.trim();
    if (text) plain.push(text);
  }
  const text = (segments.length ? segments.map(s => s.text) : plain).join('\n').trim();
  return { text, segments, outputPath };
}

function parseWhisperJson(stdout) {
  const raw = String(stdout == null ? '' : stdout).trim();
  if (!raw) return { ok: false, reason: 'invalid-output', detail: 'empty JSON stdout' };
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: 'invalid-output', detail: 'bad JSON: ' + clip(err && err.message ? err.message : err, 300) };
  }
  if (!isObject(data)) return { ok: false, reason: 'invalid-output', detail: 'JSON root must be an object' };

  const segments = [];
  if (data.segments !== undefined) {
    if (!Array.isArray(data.segments)) {
      return { ok: false, reason: 'invalid-output', detail: 'segments must be an array' };
    }
    for (const item of data.segments) {
      if (typeof item === 'string') {
        if (item.trim()) segments.push({ text: item.trim() });
        continue;
      }
      if (!isObject(item) || !isNonEmptyString(item.text)) {
        return { ok: false, reason: 'invalid-output', detail: 'invalid segment entry' };
      }
      const seg = { text: item.text.trim() };
      if (typeof item.start === 'number' && Number.isFinite(item.start)) seg.start = item.start;
      if (typeof item.end === 'number' && Number.isFinite(item.end)) seg.end = item.end;
      segments.push(seg);
    }
  }

  let text = firstString(data.text, data.transcript) || '';
  if (!text && segments.length) text = segments.map(s => s.text).join('\n');
  const outputPath = firstString(data.outputFile, data.outputPath, data.out, data.path);
  return { ok: true, text: text.trim(), segments, outputPath };
}

/**
 * text.transcribe runner：通过注入 process host 调 faster-whisper。
 * 默认命令复用仓内 tools/_whisper.py（`py -3.13 -X utf8 tools/_whisper.py <audio> <model> <out>`）；
 * outputFormat='json' 用于注入会输出 JSON 的自定义脚本（坏 JSON 按 fatal/invalid-output 分类）。
 */
export function createTranscribeRunner({
  processHost,
  python = 'py',
  pythonArgs = ['-3.13', '-X', 'utf8'],
  scriptPath = 'tools/_whisper.py',
  model: defaultModel = 'small',
  outputFormat = 'text',
  outputPath: defaultOutputPath = 'artifacts/_transcribe.txt',
  language: defaultLanguage = 'en',
  supportedLanguages = ['en'],
  timeoutMs: defaultTimeoutMs = DEFAULT_WHISPER_TIMEOUT_MS,
  maxOutputBytes: defaultMaxOutputBytes = DEFAULT_WHISPER_MAX_OUTPUT,
  cwd: defaultCwd,
  requireConfirmedOutput = true,
  probeToolAvailable = true
} = {}) {
  async function run(req = {}) {
    if (!processHost || typeof processHost.run !== 'function') {
      return toolMissing('faster-whisper: no injected process host');
    }
    const input = isObject(req.input) ? req.input : {};
    const options = isObject(req.options) ? req.options : {};

    if (!isNonEmptyString(python)) return invalidConfig('python command is required');
    if (!Array.isArray(pythonArgs) || pythonArgs.some(a => typeof a !== 'string')) {
      return invalidConfig('pythonArgs must be an array of strings');
    }
    if (!isNonEmptyString(scriptPath)) return invalidConfig('scriptPath is required');
    if (outputFormat !== 'text' && outputFormat !== 'json') {
      return invalidConfig('outputFormat must be text or json');
    }

    const media = firstString(input.media, input.mediaPath, input.path, input.url);
    if (!media) return invalidInput('missing media/mediaPath/path/url');
    if (input.model !== undefined && !isNonEmptyString(input.model)) {
      return invalidInput('model must be a non-empty string');
    }
    if (input.language !== undefined && !isNonEmptyString(input.language)) {
      return invalidInput('language must be a non-empty string');
    }
    if (input.maxSeconds !== undefined) {
      return fail('fatal', 'unsupported', 'maxSeconds is not supported by the configured transcribe script');
    }

    const model = firstString(input.model, defaultModel) || 'small';
    const language = firstString(input.language, defaultLanguage) || 'en';
    const langBase = language.toLowerCase().split('-')[0];
    const languageSupported = (Array.isArray(supportedLanguages) ? supportedLanguages : [])
      .some(l => {
        if (!isNonEmptyString(l)) return false;
        const allowed = l.toLowerCase();
        return allowed === language.toLowerCase() || allowed.split('-')[0] === langBase;
      });
    if (!languageSupported) {
      return fail('fatal', 'unsupported', `configured transcribe script does not support language "${language}"`);
    }

    let outPath = null;
    if (typeof defaultOutputPath === 'function') {
      try {
        outPath = defaultOutputPath(input, req);
      } catch (err) {
        return invalidConfig('outputPath function failed: ' + clip(err && err.message ? err.message : err, 200));
      }
    }
    outPath = firstString(options.outputPath, options.outputFile, options.out, outPath, defaultOutputPath);
    if (!outPath) return invalidInput('transcript output path is required');

    if (probeToolAvailable) {
      const probe = await probeTool(processHost, python, 'faster-whisper');
      if (!probe.ok) return failWith(probe.failure);
    }

    const args = [...pythonArgs, scriptPath, media, model, outPath];
    const timeoutMs = positiveNumber(options.timeoutMs, positiveNumber(defaultTimeoutMs, DEFAULT_WHISPER_TIMEOUT_MS));
    const maxOutputBytes = positiveNumber(options.maxOutputBytes, positiveNumber(defaultMaxOutputBytes, DEFAULT_WHISPER_MAX_OUTPUT));
    const cwd = firstString(options.cwd, defaultCwd) || undefined;

    let hostResult;
    try {
      hostResult = await processHost.run(python, args, { timeoutMs, cwd, maxOutputBytes });
    } catch (err) {
      return classifyFail(
        { error: err },
        { defaultKind: 'retryable', defaultReason: 'process-host-threw' }
      );
    }

    const interpreted = interpretHostResult(hostResult, 'faster-whisper');
    if (!interpreted.ok) return failWith(interpreted.failure);

    let parsed;
    if (outputFormat === 'json') {
      parsed = parseWhisperJson(interpreted.stdout);
      if (!parsed.ok) return fail('fatal', parsed.reason, parsed.detail);
    } else {
      parsed = parseWhisperText(interpreted.stdout);
    }
    if (!isNonEmptyString(parsed.text)) {
      return fail('fatal', 'empty-output', 'faster-whisper produced an empty transcript');
    }

    let evidencePath = firstString(parsed.outputPath);
    if (!evidencePath) {
      if (requireConfirmedOutput) {
        return fail('fatal', 'unconfirmed-output', 'faster-whisper did not report the transcript output path');
      }
      evidencePath = firstString(outPath);
    }
    if (!evidencePath) return fail('fatal', 'missing-evidence', 'no transcript output path');

    return {
      ok: true,
      output: {
        text: parsed.text,
        segments: parsed.segments,
        model,
        media,
        language,
        outputPath: evidencePath
      },
      evidence: [{ kind: 'file', path: evidencePath }]
    };
  }

  function hasTool(name) {
    return name === 'faster-whisper' ? !!(processHost && typeof processHost.run === 'function') : false;
  }

  return { run, hasTool, tool: 'faster-whisper' };
}

/* ====================================================================== */
/* text.ocr                                                               */
/* ====================================================================== */

function parseOcrStdout(stdout) {
  const s = String(stdout == null ? '' : stdout).replace(/\r\n?/g, '\n');
  const marker = /^----\s*text\s*----\s*$/m.exec(s);
  const header = marker ? s.slice(0, marker.index) : s;

  const saved = [];
  for (const m of header.matchAll(/^saved\s*->\s*(.+?)\s*$/gmi)) {
    if (m[1].trim()) saved.push(m[1].trim());
  }

  let body;
  if (marker) {
    body = s.slice(marker.index + marker[0].length).replace(/^\n+/, '');
  } else {
    body = s.split('\n')
      .filter(line => !/^OCR lines:/i.test(line) && !/^saved\s*->/i.test(line))
      .join('\n')
      .replace(/^\n+/, '');
  }
  return {
    text: body.trim(),
    outputPath: saved.length ? saved[saved.length - 1] : null
  };
}

function collectOcrFrames(input) {
  if (input.frames !== undefined) {
    if (!Array.isArray(input.frames)) return { ok: false, reason: 'invalid-input' };
    const frames = [];
    for (const f of input.frames) if (isNonEmptyString(f)) frames.push(f.trim());
    if (frames.length) return { ok: true, frames };
    if (input.frames.length > 0 && !firstString(input.path, input.mediaPath, input.media)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }
  const candidate = firstString(input.path, input.mediaPath, input.media);
  if (candidate) {
    const p = candidate.trim();
    if (/^https?:\/\//i.test(p) || VIDEO_LIKE_RE.test(p)) {
      return {
        ok: false,
        reason: 'unsupported',
        detail: 'Windows OCR runner needs image frames; frame extraction is not available here (supply frames)'
      };
    }
    return { ok: true, frames: [p] };
  }
  if (isNonEmptyString(input.url)) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: 'Windows OCR runner needs image frames; frame extraction is not available here (supply frames)'
    };
  }
  return { ok: false, reason: 'invalid-input' };
}

/**
 * text.ocr runner：通过注入 process host 调 Windows OCR（复用仓内 ocr.ps1 的 -Path 调用方式）。
 * 只处理调用方给出的图片帧；不抽帧、不启动浏览器。
 */
export function createOcrRunner({
  processHost,
  powershell = 'powershell.exe',
  powershellArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'],
  scriptPath = 'ocr.ps1',
  language: defaultLanguage = 'en-US',
  supportedLanguages = ['en-US', 'en'],
  timeoutMs: defaultTimeoutMs = DEFAULT_OCR_TIMEOUT_MS,
  maxOutputBytes: defaultMaxOutputBytes = DEFAULT_OCR_MAX_OUTPUT,
  cwd: defaultCwd,
  probeToolAvailable = true,
  includeFrameEvidence = true
} = {}) {
  async function run(req = {}) {
    if (!processHost || typeof processHost.run !== 'function') {
      return toolMissing('windows-ocr: no injected process host');
    }
    const input = isObject(req.input) ? req.input : {};
    const options = isObject(req.options) ? req.options : {};

    if (!isNonEmptyString(powershell)) return invalidConfig('powershell command is required');
    if (!Array.isArray(powershellArgs) || powershellArgs.some(a => typeof a !== 'string')) {
      return invalidConfig('powershellArgs must be an array of strings');
    }
    if (!isNonEmptyString(scriptPath)) return invalidConfig('scriptPath is required');
    if (input.language !== undefined && !isNonEmptyString(input.language)) {
      return invalidInput('language must be a non-empty string');
    }

    const language = firstString(input.language, defaultLanguage) || 'en-US';
    const langBase = language.toLowerCase().split('-')[0];
    const languageSupported = (Array.isArray(supportedLanguages) ? supportedLanguages : [])
      .some(l => {
        if (!isNonEmptyString(l)) return false;
        const allowed = l.toLowerCase();
        return allowed === language.toLowerCase() || allowed.split('-')[0] === langBase;
      });
    if (!languageSupported) {
      return fail('fatal', 'unsupported', `Windows OCR script does not support language "${language}"`);
    }

    const targets = collectOcrFrames(input);
    if (!targets.ok) {
      if (targets.reason === 'invalid-input') return invalidInput('missing frames/path/media input');
      return fail('fatal', targets.reason, targets.detail);
    }

    if (probeToolAvailable) {
      const probe = await probeTool(processHost, powershell, 'windows-ocr');
      if (!probe.ok) return failWith(probe.failure);
    }

    const timeoutMs = positiveNumber(options.timeoutMs, positiveNumber(defaultTimeoutMs, DEFAULT_OCR_TIMEOUT_MS));
    const maxOutputBytes = positiveNumber(options.maxOutputBytes, positiveNumber(defaultMaxOutputBytes, DEFAULT_OCR_MAX_OUTPUT));
    const cwd = firstString(options.cwd, defaultCwd) || undefined;

    const frames = [];
    const evidence = [];
    const seenPaths = new Set();
    const addEvidence = (path, note) => {
      if (!isNonEmptyString(path)) return;
      if (seenPaths.has(path)) return;
      seenPaths.add(path);
      evidence.push({ kind: 'file', path, ...(note ? { note } : {}) });
    };

    for (const frame of targets.frames) {
      const args = [...powershellArgs, '-File', scriptPath, '-Path', frame];
      let hostResult;
      try {
        hostResult = await processHost.run(powershell, args, { timeoutMs, cwd, maxOutputBytes });
      } catch (err) {
        return classifyFail(
          { error: err },
          { defaultKind: 'retryable', defaultReason: 'process-host-threw' }
        );
      }

      const interpreted = interpretHostResult(hostResult, 'windows-ocr');
      if (!interpreted.ok) return failWith(interpreted.failure);
      if (/NO OCR ENGINE/i.test(interpreted.stdout) || /NO OCR ENGINE/i.test(interpreted.stderr)) {
        return toolMissing('windows-ocr: NO OCR ENGINE');
      }

      const parsed = parseOcrStdout(interpreted.stdout);
      if (!isNonEmptyString(parsed.text)) {
        return fail('fatal', 'empty-output', `windows-ocr: no text recognized in ${frame}`);
      }
      const entry = { path: frame, text: parsed.text };
      if (parsed.outputPath) entry.ocrFile = parsed.outputPath;
      frames.push(entry);

      if (includeFrameEvidence) addEvidence(frame, 'frame');
      if (parsed.outputPath) addEvidence(parsed.outputPath, 'ocr');
    }

    if (frames.length === 0) {
      return fail('fatal', 'empty-output', 'windows-ocr: no frames processed');
    }

    const ocrFiles = frames.map(f => f.ocrFile).filter(isNonEmptyString);
    return {
      ok: true,
      output: {
        text: frames.map(f => f.text).join('\n'),
        frames,
        ...(ocrFiles.length ? { ocrFiles } : {})
      },
      evidence
    };
  }

  function hasTool(name) {
    return name === 'windows-ocr' ? !!(processHost && typeof processHost.run === 'function') : false;
  }

  return { run, hasTool, tool: 'windows-ocr' };
}

/* ====================================================================== */
/* text.translate                                                         */
/* ====================================================================== */

function resolveTranslateFn(translator, pageBridge) {
  if (typeof translator === 'function') return payload => translator(payload);
  if (isObject(translator)) {
    for (const method of ['translate', 'run', 'call']) {
      if (typeof translator[method] === 'function') return payload => translator[method](payload);
    }
  }
  if (isObject(pageBridge) && typeof pageBridge.translate === 'function') {
    return payload => pageBridge.translate(payload);
  }
  return null;
}

function extractTranslateResult(raw) {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ok: false, detail: 'empty translation text' };
    return { ok: true, output: { text }, evidence: [] };
  }
  const evidenceRaw = raw.evidence !== undefined
    ? raw.evidence
    : (raw.artifacts !== undefined ? raw.artifacts : (raw.files !== undefined ? raw.files : []));

  let text = null;
  for (const key of ['text', 'translated', 'translation']) {
    if (!text && isNonEmptyString(raw[key])) text = raw[key].trim();
  }
  if (!text && typeof raw.output === 'string' && isNonEmptyString(raw.output)) text = raw.output.trim();
  if (!text && isObject(raw.output)) {
    for (const key of ['text', 'translated', 'translation']) {
      if (!text && isNonEmptyString(raw.output[key])) text = raw.output[key].trim();
    }
  }
  const html = firstString(raw.html, isObject(raw.output) ? raw.output.html : undefined);
  const rawSegments = raw.segments !== undefined
    ? raw.segments
    : (isObject(raw.output) ? raw.output.segments : undefined);
  if (rawSegments !== undefined && !Array.isArray(rawSegments)) {
    return { ok: false, detail: 'translated segments must be an array' };
  }
  const segments = [];
  if (Array.isArray(rawSegments)) {
    for (const seg of rawSegments) {
      if (isNonEmptyString(seg)) segments.push(seg.trim());
      else if (isObject(seg) && isNonEmptyString(seg.text)) segments.push(seg.text.trim());
      else return { ok: false, detail: 'invalid translated segment' };
    }
  }
  if (!text && segments.length) text = segments.join('\n');

  const output = {};
  if (isNonEmptyString(text)) output.text = text;
  if (segments.length) output.segments = segments;
  if (isNonEmptyString(html)) output.html = html;
  return { ok: true, output, evidence: evidenceRaw == null ? [] : evidenceRaw };
}

function sourceTextOf(input) {
  if (isNonEmptyString(input.text)) return input.text.trim();
  if (Array.isArray(input.segments)) {
    const parts = [];
    for (const seg of input.segments) {
      if (isNonEmptyString(seg)) parts.push(seg.trim());
      else if (isObject(seg) && isNonEmptyString(seg.text)) parts.push(seg.text.trim());
    }
    if (parts.length) return parts.join('\n');
  }
  return null;
}

/**
 * text.translate runner：只借“页面文本翻译”的思想（FluentRead 是 GPL-3.0，未复制任何代码）。
 * 没有注入 translator / pageBridge.translate 时 fail-closed（blocked/tool-missing），绝不假装翻译成功。
 */
export function createTranslateRunner({ translator, pageBridge } = {}) {
  async function run(req = {}) {
    const translateFn = resolveTranslateFn(translator, pageBridge);
    if (!translateFn) {
      return toolMissing('translate: no injected translator/page bridge (FluentRead GPL-3.0 code not copied)');
    }
    const input = isObject(req.input) ? req.input : {};
    const options = isObject(req.options) ? req.options : {};

    const payload = {
      capabilityId: 'text.translate',
      text: input.text,
      segments: input.segments,
      html: input.html,
      url: input.url,
      path: input.path,
      sourceLang: input.sourceLang,
      targetLang: input.targetLang,
      input,
      task: req.task,
      options
    };

    let raw;
    try {
      raw = await translateFn(payload);
    } catch (err) {
      return classifyFail(
        { error: err },
        { defaultKind: 'retryable', defaultReason: 'translator-failed' }
      );
    }

    if (raw == null) {
      return fail('fatal', 'empty-result', 'translator returned no result');
    }
    if (typeof raw !== 'string' && !isObject(raw)) {
      return fail('fatal', 'invalid-result', 'translator returned an unsupported value');
    }

    if (isObject(raw)) {
      const blocked = raw.blocked === true || (isObject(raw.failure) && raw.failure.blocked === true);
      if (raw.ok === false || blocked) {
        if (isObject(raw.failure) && FAILURE_KINDS.includes(raw.failure.kind)) {
          const failure = {
            retryable: raw.failure.kind === 'retryable' || raw.failure.kind === 'wait',
            blocked: false,
            ...raw.failure,
            reason: raw.failure.reason || raw.reason || raw.failure.kind
          };
          return failWith(failure);
        }
        return classifyFail(
          {
            reason: raw.reason || 'translate-failed',
            blocked,
            error: raw.error
          },
          { defaultKind: 'retryable', defaultReason: raw.reason || 'translate-failed' }
        );
      }
    }

    const extracted = extractTranslateResult(raw);
    if (!extracted.ok) return fail('fatal', 'invalid-result', extracted.detail);

    const output = extracted.output;
    const evidence = extracted.evidence;
    const hasOutput = isNonEmptyString(output.text) || isNonEmptyString(output.html)
      || (Array.isArray(output.segments) && output.segments.length > 0);
    const hasEvidence = Array.isArray(evidence) ? evidence.length > 0 : (evidence != null && evidence !== '');
    if (!hasOutput && !hasEvidence) {
      return fail('fatal', 'empty-output', 'translator produced no translated text or evidence');
    }

    const sourceText = sourceTextOf(input);
    if (isNonEmptyString(output.text) && sourceText && output.text.trim() === sourceText) {
      return fail('fatal', 'invalid-output', 'translator returned the source text unchanged');
    }
    if (isNonEmptyString(output.html) && isNonEmptyString(input.html)
      && output.html.trim() === input.html.trim()) {
      return fail('fatal', 'invalid-output', 'translator returned the source html unchanged');
    }

    return { ok: true, output, evidence };
  }

  function hasTool(name) {
    return name === 'translate' ? !!resolveTranslateFn(translator, pageBridge) : false;
  }

  return { run, hasTool, tool: 'translate' };
}

/* ====================================================================== */
/* 组合 runner                                                            */
/* ====================================================================== */

/**
 * 把四个 runner 组合成一个 createMediaTextAdapter 可直接注入的 runner。
 * 也允许通过 runners 单独覆盖某个能力的 runner。
 */
export function createMediaTextRunner({
  runners = {},
  processHost,
  pageBridge,
  downloader,
  translator,
  harvest: harvestConfig = {},
  transcribe: transcribeConfig = {},
  ocr: ocrConfig = {},
  translate: translateConfig = {}
} = {}) {
  const provided = isObject(runners) ? runners : {};
  const harvestRunner = provided['media.harvest'] || provided.harvest
    || createMediaHarvestRunner({ pageBridge, downloader, ...harvestConfig });
  const transcribeRunner = provided['text.transcribe'] || provided.transcribe
    || createTranscribeRunner({ processHost, ...transcribeConfig });
  const ocrRunner = provided['text.ocr'] || provided.ocr
    || createOcrRunner({ processHost, ...ocrConfig });
  const translateRunner = provided['text.translate'] || provided.translate
    || createTranslateRunner({ translator, pageBridge, ...translateConfig });

  const byCapability = {
    'media.harvest': harvestRunner,
    'text.transcribe': transcribeRunner,
    'text.ocr': ocrRunner,
    'text.translate': translateRunner
  };
  const byTool = {
    'media-hook': harvestRunner,
    'faster-whisper': transcribeRunner,
    'windows-ocr': ocrRunner,
    'translate': translateRunner
  };

  async function run(req = {}) {
    const capabilityId = req && (req.capabilityId || req.capability || req.id);
    const runner = capabilityId ? byCapability[capabilityId] : null;
    if (!runner) {
      return fail('fatal', 'unknown-capability', 'unknown capabilityId: ' + String(capabilityId));
    }
    try {
      if (typeof runner === 'function') return await runner(req);
      if (typeof runner.run === 'function') return await runner.run(req);
      return fail('fatal', 'invalid-runner', 'injected runner has no run method');
    } catch (err) {
      return classifyFail(
        { error: err },
        { defaultKind: 'retryable', defaultReason: 'runner-exception' }
      );
    }
  }

  function hasTool(name) {
    const runner = byTool[name];
    if (!runner) return false;
    if (typeof runner.hasTool === 'function') {
      try {
        return !!runner.hasTool(name);
      } catch (_) {
        return false;
      }
    }
    return true;
  }

  return { run, hasTool };
}

export default {
  MEDIA_HOOK_EXPRESSION,
  createMediaHarvestRunner,
  createTranscribeRunner,
  createOcrRunner,
  createTranslateRunner,
  createMediaTextRunner
};
