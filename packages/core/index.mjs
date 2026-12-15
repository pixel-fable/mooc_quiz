/**
 * packages/core/index.mjs —— 核心入口（当前是"委托版"）
 *
 * 阶段 1 策略：**包一层，不拆内部**。
 *   - 对外：createRunner({ site, config }).run({ task, units, dry })
 *   - 对内：调用现有的 run_lesson_quizzes.mjs（子进程），读回它的 report
 *
 * 为什么先委托而不是立刻重写：
 *   1. 现有驱动已真机验证 6/6，重写有退化风险
 *   2. 先把"库"这个形态立起来，CLI/App/AI 都能调
 *   3. 之后逐层替换（resolve → answer → site），**外面永远不用改**
 *
 * @typedef {Object} Site
 * @property {string} name                     平台名，如 'icourse163'
 * @property {Record<string,string>} urls      页面 URL 模板
 * @property {Record<string,string>} api       接口路径
 * @property {Record<string,string>} selectors 选择器表
 * @property {(block:any)=>string} typeOf      DOM 题块 → 题型名
 *
 * @typedef {Object} RunOptions
 * @property {'lesson-quiz'|'unit-quiz'|'video'|'doc'} task
 * @property {number[]} [units]
 * @property {number} [max]      本任务最多处理几个
 * @property {number} [pace]     每题间隔 ms
 * @property {boolean} [dry]     只盘点不动手
 *
 * @typedef {Object} RunReport
 * @property {boolean} ok
 * @property {string} task
 * @property {Array<{unit:number,quizzes:number,done:number,ok:number,fail:number,ms:number}>} units
 * @property {number} totalMs
 * @property {string[]} unknownTypes
 * @property {string[]} notes
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');       // → mooc_quiz/
const REPORT = path.join(ROOT, 'lesson_quizzes_report.json');

/** 阶段 1：委托版适配器——一个 task 一个实现 */
const DELEGATES = {
  'lesson-quiz': {
    script: path.join(ROOT, 'run_lesson_quizzes.mjs'),
    args: ({ units, max, pace, dry }) => {
      const a = [];
      if (units && units.length) a.push('--units=' + units.join(','));
      if (max != null) a.push('--max=' + max);
      if (pace != null) a.push('--pace=' + pace);
      if (dry) a.push('--dry');
      return a;
    },
    report: () => {
      if (!fs.existsSync(REPORT)) return null;
      try { return JSON.parse(fs.readFileSync(REPORT, 'utf8').replace(/^\uFEFF/, '')); }
      catch (_) { return null; }
    }
  }
};

/**
 * 创建 runner
 * @param {{site: Site, config?: object}} opts
 */
export function createRunner({ site, config }) {
  if (!site || !site.name) throw new Error('createRunner 需要 site（含 name）');
  const cfg = Object.assign({ pace: 1500 }, config || {});

  return {
    site,
    config: cfg,

    /**
     * @param {RunOptions} opts
     * @returns {Promise<RunReport>}
     */
    async run(opts = {}) {
      const task = opts.task || 'lesson-quiz';
      const d = DELEGATES[task];
      if (!d) {
        throw new Error(`未实现的 task: ${site.name}/${task}（已实现：${Object.keys(DELEGATES).join(', ')}）`);
      }
      if (site.name !== 'icourse163') {
        throw new Error(`未适配的平台: ${site.name}`);
      }

      const before = fs.existsSync(REPORT) ? fs.statSync(REPORT).mtimeMs : 0;
      const args = [d.script, ...d.args({ pace: cfg.pace, ...opts })];

      const code = await new Promise((resolve, reject) => {
        const cp = spawn(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
        cp.on('error', reject);
        cp.on('close', resolve);
      });

      const rep = d.report();
      const fresh = rep && (fs.statSync(REPORT).mtimeMs > before);
      const units = fresh && rep.report ? rep.report : [];

      return {
        ok: code === 0,
        exitCode: code,
        task,
        site: site.name,
        units,
        totalMs: fresh && rep.totalMs ? rep.totalMs : 0,
        unknownTypes: [],
        notes: fresh ? [] : ['本次运行没有产生新的 report（可能 --dry 或提前退出）']
      };
    }
  };
}

export { resolve, RESOLVERS } from './resolve.mjs';

// 三层框架（离线可跑，见 bin/flow-demo.mjs 与 pipeline.test.mjs）
export { start, transition, isTerminal, QUIZ_STEPS, MEDIA_STEPS, TERMINAL, IllegalTransition } from './flow.mjs';
export { compose, pace, retry, events } from './middleware.mjs';
export { reconcile, markDone, taskKey, actualDoneSet, DEFAULT_PRIORITY } from './reconcile.mjs';
export { collectActual, actualFromEvidence, classifyEvidence } from './actual.mjs';
export {
  DEFAULT_EVIDENCE_PATH,
  actualSourcesFromPorts,
  parseEvidenceText,
  readHostEvidence,
  fileHostArtifact,
  hostArtifactSource,
  collectHostActual,
  summarizeActual,
  emptyActualWithUnknown
} from './actual-host.mjs';
export { runPipeline, driveTask, flowOf, needsHumanSubmit } from './runner.mjs';
