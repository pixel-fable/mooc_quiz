/**
 * packages/capabilities/bindings.mjs —— 站点端口 → 能力绑定的适配层
 *
 * 能力本体不认识 CDP；绑定对象只把已有 site ports 传进来。
 * 现阶段接入的是既有真机端口：
 *   - quiz.attempt / video.complete / doc.read → packages/site-icourse163/ports.mjs
 *   - social.reply → packages/site-icourse163/discuss.mjs
 *   - social.review → packages/site-icourse163/review.mjs（包装旧 autoReviewAll）
 *   - assignment.submit → packages/site-icourse163/assignment-submit.mjs（locate→compose→submit→verify）
 * 没有实现的（video.watch/interactive/social.review/...）不在这里伪造。
 */
import { driveTask } from '../core/runner.mjs';
import { taskKey } from '../core/reconcile.mjs';

function normalizeOutcome(r) {
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object' && r.event) return r.event;
  return 'ok';
}

/** 为 iCourse163 创建能力绑定；只传调用方已经创建好的端口。 */
export function createIcourse163Bindings({ ports, discussPorts, reviewPorts, assignmentPorts } = {}) {
  const out = [];
  if (ports) {
    out.push({ capabilityId: 'quiz.attempt', site: 'icourse163', ports });
    out.push({ capabilityId: 'video.complete', site: 'icourse163', ports });
    out.push({ capabilityId: 'doc.read', site: 'icourse163', ports });
  }
  if (discussPorts) out.push({ capabilityId: 'social.reply', site: 'icourse163', ports: discussPorts });
  if (reviewPorts) out.push({ capabilityId: 'social.review', site: 'icourse163', ports: reviewPorts });
  if (assignmentPorts) out.push({ capabilityId: 'assignment.submit', site: 'icourse163', ports: assignmentPorts });
  return out;
}

/**
 * 用一条绑定执行任务。
 * quiz/video/doc 复用 core FSM；social.reply 是 locate→publish→verify 三连（沿用 bin 里 discuss 的语义）；
 * assignment.submit 是 locate→compose→submit→verify 四连（compose/submit 均只在 live 下放行）。
 * @returns {Promise<{task:object, key:string, state:string, history?:Array, error?:Error, value?:any}>}
 */
export async function runBoundCapability({ binding, task, policy = {}, onEvent, use } = {}) {
  if (!binding || !binding.ports) throw new TypeError('runBoundCapability 需要 binding.ports');
  const emit = typeof onEvent === 'function' ? onEvent : () => {};
  const capabilityId = binding.capabilityId;

  if (capabilityId === 'assignment.submit') {
    const key = taskKey(task);
    const ports = binding.ports;
    const history = [];
    let state = 'failed';
    let value;
    let error;
    emit({ type: 'task.start', task: key, flow: 'assignment', unit: task && task.unit, kind: task && task.kind });
    try {
      const loc = normalizeOutcome(await ports.locate(task));
      history.push({ from: 'locate', event: loc });
      if (loc === 'found') {
        const comp = normalizeOutcome(await ports.compose(task));
        history.push({ from: 'compose', event: comp });
        if (comp === 'ok') {
          const sub = normalizeOutcome(await ports.submit(task));
          history.push({ from: 'submit', event: sub });
          if (sub === 'ok') {
            const ver = await ports.verify(task);
            const verEvent = normalizeOutcome(ver);
            if (ver && ver.value !== undefined) value = ver.value;
            history.push({ from: 'verify', event: verEvent });
            state = verEvent === 'ok' ? 'done' : 'failed';
          } else if (sub === 'declined') {
            state = 'awaiting-human';
          }
        } else if (comp === 'declined' || comp === 'awaiting-human') {
          state = 'awaiting-human';
        }
      }
    } catch (e) {
      error = e;
      history.push({ from: 'assignment', event: 'error', message: String((e && e.message) || e) });
    }
    const endEvent = { type: 'task.end', task: key, state };
    if (value !== undefined) endEvent.value = value;
    emit(endEvent);
    return { task, key, state, history, error, value };
  }

  if (capabilityId === 'social.reply' || capabilityId === 'social.review') {
    const key = taskKey(task);
    const ports = binding.ports;
    const action = capabilityId === 'social.review' ? 'review' : 'publish';
    const history = [];
    let state = 'failed';
    let value;
    let error;
    emit({ type: 'task.start', task: key, flow: 'social', unit: task && task.unit, kind: task && task.kind });
    try {
      const loc = normalizeOutcome(await ports.locate(task));
      history.push({ from: 'locate', event: loc });
      if (loc === 'found') {
        const pub = normalizeOutcome(await ports[action](task));
        history.push({ from: action, event: pub });
        if (pub === 'ok') {
          const ver = await ports.verify(task);
          const verEvent = normalizeOutcome(ver);
          if (ver && ver.value !== undefined) value = ver.value;
          history.push({ from: 'verify', event: verEvent });
          state = verEvent === 'ok' ? 'done' : (verEvent === 'declined' ? 'awaiting-human' : 'failed');
        } else if (pub === 'declined') {
          state = 'awaiting-human';
        }
      }
    } catch (e) {
      error = e;
      history.push({ from: 'social', event: 'error', message: String((e && e.message) || e) });
    }
    const endEvent = { type: 'task.end', task: key, state };
    if (value !== undefined) endEvent.value = value;
    emit(endEvent);
    return { task, key, state, history, error, value };
  }

  // 其余能力用现有 FSM；task.type 决定 quiz/media 流程
  const flowTask = task && typeof task === 'object' ? { ...task } : task;
  if (capabilityId === 'video.complete' && flowTask && !flowTask.type) flowTask.type = 'video';
  if (capabilityId === 'doc.read' && flowTask && !flowTask.type) flowTask.type = 'doc';
  if (capabilityId === 'quiz.attempt' && flowTask && !flowTask.type) flowTask.type = 'quiz';
  const r = await driveTask({
    task: flowTask,
    ports: binding.ports,
    policy,
    use,
    onEvent: emit
  });
  return r;
}
