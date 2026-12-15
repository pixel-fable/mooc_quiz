/**
 * packages/capabilities/answer-providers.mjs —— 答案 source 链
 *
 * 对齐《答案获取设计》：平台接口 / 本地题库 / 远程中转 / 人工，按顺序问；
 * 任何一跳成功即停；全失败返回明确 no-answer，不猜。
 * 能力层不直接碰 CDP；provider 只负责 lookup。
 */

function toAnswers(raw) {
  if (raw == null) return [];
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : [];
  if (Array.isArray(raw)) {
    return raw.filter(v => v != null).map(v => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === 'object') {
    if (raw.answers !== undefined) return toAnswers(raw.answers);
    if (raw.answer !== undefined) return toAnswers(raw.answer);
  }
  return [];
}

function nameOf(p, i) {
  if (!p) return `provider-${i}`;
  return String(p.name || p.id || p.kind || `provider-${i}`);
}

/**
 * @param {{providers?:Array<{name?:string, id?:string, kind?:string, lookup:Function}>,
 *          onEvent?:Function, required?:string[]}} [opts]
 */
export function createAnswerProviderChain({ providers = [], onEvent, required = [] } = {}) {
  const list = [...providers];
  const emit = typeof onEvent === 'function' ? onEvent : () => {};
  const requiredKeys = new Set(required);

  async function lookup(ctx = {}) {
    const attempts = [];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const name = nameOf(p, i);
      if (!p || typeof p.lookup !== 'function') {
        attempts.push({ name, ok: false, reason: 'invalid-provider' });
        continue;
      }
      try {
        const raw = await p.lookup(ctx);
        const answers = toAnswers(raw);
        if (!answers.length) {
          attempts.push({ name, ok: false, reason: 'empty' });
          emit({ type: 'answer.miss', source: name });
          continue;
        }
        attempts.push({ name, ok: true, count: answers.length });
        emit({ type: 'answer.hit', source: name, count: answers.length });
        // provider 可选返回结构化 payload（ports.answer 需要保留每题的 letter/letters/text）；
        // 只透传 .payload，普通 provider 的返回形状与结果字段保持不变。
        const payload = raw && typeof raw === 'object' && raw.payload !== undefined ? raw.payload : undefined;
        return payload === undefined
          ? { ok: true, source: name, answers, attempts }
          : { ok: true, source: name, answers, attempts, payload };
      } catch (e) {
        attempts.push({ name, ok: false, reason: 'exception', error: String((e && e.message) || e) });
        emit({ type: 'answer.error', source: name, error: String((e && e.message) || e) });
      }
    }
    emit({ type: 'answer.no-answer', required: [...requiredKeys] });
    return { ok: false, reason: 'no-answer', source: null, answers: [], attempts };
  }

  return {
    lookup,
    providers: list,
    get providerNames() { return list.map(nameOf); }
  };
}

export default { createAnswerProviderChain };
