#!/usr/bin/env node
/**
 * bin/mooc.mjs —— CLI 入口
 *
 * 两条引擎：
 *   --engine=framework  走 packages/core（Reconcile + FSM + Middleware）+ 真机端口   ← 新
 *   --engine=legacy     走 run_lesson_quizzes.mjs（已验 6/6，冻结不动）              ← 回退
 *
 * 用法：
 *   node bin/mooc.mjs run --task=lesson-quiz --units=1 --max=6
 *   node bin/mooc.mjs run --task=lesson-quiz --units=1 --max=1 --engine=legacy
 *   node bin/mooc.mjs run --task=lesson-quiz --units=1 --dry
 *   node bin/mooc.mjs run --task=lesson-quiz --units=1 --controller
 *   node bin/mooc.mjs run --task=unit-quiz --units=1 --submit-mode=manual|auto
 *   node bin/mooc.mjs run --task=unit-quiz --submit-mode=auto --require-permit [--permit-file=<path>]
 *   node bin/mooc.mjs run --task=lesson-quiz --actual [--actual-evidence=<path>] [--actual-timeout-ms=<n>]
 *   node bin/mooc.mjs assignment --hw=<hwId> --text-file=<path> [--attachment=<path>] --live
 *   node bin/mooc.mjs assignment --hw=<hwId> --attachment=<path> --live
 *   node bin/mooc.mjs assignment --hw=<hwId> --text-file=<path> --live --require-permit [--permit-file=<path>]
 *   node bin/mooc.mjs resolve --type=judge --answer=T --options=对,错
 *
 * --controller（可选，默认关闭）：framework + 非 dry 时走 Controller 单 worker
 * （任务租约/心跳/control.json），事件写进同一个 runId/runDir 的 journal；不加时行为不变。
 * legacy 引擎永不接 Controller；--dry 不创建 Controller、不写 control.json。
 *
 * --submit-mode（默认 manual；只对 framework 生效，legacy 明确忽略）：
 *   manual = ADR-0002 原规则不变；auto = 仅单元测验、页面已由人开始且提交前预检通过时
 *   允许自动提交一次。两种模式下 quiz.start（开始测验）都永远拒绝（IL-01）。
 *
 * --require-permit（默认关闭；只对 framework 生效，legacy 明确拒绝）：
 *   只有显式传入时才创建 permitStore 并传给 createUnitQuizPorts；默认行为不变。
 *   Permit 仅作用于「auto 单元测验提交」：缺 permit / 过期 / 已用 / 动作或任务不符
 *   一律拒绝；有效 permit 在规则放行后一次性消费；不自动开始、不自动重试。
 *   --permit-file=<path> 可选，默认 packages/control/permits.mjs 的 DEFAULT_PERMIT_FILE
 *   （HMI 的 grant/revoke 使用同一默认文件）；不给 --require-permit 时传它直接报错。
 *
 * assignment 的 --require-permit（默认关闭）：
 *   只有显式传入时才创建 permitStore 并传给 createAssignmentSubmitPorts；默认不创建、
 *   不改变既有 --live 行为。要求 Permit 时，在既有预检通过后、点击提交前 check 并
 *   一次性 consume；缺 Permit/过期/已用/已撤销/动作或任务不符/消费失败一律拒绝、不点击。
 *   --permit-file=<path> 只在 --require-permit 开启时有效，默认同样是 DEFAULT_PERMIT_FILE。
 *
 * review / discuss 的 --require-permit（默认关闭）：
 *   review 仅作用于一次「互评/自评」批次（action=social.review，
 *   taskKey=u0:review:current）；discuss 仅作用于一次「发表回复」（action=social.reply，
 *   taskKey 为 u<unit>:discuss:<cid>）。缺 store / 无有效 Permit / 过期 / 已用 / 已撤销 /
 *   动作或任务不符 / 消费失败 → declined，不写页面、不点击、不提交。
 *   默认（不传 --require-permit）保持既有显式 --live 人工门，行为不变。
 *
 * --actual（默认关闭，framework 非 dry 的 run 有效）：
 *   opt-in 启用平台实际态采集（read-only）：先对账再执行；已完成（平台回读成立）的任务
 *   会跳过，unknown 的任务照常执行；缺省仍用本地 state.done，行为不变。
 *   --actual-evidence=<path>：额外读取一份 evidence.jsonl/JSON 证据记录并参与对账；
 *   隐含 --actual，文件必须存在且可读（不存在/不可读 → 参数错误，非 0 退出）。
 *   --actual-timeout-ms=<n>：单任务回读超时（正整数毫秒），同样隐含实际态采集。
 *   平台回读来源 = 端口 ports.verify（只读），不 learned、不 state.done。
 *   --actual 暂不支持 legacy 引擎、--dry、discuss；给出即参数错误，不静默忽略。
 *   --controller 路径同样支持：先采集再 prepareControllerTasks（actual 优先于 state.done）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunner, resolve, RESOLVERS, parseEvidenceText, collectHostActual, summarizeActual } from '../packages/core/index.mjs';
import { loadCourse, listCourses } from '../packages/core/course.mjs';
import { runPipeline } from '../packages/core/runner.mjs';
import { markDone } from '../packages/core/reconcile.mjs';
import { saveState } from '../packages/core/state.mjs';
import icourse163 from '../packages/site-icourse163/site.mjs';
import { connect } from '../packages/site-icourse163/cdp.mjs';
import { discover, createPorts } from '../packages/site-icourse163/ports.mjs';
import { discoverUnitQuizzes, createUnitQuizPorts } from '../packages/site-icourse163/unitquiz.mjs';
import { createDiscussPorts, DISCUSS_PERMIT_ACTION, discussPermitTaskKey } from '../packages/site-icourse163/discuss.mjs';
import { createReviewPorts, REVIEW_PERMIT_ACTION, reviewPermitTaskKey } from '../packages/site-icourse163/review.mjs';
import { createAssignmentSubmitPorts } from '../packages/site-icourse163/assignment-submit.mjs';
import { createObserver } from '../packages/core/observer.mjs';
import { createDefaultCapabilityRegistry, runBoundCapability } from '../packages/capabilities/index.mjs';
import {
  createJournal,
  createController,
  controllerModeEnabled,
  prepareControllerTasks,
  createControlledTaskRunner,
  runControlledTasks
} from '../packages/control/index.mjs';
import { createCommandQueue, createSubmitModeSource } from '../packages/control/commands.mjs';
import { createPermitStore, DEFAULT_PERMIT_FILE } from '../packages/control/permits.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const has = k => argv.some(a => a === '--' + k);
const arg = (k, d) => {
  const a = argv.find(x => x.startsWith('--' + k + '='));
  return a ? a.slice(k.length + 3) : d;
};

const SITES = { icourse163 };

function usage() {
  console.log(`用法:
  node bin/mooc.mjs run --task=lesson-quiz --units=1 --max=6 [--pace=1500] [--dry] [--engine=framework|legacy] [--controller] [--submit-mode=manual|auto]
  node bin/mooc.mjs run --task=unit-quiz --submit-mode=auto --require-permit [--permit-file=<path>]  仅显式开关才要求 Permit
  node bin/mooc.mjs run --task=lesson-quiz --actual [--actual-evidence=<path>] [--actual-timeout-ms=<n>]  平台实际态对账（只读）
  node bin/mooc.mjs run --task=discuss --units=1 --max=1 --dry      讨论：只盘点（发帖需 --live，由 B5 跑）
  node bin/mooc.mjs run --task=discuss --cid=<cid> --live --text-file=reply.txt [--require-permit] [--permit-file=<path>]
  node bin/mooc.mjs run --task=lesson-quiz --units=1 --dry --matrix 跑完额外打印完成矩阵（observer.mjs）
  node bin/mooc.mjs resolve --type=judge --answer=T --options=对,错
  node bin/mooc.mjs courses          列出可用课程
  node bin/mooc.mjs show --course=oral-english   打印生效配置
  node bin/mooc.mjs capabilities [--site=icourse163] [--json] 打印能力/功能卡清单
  node bin/mooc.mjs review --live [--mode=peer|self|both] [--count=5] [--self-count=1] [--require-permit] [--permit-file=<path>] 作业互评/自评
  node bin/mooc.mjs assignment --hw=<hwId> --text-file=<path> [--attachment=<path>] --live [--require-permit] [--permit-file=<path>] 作业提交
  node bin/mooc.mjs assignment --hw=<hwId> --attachment=<path> --live 音频/文档作业可仅附件提交（不编造正文）
  node bin/mooc.mjs types | sites`);
}

/**
 * 解析 assignment 的正文/附件输入（纯解析、可单测、不碰浏览器）。
 * 书面作业：正文或附件至少一个；音频作业：允许仅附件（mp3/rar/zip 等）。
 * 不编造正文；文件不存在/为空一律失败。
 */
export function resolveAssignmentInputs({
  textFileArg = '',
  textInline = '',
  attachmentArg = '',
  statSync = fs.statSync,
  readFileSync = fs.readFileSync
} = {}) {
  const tf = String(textFileArg == null ? '' : textFileArg).trim();
  const ti = String(textInline == null ? '' : textInline);
  const att = String(attachmentArg == null ? '' : attachmentArg).trim();
  let text = '';
  if (tf) {
    try {
      const st = statSync(tf);
      if (!st.isFile()) throw new Error('not-a-file');
      text = String(readFileSync(tf, 'utf8')).replace(/^\uFEFF/, '').trim();
    } catch (_) {
      return { ok: false, error: `正文文件不存在或不可读：${tf}` };
    }
  } else {
    text = ti.trim();
  }
  let attachment;
  if (att) {
    try {
      const st = statSync(att);
      if (!st.isFile() || st.size <= 0) throw new Error('empty-or-not-file');
      attachment = path.resolve(att);
    } catch (_) {
      return { ok: false, error: `附件不存在或为空：${att}（拒绝提交）` };
    }
  }
  if (!text && !attachment) {
    return { ok: false, error: 'assignment 需要正文（--text/--text-file）或附件（--attachment）；端口不编造内容' };
  }
  return { ok: true, text, ...(attachment ? { attachment } : {}) };
}

/**
 * 新引擎：Reconcile + FSM + Middleware + 真机端口
 *
 * 讨论（--task=discuss）**不走 runPipeline**：flowOf() 把 video/doc 以外的全归 quiz
 * （runner.mjs:18），喂进去会依次调用 read/answer/fill/submit —— 那是答题流程，
 * 契约 §5 G1 明令禁止。所以讨论单独走「locate → publish → verify」三连，
 * 事件仍按同一套 task.start/task.end 喂给 observer，矩阵照样能出。
 */
export async function runFramework(options) {
  const {
    units, max, dry, pace, task = 'lesson-quiz', stateFile, course,
    submitMode = 'manual',
    requirePermit = false,
    permitFile,
    actual = false,
    actualEvidence = [],
    actualTimeoutMs,
    live = has('live'),
    replyTextFile = arg('text-file', ''),
    replyText = arg('text', ''),
    controller: controllerRequested = false,
    deps = {}
  } = options || {};
  // 模式只能由 CLI/调用方显式传入；不从 task 读，也不允许非法值静默降级。
  if (submitMode !== 'manual' && submitMode !== 'auto') {
    throw new RangeError(`submitMode 只接受 manual|auto（收到 ${JSON.stringify(submitMode)}）`);
  }
  // Permit 只允许显式 opt-in；非法值/半配置一律失败，不静默降级。
  if (typeof requirePermit !== 'boolean') {
    throw new TypeError(`requirePermit 只接受 boolean（收到 ${JSON.stringify(requirePermit)}）`);
  }
  if (permitFile !== undefined) {
    if (typeof permitFile !== 'string' || !permitFile.trim()) {
      throw new TypeError(`permitFile 只接受非空字符串（收到 ${JSON.stringify(permitFile)}）`);
    }
    if (requirePermit !== true) {
      throw new RangeError('permitFile 只在 requirePermit=true 时有效（拒绝静默忽略）');
    }
  }
  // actual 只允许显式 opt-in；非法值/半配置一律失败，不静默降级。
  if (typeof actual !== 'boolean') {
    throw new TypeError(`actual 只接受 boolean（收到 ${JSON.stringify(actual)}）`);
  }
  if (!Array.isArray(actualEvidence)) {
    throw new TypeError('actualEvidence 只接受证据记录数组');
  }
  if (!actual && actualEvidence.length > 0) {
    throw new RangeError('actualEvidence 只在 actual=true 时有效（拒绝静默忽略）');
  }
  if (actualTimeoutMs !== undefined) {
    if (!Number.isInteger(actualTimeoutMs) || actualTimeoutMs <= 0) {
      throw new TypeError(`actualTimeoutMs 只接受正整数毫秒（收到 ${JSON.stringify(actualTimeoutMs)}）`);
    }
    if (actual !== true) {
      throw new RangeError('actualTimeoutMs 只在 actual=true 时有效（拒绝静默忽略）');
    }
  }
  if (actual && task === 'discuss') {
    throw new RangeError('--actual 暂不支持 discuss 路径（拒绝静默忽略）');
  }
  if (actual && dry) {
    throw new RangeError('--actual 需要真实回读，不能在 --dry 下启用（拒绝静默忽略）');
  }
  // Phase 1B2b：可信运行期提交模式源。初始值 = CLI（默认 manual）；只有 Worker 在
  // 任务边界消费 HMI mode 命令后才 set()，ports / FSM 都读同一个源，不持久化。
  const runtimeSubmitMode = createSubmitModeSource(submitMode);
  const {
    connect: connectFn = connect,
    discover: discoverFn = discover,
    discoverUnitQuizzes: discoverUnitQuizzesFn = discoverUnitQuizzes,
    createPorts: createPortsFn = createPorts,
    createUnitQuizPorts: createUnitQuizPortsFn = createUnitQuizPorts,
    createDiscussPorts: createDiscussPortsFn = createDiscussPorts,
    createObserver: createObserverFn = createObserver,
    createJournal: createJournalFn = createJournal,
    createController: createControllerFn = createController
  } = deps || {};
  const log = (...a) => console.log(...a);
  // opt-in Permit：只有显式开关才创建 store；默认不创建、不传、行为零变化。
  const permitStore = requirePermit
    ? createPermitStore({
        file: permitFile !== undefined ? permitFile : DEFAULT_PERMIT_FILE,
        onEvent: e => {
          if (!e || !e.type) return;
          if (e.type === 'permit.used') log(`    Permit 已一次性消费（${e.id}，action=${e.action}，taskKey=${e.taskKey}）`);
          else if (e.type === 'permit.denied') log(`    Permit 拒绝（${e.reason}，action=${e.action}，taskKey=${e.taskKey}）`);
          else if (e.type === 'permit.granted') log(`    Permit 已授权（${e.id}）`);
          else if (e.type === 'permit.revoked') log(`    Permit 已撤销（${e.id}）`);
        }
      })
    : null;
  const KINDS = { 'lesson-quiz': ['quiz'], video: ['video'], doc: ['doc'], discuss: ['discuss'], all: ['quiz', 'video', 'doc'], 'unit-quiz': ['quiz'] };
  const kinds = KINDS[task] || ['quiz'];
  const isUnit = task === 'unit-quiz';
  const isDiscuss = task === 'discuss';
  if (permitStore) {
    if (isDiscuss) {
      log(`  Permit：已要求（文件 ${permitStore.file}；action=${DISCUSS_PERMIT_ACTION}，taskKey=u<unit>:discuss:<cid>；一次性消费；不发布、不重试）`);
    } else {
      log(`  Permit：已要求（文件 ${permitStore.file}；仅作用于 auto 单元测验自动提交，一次性消费；不自动开始、不重试）`);
    }
  }
  log(`  提交模式：${submitMode}${submitMode === 'auto' ? '（显式 auto：仅人工已开始且提交前预检通过的单元测验可自动提交一次；不自动开始）' : ''}`);
  if (permitStore && !isUnit && !isDiscuss) {
    log('  Permit：当前任务既不是 unit-quiz 也不是 discuss，Permit 不会被检查/消费。');
  }
  if (permitStore && isUnit && submitMode !== 'auto') {
    log('  Permit：当前提交模式为 manual，Permit 不会被消费（仅 auto 单元测验提交才检查 Permit）。');
  }
  const matrixOn = has('matrix');
  const ob = createObserverFn();

  // Phase 0B：只给非 dry 的 framework 运行建账本。
  // 建账/写日志失败都不能改变主控制结果；legacy 不在此范围。
  let journal = null;
  if (!dry) {
    try {
      journal = createJournalFn({
        meta: {
          engine: 'framework',
          task,
          units,
          max,
          course: course && course.name ? course.name : undefined,
          mode: isDiscuss ? 'discuss' : (isUnit ? 'unit-quiz' : 'pipeline'),
          submitMode
        }
      });
      journal.start();
    } catch (e) {
      console.warn('运行账本创建失败（不影响主流程）：' + String((e && e.message) || e));
      journal = null;
    }
  }
  const emit = e => {
    ob.onEvent(e);
    if (journal) journal.event(e);
  };
  const finish = report => {
    if (journal) journal.finish(report);
    return {
      ...report,
      submitMode,
      ...(permitStore ? { requirePermit: true, permitFile: permitStore.file } : {})
    };
  };

  let cdp = null;
  try {
    cdp = await connectFn({ base: course.config.baseUrl, urlRe: new RegExp('learn/' + course.config.courseKey) });

    log('→ 盘点任务…');
    let tasks = isUnit
      ? await discoverUnitQuizzesFn(cdp, { units, base: course.config.baseUrl })
      : await discoverFn(cdp, { units, maxPerUnit: max == null ? 99 : max, kinds, perKind: task === 'all', base: course.config.baseUrl });
    // 讨论再按标题前缀收一道：classify() 对「Discussion」也返回 discuss，
    // 而本课要盘的正是「讨论：Discussion」这一批（title 前缀＝讨论）
    if (isDiscuss) tasks = tasks.filter(t => /^讨论/.test(String(t.title || '')));
    if (isDiscuss && arg('cid', '')) tasks = tasks.filter(t => String(t.cid) === String(arg('cid')));
    log(`  发现 ${tasks.length} 个 ${isUnit ? '单元测验' : kinds.join('/')} 任务：` + tasks.map(t => `U${t.unit}/${t.cid || t.kind}`).join(' '));

    if (dry) {
      // --matrix 在 dry 下也打一次（0 个任务）：证明 observer 接线通了，又没有真的跑
      if (matrixOn) console.log('\n' + ob.render());
      return finish({
        ok: true, engine: 'framework', dry: true, discovered: tasks.length, tasks,
        ...(isDiscuss ? { wouldPublish: live ? 'yes' : 'no（缺 --live；发帖由 B5 跑）' } : {})
      });
    }
    if (!tasks.length) return finish({ ok: true, engine: 'framework', discovered: 0, total: 0 });

    // ── 讨论：不走 runPipeline（契约 §5 G1），单独三连；默认拒绝真发 ──
    if (isDiscuss) {
      if (!live) {
        log('  讨论会真发帖：不给 --live 一律不跑（B5 负责真机）。用 --dry 只盘点。');
        return finish({ ok: false, engine: 'framework', refused: 'no-live', discovered: tasks.length, total: 0 });
      }
      if (controllerRequested) {
        log('  --controller 暂不接管 discuss（保持原三连流程；Controller 只接 runPipeline 路径）。');
      }
      const text = replyTextFile
        ? (await import('node:fs')).readFileSync(replyTextFile, 'utf8').trim()
        : String(replyText || '').trim();
      if (!text) {
        log('  --live 需要 --text-file=… 或 --text=…（端口不编造正文）');
        return finish({ ok: false, engine: 'framework', refused: 'no-text', discovered: tasks.length, total: 0 });
      }
      const results = [];
      for (const t of tasks) {
        const key = `u${t.unit}:${t.type}:${t.cid}`;
        emit({ type: 'task.start', task: key, flow: 'media', unit: t.unit, kind: t.type });
        const ports = createDiscussPortsFn(cdp, {
          text, pace, log, base: course.config.baseUrl, waitNewFloorMs: Number(arg('wait', '15000')),
          // 仅显式 --require-permit 时注入；默认 opts 形状与之前完全一致。
          ...(permitStore ? { requirePermit: true, permitStore } : {})
        });
        let state = 'failed';
        let verifyValue;
        try {
          const loc = await ports.locate(t);
          const locEvent = loc && loc.event ? loc.event : loc;
          log(`  ▸ ${key} locate → ${locEvent}`);
          if (locEvent === 'found') {
            const pub = await ports.publish(t);
            const pubEvent = pub && pub.event ? pub.event : pub;
            log(`  ▸ ${key} publish → ${pubEvent}${pub && pub.value && pub.value.reason ? '（' + pub.value.reason + '）' : ''}`);
            const ver = await ports.verify(t);
            const verEvent = ver && ver.event ? ver.event : ver;
            log(`  ▸ ${key} verify → ${verEvent}`);
            state = verEvent === 'ok' ? 'done' : 'failed';
            results.push({ key, locate: locEvent, publish: pubEvent, verify: verEvent, value: ver && ver.value });
            if (ver && ver.value !== undefined) verifyValue = ver.value;
          } else {
            results.push({ key, locate: locEvent });
          }
        } catch (e) {
          emit({ type: 'step.error', step: 'publish', task: key, message: String(e && e.message ? e.message : e) });
          log(`    ! ${key}: ${e && e.message ? e.message : e}`);
        }
        const endEvent = { type: 'task.end', task: key, state };
        if (verifyValue !== undefined) endEvent.value = verifyValue;
        emit(endEvent);
      }
      if (matrixOn) console.log('\n' + ob.render());
      return finish({ ok: ob.ok(), engine: 'framework', discuss: true, total: results.length, results });
    }

    // submitMode 来自已校验的 CLI 选项，是可信 policy 字段（不读 task）；
    // 默认与 controller 两条路径共用这同一份 policy。
    const policy = {
      pace: 0,
      retries: 1,
      submitUnitQuiz: course.config.policy.submitUnitQuiz,
      submitMode: runtimeSubmitMode
    };
    const pipelineOnEvent = e => {
      emit(e);   // ob + journal 订阅同一路事件，不改 runner 的语义
      if (e.type === 'task.start') log(`  ▸ U${e.unit} ${e.kind} start`);
      if (e.type === 'task.end') log(`  ◂ ${e.task} → ${e.state}`);
      if (e.type === 'step.error') log(`    ! ${e.step}: ${e.message}`);
    };
    const ports = isUnit
      ? createUnitQuizPortsFn(cdp, {
          pace, log, record: !has('no-record'), base: course.config.baseUrl,
          submitMode, modeSource: runtimeSubmitMode,
          // 仅显式 --require-permit 时注入；默认 opts 形状与之前完全一致。
          ...(permitStore ? { requirePermit: true, permitStore } : {})
        })
      : createPortsFn(cdp, {
          pace, log, record: !has('no-record'), base: course.config.baseUrl,
          submitMode, modeSource: runtimeSubmitMode
        });

    // ── 可选 Controller 模式：framework + 非 dry，默认关闭 ──
    if (controllerRequested && !dry) {
      // actual（opt-in）：控制器路径需要先采集平台实际态才能按 actual 对账；
      // 非控制器路径由 runPipeline 内部 collectHostActual 完成（report.actual.mode=collected）。
      let actualInput;
      if (actual) {
        actualInput = await collectHostActual({
          tasks,
          ports,
          evidence: actualEvidence,
          timeoutMs: actualTimeoutMs
        });
        const a = summarizeActual(actualInput, { mode: 'collected' });
        log(`  actual：平台回读 done=${a.doneCount} unknown=${a.unknownCount} evidence=${a.evidenceCount}（unknown 不跳过，learned/state.done 不算完成）`);
      }
      const controller = createControllerFn({
        // 与 journal 同一个 runId / runDir；journal 失败时由 Controller 自行生成 runId
        runId: journal ? journal.runId : undefined,
        dir: journal ? journal.runDir : undefined,
        onEvent: e => {
          if (journal) journal.event(e);   // Controller 事件只进 journal（不改 runner 事件语义）
        }
      });

      // Phase 1B2a：命令只在 --controller 路径存在；默认路径完全不读/不建 commands/。
      // HMI 只写命令意图；worker 在 claim/step 安全点消费，结果写回命令文件并进事件审计。
      const commandQueue = createCommandQueue({
        runDir: controller.dir,
        runId: controller.runId,
        onEvent: e => {
          if (journal) journal.event(e);
        }
      });

      // state.json 继续管"已完成跳过"；control.json 管租约/任务状态（职责分离，不和 state 混写）
      const prepared = prepareControllerTasks({
        tasks, stateFile, policy,
        ...(actual ? { actual: actualInput } : {})
      });
      let currentState = prepared.state;
      const runTask = createControlledTaskRunner({
        ports,
        policy,
        onEvent: pipelineOnEvent,
        commandQueue
      });
      const summary = await runControlledTasks({
        controller,
        workerId: 'worker-1',
        tasks: prepared.pending,   // 空数组也能安全退出
        runTask,
        commandQueue,
        modeSource: runtimeSubmitMode,
        onTaskSettled: (task, settlement) => {
          const state = settlement && settlement.state;
          if (state === 'done' || state === 'awaiting-human') {
            currentState = markDone(currentState, task, { state });
            if (stateFile) saveState(currentState, stateFile);
          }
        }
      });

      if (matrixOn) console.log('\n' + ob.render());
      const results = summary.results.map(r => ({
        key: r.taskKey,
        state: r.state,
        ...(has('debug') ? { history: r.history } : {})
      }));
      return finish({
        ok: summary.ok,
        engine: 'framework',
        controller: {
          runId: controller.runId,
          stateFile: controller.stateFile,
          workerId: summary.workerId,
          enqueued: summary.enqueued,
          commandsDir: commandQueue.dir
        },
        total: summary.total,
        done: summary.done,
        awaitingHuman: summary.awaitingHuman,
        paused: summary.paused,
        failed: summary.failed,
        blocked: summary.blocked,
        stopReason: summary.stopReason,
        skippedDone: prepared.skippedDone,
        blockedByQuota: prepared.blockedByQuota,
        discovered: tasks.length,
        results,
        errors: summary.errors,
        ...(actual ? { actual: summarizeActual(actualInput, { mode: 'collected' }) } : {})
      });
    }

    const report = await runPipeline({
      tasks,
      state: {},
      stateFile,
      policy,
      ports,
      onEvent: pipelineOnEvent,
      ...(actual ? { evidence: actualEvidence, ...(actualTimeoutMs !== undefined ? { actualTimeoutMs } : {}) } : {})
    });

    if (matrixOn) console.log('\n' + ob.render());

    const results = report.results.map(r => ({
      key: r.key,
      state: r.state,
      // --debug：把每步事件打出来，用于"4 秒跑完"这类可疑时长的取证
      ...(has('debug') ? { history: r.history } : {})
    }));
    return finish({ ok: report.ok, engine: 'framework', ...report, state: undefined, results });
  } catch (e) {
    if (journal) journal.finish({ ok: false, error: String((e && e.message) || e) });
    throw e;
  } finally {
    // 兜底：任何未显式 finish 的退出也要留下结算摘要
    if (journal && !journal.isFinished()) journal.finish({ ok: false, error: 'unfinished-run' });
    if (cdp) {
      try { cdp.close(); } catch (_) {}
    }
  }
}

/** 旧引擎：已验证的驱动（冻结） */
async function runLegacy({ units, max, dry, pace, course }) {
  const runner = createRunner({ site: icourse163, config: { pace, base: course.config.baseUrl } });
  const report = await runner.run({ task: 'lesson-quiz', units, max, dry });
  return { ...report, engine: 'legacy' };
}

async function main() {
  if (cmd === 'help' || has('help')) return usage();
  if (cmd === 'sites') return console.log('可用站点:', Object.keys(SITES).join(', '));
  if (cmd === 'courses') return console.log('可用课程:', listCourses().join(', ') || '(courses/ 下没有 json)');
  if (cmd === 'types') return console.log('已注册题型:', Object.keys(RESOLVERS).join(', '));

  if (cmd === 'capabilities') {
    const registry = createDefaultCapabilityRegistry();
    const report = registry.report();
    const site = arg('site', '');
    const cards = registry.listCards()
      .filter(c => !site || c.sites.includes(site) || c.sites.includes('*'))
      .map(c => ({
        id: c.id,
        status: c.status,
        canonical: c.canonical,
        sites: c.sites,
        runtime: c.runtime,
        source: c.source.relation,
        capabilityDefined: !!registry.get(c.id)
      }));
    if (has('json')) {
      console.log(JSON.stringify({ ...report, site: site || null, cards }, null, 2));
    } else {
      console.log(`能力 ${report.capabilities} 个 / 功能卡 ${report.cards} 张${site ? '（site=' + site + '）' : ''}`);
      for (const c of cards) {
        console.log(`  ${c.canonical ? '★' : ' '} ${c.id.padEnd(22)} ${c.status.padEnd(9)} ${c.source.padEnd(11)} ${c.sites.join(',')}`);
      }
      if (report.errors.length) {
        console.error('契约错误：');
        for (const e of report.errors) console.error('  ✗ ' + e);
      }
    }
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (cmd === 'resolve') {
    const type = arg('type', '');
    const answer = arg('answer', '');
    const options = arg('options', '') ? arg('options').split(',') : [];
    const r = resolve({ type, answer, options });
    console.log(JSON.stringify(r, null, 2));
    process.exitCode = r.finish ? 0 : 1;
    return;
  }

  // 统一加载课程配置（没有它就没有 baseUrl 和策略）
  const courseName = arg('course', 'oral-english');
  const loaded = loadCourse(courseName);
  if (!loaded.ok) {
    console.error('课程配置有误（courses/' + courseName + '.json）：');
    for (const e of loaded.errors) console.error('  ✗ ' + e);
    process.exitCode = 2;
    return;
  }
  const course = loaded;

  if (cmd === 'show') {
    console.log(JSON.stringify(course.config, null, 2));
    return;
  }

  if (cmd === 'review') {
    if (!has('live')) {
      console.error('review 会真实提交互评/自评，必须显式 --live；未执行。');
      process.exitCode = 2;
      return;
    }
    const mode = String(arg('mode', 'peer')).trim();
    if (!['peer', 'self', 'both'].includes(mode)) {
      console.error(`--mode 只接受 peer|self|both（收到 ${JSON.stringify(mode)}）`);
      process.exitCode = 2;
      return;
    }
    const count = Number(arg('count', '5'));
    const selfCount = Number(arg('self-count', '1'));
    if (!Number.isInteger(count) || count < 0 || !Number.isInteger(selfCount) || selfCount < 0) {
      console.error('--count / --self-count 必须是非负整数');
      process.exitCode = 2;
      return;
    }
    // --require-permit：显式开关，不接受取值；半配置/非法值 fail-closed（非 0 退出）。
    const reviewPermitLike = argv.find(a => a.startsWith('--require-permit='));
    if (reviewPermitLike) {
      console.error(`--require-permit 是开关，不接受取值（收到 ${JSON.stringify(reviewPermitLike)}）；请写 --require-permit`);
      process.exitCode = 2;
      return;
    }
    const reviewRequirePermit = has('require-permit');
    if (argv.some(a => a === '--permit-file')) {
      console.error('--permit-file 需要写成 --permit-file=<path>');
      process.exitCode = 2;
      return;
    }
    let reviewPermitFile;
    if (argv.some(a => a.startsWith('--permit-file='))) {
      reviewPermitFile = String(arg('permit-file', '')).trim();
      if (!reviewPermitFile) {
        console.error('--permit-file 需要非空的文件路径（--permit-file=<path>）');
        process.exitCode = 2;
        return;
      }
      if (!reviewRequirePermit) {
        console.error('--permit-file 只在 --require-permit 开启时有效；拒绝静默忽略');
        process.exitCode = 2;
        return;
      }
    }
    const task = {
      unit: 0, type: 'review', cid: 'current', kind: 'review', live: true,
      reviewMode: mode,
      peerCount: count,
      selfCount,
      comment: arg('comment', '优秀，完成度很高。'),
      goBack: !has('no-back')
    };
    // opt-in Permit：只有显式 --require-permit 才创建 store；默认不创建、不传、行为零变化。
    const reviewPermitStore = reviewRequirePermit
      ? createPermitStore({
          file: reviewPermitFile !== undefined ? reviewPermitFile : DEFAULT_PERMIT_FILE,
          onEvent: e => {
            if (!e || !e.type) return;
            if (e.type === 'permit.used') console.log(`    Permit 已一次性消费（${e.id}，action=${e.action}，taskKey=${e.taskKey}）`);
            else if (e.type === 'permit.denied') console.log(`    Permit 拒绝（${e.reason}，action=${e.action}，taskKey=${e.taskKey}）`);
            else if (e.type === 'permit.granted') console.log(`    Permit 已授权（${e.id}）`);
            else if (e.type === 'permit.revoked') console.log(`    Permit 已撤销（${e.id}）`);
          }
        })
      : null;
    if (reviewPermitStore) {
      console.log(`Permit：已要求（文件 ${reviewPermitStore.file}；action=${REVIEW_PERMIT_ACTION}，taskKey=${reviewPermitTaskKey(task)}；一次性消费；缺/过期/不符一律拒绝）`);
    }
    let cdp = null;
    try {
      cdp = await connect({ base: course.config.baseUrl, urlRe: new RegExp('learn/' + course.config.courseKey) });
      console.log(`即将执行作业互评/自评：mode=${mode} peer=${count} self=${selfCount}（会真实提交）`);
      const ports = createReviewPorts(cdp, {
        log: (...a) => console.log(...a),
        // 仅显式 --require-permit 时注入；默认 opts 形状与之前完全一致。
        ...(reviewPermitStore ? { requirePermit: true, permitStore: reviewPermitStore } : {})
      });
      const r = await runBoundCapability({
        binding: { capabilityId: 'social.review', site: 'icourse163', ports },
        task,
        policy: {},
        onEvent: e => {
          if (e.type === 'task.start') console.log(`▸ review start: ${e.task}`);
          if (e.type === 'task.end') console.log(`◂ review end: ${e.task} → ${e.state}`);
        }
      });
      console.log(JSON.stringify({
        ok: r.state === 'done',
        state: r.state,
        mode,
        peer: r.value && r.value.peer,
        self: r.value && r.value.self,
        finished: r.value && r.value.finished,
        error: r.error ? String(r.error.message || r.error) : null,
        ...(reviewPermitStore ? { requirePermit: true, permitFile: reviewPermitStore.file } : {})
      }, null, 2));
      process.exitCode = r.state === 'done' ? 0 : 1;
    } finally {
      if (cdp) { try { cdp.close(); } catch (_) {} }
    }
    return;
  }

  if (cmd === 'assignment') {
    if (!has('live')) {
      console.error('assignment 会真实填写/上传并提交作业，必须显式 --live；未执行。');
      process.exitCode = 2;
      return;
    }
    // --require-permit：显式开关，不接受取值；半配置/非法值 fail-closed（非 0 退出）。
    // 必须在 connect 之前完成解析，非法参数不连浏览器、不提交。
    const assignmentRequirePermitLike = argv.find(a => a.startsWith('--require-permit='));
    if (assignmentRequirePermitLike) {
      console.error(`--require-permit 是开关，不接受取值（收到 ${JSON.stringify(assignmentRequirePermitLike)}）；请写 --require-permit`);
      process.exitCode = 2;
      return;
    }
    const assignmentRequirePermit = has('require-permit');
    if (argv.some(a => a === '--permit-file')) {
      console.error('--permit-file 需要写成 --permit-file=<path>');
      process.exitCode = 2;
      return;
    }
    let assignmentPermitFile;
    if (argv.some(a => a.startsWith('--permit-file='))) {
      assignmentPermitFile = String(arg('permit-file', '')).trim();
      if (!assignmentPermitFile) {
        console.error('--permit-file 需要非空的文件路径（--permit-file=<path>）');
        process.exitCode = 2;
        return;
      }
      if (!assignmentRequirePermit) {
        console.error('--permit-file 只在 --require-permit 开启时有效；拒绝静默忽略');
        process.exitCode = 2;
        return;
      }
    }
    if (argv.some(a => a === '--hw')) {
      console.error('--hw 需要写成 --hw=<hwId>');
      process.exitCode = 2;
      return;
    }
    const hwId = String(arg('hw', '')).trim();
    if (!/^\d+$/.test(hwId)) {
      console.error(`assignment 需要数字 --hw=<hwId>（收到 ${JSON.stringify(hwId)}）`);
      process.exitCode = 2;
      return;
    }
    if (argv.some(a => a === '--text-file')) {
      console.error('--text-file 需要写成 --text-file=<path>');
      process.exitCode = 2;
      return;
    }
    if (argv.some(a => a === '--attachment')) {
      console.error('--attachment 需要写成 --attachment=<path>');
      process.exitCode = 2;
      return;
    }
    const textFileArg = String(arg('text-file', '')).trim();
    const textInline = String(arg('text', ''));
    const attachmentRequested = argv.some(a => a.startsWith('--attachment='));
    const attachmentArg = String(arg('attachment', '')).trim();
    if (attachmentRequested && !attachmentArg) {
      console.error('--attachment 需要非空的文件路径（--attachment=<path>）');
      process.exitCode = 2;
      return;
    }
    // 书面作业可只给正文；文档/音频作业允许只给附件（仍不编造正文）。
    const assignmentInput = resolveAssignmentInputs({ textFileArg, textInline, attachmentArg });
    if (!assignmentInput.ok) {
      console.error(assignmentInput.error);
      process.exitCode = 2;
      return;
    }
    const text = assignmentInput.text;
    const attachment = assignmentInput.attachment;
    const task = {
      unit: 0, type: 'assignment', cid: hwId, hwId, kind: 'assignment',
      live: true,
      text,
      ...(attachment ? { attachment } : {})
    };
    // opt-in Permit：只有显式 --require-permit 才创建 store；默认不创建、不传、行为零变化。
    const assignmentPermitStore = assignmentRequirePermit
      ? createPermitStore({
          file: assignmentPermitFile !== undefined ? assignmentPermitFile : DEFAULT_PERMIT_FILE,
          onEvent: e => {
            if (!e || !e.type) return;
            if (e.type === 'permit.used') console.log(`    Permit 已一次性消费（${e.id}，action=${e.action}，taskKey=${e.taskKey}）`);
            else if (e.type === 'permit.denied') console.log(`    Permit 拒绝（${e.reason}，action=${e.action}，taskKey=${e.taskKey}）`);
            else if (e.type === 'permit.granted') console.log(`    Permit 已授权（${e.id}）`);
            else if (e.type === 'permit.revoked') console.log(`    Permit 已撤销（${e.id}）`);
          }
        })
      : null;
    if (assignmentPermitStore) {
      console.log(`Permit：已要求（文件 ${assignmentPermitStore.file}；仅在既有预检通过后、点击提交前一次性消费；不自动重试）`);
    }
    let cdp = null;
    try {
      cdp = await connect({ base: course.config.baseUrl, urlRe: new RegExp('learn/' + course.config.courseKey) });
      console.log(`即将执行作业提交：hwId=${hwId}${attachment ? '，附件=' + path.basename(attachment) : ''}（会真实填写并点击提交）`);
      const ports = createAssignmentSubmitPorts(cdp, {
        log: (...a) => console.log(...a),
        // 仅显式 --require-permit 时注入；默认 opts 形状与之前完全一致。
        ...(assignmentPermitStore ? { requirePermit: true, permitStore: assignmentPermitStore } : {})
      });
      const r = await runBoundCapability({
        binding: { capabilityId: 'assignment.submit', site: 'icourse163', ports },
        task,
        policy: {},
        onEvent: e => {
          if (e.type === 'task.start') console.log(`▸ assignment start: ${e.task}`);
          if (e.type === 'task.end') console.log(`◂ assignment end: ${e.task} → ${e.state}`);
        }
      });
      console.log(JSON.stringify({
        ok: r.state === 'done',
        state: r.state,
        hwId,
        verdict: r.value,
        history: r.history,
        error: r.error ? String(r.error.message || r.error) : null,
        ...(assignmentPermitStore ? { requirePermit: true, permitFile: assignmentPermitStore.file } : {})
      }, null, 2));
      process.exitCode = r.state === 'done' ? 0 : 1;
    } finally {
      if (cdp) { try { cdp.close(); } catch (_) {} }
    }
    return;
  }

  if (cmd === 'run') {
    const siteName = arg('site', 'icourse163');
    if (!SITES[siteName]) { console.error('未知站点:', siteName); process.exitCode = 2; return; }

    const units = arg('units', '')
      ? arg('units').split(',').map(s => Number(s.trim())).filter(n => !Number.isNaN(n))
      : [1];
    const max = arg('max') != null ? Number(arg('max')) : course.config.policy.maxPerRun;
    const pace = Number(arg('pace', course.config.policy.pace));
    const dry = has('dry');
    const engine = arg('engine', 'framework');

    // --submit-mode：默认 manual；只接受 manual|auto；非法值明确拒绝（非 0 退出），不猜。
    if (argv.some(a => a === '--submit-mode')) {
      console.error('--submit-mode 需要写成 --submit-mode=manual 或 --submit-mode=auto');
      process.exitCode = 2;
      return;
    }
    const submitMode = String(arg('submit-mode', 'manual')).trim();
    if (submitMode !== 'manual' && submitMode !== 'auto') {
      console.error(`--submit-mode 只接受 manual|auto（收到 ${JSON.stringify(submitMode)}）`);
      process.exitCode = 2;
      return;
    }
    // legacy 不接该模式：明确提示忽略（legacy 仍受 IL-02 约束，不会自动提交单元测验）。
    if (engine === 'legacy' && submitMode === 'auto') {
      console.warn('提示：--submit-mode=auto 只对 framework 引擎生效，legacy 引擎忽略该参数。');
    }

    // --require-permit：显式开关，不接受取值；半配置/非法值 fail-closed（非 0 退出）。
    const requirePermitLike = argv.find(a => a.startsWith('--require-permit='));
    if (requirePermitLike) {
      console.error(`--require-permit 是开关，不接受取值（收到 ${JSON.stringify(requirePermitLike)}）；请写 --require-permit`);
      process.exitCode = 2;
      return;
    }
    const requirePermit = has('require-permit');
    if (argv.some(a => a === '--permit-file')) {
      console.error('--permit-file 需要写成 --permit-file=<path>');
      process.exitCode = 2;
      return;
    }
    let permitFile;
    if (argv.some(a => a.startsWith('--permit-file='))) {
      permitFile = String(arg('permit-file', '')).trim();
      if (!permitFile) {
        console.error('--permit-file 需要非空的文件路径（--permit-file=<path>）');
        process.exitCode = 2;
        return;
      }
      if (!requirePermit) {
        console.error('--permit-file 只在 --require-permit 开启时有效；拒绝静默忽略');
        process.exitCode = 2;
        return;
      }
    }
    if (requirePermit && engine === 'legacy') {
      console.error('--require-permit 只对 framework 引擎生效；legacy 引擎未接 Permit，拒绝静默忽略');
      process.exitCode = 2;
      return;
    }

    // --actual：显式开关，不接受取值；非法/半配置 fail-closed（非 0 退出），不猜。
    if (argv.some(a => a.startsWith('--actual='))) {
      console.error('--actual 是开关，不接受取值；请写 --actual');
      process.exitCode = 2;
      return;
    }
    if (argv.some(a => a === '--actual-evidence')) {
      console.error('--actual-evidence 需要写成 --actual-evidence=<path>');
      process.exitCode = 2;
      return;
    }
    let actualEvidencePath;
    if (argv.some(a => a.startsWith('--actual-evidence='))) {
      actualEvidencePath = String(arg('actual-evidence', '')).trim();
      if (!actualEvidencePath) {
        console.error('--actual-evidence 需要非空的文件路径（--actual-evidence=<path>）');
        process.exitCode = 2;
        return;
      }
    }
    if (argv.some(a => a === '--actual-timeout-ms')) {
      console.error('--actual-timeout-ms 需要写成 --actual-timeout-ms=<毫秒>');
      process.exitCode = 2;
      return;
    }
    let actualTimeoutMs;
    if (argv.some(a => a.startsWith('--actual-timeout-ms='))) {
      const raw = String(arg('actual-timeout-ms', '')).trim();
      if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
        console.error(`--actual-timeout-ms 只接受正整数毫秒（收到 ${JSON.stringify(raw)}）`);
        process.exitCode = 2;
        return;
      }
      actualTimeoutMs = Number(raw);
    }
    const actual = has('actual') || actualEvidencePath !== undefined || actualTimeoutMs !== undefined;
    const runTaskName = String(arg('task', 'lesson-quiz')).trim();
    if (actual && engine === 'legacy') {
      console.error('--actual 只对 framework 引擎生效；legacy 引擎未接平台实际态，拒绝静默忽略');
      process.exitCode = 2;
      return;
    }
    if (actual && dry) {
      console.error('--actual 需要真实回读，不能在 --dry 下启用；拒绝静默忽略');
      process.exitCode = 2;
      return;
    }
    if (actual && runTaskName === 'discuss') {
      console.error('--actual 暂不支持 --task=discuss；拒绝静默忽略');
      process.exitCode = 2;
      return;
    }
    let actualEvidence = [];
    if (actualEvidencePath !== undefined) {
      const abs = path.resolve(actualEvidencePath);
      try {
        const st = fs.statSync(abs);
        if (!st.isFile()) throw new Error('not-a-file');
        const parsed = parseEvidenceText(fs.readFileSync(abs, 'utf8'));
        if (parsed.badLines) console.warn(`actual：证据文件有 ${parsed.badLines} 行无法解析，已跳过`);
        actualEvidence = parsed.records;
      } catch (e) {
        console.error(`--actual-evidence 文件不存在或不可读：${abs}`);
        process.exitCode = 2;
        return;
      }
      console.log(`actual：读取证据文件 ${abs}，${actualEvidence.length} 条记录`);
    }

    const opts = {
      units, max, dry, pace, course,
      task: runTaskName,
      submitMode,
      requirePermit,
      ...(permitFile !== undefined ? { permitFile } : {}),
      actual,
      actualEvidence,
      ...(actualTimeoutMs !== undefined ? { actualTimeoutMs } : {}),
      stateFile: has('state') ? undefined : 'state.json',
      // --controller 只在 framework + 非 dry 生效；legacy 永不接 Controller
      controller: controllerModeEnabled({ enabled: has('controller'), engine, dry })
    };
    const report = engine === 'legacy' ? await runLegacy(opts) : await runFramework(opts);

    console.log('\n=== 结果 ===');
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  console.error('未知命令:', cmd);
  usage();
  process.exitCode = 2;
}

// 只有作为 CLI 直接执行时才跑 main；被测试 import 时不自动执行。
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(e => { console.error('执行失败:', e && e.message ? e.message : e); process.exitCode = 1; });
}
