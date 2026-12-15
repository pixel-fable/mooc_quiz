/**
 * packages/hosts/index.mjs —— Host / Transport 适配层
 *
 * Host 只做 I/O，不认识业务能力。当前提供：
 *   - cdp 宿主：把底层 CDP 连接收窄成 send/evaluate/waitFor/close；
 *   - file 宿主：在工作目录内安全读写，原子写入，不越界。
 *
 * 站点包与能力层不得绕过 host 直接拿裸连接；本文件不 import site/capability。
 */
import fs from 'node:fs';
import path from 'node:path';

export const HOST_KINDS = Object.freeze(['cdp', 'extension', 'file', 'uia', 'python', 'node', 'page']);

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function validateHost(host) {
  const errors = [];
  if (!isObject(host)) return { ok: false, errors: ['host 必须是对象'] };
  if (typeof host.name !== 'string' || !host.name.trim()) errors.push('host.name 不能为空');
  if (!HOST_KINDS.includes(host.kind)) errors.push(`host.kind 必须是 ${HOST_KINDS.join('/')}`);
  return { ok: errors.length === 0, errors };
}

/** 创建一个 CDP 宿主视图。底层连接由调用方负责连接/关闭。 */
export function createCdpHost(connection, { name = 'cdp' } = {}) {
  if (!connection || typeof connection.send !== 'function' || typeof connection.ev !== 'function') {
    throw new TypeError('createCdpHost 需要 { send, ev } 连接');
  }
  const host = {
    name,
    kind: 'cdp',
    send: (method, params = {}, timeout) => connection.send(method, params, timeout),
    evaluate: (expression, awaitPromise = false) => connection.ev(expression, awaitPromise),
    waitFor: (expression, timeoutMs = 15000, pollMs = 150) => {
      if (typeof connection.waitFor === 'function') return connection.waitFor(expression, timeoutMs, pollMs);
      return Promise.resolve({ ok: false, ms: 0, reason: 'not-supported' });
    },
    close: () => { if (typeof connection.close === 'function') connection.close(); }
  };
  const v = validateHost(host);
  if (!v.ok) throw new TypeError(v.errors.join('; '));
  return host;
}

function insideRoot(root, rel) {
  const abs = path.resolve(root, String(rel));
  const base = path.resolve(root);
  const withSep = base.endsWith(path.sep) ? base : base + path.sep;
  if (abs !== base && !abs.startsWith(withSep)) {
    throw new Error('路径越界：' + rel);
  }
  return abs;
}

/**
 * 文件宿主：只允许在 root 下读写；writeText 走临时文件 + rename。
 */
export function createFileHost({ root, name = 'file' } = {}) {
  if (!root) throw new TypeError('createFileHost 需要 root');
  const base = path.resolve(root);
  const host = {
    name,
    kind: 'file',
    root: base,
    resolve(rel) { return insideRoot(base, rel); },
    exists(rel) {
      try { return fs.existsSync(insideRoot(base, rel)); } catch (_) { return false; }
    },
    readText(rel) {
      return fs.readFileSync(insideRoot(base, rel), 'utf8');
    },
    writeText(rel, text) {
      const file = insideRoot(base, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
      fs.writeFileSync(tmp, String(text), 'utf8');
      fs.renameSync(tmp, file);
      return file;
    },
    list(rel = '.') {
      const dir = insideRoot(base, rel);
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    },
    stat(rel) {
      const file = insideRoot(base, rel);
      try {
        const s = fs.statSync(file);
        return { file, size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile() };
      } catch (_) {
        return null;
      }
    }
  };
  const v = validateHost(host);
  if (!v.ok) throw new TypeError(v.errors.join('; '));
  return host;
}

export default { HOST_KINDS, validateHost, createCdpHost, createFileHost };
