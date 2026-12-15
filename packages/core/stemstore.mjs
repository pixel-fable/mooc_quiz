/**
 * packages/core/stemstore.mjs —— 新跑边存：把「题干指纹 → 答案」写回答案库
 *
 * 为什么不是"回填 captures"：
 *   captures 只覆盖 7/10 个单元（141/200 = 70.5%），低于 80% 门槛。
 *   所以改成作答时顺手记录：跑多少个单元，就攒多少个单元的指纹。
 *
 * 安全规则（比"能跑"更重要）：
 *   1. 只收 source='api' 的答案（平台接口给的才是权威；自己填的可能错）
 *   2. 同一个指纹已有答案时不覆盖；不一致就记进 stem_conflicts 等人看
 *   3. 原子写：先写临时文件再 rename，中途崩不坏库
 *   4. 任何异常都不允许影响正在跑的答题流程（调用方负责 try/catch）
 */
import fs from 'node:fs';
import { stemHash } from './stem.mjs';

const now = () => new Date().toISOString();

/** 读库（容忍 BOM） */
export function readBank(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

/** 原子写：临时文件 + rename（Windows 上 rename 覆盖失败时退回 copy+unlink） */
export function writeBankAtomic(file, bank) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(bank, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
}

/**
 * 纯函数：把条目并进库（返回统计；不写盘）
 * @param {Record<string, any>} bank
 * @param {Array<{stem:string, answer:string, unit?:number, q?:number, source?:string}>} entries
 * @param {{allowUnverified?:boolean, maxConflicts?:number}} [opts]
 */
export function mergeStems(bank, entries, opts = {}) {
  const allow = !!opts.allowUnverified;
  const maxConf = opts.maxConflicts == null ? 200 : opts.maxConflicts;

  const meta = bank._meta || (bank._meta = {});
  const stems = meta.stems || (meta.stems = {});
  const detail = meta.stem_meta || (meta.stem_meta = {});
  const conflicts = meta.stem_conflicts || (meta.stem_conflicts = []);

  let added = 0, dup = 0, skipped = 0, conflicted = 0;

  for (const e of entries || []) {
    if (!e) { skipped++; continue; }
    const source = e.source || 'api';
    if (source !== 'api' && !allow) { skipped++; continue; }

    const h = stemHash(e.stem);
    const ans = e.answer == null ? '' : String(e.answer).trim();
    if (!h || !ans) { skipped++; continue; }

    if (Object.prototype.hasOwnProperty.call(stems, h)) {
      if (String(stems[h]) === ans) { dup++; continue; }
      conflicted++;
      if (conflicts.length < maxConf) {
        conflicts.push({ hash: h, old: stems[h], next: ans, unit: e.unit, q: e.q, at: now() });
      }
      continue;
    }

    stems[h] = ans;
    detail[h] = { unit: e.unit, q: e.q, source, at: now() };
    added++;
  }

  if (added) meta.stems_updated = now();
  meta.stem_conflicts = conflicts;
  meta.stem_count = Object.keys(stems).length;

  return { added, dup, skipped, conflicted, total: meta.stem_count };
}

/**
 * 读库 → 合并 → 原子写回
 * @param {string} file answer_bank.json 路径
 * @param {Array} entries
 * @param {{dry?:boolean, allowUnverified?:boolean, maxConflicts?:number}} [opts]
 * @returns {{added:number, dup:number, skipped:number, conflicted:number, total:number, written:boolean}}
 */
export function recordStems(file, entries, opts = {}) {
  const bank = readBank(file);
  const r = mergeStems(bank, entries, opts);
  const written = r.added > 0 && !opts.dry;
  if (written) writeBankAtomic(file, bank);
  return Object.assign({}, r, { written });
}

/** 看某个题干在库里有没有指纹（给 ports / 调试用） */
export function lookupStemIn(file, stem) {
  const bank = readBank(file);
  const stems = (bank._meta && bank._meta.stems) || {};
  const h = stemHash(stem);
  return h && stems[h] != null ? { answer: stems[h], source: 'hash', hash: h } : null;
}
