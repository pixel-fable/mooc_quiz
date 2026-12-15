/**
 * packages/core/course.mjs —— 课程配置加载（纯函数，可离线测）
 *
 * 解决的问题：`courses/*.json` 之前只是摆设，没有任何代码读它。
 * 现在统一走这里：读文件 → 校验 → 补默认 → 算出 baseUrl。
 *
 * 纪律：
 *   1. 不碰网络、不碰 DOM —— 只读文件、只做校验
 *   2. 缺必填字段要**报错并指出缺哪个**，不许静默用默认值
 *   3. 红线字段（submitUnitQuiz）只允许 'human'
 */
import fs from 'node:fs';
import path from 'node:path';

/** 策略默认值 */
export const DEFAULT_POLICY = {
  submitQuiz: 'machine',      // 随堂测验可重做 → 机器交
  submitUnitQuiz: 'human',    // 单元测验只有 2 次 → 必须人交（红线）
  pace: 1500,                 // 知识库红线 ≥1–2 秒；220ms 会触发「请稍后再试」叠层（K8）
  maxPerRun: 6,
  onUnknownType: 'strict'
};

const REQUIRED = ['platform', 'courseKey', 'termId'];

/**
 * 校验并补默认
 * @param {object} raw 从 json 读到的对象
 * @returns {{ok:boolean, config?:object, errors:string[]}}
 */
export function normalizeCourse(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['配置不是对象'] };

  for (const k of REQUIRED) {
    if (raw[k] == null || String(raw[k]).trim() === '') errors.push(`缺少必填字段 ${k}`);
  }

  const policy = Object.assign({}, DEFAULT_POLICY, raw.policy || {});

  // 红线：单元测验不允许机器提交
  if (policy.submitUnitQuiz !== 'human') {
    errors.push(`policy.submitUnitQuiz 必须是 "human"（当前 "${policy.submitUnitQuiz}"）—— 单元测验只有 2 次机会，自动提交是红线`);
  }
  if (!['machine', 'human'].includes(policy.submitQuiz)) {
    errors.push(`policy.submitQuiz 只能是 "machine" 或 "human"（当前 "${policy.submitQuiz}"）`);
  }
  if (!(Number(policy.pace) > 0)) errors.push(`policy.pace 必须是正数（当前 ${policy.pace}）`);
  if (!['strict', 'skip', 'manual'].includes(policy.onUnknownType)) {
    errors.push(`policy.onUnknownType 只能是 strict/skip/manual（当前 "${policy.onUnknownType}"）`);
  }

  if (errors.length) return { ok: false, errors };

  const courseKey = String(raw.courseKey).trim();
  const termId = String(raw.termId).trim();

  return {
    ok: true,
    config: {
      platform: raw.platform,
      name: raw.name || courseKey,
      courseKey,
      termId,
      policy,
      /** 站点基址：三处写死的 BASE 以后都从这里取 */
      baseUrl: `https://www.icourse163.org/learn/${courseKey}?tid=${termId}`
    }
  };
}

/**
 * 从目录加载课程配置
 * @param {string} name 文件名（不含 .json），如 'oral-english'
 * @param {string} [dir] 默认 <cwd>/courses
 */
export function loadCourse(name, dir) {
  const base = dir || path.resolve(process.cwd(), 'courses');
  const file = path.join(base, `${name}.json`);
  if (!fs.existsSync(file)) {
    return { ok: false, errors: [`找不到课程配置：${file}`] };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return { ok: false, errors: [`配置不是合法 JSON：${e.message}`] };
  }
  const r = normalizeCourse(raw);
  if (r.ok) r.file = file;
  return r;
}

/** 列出可用课程名 */
export function listCourses(dir) {
  const base = dir || path.resolve(process.cwd(), 'courses');
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base).filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, ''));
}
