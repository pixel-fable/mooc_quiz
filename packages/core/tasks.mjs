/**
 * packages/core/tasks.mjs —— classify + prioritize（14 功能里的 ②③）
 *
 * 文档要求：把课件目录的每一行判成 视频/文档/测验/讨论/互评，再按"测验优先"排序。
 * 换平台只改 site 包里的 classify 规则，这里只放通用判定。
 */

/** 行标题 → 任务类型；认不出来返回 'unknown'（必须响亮，不许默认成视频） */
export function classify(title) {
  const t = String(title || '').trim();
  if (!t) return 'unknown';
  if (/^(测验|随堂测验|quiz|test)/i.test(t) || /随堂|单元测验|Unit\s*Review/i.test(t)) return 'quiz';
  if (/^(视频|video)/i.test(t) || /Video Story|Knowledge Plus|视频/i.test(t)) return 'video';
  if (/^(文档|课件|document|pdf)/i.test(t) || /\.pdf$/i.test(t)) return 'doc';
  if (/互评|peer\s*review/i.test(t)) return 'review';
  if (/讨论|discussion/i.test(t)) return 'discuss';
  return 'unknown';
}

/**
 * 目录行 → 任务数组
 * @param {number} unit
 * @param {Array<{cid:string, t:string}>} rows
 * @returns {Array<{unit:number, type:string, cid:string, title:string, learned?:boolean}>}
 */
export function buildTasks(unit, rows = []) {
  return rows
    .filter(r => r && r.cid)
    .map(r => ({
      unit: Number(unit),
      type: classify(r.t),
      cid: String(r.cid),
      title: String(r.t || '').slice(0, 60),
      learned: !!r.learned
    }));
}

/** 认不出来的类型要单独报出来（框架的验收题：未知题型必须响亮失败） */
export function unknownTypes(tasks = []) {
  const m = {};
  for (const t of tasks) {
    if (t.type === 'unknown') m[t.title || t.cid] = (m[t.title || t.cid] || 0) + 1;
  }
  return m;
}
