/**
 * packages/core/resolve.mjs —— 题型解析（纯函数 + 注册表）
 *
 * 纪律：
 *   1. 这里不碰 DOM、不碰点击、不碰网络 —— 只吃字符串，吐决策
 *   2. 不许返回 undefined；失败必须 { finish: false, reason }
 *   3. 加一种题型 = 写一个函数 + 往 RESOLVERS 加一行
 */

/** 归一化选项文本：去空白、去前导 "A." "A、" "(A)" */
export function normalizeOption(text) {
  return String(text == null ? '' : text)
    .replace(/^[\s(（]*[A-Za-z][\s.、．)）:：]*/, '')
    .replace(/\s+/g, '')
    .trim();
}

/** 字母 → 下标（'A'→0）。非字母返回 -1 */
export function letterToIndex(ch) {
  const c = String(ch || '').toUpperCase();
  if (!/^[A-Z]$/.test(c)) return -1;
  return c.charCodeAt(0) - 65;
}

/** 在选项里按文本找下标；找不到返回 -1 */
function indexByText(answer, options) {
  const want = normalizeOption(answer);
  if (!want) return -1;
  for (let i = 0; i < options.length; i++) {
    const got = normalizeOption(options[i]);
    if (got && (got === want || got.includes(want) || want.includes(got))) return i;
  }
  return -1;
}

/**
 * 单选 / 判断：答案可能是字母（A）也可能是文本（正确）
 * @returns {{finish:boolean, index?:number, reason?:string}}
 */
export function resolveSingle(answer, options) {
  if (!Array.isArray(options) || options.length === 0) {
    return { finish: false, reason: '没有选项' };
  }
  const raw = String(answer == null ? '' : answer).trim();
  if (!raw) return { finish: false, reason: '答案为空' };

  // ① 纯字母
  if (/^[A-Za-z]$/.test(raw)) {
    const i = letterToIndex(raw);
    return i >= 0 && i < options.length
      ? { finish: true, index: i }
      : { finish: false, reason: `字母 ${raw} 超出选项范围` };
  }

  // ② 文本匹配
  const i = indexByText(raw, options);
  return i >= 0 ? { finish: true, index: i } : { finish: false, reason: '选项里找不到该答案文本' };
}

/**
 * 判断：answer_bank 里存的是 T/F（T=对=选项A，F=错=选项B），也要接受 A/B 与「正确/错误」
 */
export function resolveJudgement(answer, options) {
  const raw = String(answer == null ? '' : answer).trim().toUpperCase();
  if (raw === 'T' || raw === 'TRUE' || raw === '对' || raw === '正确') return { finish: true, index: 0 };
  if (raw === 'F' || raw === 'FALSE' || raw === '错' || raw === '错误') return { finish: true, index: 1 };
  return resolveSingle(answer, options);
}

/**
 * 多选：答案可能是 "AC"、"A,C"、["正确","错误"]
 * @returns {{finish:boolean, indices?:number[], reason?:string}}
 */
export function resolveMultiple(answer, options) {
  if (!Array.isArray(options) || options.length === 0) {
    return { finish: false, reason: '没有选项' };
  }
  let wants = [];
  if (Array.isArray(answer)) wants = answer;
  else {
    const raw = String(answer == null ? '' : answer).trim();
    if (!raw) return { finish: false, reason: '答案为空' };
    if (/^[A-Za-z,\s]+$/.test(raw)) wants = raw.replace(/[^A-Za-z]/g, '').split('');
    else wants = raw.split(/[,;；、]/);
  }

  const indices = [];
  for (const w of wants) {
    if (typeof w === 'string' && /^[A-Za-z]$/.test(w.trim())) {
      const i = letterToIndex(w.trim());
      if (i >= 0 && i < options.length) indices.push(i);
    } else {
      const i = indexByText(w, options);
      if (i >= 0) indices.push(i);
    }
  }
  const uniq = [...new Set(indices)].sort((a, b) => a - b);
  if (uniq.length === 0) return { finish: false, reason: '一个选项都没匹配上' };
  return { finish: true, indices: uniq };
}

/**
 * 填空：答案就是要写进框里的文本
 * @returns {{finish:boolean, value?:string, reason?:string}}
 */
export function resolveCompletion(answer) {
  const raw = String(answer == null ? '' : answer).trim();
  if (!raw) return { finish: false, reason: '答案为空' };
  return { finish: true, value: raw };
}

/** 注册表：加题型就在这里加一行 */
export const RESOLVERS = {
  single: resolveSingle,
  multiple: resolveMultiple,
  judgement: resolveJudgement,
  completion: resolveCompletion
};

/** answer_bank.json 用的老名字 → 注册表名字（缺口卡 A5） */
export const TYPE_ALIASES = {
  choice: 'single',
  judge: 'judgement',
  blank: 'completion',
  fill: 'completion',
  multi: 'multiple'
};

/**
 * 统一入口：按题型分发
 * @param {{type:string, answer:any, options?:string[]}} q
 * @returns {{finish:boolean, index?:number, indices?:number[], value?:string, reason?:string, type:string}}
 */
export function resolve(q) {
  const rawType = q && q.type ? String(q.type) : 'unknown';
  const type = TYPE_ALIASES[rawType] || rawType;
  const fn = RESOLVERS[type];
  if (!fn && TYPE_ALIASES[rawType]) return { finish: false, type, reason: '别名解析失败: ' + rawType };
  if (!fn) {
    // 绝不允许"默默跳过"——未知题型必须响亮失败
    return { finish: false, type, reason: `未知题型 "${type}"，请在 resolve.mjs 的 RESOLVERS 注册` };
  }
  const r = fn(q.answer, q.options);
  return Object.assign({ type }, r);
}
