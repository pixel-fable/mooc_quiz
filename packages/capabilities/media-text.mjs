/**
 * packages/capabilities/media-text.mjs —— media.harvest / text.* 的可注入适配骨架
 *
 * 对齐 definitions.mjs 与 features/*.json 里的四个能力：
 *   media.harvest（extension / cdp）
 *   text.transcribe（python，faster-whisper）
 *   text.ocr（python / uia，Windows OCR）
 *   text.translate（extension）
 *
 * 纪律（Phase 3D · 子任务 F）：
 *   1. 本文件不 import fs / child_process / node:child_process，不 spawn、不 exec、
 *      不直接启动 Python；所有实际执行只通过调用方注入的 runner（tool 适配器）。
 *   2. runner 的返回值是唯一事实来源。本模块只做输入校验、工具可用性判定、
 *      失败分类、证据/产物校验；缺工具 → blocked，异常/空产物/缺证据 → failed，
 *      绝不补造 URL、文本、文件路径或证据。
 *   3. 证据路径只保留 runner 给出的原值（不重写、不猜绝对/相对），由宿主 file host
 *      决定是否落在允许的 root 内。
 *
 * runner 契约（由调用方注入）：
 *   runner 可以是 async 函数，或带 async run(request) / call(request) 的对象。
 *   request = {
 *     capabilityId, tool, host, input, task,
 *     options,            // 调用方 options（含 timeoutMs）
 *     evidenceKinds       // 该能力允许的证据 kind
 *   }
 *   返回值（成功）：
 *     { ok?: true, output?: object|string, text?: string,
 *       evidence?: Array<{kind, path?, url?, ...}> }   // evidence/artifacts/files 均可
 *   返回值（失败）：
 *     { ok: false, reason?, failure?: {kind, reason, blocked?}, blocked?, error? }
 *   抛异常：按 classifyMediaTextFailure 分类。
 *
 * 工具声明（用于"缺工具"判定，可选；不声明时由 runner 自己报 tool-missing）：
 *   createMediaTextAdapter({ runner, tools })
 *   tools 形式：
 *     ['faster-whisper', 'windows-ocr']                       // 已声明且可用
 *     [{ name: 'faster-whisper', available: false }]          // 已声明但不可用
 *     { 'faster-whisper': true, 'windows-ocr': false }        // 布尔
 *     { 'faster-whisper': { available: true } }               // 对象
 *   也可由 runner.hasTool(name) / runner.tools 声明；显式 tools 优先级最高。
 */

export const MEDIA_TEXT_CAPABILITY_IDS = Object.freeze([
  'media.harvest',
  'text.transcribe',
  'text.ocr',
  'text.translate'
]);

/** 能力契约里的失败四分类；本模块只使用这四个 kind。 */
export const FAILURE_KINDS = Object.freeze(['retryable', 'wait', 'human', 'fatal']);

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function freezeSpec(spec) {
  return Object.freeze({
    ...spec,
    interface: Object.freeze([...spec.interface]),
    inputKeys: Object.freeze([...spec.inputKeys]),
    evidenceKinds: Object.freeze([...spec.evidenceKinds])
  });
}

/**
 * 四个能力的适配规格。
 * interface / evidenceKinds 与 definitions.mjs、features/*.json 保持一致；
 * host 取能力 hosts 数组中的首个已知宿主；tool 是注入 runner 时使用的工具名。
 */
export const MEDIA_TEXT_SPECS = Object.freeze({
  'media.harvest': freezeSpec({
    id: 'media.harvest',
    title: '抓取 m3u8 / 媒体地址',
    host: 'extension',
    tool: 'media-hook',
    interface: ['locate', 'observe', 'download'],
    inputKeys: ['urls', 'url', 'source', 'pattern', 'limit'],
    evidenceKinds: ['file', 'url'],
    evidenceRequired: true
  }),
  'text.transcribe': freezeSpec({
    id: 'text.transcribe',
    title: '语音转写（faster-whisper）',
    host: 'python',
    tool: 'faster-whisper',
    interface: ['locate', 'run', 'verify'],
    inputKeys: ['media', 'mediaPath', 'path', 'url', 'language', 'model', 'maxSeconds'],
    evidenceKinds: ['file'],
    evidenceRequired: true
  }),
  'text.ocr': freezeSpec({
    id: 'text.ocr',
    title: '抽帧 OCR（Windows OCR）',
    host: 'python',
    tool: 'windows-ocr',
    interface: ['locate', 'run', 'verify'],
    inputKeys: ['media', 'mediaPath', 'path', 'url', 'frames', 'step', 'start', 'language'],
    evidenceKinds: ['file'],
    evidenceRequired: true
  }),
  'text.translate': freezeSpec({
    id: 'text.translate',
    title: '页面 / 字幕翻译',
    host: 'extension',
    tool: 'translate',
    interface: ['locate', 'run', 'verify'],
    inputKeys: ['text', 'segments', 'url', 'path', 'html', 'sourceLang', 'targetLang'],
    evidenceKinds: ['dom', 'file'],
    evidenceRequired: false
  })
});

const BLOCKED_RE = /tool[-_ ]?missing|missing[-_ ]?tool|not[-_ ]?installed|tool[-_ ]?not[-_ ]?found|no[-_ ]?runner|missing runner|未安装/i;
const TIMEOUT_RE = /timeout|timed out|etimedout|abort/i;
const RATE_LIMIT_RE = /rate[-_ ]?limit|too many requests|\b429\b|quota exceeded/i;
const HUMAN_RE = /\b(login|log in|captcha|authentication|auth required)\b|needs?[-_ ]?human|human verification|人工/i;
const UNSUPPORTED_RE = /unsupported|not[-_ ]?supported/i;
const INVALID_RE = /\binvalid\b|bad input|malformed/i;

function baseFailure(kind, reason, extra = {}) {
  return {
    kind,
    reason,
    retryable: kind === 'retryable' || kind === 'wait',
    blocked: false,
    ...extra
  };
}

/**
 * 把抛出的异常 / runner 失败结果分类成契约四类。
 * 缺工具/缺 runner → kind=human, blocked=true（顶层 status=blocked）；
 * 超时/网络 → retryable；限流 → wait；登录/验证码 → human；参数/工具不支持 → fatal。
 * @param {any} input 异常、字符串或 {code, reason, name, message, error, blocked, failure}
 * @param {{defaultKind?:string, defaultReason?:string}} [opts]
 */
export function classifyMediaTextFailure(input, opts = {}) {
  const defaultKind = FAILURE_KINDS.includes(opts.defaultKind) ? opts.defaultKind : 'retryable';
  const defaultReason = isNonEmptyString(opts.defaultReason) ? opts.defaultReason : 'runner-exception';
  const obj = isObject(input) ? input : { message: String(input == null ? '' : input) };
  const err = isObject(obj.error) ? obj.error : {};
  const parts = [obj.code, obj.reason, obj.name, obj.message, err.code, err.name, err.message]
    .filter(v => v != null)
    .map(String);
  const text = parts.join(' ');
  const blockedFlag = obj.blocked === true
    || (isObject(obj.failure) && obj.failure.blocked === true);

  if (blockedFlag || BLOCKED_RE.test(text)) {
    return baseFailure('human', 'tool-missing', {
      blocked: true,
      detail: text || 'tool-missing'
    });
  }
  if (TIMEOUT_RE.test(text)) {
    return baseFailure('retryable', 'timeout', { detail: text || 'timeout' });
  }
  if (RATE_LIMIT_RE.test(text)) {
    return baseFailure('wait', 'rate-limited', { detail: text || 'rate-limited' });
  }
  if (HUMAN_RE.test(text)) {
    return baseFailure('human', 'needs-human', { detail: text || 'needs-human' });
  }
  if (UNSUPPORTED_RE.test(text)) {
    return baseFailure('fatal', 'unsupported', { detail: text || 'unsupported' });
  }
  if (INVALID_RE.test(text)) {
    return baseFailure('fatal', 'invalid-input', { detail: text || 'invalid-input' });
  }
  return baseFailure(defaultKind, defaultReason, text ? { detail: text } : {});
}

/** 从 task + input 里只取该能力认识的输入字段；input 优先于 task；不改原对象。 */
function normalizeInput(spec, task, input) {
  const taskObj = isObject(task) ? task : {};
  const inputObj = isObject(input) ? input : {};
  const out = {};
  for (const key of spec.inputKeys) {
    if (inputObj[key] !== undefined) out[key] = inputObj[key];
    else if (taskObj[key] !== undefined) out[key] = taskObj[key];
  }
  return out;
}

function hasNonEmptyStringItem(arr) {
  return Array.isArray(arr) && arr.some(isNonEmptyString);
}

/** 输入形状校验：缺必需输入 → invalid-input（fatal），不调用 runner。 */
function validateInput(spec, input) {
  switch (spec.id) {
    case 'media.harvest':
      return hasNonEmptyStringItem(input.urls)
        || isNonEmptyString(input.url)
        || isNonEmptyString(input.source);
    case 'text.transcribe':
      return isNonEmptyString(input.media)
        || isNonEmptyString(input.mediaPath)
        || isNonEmptyString(input.path)
        || isNonEmptyString(input.url);
    case 'text.ocr':
      return isNonEmptyString(input.media)
        || isNonEmptyString(input.mediaPath)
        || isNonEmptyString(input.path)
        || isNonEmptyString(input.url)
        || hasNonEmptyStringItem(input.frames);
    case 'text.translate':
      return isNonEmptyString(input.text)
        || hasNonEmptyStringItem(input.segments)
        || isNonEmptyString(input.url)
        || isNonEmptyString(input.path)
        || isNonEmptyString(input.html);
    default:
      return false;
  }
}

/** 把 tools 声明的多种形状统一成 Map<toolName, {state, detail?}>；null 表示未声明。 */
function buildToolIndex(tools) {
  if (tools == null) return null;
  const map = new Map();
  const setEntry = (name, value) => {
    const key = String(name || '').trim();
    if (!key) return;
    if (value === false || value == null) {
      map.set(key, { state: 'missing', detail: `tool "${key}" unavailable` });
    } else if (value === true || typeof value === 'string') {
      map.set(key, { state: 'available' });
    } else if (isObject(value)) {
      const unusable = value.available === false || value.ok === false || value.present === false;
      if (unusable) {
        map.set(key, { state: 'missing', detail: value.reason || value.detail || `tool "${key}" unavailable` });
      } else {
        map.set(key, { state: 'available' });
      }
    } else {
      map.set(key, { state: 'available' });
    }
  };
  if (Array.isArray(tools)) {
    for (const entry of tools) {
      if (typeof entry === 'string') setEntry(entry, true);
      else if (isObject(entry)) setEntry(entry.name || entry.id || entry.tool, entry);
    }
    return map;
  }
  if (isObject(tools)) {
    for (const [name, value] of Object.entries(tools)) setEntry(name, value);
    return map;
  }
  return null;
}

const EVIDENCE_EXTRA_FIELDS = ['kind', 'path', 'url', 'bytes', 'sha256', 'mime', 'note'];

/**
 * 只接受 runner 返回的证据；字符串简写按 http(s) → url、其余 → file 解释。
 * kind 必须在能力允许范围内；file 必须有 path，url 必须有 url，dom 至少有 url 或 path。
 */
function normalizeEvidence(spec, raw) {
  const evidence = [];
  const errors = [];
  if (raw == null) return { evidence, errors };
  const items = Array.isArray(raw) ? raw : [raw];
  for (const item of items) {
    let entry;
    if (typeof item === 'string') {
      const s = item.trim();
      if (!s) { errors.push('empty-evidence'); continue; }
      entry = /^https?:\/\//i.test(s) ? { kind: 'url', url: s } : { kind: 'file', path: s };
    } else if (isObject(item)) {
      entry = {};
      for (const key of EVIDENCE_EXTRA_FIELDS) {
        if (item[key] !== undefined) entry[key] = item[key];
      }
      // 保留 runner 附带的额外元数据（如 width/height），不丢审计信息
      for (const [key, value] of Object.entries(item)) {
        if (!(key in entry)) entry[key] = value;
      }
    } else {
      errors.push('invalid-evidence');
      continue;
    }
    if (!entry.kind || !spec.evidenceKinds.includes(entry.kind)) {
      errors.push('invalid-evidence-kind');
      continue;
    }
    if (entry.kind === 'file') {
      if (!isNonEmptyString(entry.path)) { errors.push('invalid-evidence-path'); continue; }
      entry.path = entry.path.trim();
    } else if (entry.kind === 'url') {
      if (!isNonEmptyString(entry.url)) { errors.push('invalid-evidence-url'); continue; }
    } else if (entry.kind === 'dom') {
      if (!isNonEmptyString(entry.url) && !isNonEmptyString(entry.path)) {
        errors.push('invalid-evidence-dom');
        continue;
      }
    }
    evidence.push(entry);
  }
  return { evidence, errors };
}

function outputText(output) {
  if (typeof output.text === 'string') return output.text.trim();
  if (typeof output.transcript === 'string') return output.transcript.trim();
  return '';
}

/** 产物校验：必须真的有 runner 返回的文本/URL/文件/片段；不接受"空成功"。 */
function hasProduct(spec, output, evidence) {
  if (spec.id === 'media.harvest') {
    if (hasNonEmptyStringItem(output.urls)) return true;
    if (isNonEmptyString(output.url)) return true;
    if (evidence.some(e => e.kind === 'url' && isNonEmptyString(e.url))) return true;
    return evidence.some(e => e.kind === 'file');
  }
  if (outputText(output)) return true;
  if (hasNonEmptyStringItem(output.segments)) return true;
  if (isNonEmptyString(output.html)) return true;
  if (spec.id === 'text.translate' && evidence.some(e => e.kind === 'dom')) return true;
  return evidence.some(e => e.kind === 'file');
}

function normalizeRunnerResult(raw) {
  if (raw == null) {
    return { ok: false, failure: baseFailure('fatal', 'empty-result') };
  }
  if (typeof raw === 'string') {
    return { ok: true, output: { text: raw }, evidenceRaw: [] };
  }
  if (!isObject(raw)) {
    return { ok: false, failure: baseFailure('fatal', 'invalid-result') };
  }
  if (raw.ok === false || raw.blocked === true
    || (isObject(raw.failure) && raw.failure.blocked === true)) {
    // runner 显式给出契约四分类时原样尊重
    if (isObject(raw.failure) && FAILURE_KINDS.includes(raw.failure.kind)) {
      return {
        ok: false,
        failure: {
          ...baseFailure(raw.failure.kind, raw.failure.reason || raw.reason || raw.failure.kind),
          ...raw.failure
        }
      };
    }
    const reasonRaw = isNonEmptyString(raw.reason)
      ? raw.reason
      : (isObject(raw.failure) && isNonEmptyString(raw.failure.reason) ? raw.failure.reason : 'runner-failed');
    const failure = classifyMediaTextFailure({
      reason: reasonRaw,
      blocked: raw.blocked === true || (isObject(raw.failure) && raw.failure.blocked === true),
      error: raw.error
    }, { defaultKind: 'retryable', defaultReason: reasonRaw });
    if ((raw.blocked === true || (isObject(raw.failure) && raw.failure.blocked === true))
      && !failure.blocked) {
      failure.blocked = true;
      failure.kind = 'human';
      failure.retryable = false;
      if (failure.reason === 'runner-exception') failure.reason = reasonRaw;
    }
    return { ok: false, failure };
  }

  let output;
  if (isObject(raw.output)) output = { ...raw.output };
  else if (typeof raw.output === 'string') output = { text: raw.output };
  else if (isObject(raw.value)) output = { ...raw.value };
  else if (isObject(raw.data)) output = { ...raw.data };
  else if (typeof raw.text === 'string') output = { text: raw.text };
  else {
    // 兜底：把除控制字段外的顶层字段当作 output（仍是 runner 给的事实）
    const control = new Set([
      'ok', 'evidence', 'artifacts', 'files', 'failure', 'reason', 'blocked',
      'tool', 'error', 'status', 'capabilityId'
    ]);
    output = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!control.has(key)) output[key] = value;
    }
  }
  if (typeof raw.text === 'string' && output.text === undefined) output.text = raw.text;
  if (typeof raw.transcript === 'string' && output.text === undefined) output.text = raw.transcript;
  const evidenceRaw = raw.evidence !== undefined
    ? raw.evidence
    : (raw.artifacts !== undefined ? raw.artifacts : (raw.files !== undefined ? raw.files : []));
  return { ok: true, output, evidenceRaw };
}

async function invokeWithTimeout(fn, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fn();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`runner timeout after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(fn), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建 media-text 适配器。
 * @param {{
 *   runner?: Function|{run?:Function, call?:Function, hasTool?:Function, tools?:any},
 *   tools?: any,
 *   onEvent?: Function
 * }} [opts]
 */
export function createMediaTextAdapter({ runner, tools, onEvent } = {}) {
  const emit = typeof onEvent === 'function' ? onEvent : () => {};
  const safeEmit = evt => { try { emit(evt); } catch (_) { /* 事件回调不能改变能力结果 */ } };

  const runnerObj = runner && (typeof runner === 'function' || typeof runner === 'object') ? runner : null;
  const runFn = typeof runner === 'function'
    ? runner
    : (runnerObj && typeof runnerObj.run === 'function'
      ? runnerObj.run.bind(runnerObj)
      : (runnerObj && typeof runnerObj.call === 'function' ? runnerObj.call.bind(runnerObj) : null));
  const explicitIndex = buildToolIndex(tools);
  const runnerIndex = !explicitIndex && runnerObj && typeof runnerObj.tools !== 'function'
    ? buildToolIndex(runnerObj.tools)
    : null;

  async function toolState(toolName) {
    if (explicitIndex) {
      if (!explicitIndex.has(toolName)) {
        return { state: 'missing', detail: `tool "${toolName}" not declared` };
      }
      return explicitIndex.get(toolName);
    }
    if (runnerObj && typeof runnerObj.hasTool === 'function') {
      try {
        const available = await runnerObj.hasTool(toolName);
        if (available) return { state: 'available' };
        return { state: 'missing', detail: `tool "${toolName}" unavailable (runner.hasTool=false)` };
      } catch (e) {
        return { state: 'probe-error', detail: String((e && e.message) || e) };
      }
    }
    if (runnerIndex) {
      if (!runnerIndex.has(toolName)) {
        return { state: 'missing', detail: `tool "${toolName}" not declared by runner` };
      }
      return runnerIndex.get(toolName);
    }
    return { state: 'unknown' };
  }

  function finishFailure(capabilityId, spec, tool, failure, steps, extra = {}) {
    const status = failure.blocked ? 'blocked' : 'failed';
    const result = {
      ok: false,
      capabilityId,
      host: spec ? spec.host : null,
      tool: tool || null,
      status,
      state: 'failed',
      reason: failure.reason,
      failure,
      output: null,
      evidence: [],
      steps,
      ...extra
    };
    safeEmit({
      type: status === 'blocked' ? 'media-text.blocked' : 'media-text.failed',
      capabilityId,
      tool: result.tool,
      host: result.host,
      reason: result.reason,
      failure
    });
    return result;
  }

  /**
   * 执行一个 media/text 能力。
   * @param {{capabilityId?:string, capability?:string, id?:string, task?:object, input?:object, options?:object}} res
   */
  async function run(res = {}) {
    const req = isObject(res) ? res : {};
    const capabilityId = req.capabilityId || req.capability || req.id || null;
    const spec = capabilityId ? MEDIA_TEXT_SPECS[capabilityId] : null;
    const steps = [];

    if (!spec) {
      steps.push({ step: 'locate', ok: false, reason: 'unknown-capability' });
      return finishFailure(capabilityId, null, null, baseFailure('fatal', 'unknown-capability'), steps, {
        detail: capabilityId == null ? 'missing capabilityId' : String(capabilityId)
      });
    }

    const tool = spec.tool;
    safeEmit({ type: 'media-text.start', capabilityId, tool, host: spec.host });

    const input = normalizeInput(spec, req.task, req.input);
    if (!validateInput(spec, input)) {
      steps.push({ step: 'locate', ok: false, reason: 'invalid-input' });
      return finishFailure(capabilityId, spec, tool, baseFailure('fatal', 'invalid-input'), steps);
    }
    steps.push({ step: 'locate', ok: true });

    if (!runFn) {
      steps.push({ step: 'run', ok: false, reason: 'no-runner' });
      return finishFailure(capabilityId, spec, tool,
        baseFailure('human', 'no-runner', { blocked: true, detail: 'no injected runner' }), steps);
    }

    const ts = await toolState(tool);
    if (ts.state === 'missing') {
      steps.push({ step: 'run', ok: false, reason: 'tool-missing' });
      return finishFailure(capabilityId, spec, tool,
        baseFailure('human', 'tool-missing', { blocked: true, detail: ts.detail }), steps);
    }
    if (ts.state === 'probe-error') {
      steps.push({ step: 'run', ok: false, reason: 'tool-probe-failed' });
      return finishFailure(capabilityId, spec, tool,
        baseFailure('human', 'tool-probe-failed', { blocked: true, detail: ts.detail }), steps);
    }

    const options = isObject(req.options) ? req.options : {};
    let raw;
    try {
      raw = await invokeWithTimeout(() => runFn({
        capabilityId,
        tool,
        host: spec.host,
        input,
        task: req.task,
        options,
        evidenceKinds: [...spec.evidenceKinds]
      }), options.timeoutMs);
    } catch (err) {
      const failure = classifyMediaTextFailure({ error: err }, { defaultKind: 'retryable', defaultReason: 'runner-exception' });
      steps.push({ step: 'run', ok: false, reason: failure.reason });
      return finishFailure(capabilityId, spec, tool, failure, steps);
    }

    const norm = normalizeRunnerResult(raw);
    if (!norm.ok) {
      steps.push({ step: 'run', ok: false, reason: norm.failure.reason });
      return finishFailure(capabilityId, spec, tool, norm.failure, steps);
    }
    steps.push({ step: 'run', ok: true });

    const evidenceNorm = normalizeEvidence(spec, norm.evidenceRaw);
    if (evidenceNorm.errors.length) {
      steps.push({ step: 'verify', ok: false, reason: 'invalid-evidence' });
      return finishFailure(capabilityId, spec, tool,
        baseFailure('fatal', 'invalid-evidence', { detail: [...new Set(evidenceNorm.errors)].join('; ') }),
        steps, { evidence: [] });
    }
    const evidence = evidenceNorm.evidence;

    if (spec.evidenceRequired && evidence.length === 0) {
      steps.push({ step: 'verify', ok: false, reason: 'missing-evidence' });
      return finishFailure(capabilityId, spec, tool, baseFailure('fatal', 'missing-evidence'), steps,
        { evidence: [] });
    }

    if (!hasProduct(spec, norm.output, evidence)) {
      steps.push({ step: 'verify', ok: false, reason: 'empty-output' });
      return finishFailure(capabilityId, spec, tool, baseFailure('fatal', 'empty-output'), steps,
        { evidence });
    }
    steps.push({ step: 'verify', ok: true });

    const result = {
      ok: true,
      capabilityId,
      host: spec.host,
      tool,
      status: 'done',
      state: 'done',
      reason: null,
      failure: null,
      output: norm.output,
      evidence,
      steps
    };
    safeEmit({
      type: 'media-text.done',
      capabilityId,
      tool,
      host: spec.host,
      evidenceCount: evidence.length
    });
    return result;
  }

  const request = (capabilityId, task, input, options) => run({ capabilityId, task, input, options });

  return {
    run,
    harvest: (task = {}, input = {}, options = {}) => request('media.harvest', task, input, options),
    transcribe: (task = {}, input = {}, options = {}) => request('text.transcribe', task, input, options),
    ocr: (task = {}, input = {}, options = {}) => request('text.ocr', task, input, options),
    translate: (task = {}, input = {}, options = {}) => request('text.translate', task, input, options),
    supports: id => Object.prototype.hasOwnProperty.call(MEDIA_TEXT_SPECS, id),
    toolFor: id => (MEDIA_TEXT_SPECS[id] ? MEDIA_TEXT_SPECS[id].tool : null),
    capabilities: () => [...MEDIA_TEXT_CAPABILITY_IDS],
    toolStateFor: async id => {
      const spec = MEDIA_TEXT_SPECS[id];
      if (!spec) return { state: 'unknown' };
      return toolState(spec.tool);
    }
  };
}

export default { createMediaTextAdapter, classifyMediaTextFailure, MEDIA_TEXT_SPECS, MEDIA_TEXT_CAPABILITY_IDS };
