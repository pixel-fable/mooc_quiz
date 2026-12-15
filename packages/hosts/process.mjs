/**
 * packages/hosts/process.mjs —— 外部进程宿主（media/text 真实 runner 专用）
 *
 * 纪律：
 *   1. 本文件是本仓唯一允许 import node:child_process 的模块；能力层（media-text*.mjs）
 *      不得直接 spawn/exec，只能通过调用方注入的 process host 执行外部命令。
 *   2. 只接受 command + args 数组，原样传给 child_process.spawn；绝不拼接 shell 字符串，
 *      绝不打开 shell 模式。
 *   3. 每次 run 最多启动一个子进程；失败、超时、输出超限都不自动重试。
 *   4. run 永不 reject：返回 { ok, code, stdout, stderr, timedOut, ... }。
 *      超时会 kill 子进程；stdout + stderr 总字节数超过上限时截断并 kill。
 *   5. spawnImpl 可注入，用于离线测试（不真的启动 Python / PowerShell / where）。
 *
 * 注意：host 的 kind 使用现有 HOST_KINDS 里的 'node'（外部进程属于 Node 侧宿主），
 * 这样不必改 packages/hosts/index.mjs 的对外契约。
 */
import { spawn as nodeSpawn } from 'node:child_process';

export const DEFAULT_PROCESS_TIMEOUT_MS = 120 * 1000;
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const PROCESS_PROBE_TIMEOUT_MS = 5 * 1000;

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk == null ? '' : chunk), 'utf8');
}

function safeError(err) {
  const e = isObject(err) ? err : {};
  return {
    code: e.code == null ? null : String(e.code),
    name: e.name == null ? null : String(e.name),
    message: e.message == null ? String(err == null ? '' : err) : String(e.message)
  };
}

function emptyResult(extra = {}) {
  return {
    ok: false,
    code: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false,
    truncated: false,
    signal: null,
    ...extra
  };
}

function buildEnv(base, ...extras) {
  let out = { ...base };
  for (const extra of extras) {
    if (!isObject(extra)) continue;
    for (const [key, value] of Object.entries(extra)) {
      if (value != null) out[key] = String(value);
    }
  }
  return out;
}

/**
 * 创建外部进程宿主。
 * @param {{
 *   spawnImpl?: Function,
 *   platform?: string,
 *   defaultTimeoutMs?: number,
 *   defaultMaxOutputBytes?: number,
 *   defaultCwd?: string,
 *   env?: object,
 *   whereCommand?: string
 * }} [options]
 */
export function createProcessHost(options = {}) {
  const cfg = isObject(options) ? options : {};
  const spawnImpl = typeof cfg.spawnImpl === 'function' ? cfg.spawnImpl : nodeSpawn;
  const platform = typeof cfg.platform === 'string' && cfg.platform ? cfg.platform : process.platform;
  const defaultTimeoutMs = positiveNumber(cfg.defaultTimeoutMs, DEFAULT_PROCESS_TIMEOUT_MS);
  const defaultMaxOutputBytes = positiveNumber(cfg.defaultMaxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
  const defaultCwd = cfg.defaultCwd;
  const baseEnv = isObject(cfg.env) ? buildEnv(process.env, cfg.env) : process.env;
  const whereCommand = typeof cfg.whereCommand === 'string' && cfg.whereCommand.trim()
    ? cfg.whereCommand
    : (platform === 'win32' ? 'where.exe' : 'which');

  /**
   * 执行一次外部命令（不重试、不走 shell）。
   * @param {string} command
   * @param {string[]} [args]
   * @param {{timeoutMs?:number, cwd?:string, maxOutputBytes?:number, env?:object}} [opts]
   * @returns {Promise<{ok:boolean, code:number|null, stdout:string, stderr:string, timedOut:boolean, outputLimitExceeded?:boolean, truncated?:boolean, signal?:string|null, error?:object, reason?:string}>}
   */
  function run(command, args = [], opts = {}) {
    return new Promise(resolve => {
      if (typeof command !== 'string' || !command.trim()) {
        resolve(emptyResult({ reason: 'invalid-command' }));
        return;
      }
      if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
        resolve(emptyResult({ reason: 'invalid-args' }));
        return;
      }
      const o = isObject(opts) ? opts : {};
      const timeoutMs = positiveNumber(o.timeoutMs, defaultTimeoutMs);
      const maxOutputBytes = Math.floor(positiveNumber(o.maxOutputBytes, defaultMaxOutputBytes));
      const cwd = o.cwd !== undefined ? o.cwd : defaultCwd;
      const spawnOptions = {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildEnv(baseEnv, o.env)
      };
      if (cwd !== undefined) spawnOptions.cwd = cwd;

      let child;
      try {
        // 原样把数组传给 spawn；不拼 shell、不把数组 join 成字符串。
        child = spawnImpl(command, args.slice(), spawnOptions);
      } catch (err) {
        resolve(emptyResult({ error: safeError(err), reason: 'spawn-failed' }));
        return;
      }
      if (!child || typeof child.on !== 'function') {
        resolve(emptyResult({ error: safeError(new TypeError('spawnImpl 未返回子进程')), reason: 'spawn-failed' }));
        return;
      }

      let settled = false;
      let timer = null;
      let timedOut = false;
      let outputLimitExceeded = false;
      let truncated = false;
      const stdoutChunks = [];
      const stderrChunks = [];
      let totalBytes = 0;
      let exitCode;
      let exitSignal;

      function killChild() {
        try {
          if (typeof child.kill === 'function') child.kill();
        } catch (_) { /* kill 失败也不能让 run reject */ }
      }

      function finish(extra = {}) {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        const code = Object.prototype.hasOwnProperty.call(extra, 'code') ? extra.code : exitCode;
        const hasError = !!extra.error;
        const result = {
          ok: !timedOut && !extra.timedOut && !outputLimitExceeded && !hasError && code === 0,
          code: code === undefined ? null : code,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut: !!(timedOut || extra.timedOut),
          outputLimitExceeded: !!outputLimitExceeded,
          truncated: !!(truncated || outputLimitExceeded),
          signal: extra.signal !== undefined ? extra.signal : (exitSignal === undefined ? null : exitSignal)
        };
        if (hasError) result.error = extra.error;
        if (!result.ok) {
          if (result.timedOut) result.reason = 'timeout';
          else if (outputLimitExceeded) result.reason = 'output-limit';
          else if (hasError) result.reason = 'spawn-failed';
          else if (extra.reason) result.reason = extra.reason;
          else result.reason = 'exit-nonzero';
        }
        resolve(result);
      }

      function handleData(stream, chunk) {
        if (settled) return;
        let buf = toBuffer(chunk);
        if (buf.length === 0) return;
        const remaining = maxOutputBytes - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          outputLimitExceeded = true;
          killChild();
          finish({ code: null });
          return;
        }
        if (buf.length > remaining) {
          buf = buf.subarray(0, remaining);
          truncated = true;
          outputLimitExceeded = true;
        }
        if (stream === child.stdout) stdoutChunks.push(buf);
        else stderrChunks.push(buf);
        totalBytes += buf.length;
        if (outputLimitExceeded) {
          // 超过上限：立刻截断并 kill，不再继续读。
          killChild();
          finish({ code: null });
        }
      }

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', chunk => handleData(child.stdout, chunk));
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', chunk => handleData(child.stderr, chunk));
      }
      child.on('error', err => {
        finish({ error: safeError(err), code: null });
      });
      child.on('close', (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        finish({ code, signal });
      });

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killChild();
        finish({ timedOut: true, code: null });
      }, timeoutMs);
    });
  }

  /**
   * 探测命令是否可用（只读 probe，不执行目标命令本体）。
   * 默认用 where.exe（Windows）/ which（其他平台）。
   * @param {string} command
   * @param {{cwd?:string, timeoutMs?:number, whereCommand?:string}} [opts]
   * @returns {Promise<boolean>}
   */
  async function hasCommand(command, opts = {}) {
    if (typeof command !== 'string' || !command.trim()) return false;
    const o = isObject(opts) ? opts : {};
    const probe = typeof o.whereCommand === 'string' && o.whereCommand.trim() ? o.whereCommand : whereCommand;
    const res = await run(probe, [command], {
      timeoutMs: positiveNumber(o.timeoutMs, PROCESS_PROBE_TIMEOUT_MS),
      maxOutputBytes: 64 * 1024,
      cwd: o.cwd !== undefined ? o.cwd : defaultCwd
    });
    return res.ok === true;
  }

  return Object.freeze({
    name: 'process',
    kind: 'node',
    run,
    hasCommand
  });
}

export default { createProcessHost, DEFAULT_PROCESS_TIMEOUT_MS, DEFAULT_MAX_OUTPUT_BYTES, PROCESS_PROBE_TIMEOUT_MS };
