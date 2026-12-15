/**
 * packages/core/stem.mjs —— 题干归一化 + 指纹 + 双索引
 *
 * 为什么需要（缺口卡 A1）：
 *   现在 answer_bank.json 是**按题号位置**存的（`{q:1,type,a}`）。
 *   平台一重排题序，全对变全错。
 *   上游 Scwizard 的做法是**按题干文本当主键**（详见 上游深度学习_架构解剖.md §5.2）。
 *
 * 归一化口径（照抄上游 dbProcess.normalizeText 的思路）：
 *   去零宽字符 → NFKC（全角→半角）→ 去所有空白 → 小写
 */

/** 零宽字符集合 */
const ZERO_WIDTH = /[\u200b\u200c\u200d\u200e\u200f\ufeff\u00a0]/g;

/**
 * 归一化题干：用于比较，不用于展示
 * @param {string} text
 * @returns {string}
 */
export function normalizeStem(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(ZERO_WIDTH, '');
  try { s = s.normalize('NFKC'); } catch (_) { /* 老环境无 NFKC 就跳过 */ }
  s = s.replace(/\s+/g, '');
  return s.toLowerCase();
}

/**
 * FNV-1a 32 位哈希 → 8 位十六进制
 * @param {string} text 已归一化的文本
 * @returns {string}
 */
export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    // h *= 16777619，用移位避免超过 32 位
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * 题干 → 指纹
 * @param {string} stem 原始题干（无需预归一化）
 * @returns {string} 8 位十六进制
 */
export function stemHash(stem) {
  const n = normalizeStem(stem);
  if (!n) return '';
  return fnv1a(n);
}

/**
 * 从题目数组建 hash → 答案 的索引
 * @param {Array<{stem?:string, q?:number, a?:string}>} items
 * @returns {{index: Record<string,string>, missed: number[]}}
 */
export function buildStemIndex(items) {
  const index = {};
  const missed = [];
  for (const it of items || []) {
    const h = stemHash(it && it.stem);
    if (!h) { if (it && it.q != null) missed.push(it.q); continue; }
    index[h] = String(it.a == null ? '' : it.a);
  }
  return { index, missed };
}

/**
 * 查询：先 hash（跨重排安全），miss 再回退题号（向后兼容）
 * @param {object} p
 * @param {string} p.stem        当前题干的原文
 * @param {number} p.q           题号（回退用）
 * @param {Record<string,string>} [p.stems]  hash → 答案
 * @param {Record<string,string>} [p.byNumber] 题号 → 答案
 * @returns {{answer:string|null, source:'hash'|'number'|null}}
 */
export function lookupAnswer({ stem, q, stems, byNumber }) {
  const h = stemHash(stem);
  if (h && stems && Object.prototype.hasOwnProperty.call(stems, h)) {
    return { answer: stems[h], source: 'hash' };
  }
  if (q != null && byNumber && Object.prototype.hasOwnProperty.call(byNumber, String(q))) {
    return { answer: byNumber[String(q)], source: 'number' };
  }
  return { answer: null, source: null };
}
