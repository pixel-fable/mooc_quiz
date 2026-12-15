/**
 * packages/core/state.mjs —— 断点（checkpoint）：state.json 读写
 *
 * 为什么需要（14 功能里 checkpoint 是唯一一个"没有它长跑必炸"的）：
 *   10 单元连跑，中途断一次就从头来；而且没有任何地方能回答"还剩多少"。
 *
 * 约定：
 *   { version:1, done: { "u1:quiz:1322373680": { state:'done', at:'...' } }, updatedAt:'...' }
 *   写盘一律原子（临时文件 + rename），中途崩不坏文件。
 */
import fs from 'node:fs';
import path from 'node:path';

export const STATE_VERSION = 1;
export const DEFAULT_FILE = path.resolve('state.json');

/** 读；文件不存在/坏了都返回空状态（不抛，别让断点把主流程带崩） */
export function loadState(file = DEFAULT_FILE) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return emptyState();
    return { version: s.version || STATE_VERSION, done: s.done || {}, updatedAt: s.updatedAt || null };
  } catch (_) {
    return emptyState();
  }
}

export function emptyState() {
  return { version: STATE_VERSION, done: {}, updatedAt: null };
}

/** 原子写 */
export function saveState(state, file = DEFAULT_FILE) {
  const tmp = `${file}.tmp-${process.pid}`;
  const body = JSON.stringify(state, null, 2) + '\n';
  fs.writeFileSync(tmp, body, 'utf8');
  try { fs.renameSync(tmp, file); } catch (_) { fs.copyFileSync(tmp, file); fs.unlinkSync(tmp); }
  return state;
}

/** 把一次任务结果写进状态（返回新状态，不改入参） */
export function checkpoint(state, key, result = {}) {
  const now = new Date().toISOString();
  return {
    version: STATE_VERSION,
    done: Object.assign({}, state && state.done, {
      [key]: Object.assign({ at: now }, result)
    }),
    updatedAt: now
  };
}

/** 还剩哪些（给报表/对账用） */
export function pending(state, keys = []) {
  const done = (state && state.done) || {};
  return keys.filter(k => !done[k]);
}
