/**
 * packages/core/flow.mjs —— 工序状态机（纯函数，零 IO）
 *
 * 对应《设计总纲》§5：FSM 决定"这一道走到哪了"。
 *   测验：locate → ready → answer → fill → submit → verify → done
 *   媒体：locate → play → verify → done（视频/文档没有作答）
 * 纪律：
 *   1. 不碰 DOM、不 sleep、不写文件 —— 只吃事件，吐下一个状态
 *   2. 非法迁移必须抛错，不许静默停在原地
 *   3. 单元测验的 submit 由 policy 决定交给人（awaiting-human）
 */

export const QUIZ_STEPS = ['locate', 'ready', 'answer', 'fill', 'submit', 'verify', 'done'];
export const MEDIA_STEPS = ['locate', 'play', 'verify', 'done'];

/** 终态：走到这里就不再有下一步 */
export const TERMINAL = new Set(['done', 'paused', 'failed', 'awaiting-human']);

const QUIZ_NEXT = {
  locate: { found: 'ready', missing: 'failed' },
  // needsHumanStart：单元测验的「开始测验」只能人点（扣次数），机器停在待人工
  ready: { ok: 'answer', unknownType: 'paused', needsRedo: 'locate', needsHumanStart: 'awaiting-human' },
  answer: { ok: 'fill', noAnswer: 'paused' },
  fill: { ok: 'submit', mismatch: 'failed' },
  submit: { ok: 'verify', declined: 'awaiting-human' },
  verify: { ok: 'done', mismatch: 'failed' }
};

const MEDIA_NEXT = {
  locate: { found: 'play', missing: 'failed' },
  play: { ok: 'verify', stalled: 'failed' },
  verify: { ok: 'done', mismatch: 'failed' }
};

const FLOWS = { quiz: QUIZ_NEXT, media: MEDIA_NEXT };

export class IllegalTransition extends Error {
  constructor(step, event, flow) {
    super(`非法迁移（${flow}）：在 "${step}" 收到 "${event}"`);
    this.name = 'IllegalTransition';
    this.step = step;
    this.event = event;
    this.flow = flow;
  }
}

/** 开工：flow = 'quiz' | 'media' */
export function start(flow = 'quiz') {
  if (!FLOWS[flow]) throw new Error(`未知流程 "${flow}"（可选：${Object.keys(FLOWS).join(', ')}）`);
  const steps = flow === 'media' ? MEDIA_STEPS : QUIZ_STEPS;
  return { flow, step: steps[0], history: [] };
}

/**
 * 走一步
 * @param {{flow?:string, step:string, history:Array}} machine
 * @param {string} event 端口给的判定结果
 * @param {{humanSubmit?:boolean}} [opts] humanSubmit=true 时 submit 成功也不进 verify
 */
export function transition(machine, event, opts = {}) {
  const step = machine && machine.step;
  const flow = (machine && machine.flow) || 'quiz';
  if (!step) throw new Error('transition 需要 { step }');
  if (TERMINAL.has(step)) throw new IllegalTransition(step, event, flow);

  const map = FLOWS[flow];
  if (!map) throw new IllegalTransition(step, event, flow);

  let next = map[step] && map[step][event];
  if (!next) throw new IllegalTransition(step, event, flow);

  // 单元测验：提交这一步只能由人点头
  if (step === 'submit' && event === 'ok' && opts.humanSubmit) next = 'awaiting-human';

  return {
    flow,
    step: next,
    history: [...(machine.history || []), { from: step, event, to: next }]
  };
}

export function isTerminal(machine) {
  return TERMINAL.has(machine && machine.step);
}
