/**
 * packages/capabilities/registry.mjs —— 能力注册表 + 功能卡装载
 *
 * 只做登记与查询；不执行任务、不碰浏览器。
 * 与《功能库设计 v1》一致：一个 id 只能登记一次，canonical 不能重复。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCapability, createFeatureCard, validateCapability, validateFeatureCard
} from './contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FEATURES_DIR = path.resolve(__dirname, '..', '..', 'features');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

/**
 * 装载 features/ 下的功能卡。
 * 不依赖 registry.json 的顺序；但若 registry.json 列出的卡不存在，会报错。
 * @returns {{ok:boolean, cards:object[], errors:string[], dir:string}}
 */
export function loadFeatureCards({ dir = DEFAULT_FEATURES_DIR } = {}) {
  const out = { ok: true, cards: [], errors: [], dir: path.resolve(dir) };
  if (!fs.existsSync(out.dir)) {
    out.ok = false;
    out.errors.push('features-dir-missing: ' + out.dir);
    return out;
  }
  let listed = null;
  const registryFile = path.join(out.dir, 'registry.json');
  if (fs.existsSync(registryFile)) {
    try {
      const reg = readJson(registryFile);
      if (isObject(reg) && Array.isArray(reg.cards)) listed = reg.cards.filter(x => typeof x === 'string');
    } catch (e) {
      out.ok = false;
      out.errors.push('registry.json 不是合法 JSON：' + e.message);
    }
  }
  const names = fs.readdirSync(out.dir)
    .filter(n => n.endsWith('.json') && !n.startsWith('_') && n !== 'registry.json')
    .sort();
  const byId = new Map();
  for (const name of names) {
    const file = path.join(out.dir, name);
    let card;
    try {
      card = readJson(file);
    } catch (e) {
      out.ok = false;
      out.errors.push(`${name} 不是合法 JSON：${e.message}`);
      continue;
    }
    const v = validateFeatureCard(card);
    if (!v.ok) {
      out.ok = false;
      out.errors.push(`${name}: ${v.errors.join('; ')}`);
      continue;
    }
    if (byId.has(card.id)) {
      out.ok = false;
      out.errors.push(`重复功能卡 id：${card.id}`);
      continue;
    }
    byId.set(card.id, name);
    out.cards.push(createFeatureCard(card));
  }
  if (listed) {
    for (const id of listed) {
      if (!byId.has(id)) {
        out.ok = false;
        out.errors.push(`registry.json 列出但缺少卡片：${id}`);
      }
    }
    for (const id of byId.keys()) {
      if (!listed.includes(id)) {
        out.ok = false;
        out.errors.push(`功能卡未登记在 registry.json：${id}`);
      }
    }
  }
  out.cards.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @param {{capabilities?:object[], cards?:object[], featuresDir?:string, loadCards?:boolean}} [opts]
 */
export function createCapabilityRegistry(opts = {}) {
  const {
    capabilities = [],
    cards = [],
    featuresDir = DEFAULT_FEATURES_DIR,
    loadCards = true
  } = opts || {};
  const capabilityMap = new Map();
  const cardMap = new Map();
  const errors = [];
  let loadError = false;

  function registerCapability(def) {
    const v = validateCapability(def);
    if (!v.ok) throw new TypeError('非法能力定义：' + v.errors.join('; '));
    if (capabilityMap.has(def.id)) throw new TypeError('重复能力 id：' + def.id);
    const frozen = createCapability(def);
    capabilityMap.set(frozen.id, frozen);
    return frozen;
  }

  function registerCard(card) {
    const v = validateFeatureCard(card);
    if (!v.ok) throw new TypeError('非法功能卡：' + v.errors.join('; '));
    if (cardMap.has(card.id)) throw new TypeError('重复功能卡 id：' + card.id);
    const frozen = createFeatureCard(card);
    cardMap.set(frozen.id, frozen);
    return frozen;
  }

  for (const def of capabilities) registerCapability(def);
  for (const card of cards) registerCard(card);
  if (loadCards) {
    const loaded = loadFeatureCards({ dir: featuresDir });
    if (!loaded.ok) {
      loadError = true;
      errors.push(...loaded.errors);
    }
    for (const card of loaded.cards) {
      if (!cardMap.has(card.id)) cardMap.set(card.id, card);
    }
  }

  // 每张卡都必须有可运行的能力定义；否则卡片只是“计划”，不能冒充可绑定能力
  for (const id of cardMap.keys()) {
    if (!capabilityMap.has(id)) errors.push(`缺能力定义：${id}`);
  }
  for (const id of capabilityMap.keys()) {
    if (!cardMap.has(id)) errors.push(`缺功能卡：${id}`);
  }

  function get(id) {
    return capabilityMap.get(id) || null;
  }

  function card(id) {
    return cardMap.get(id) || null;
  }

  function list() {
    return [...capabilityMap.values()];
  }

  function listCards() {
    return [...cardMap.values()];
  }

  /** 某站点可绑定的能力（siteBindings 含站点名或 *）。 */
  function bind(siteName) {
    const site = String(siteName || '');
    return list().filter(c => c.siteBindings.includes('*') || c.siteBindings.includes(site));
  }

  function canonical(id) {
    const c = get(id);
    return !!(c && c.canonical === true);
  }

  function report() {
    const byStatus = {};
    const bySite = {};
    for (const c of capabilityMap.values()) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
    for (const c of listCards()) {
      for (const s of c.sites) bySite[s] = (bySite[s] || 0) + 1;
    }
    return {
      ok: errors.length === 0,
      capabilities: capabilityMap.size,
      cards: cardMap.size,
      byStatus,
      bySite,
      errors: [...errors]
    };
  }

  return {
    registerCapability,
    registerCard,
    get,
    card,
    list,
    listCards,
    bind,
    canonical,
    report,
    errors,
    get loadError() { return loadError; }
  };
}
