/**
 * packages/capabilities/contract.mjs —— 能力契约与功能卡契约（纯函数，零 IO）
 *
 * 对应《软 PLC 控制架构设计 v1》§9.1 与《功能库设计 v1》§4。
 * 纪律：
 *   1. 这里只说“一个能力/功能卡长什么样”，不读文件、不碰浏览器；
 *   2. 缺字段、状态非法、port 却没有许可证 → 必须报错，不许默认放行；
 *   3. verified 必须有证据；planned 不能偷偷写成 verified。
 */

export const CAPABILITY_STATUSES = Object.freeze([
  'planned', 'ported', 'dry-run', 'verified', 'deprecated'
]);
export const FEATURE_RELATIONS = Object.freeze(['port', 'borrow-idea', 'tool', 'reject']);
export const FEATURE_LAYERS = Object.freeze(['capability']);

const ID_RE = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = v => typeof v === 'string' && v.trim().length > 0;
const isStringArray = v => Array.isArray(v) && v.every(isNonEmptyString);
const isStringOrEmpty = v => typeof v === 'string';

/** 能力定义的最小必填字段（设计 §9.1）。 */
export const CAPABILITY_FIELDS = Object.freeze([
  'id', 'title', 'steps', 'inputs', 'outputs', 'siteBindings', 'hosts',
  'safety', 'failure', 'evidence', 'canonical', 'status'
]);

/**
 * 校验能力定义。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateCapability(def) {
  const errors = [];
  if (!isObject(def)) return { ok: false, errors: ['capability 必须是对象'] };
  if (!ID_RE.test(String(def.id || ''))) errors.push('id 必须形如 video.complete');
  if (!isNonEmptyString(def.title)) errors.push('title 不能为空');
  if (!isStringArray(def.steps) || !def.steps.length) errors.push('steps 必须是非空字符串数组');
  if (!isStringArray(def.inputs || [])) errors.push('inputs 必须是字符串数组');
  if (!isStringArray(def.outputs || [])) errors.push('outputs 必须是字符串数组');
  if (!isStringArray(def.siteBindings) || !def.siteBindings.length) errors.push('siteBindings 必须是非空字符串数组');
  if (!isStringArray(def.hosts) || !def.hosts.length) errors.push('hosts 必须是非空字符串数组');
  if (!isObject(def.safety)) {
    errors.push('safety 必须是对象');
  } else {
    if (typeof def.safety.permit !== 'boolean') errors.push('safety.permit 必须是 boolean');
    if (typeof def.safety.irreversible !== 'boolean') errors.push('safety.irreversible 必须是 boolean');
    if (!isStringArray(def.safety.actions || [])) errors.push('safety.actions 必须是字符串数组');
  }
  if (!isStringArray(def.failure) || !def.failure.length) errors.push('failure 必须是非空字符串数组');
  if (!isObject(def.evidence)) errors.push('evidence 必须是对象');
  if (typeof def.canonical !== 'boolean') errors.push('canonical 必须是 boolean');
  if (!CAPABILITY_STATUSES.includes(def.status)) errors.push(`status 必须是 ${CAPABILITY_STATUSES.join('/')}`);
  return { ok: errors.length === 0, errors };
}

/** 冻结并返回一份能力定义；字段不合法直接抛 TypeError。 */
export function createCapability(def) {
  const v = validateCapability(def);
  if (!v.ok) throw new TypeError('非法能力定义：' + v.errors.join('; '));
  return Object.freeze({
    ...def,
    inputs: def.inputs ? [...def.inputs] : [],
    outputs: def.outputs ? [...def.outputs] : [],
    steps: [...def.steps],
    siteBindings: [...def.siteBindings],
    hosts: [...def.hosts],
    failure: [...def.failure],
    safety: Object.freeze({
      permit: def.safety.permit,
      irreversible: def.safety.irreversible,
      actions: [...(def.safety.actions || [])]
    }),
    evidence: Object.freeze({ ...def.evidence })
  });
}

/**
 * 校验功能卡（功能库设计 §4）。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateFeatureCard(card) {
  const errors = [];
  if (!isObject(card)) return { ok: false, errors: ['功能卡必须是对象'] };
  if (!ID_RE.test(String(card.id || ''))) errors.push('id 必须形如 video.complete');
  if (!isNonEmptyString(card.title)) errors.push('title 不能为空');
  if (!isNonEmptyString(card.capability)) errors.push('capability 不能为空');
  if (!FEATURE_LAYERS.includes(card.layer)) errors.push(`layer 必须是 ${FEATURE_LAYERS.join('/')}`);
  if (!isStringArray(card.interface) || !card.interface.length) errors.push('interface 必须是非空字符串数组');
  if (!isStringArray(card.runtime || [])) errors.push('runtime 必须是字符串数组');
  if (!isStringArray(card.sites || [])) errors.push('sites 必须是字符串数组');
  if (!isStringArray(card.policy || [])) errors.push('policy 必须是字符串数组');
  if (!isObject(card.source)) {
    errors.push('source 必须是对象');
  } else {
    for (const k of ['repo', 'license', 'version', 'file', 'lines', 'relation']) {
      if (typeof card.source[k] !== 'string') errors.push(`source.${k} 必须是字符串`);
    }
    if (!FEATURE_RELATIONS.includes(card.source.relation)) {
      errors.push(`source.relation 必须是 ${FEATURE_RELATIONS.join('/')}`);
    }
    // port 必须许可证已核：未核/unknown/unverified 都拒绝
    if (card.source.relation === 'port'
      && /^(未核|unknown|unverified)$/i.test(String(card.source.license || '').trim())) {
      errors.push('source.relation=port 需要可核实的许可证');
    }
  }
  if (!isObject(card.tests)) {
    errors.push('tests 必须是对象');
  } else {
    for (const k of ['unit', 'fake', 'real']) {
      if (!isStringOrEmpty(card.tests[k])) errors.push(`tests.${k} 必须是字符串`);
    }
  }
  if (!CAPABILITY_STATUSES.includes(card.status)) errors.push(`status 必须是 ${CAPABILITY_STATUSES.join('/')}`);
  if (!isStringArray(card.evidence || [])) errors.push('evidence 必须是字符串数组');
  if (card.status === 'verified' && !(card.evidence || []).length) {
    errors.push('status=verified 必须有 evidence（真机证据）');
  }
  if (typeof card.canonical !== 'boolean') errors.push('canonical 必须是 boolean');
  if (!isStringArray(card.replaces || [])) errors.push('replaces 必须是字符串数组');
  return { ok: errors.length === 0, errors };
}

export function createFeatureCard(card) {
  const v = validateFeatureCard(card);
  if (!v.ok) throw new TypeError('非法功能卡：' + v.errors.join('; '));
  return Object.freeze({
    ...card,
    interface: [...card.interface],
    runtime: [...(card.runtime || [])],
    sites: [...(card.sites || [])],
    policy: [...(card.policy || [])],
    evidence: [...(card.evidence || [])],
    replaces: [...(card.replaces || [])],
    source: Object.freeze({ ...card.source }),
    tests: Object.freeze({ ...card.tests })
  });
}
