/**
 * packages/site-icourse163/ports.mjs —— 随堂测验的六个工序（真机端口）
 *
 * 事件的取值必须和 core/flow.mjs 的迁移表严格对应：
 *   locate  → found | missing
 *   read    → ok | unknownType | needsRedo | needsHumanStart（单元测验：只能人点开始）
 *   answer  → ok | noAnswer
 *   fill    → ok | mismatch
 *   submit  → ok | declined
 *   verify  → ok | mismatch
 *
 * 这里只做「操作 + 判定」，不决定下一步走哪（那是 flow.mjs 的事）。
 */
import { resolve } from '../core/resolve.mjs';
import { recordStems } from '../core/stemstore.mjs';
import { stemHash } from '../core/stem.mjs';
import { classify } from '../core/tasks.mjs';
import { createAnswerProviderChain } from '../capabilities/answer-providers.mjs';
import { ACTIONS, createSafetyGate } from '../safety/index.mjs';
import { sleep, BASE } from './cdp.mjs';
import { verifyPageIdentity } from './site.mjs';
import { createPopupGuard } from './popup-guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 答案库位置（新跑边存写这里） */
export const BANK = path.resolve(__dirname, '..', '..', 'answer_bank.json');
/** 文档下载落盘目录（play 的 doc 分支等它出现新文件） */
export const DOWNLOAD_DIR = path.resolve(__dirname, '..', '..', 'docs_dl');
const DOC_DOWNLOAD_TIMEOUT_MS = 30000;
const DOC_DOWNLOAD_POLL_MS = 1000;
/**
 * 点「文档下载」后先给这么多毫秒。
 * B3-5 实测：Edge 里 target=_blank 的直链点了不落盘（无新标签、无文件），
 * 到点就改走直链自取（见 fetchDocToDisk），别干等 30 秒。
 */
const DOC_CLICK_GRACE_MS = 8000;
/** 作答节奏下限：知识库红线 ≥1–2 秒，低于它触发「请稍后再试」叠层（平台事实 K8） */
export const MIN_PACE_MS = 1500;

/**
 * 自动提交前最后一道「页面回读」预检（只读，不改 DOM、不点击）。
 * 返回 JSON 字符串：{ blocks, missFill, missPick }
 *   blocks   = 题块数（必须 > 0，说明页面已由人开始）
 *   missFill = 空着/只有空白的填空框数量（必须 0）
 *   missPick = 有 radio/checkbox 但一个都没选的题块数（必须 0）
 * 注：预检通过只证明「没有空填/未选」，不保证答案正确（Phase 3A 保守范围）。
 */
export const PRE_SUBMIT_READBACK = `(() => {
  const blocks = [].slice.call(document.querySelectorAll(".u-questionItem"));
  let missFill = 0, missPick = 0;
  for (const b of blocks) {
    const fields = [].slice.call(b.querySelectorAll('textarea, input[type=text]'));
    for (const f of fields) {
      const v = f && f.value != null ? String(f.value) : '';
      if (!v.trim()) missFill++;
    }
    const picks = [].slice.call(b.querySelectorAll('input[type=radio], input[type=checkbox]'));
    if (picks.length && !picks.some(p => p.checked)) missPick++;
  }
  return JSON.stringify({ blocks: blocks.length, missFill, missPick });
})()`;

/**
 * 解析提交模式读取器（Phase 1B2b）。
 * 优先读运行期可信 modeSource（HMI 命令队列只在任务边界改它）；
 * 未提供 modeSource 时退回创建端口时的显式 submitMode（CLI/测试的可信静态值）。
 * 非法/读取异常 → manual（fail-closed，绝不悄悄进 auto）。
 * 注意：任务 payload 的 submitMode / autoSubmit 从不参与。
 */
export function createSubmitModeReader({ submitMode = 'manual', modeSource } = {}) {
  if (submitMode !== 'manual' && submitMode !== 'auto') {
    throw new TypeError(`submitMode 只接受 manual|auto（收到 ${JSON.stringify(submitMode)}）`);
  }
  const hasSource = modeSource !== undefined && modeSource !== null;
  const readSource = () => {
    try {
      if (typeof modeSource === 'function') return modeSource();
      if (modeSource && typeof modeSource.get === 'function') return modeSource.get();
      return null;
    } catch (_) {
      return null;
    }
  };
  if (hasSource) {
    const initial = readSource();
    if (initial !== 'manual' && initial !== 'auto') {
      throw new TypeError(`modeSource 只接受 manual|auto（收到 ${JSON.stringify(initial)}）`);
    }
  }
  return {
    initial: hasSource ? readSource() : submitMode,
    read() {
      if (!hasSource) return submitMode;
      const value = readSource();
      return value === 'manual' || value === 'auto' ? value : 'manual';
    }
  };
}

/**
 * 纯函数：把提交前回读结果判成通过/不通过（默认拒绝）。
 * @param {{blocks?:number, missFill?:number, missPick?:number}} info
 */
export function judgePreSubmit(info) {
  if (!info || typeof info !== 'object') {
    return { ok: false, blocks: 0, missFill: 0, missPick: 0, reason: 'readback-invalid' };
  }
  const blocks = Number(info.blocks);
  const missFill = Number(info.missFill);
  const missPick = Number(info.missPick);
  const finite = Number.isFinite(blocks) && Number.isFinite(missFill) && Number.isFinite(missPick);
  const ok = finite && blocks > 0 && missFill === 0 && missPick === 0;
  let reason = '';
  if (!ok) {
    if (!finite) reason = 'readback-invalid';
    else if (blocks <= 0) reason = 'no-blocks';
    else if (missFill > 0) reason = 'miss-fill';
    else reason = 'miss-pick';
  }
  return { ok, blocks: Number.isFinite(blocks) ? blocks : 0, missFill: Number.isFinite(missFill) ? missFill : 0, missPick: Number.isFinite(missPick) ? missPick : 0, reason };
}


/**
 * locate 的「门」按任务类型分叉（B5 根因：拿测验的门去开媒体 → 视频页没有题块 → 20s 超时）
 *   quiz  等题块（现状不动）
 *   video 等视频元素且 duration 有限且 > 0
 *   doc   等「文档下载」锚点，或出现视频（有些"文档"其实是视频页）
 */
const LOCATE_READY = {
  quiz: 'document.querySelectorAll(".u-questionItem").length > 0',
  video: '(() => { const v = document.querySelector("video"); if (!v) return false; const d = Number(v.duration); return Number.isFinite(d) && d > 0; })()',
  doc: '(() => { if (document.querySelector("video")) return true; return [].slice.call(document.querySelectorAll("a,button,span,div")).some(e => e.getClientRects().length && /^(文档下载|附件下载|下载文档)$/.test((e.innerText||"").trim())); })()'
};

/**
 * 视频完成判定（B5：OR 会把"播了几秒"判成完成）：ended 与 ct>=d-1 必须同时成立。
 * 卡住（暂停但没结束）就再 play 一把 —— 照 quizauto/src/33-video-drive.js:98-100
 */
const VIDEO_DONE_EXPR = `(() => {
  const v = document.querySelector("video");
  if (!v) return false;
  const d = Number(v.duration);
  if (!Number.isFinite(d) || d <= 0) return false;
  const ct = Number(v.currentTime) || 0;
  if (v.ended && ct >= d - 1) return true;
  if (v.paused && !v.ended) { try { const p = v.play(); if (p && typeof p.catch === "function") p.catch(() => {}); } catch (_) {} }
  return false;
})()`;


/**
 * 盘点：进入课件目录，展开指定单元，列出指定类型的行
 * @param {{units?:number[], maxPerUnit?:number, kinds?:string[]}} opts
 *   kinds: ['quiz'] | ['video'] | ['doc'] | ['all']
 * @returns {Promise<Array>} tasks
 */
/** 把 10 个单元全部展开（任务行在各自 .lessonBox 里；不展开只能读到默认那一章） */
async function expandUnits(cdp) {
  const raw = await cdp.ev(`(() => {
    const hs = [].slice.call(document.querySelectorAll('h3.j-titleName'));
    let n = 0;
    for (const h of hs) {
      const box = h.closest('.m-learnChapterNormal');
      const lesson = box && box.querySelector('.lessonBox.j-lessoBox');
      const count = lesson ? lesson.querySelectorAll('[data-cid]').length : 0;
      if (!count && h.getClientRects().length) { h.click(); n++; }
    }
    return JSON.stringify({ heads: hs.length, clicked: n });
  })()`);
  return String(raw || '{}');
}

/**
 * 盘点：进入课件目录，展开指定单元，列出指定类型的行
 * @param {{units?:number[], maxPerUnit?:number, kinds?:string[]}} opts
 *   kinds: ['quiz'] | ['video'] | ['doc'] | ['all']
 * @returns {Promise<Array>} tasks
 */
export async function discover(cdp, { units = [1], maxPerUnit = 99, kinds = ['quiz'], perKind = false, base } = {}) {
  const BASE_URL = base || cdp.base || BASE;
  const tasks = [];
  const want = t => kinds.includes('all') || kinds.some(k => classify(t) === k);

  // 到课件页
  await cdp.send('Page.navigate', { url: BASE_URL + '#/learn/content' });
  await cdp.waitFor('document.querySelectorAll("[data-cid]").length > 0', 20000);
  await cdp.clickText('^课件$', 6);
  await cdp.waitFor('document.querySelectorAll("[data-cid]").length > 0', 12000);

  console.log('    展开单元: ' + await expandUnits(cdp));
  await sleep(1200);

  for (const u of units) {
    const rows = await cdp.ev(`(() => {
      const out = [];
      for (const h of [].slice.call(document.querySelectorAll('h3.j-titleName'))) {
        const name = (h.innerText || '').replace(/\\s+/g, ' ').trim();
        const m = name.match(/^Unit\\s*(\\d+)/i);
        if (!m || Number(m[1]) !== ${Number(u)}) continue;
        const box = h.closest('.m-learnChapterNormal');
        const lesson = box && box.querySelector('.lessonBox.j-lessoBox');
        if (!lesson) continue;
        for (const e of [].slice.call(lesson.querySelectorAll('[data-cid]'))) {
          out.push({
            cid: e.getAttribute('data-cid'),
            t: (e.getAttribute('title') || e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
            learned: /(^|\\s)learned(\\s|$)/.test(e.className || '')
          });
        }
      }
      return JSON.stringify(out);
    })()`);
    let list = [];
    try { list = JSON.parse(String(rows || '[]')); } catch (_) { list = []; }
    const picked = list.filter(r => want(r.t));
    if (!picked.length) { console.log('    U' + u + ' 无匹配行（该单元共 ' + list.length + ' 行）'); continue; }
    // perKind=true（--task=all）：每种类型各取最多 maxPerUnit 条，否则视频会把配额吃光、测验/文档一条都进不去
    let chosen;
    if (perKind) {
      const byType = new Map();
      for (const r of picked) {
        const t = classify(r.t);
        const arr = byType.get(t) || [];
        arr.push(r);
        byType.set(t, arr);
      }
      chosen = [];
      for (const arr of byType.values()) chosen.push(...arr.slice(0, maxPerUnit));
    } else {
      chosen = picked.slice(0, maxPerUnit);
    }
    for (const r of chosen) {
      const type = classify(r.t);
      tasks.push({
        unit: Number(u),
        type,
        kind: type === 'quiz' ? 'lesson-quiz' : type,
        cid: r.cid,
        title: String(r.t).slice(0, 60),
        learned: !!r.learned,
        submit: 'machine'
      });
    }
  }
  return tasks;
}

/** 题块 → 归一题型（与 answer 既有判型一致：有填空=completion，有复选=multiple，其余按 judgement） */
function blockAnswerType(b) {
  if (b && b.hasBlank) return 'completion';
  if (b && b.checks > 0) return 'multiple';
  return 'judgement';
}

/** 题块选项数（判断题/单选题按 radio 数，多选题按 checkbox 数，填空为 0） */
function blockOptionCount(b) {
  if (!b) return 0;
  return b.hasBlank ? 0 : (b.checks > 0 ? b.checks : b.radios);
}

/**
 * 下游 provider 返回形态归一：字符串 / 字符串数组 / 对象 {answer,letter,letters,text,truth,i}
 * / {answers} / {items}。数组默认按题块下标对齐；对象带 i 时按 i 对齐。
 * 选择/判断尽量给字母或 T/F（ports.answer 只有选项个数、拿不到选项原文）；填空给文本。
 */
function providerAnswerList(raw) {
  if (raw == null) return [];
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object') {
    if (Array.isArray(raw.items)) return raw.items;
    if (Array.isArray(raw.answers)) return raw.answers;
    if (raw.answer !== undefined || raw.letter !== undefined || raw.letters !== undefined
      || raw.text !== undefined || raw.truth !== undefined || raw.i !== undefined) return [raw];
    if (raw.answers !== undefined) return [raw.answers];
  }
  return [];
}

/** 单个题块的下游答案 → 与平台 items 同形的条目（不含 i） */
function normalizeProviderAnswer(entry, block) {
  if (entry == null) return null;
  const type = blockAnswerType(block);
  if (typeof entry === 'string' || typeof entry === 'number') entry = { answer: String(entry) };
  else if (Array.isArray(entry)) entry = { answer: entry };
  if (typeof entry !== 'object') return null;

  const item = {
    letter: entry.letter != null ? String(entry.letter) : '',
    letters: Array.isArray(entry.letters) ? entry.letters.map(String).filter(Boolean) : [],
    text: entry.text != null ? String(entry.text) : '',
    truth: entry.truth === 'T' || entry.truth === 'F' ? entry.truth : ''
  };
  const hasExplicit = !!(item.letter || item.letters.length || item.text || item.truth);
  const rawAnswer = entry.answer !== undefined ? entry.answer : entry.a;
  if (rawAnswer === undefined || rawAnswer === null || rawAnswer === '') {
    return hasExplicit ? item : null;
  }
  if (hasExplicit) return item;

  const answerText = Array.isArray(rawAnswer) ? rawAnswer.map(v => String(v)).join(',') : String(rawAnswer);
  const trimmed = answerText.trim();
  if (type === 'completion') {
    item.text = answerText;
  } else if (type === 'multiple') {
    if (Array.isArray(rawAnswer)) {
      item.letters = rawAnswer.map(v => String(v).trim()).filter(Boolean);
      if (item.letters.length) item.letter = item.letters[0];
      else item.text = answerText;
    } else if (/^[A-Za-z,\s]+$/.test(trimmed)) {
      item.letters = trimmed.replace(/[^A-Za-z]/g, '').split('').filter(Boolean);
      if (item.letters.length) item.letter = item.letters[0];
      else item.text = answerText;
    } else {
      item.text = answerText;
    }
  } else if (Array.isArray(rawAnswer)) {
    item.text = answerText;
  } else if (/^[A-Za-z]$/.test(trimmed)) {
    item.letter = trimmed;
  } else {
    item.text = answerText;
  }
  return item;
}

/** 下游 provider 原始返回 → 按题块下标对齐的条目数组（缺的题块保持 null） */
function normalizeProviderItems(raw, blocks) {
  const list = providerAnswerList(raw);
  if (!list.length) return [];
  const items = blocks.map(() => null);
  list.forEach((entry, pos) => {
    let index = pos;
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.i != null) {
      const n = Number(entry.i);
      if (Number.isInteger(n)) index = n;
    }
    if (!Number.isInteger(index) || index < 0 || index >= blocks.length) return;
    const item = normalizeProviderAnswer(entry, blocks[index]);
    if (item) items[index] = item;
  });
  return items;
}

/**
 * 把「按题块对齐」的条目解析成 applied / unresolved（纯函数，无 IO）。
 * platform=true 时逐字沿用平台接口的取法（judgement 只认 it.letter），避免默认路径回归。
 */
function resolveAppliedAnswers(blocks, items, { platform = false } = {}) {
  const applied = [];
  const unresolved = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const b = blocks[i];
    if (!b || !it) continue;
    const optCount = blockOptionCount(b);
    const type = blockAnswerType(b);
    const letter = it.letter == null ? '' : String(it.letter);
    let answer;
    if (type === 'completion') {
      answer = it.text;
    } else if (type === 'multiple') {
      answer = platform
        ? (it.letters || []).join('')
        : (Array.isArray(it.letters) && it.letters.length
          ? it.letters.join('')
          : (it.text != null ? String(it.text) : letter));
    } else {
      answer = platform ? letter : (letter || (it.text != null ? String(it.text) : ''));
    }

    const dec = resolve({ type, answer, options: new Array(Math.max(optCount, 0)).fill('x') });
    if (!dec.finish) { unresolved.push({ i, why: dec.reason }); continue; }
    // 判断题：把字母换算成「对/错」的真身（A=对用 u-icon-correct；字母本身不代表对错）
    let truth = null;
    if (type === 'judgement') {
      if (it.truth === 'T' || it.truth === 'F') {
        truth = it.truth;
      } else {
        const icons = (b && b.icons) || [];
        const pos = letter.toUpperCase().charCodeAt(0) - 65;
        if (icons[pos] === 'correct') truth = 'T';
        else if (icons[pos] === 'wrong') truth = 'F';
        else if (!platform && typeof dec.index === 'number') {
          // 下游 provider 可能给 T/F 或文本答案：按解析出的选项下标再对图标
          if (icons[dec.index] === 'correct') truth = 'T';
          else if (icons[dec.index] === 'wrong') truth = 'F';
        }
      }
    }
    applied.push({ i, type, answer, truth, dec, letter: it.letter, text: it.text, indices: dec.indices });
  }
  return { applied, unresolved };
}

/** 下游 provider 原始返回 → 可交给 ports 的 payload（至少解出一题才算命中） */
function providerPayload(raw, blocks) {
  const items = normalizeProviderItems(raw, blocks);
  if (!items.length) return null;
  const { applied, unresolved } = resolveAppliedAnswers(blocks, items, { platform: false });
  if (!applied.length) return null;
  return { items: applied, unresolved, platform: false };
}

/** 包装注入的 provider：保留 chain 的异常/空答案语义，并把命中结果映射成 ports items */
function adaptAnswerProvider(provider, index) {
  if (!provider || typeof provider.lookup !== 'function') return provider; // 交给 chain 记 invalid-provider
  const name = String(provider.name || provider.id || provider.kind || `provider-${index + 1}`);
  return {
    name,
    async lookup(ctx) {
      const raw = await provider.lookup(ctx);
      const payload = providerPayload(raw, (ctx && ctx.blocks) || []);
      if (!payload) return [];
      return {
        answers: payload.items.map(a => String(a.answer == null ? '' : a.answer)),
        payload
      };
    }
  };
}

const PLATFORM_ANSWER_PROVIDER = 'api';

/** 六个工序 */
export function createPorts(cdp, {
  pace = MIN_PACE_MS,
  log = () => {},
  record = false,
  base,
  downloadDir,
  downloadTimeoutMs = DOC_DOWNLOAD_TIMEOUT_MS,
  downloadPollMs = DOC_DOWNLOAD_POLL_MS,
  docClickGraceMs = DOC_CLICK_GRACE_MS,
  submitConfirmTries = 6,
  submitConfirmPollMs = 300,
  submitMode = 'manual',
  modeSource,
  answerProviders = [],
  answerOnEvent,
  safety,
  safetyGate,
  gate,
  popupGuard: popupGuardInjected,
  popupGuardOptions
} = {}) {
  const submitModeReader = createSubmitModeReader({ submitMode, modeSource });
  const readSubmitMode = () => submitModeReader.read();
  const BASE_URL = base || cdp.base || BASE;
  // 危险动作（提交）的唯一出口：默认接项目自己的 SafetyGate；测试可注入假 gate。
  // 拒绝时只回调日志，不产生任何点击（见 safety.test.mjs）。
  const safetyGateImpl = safety || safetyGate || gate || createSafetyGate({
    log: ev => { if (ev && ev.type === 'safety.blocked') log(`    安全联锁拒绝（${ev.ruleId}）：${ev.reason}`); }
  });
  // 2026-12-15：新框架默认带「过快/并发限制」弹窗自动关闭（按文本识别、关闭后递增退避）。
  // 测试可注入 fake guard；旧 cdp 假对象对新增的 ev 返回非 JSON 时 guard 视为“没有弹窗”，零副作用。
  const popupGuard = popupGuardInjected || createPopupGuard(cdp, { log, ...(popupGuardOptions || {}) });
  /** 识别→关闭→退避。ok=false 表示限流仍在/关不掉：调用方必须停止，不能当成功。 */
  async function popupSettle(label) {
    try {
      const r = await popupGuard.dismissAll({ label });
      if (r && r.throttled && r.ok) log(`    ${label}：限流弹窗已关闭 ${r.closed} 次并退避 ${r.waitedMs}ms（不把限流当成功）`);
      if (r && r.ok === false) log(`    ${label}：限流弹窗未能消除（${r.reason || 'unknown'}）→ 停止本步`);
      return r || { ok: true, throttled: false, closed: 0, waitedMs: 0 };
    } catch (_) {
      // guard 自身异常不放大为放行：按“无法确认限流状态”停止本步
      return { ok: false, throttled: false, closed: 0, reason: 'popup-guard-error', waitedMs: 0 };
    }
  }
  const DL_DIR = path.resolve(downloadDir || DOWNLOAD_DIR);
  // K8 红线：作答节奏 ≥1–2 秒。调用方传了更小的非 0 值就抬到 MIN_PACE_MS 并点名（0 = 显式免等待，不抬）
  const effPace = pace > 0 ? Math.max(Number(pace) || 0, MIN_PACE_MS) : 0;
  if (pace > 0 && effPace > pace) log(`    注意：pace=${pace}ms 低于红线 ${MIN_PACE_MS}ms（K8），按 ${effPace}ms 执行`);
  const pause = () => (effPace > 0 ? sleep(effPace) : Promise.resolve());

  /**
   * IL-07：动作前核验页面身份（URL / 课程 key / 期望 cid，来自 site.mjs 与连接 base）。
   * 只有真实 cdp 提供了 pageIdentity() 才核验；旧的假 cdp 没有该探测方法时跳过，保持既有离线测试形状。
   * 不符/读不到一律 fail-closed（即使注入的 gate 放行也不继续）。
   */
  async function checkPageIdentity(task, { requireCid = false } = {}) {
    if (!cdp || typeof cdp.pageIdentity !== 'function') {
      return { ok: true, skipped: true, pageVerified: true, reason: 'identity-probe-unavailable' };
    }
    let page = null;
    try { page = await cdp.pageIdentity(); } catch (_) { page = null; }
    const v = verifyPageIdentity({ page, base: BASE_URL, task, requireCid });
    const decision = safetyGateImpl.guard(ACTIONS.SITE_IDENTITY, {
      pageVerified: v.pageVerified === true,
      task,
      reason: v.reason
    });
    if (v.pageVerified !== true || !decision.allow) {
      log(`    site-changed：${v.reason}`);
      log(`    安全联锁拒绝（${decision.ruleId}）：${decision.reason}`);
      return {
        ok: false,
        pageVerified: false,
        ruleId: decision.ruleId,
        reason: decision.reason,
        detail: v.reason
      };
    }
    return { ok: true, pageVerified: true, reason: v.reason };
  }

  /** IL-03：检测到验证码/滑块 → 调 CAPTCHA_BYPASS（规则永远拒绝），绝不点击/求解，交人工 */
  async function captchaDetected(task) {
    if (!cdp || typeof cdp.captchaState !== 'function') return false;
    let st = null;
    try { st = await cdp.captchaState(); } catch (_) { st = null; }
    if (!st || st.present !== true) return false;
    const decision = safetyGateImpl.guard(ACTIONS.CAPTCHA_BYPASS, {
      task,
      slider: st.slider === true,
      selectors: Array.isArray(st.selectors) ? st.selectors : []
    });
    log(`    检测到验证码/滑块（slider=${st.slider === true}）：按 ${decision.ruleId} 拒绝绕过，交人工（不点击求解）`);
    return true;
  }

  /** IL-06：无答案/解析不唯一 → 调 ANSWER_MISSING，调用方负责不填、不点、不提交 */
  function denyAnswerMissing(task, why, extra = {}) {
    const decision = safetyGateImpl.guard(ACTIONS.ANSWER_MISSING, { task, reason: why, ...extra });
    log(`    ${why}：按 ${decision.ruleId} 不填、不点、不提交`);
    return decision;
  }

  // answer.lookup：平台接口永远是第一跳；answerProviders 是可注入的后续 provider
  // （本地题库/远程/人工），每项 { name?, lookup(ctx) }，按顺序问；全部失败仍 noAnswer。
  // ctx = { task, question, blocks, questions:[{i,type,stem,hash,optionCount}] }。
  // 选择/判断请给字母（或判断题 T/F）；填空给文本 —— ports.answer 只有选项个数、没有选项原文。
  const platformAnswerProvider = {
    name: PLATFORM_ANSWER_PROVIDER,
    async lookup(ctx) {
      const blocks = (ctx && ctx.blocks) || [];
      try {
        await cdp.ensureDist();
        const r = await cdp.fetchAnswers();
        if (!r || !r.ok) {
          log('    answer 失败：接口没给答案（' + (r && r.error ? r.error : 'unknown') + '）');
          return [];
        }
        const items = Array.isArray(r.items) ? r.items : [];
        const { applied, unresolved } = resolveAppliedAnswers(blocks, items, { platform: true });
        if (!applied.length) {
          log('    answer 失败：' + items.length + ' 道题一条都没解出');
          return [];
        }
        return {
          answers: applied.map(a => String(a.answer == null ? '' : a.answer)),
          payload: { items: applied, unresolved, platform: true }
        };
      } catch (e) {
        log('    answer 失败：平台接口异常（' + (e && e.message ? e.message : e) + '）');
        return [];
      }
    }
  };
  const extraAnswerProviders = answerProviders == null
    ? []
    : (Array.isArray(answerProviders) ? answerProviders : [answerProviders]);
  const answerChain = createAnswerProviderChain({
    providers: [
      platformAnswerProvider,
      ...extraAnswerProviders.map((p, i) => adaptAnswerProvider(p, i))
    ],
    onEvent: typeof answerOnEvent === 'function' ? answerOnEvent : undefined
  });

  /** 每个任务 play() 实际走了哪条分支（"文档"页有时其实是视频页，verify 得按真分支取证） */
  const playedAs = new Map();
  /** 文档落盘证据：cid → { file, size, at }（verify 看它，不再回目录猜 learned） */
  const docArtifacts = new Map();
  const keyOf = task => String(task && task.cid);
  /** auto 单元测验提交：每个任务至多尝试一次（失败/不确定也不自动重点） */
  const autoSubmitAttempted = new Set();

  /** 自动提交前的页面回读（只读）；读不出来按不通过处理（fail-closed） */
  async function readPreSubmit() {
    let raw;
    try {
      raw = await cdp.ev(PRE_SUBMIT_READBACK);
    } catch (e) {
      return { ok: false, blocks: 0, missFill: 0, missPick: 0, reason: 'readback-exception', detail: String((e && e.message) || e) };
    }
    let info;
    try {
      info = JSON.parse(String(raw == null ? '' : raw));
    } catch (_) {
      return { ok: false, blocks: 0, missFill: 0, missPick: 0, reason: 'readback-unparseable' };
    }
    return judgePreSubmit(info);
  }

  /** 同页复读播放器（verify 的主证据；不回目录、不看 learned） */
  async function readPlayer() {
    const raw = await cdp.ev(`JSON.stringify((() => {
      const v = document.querySelector('video');
      if (!v) return { hasVideo: false };
      const d = Number(v.duration);
      return { hasVideo: true, duration: Number.isFinite(d) ? d : 0, ct: Number(v.currentTime) || 0, ended: !!v.ended, paused: !!v.paused };
    })())`);
    try {
      return JSON.parse(String(raw || '{}'));
    } catch (_) {
      log('    verify(媒体): 播放器状态读不出来（' + String(raw).slice(0, 80) + '）');
      return { hasVideo: false, unreadable: true };
    }
  }

  /** 失败退出前把播放器停住：否则 failed 之后它还在后台播到 ended，"失败"与"完成"并存污染取证 */
  async function pauseVideo(why) {
    const r = await cdp.ev(`(() => {
      const v = document.querySelector('video');
      if (!v) return 'NO_VIDEO';
      try { v.pause(); } catch (_) {}
      return 'PAUSED';
    })()`);
    log(`    视频：失败退出前 pause()（${why}）→ ${r}`);
    return r;
  }

  /** 回目录读 learned（弱信号：降级日志 + verify 的 value.weak，不参与 ok/mismatch 判定） */
  async function learnedOf(task) {
    let rows = [];
    try { rows = await cdp.rows(); } catch (_) {}
    let row = rows.find(r => String(r.cid) === String(task.cid));
    if (!row) {
      await cdp.clickText('^课件$', 6);
      await sleep(1200);
      try { rows = await cdp.rows(); } catch (_) {}
      row = rows.find(r => String(r.cid) === String(task.cid));
    }
    return !!(row && row.learned);
  }

  /** 文档降级：一律 stalled（B5-3）；learned 只写日志，不参与判定，也不许把它兜成 ok */
  async function degradeDoc(task, why) {
    const learned = await learnedOf(task);
    log(`    play 降级事件：doc stalled（${why}），learned=${learned}（弱信号，不参与判定）`);
    return 'stalled';
  }

  /** 轮询新落盘文件（跳过 .crdownload 与 0 字节），命中就记进 docArtifacts */
  async function waitNewDocFile(task, before, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      await sleep(downloadPollMs);
      let now = [];
      try { now = fs.readdirSync(DL_DIR); } catch (_) {}
      const fresh = now.filter(f => !before.has(f) && !/\.crdownload$/i.test(f));
      for (const f of fresh) {
        const full = path.join(DL_DIR, f);
        let size = 0;
        try { size = fs.statSync(full).size; } catch (_) {}
        if (size > 0) {
          log(`    文档：已落盘 ${full}（${size} 字节）`);
          docArtifacts.set(keyOf(task), { file: full, size, at: Date.now(), via: 'browser' });
          return { file: full, size };
        }
      }
    }
    return null;
  }

  /** 落盘文件名：优先 ?download= 给的名字，去掉 Windows 非法字符；重名加 cid */
  function docFileName(task, href, ctype) {
    let name = '';
    try { name = new URL(href).searchParams.get('download') || ''; } catch (_) {}
    if (!name) name = /pdf/i.test(ctype) ? `doc-${task.cid}.pdf` : `doc-${task.cid}`;
    name = String(name).replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim() || `doc-${task.cid}`;
    let file = path.join(DL_DIR, name);
    if (fs.existsSync(file)) {
      const ext = path.extname(name);
      file = path.join(DL_DIR, path.basename(name, ext) + '-' + task.cid + ext);
    }
    return path.basename(file);
  }

  /** 直链自取：浏览器不落盘时，按页面里那条 href 自己下（先写 .part 再改名，避免半截文件被 verify 当真） */
  async function fetchDocToDisk(task, href, why) {
    try {
      const r = await fetch(href, { redirect: 'follow' });
      if (!r.ok) { log(`    文档：直链自取失败（HTTP ${r.status}；${why}）`); return null; }
      const ctype = String(r.headers.get('content-type') || '');
      if (/text\/html/i.test(ctype)) { log(`    文档：直链返回 HTML（不是文件；${why}）`); return null; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length) { log(`    文档：直链返回 0 字节（${why}）`); return null; }
      const file = path.join(DL_DIR, docFileName(task, href, ctype));
      const tmp = file + '.part';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, file);
      log(`    文档：浏览器没落盘，直链自取成功 → ${file}（${buf.length} 字节，${ctype || 'unknown'}）`);
      docArtifacts.set(keyOf(task), { file, size: buf.length, at: Date.now(), via: 'href' });
      return { file, size: buf.length };
    } catch (e) {
      log(`    文档：直链自取异常（${why}：${e && e.message ? e.message : e}）`);
      return null;
    }
  }

  /** 文档分支：点「文档下载」→ 等落盘；浏览器不落盘就按直链自取 → 文件非空才算 ok */
  async function playDoc(task) {
    try { fs.mkdirSync(DL_DIR, { recursive: true }); } catch (e) {
      log('    文档：下载目录建不了（' + (e && e.message ? e.message : e) + '）');
    }
    let before = new Set();
    try { before = new Set(fs.readdirSync(DL_DIR)); } catch (e) {
      log('    文档：下载目录读不了（' + (e && e.message ? e.message : e) + '）');
    }
    try {
      await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR });
    } catch (e) {
      log('    文档：setDownloadBehavior 失败（' + (e && e.message ? e.message : e) + '），继续试点下载');
    }

    // 先把直链读下来：点了可能根本不落盘，后面要用它自取
    const href = await cdp.ev(`(() => {
      const a = [].slice.call(document.querySelectorAll('a'))
        .filter(e => e.getClientRects().length && /^(文档下载|附件下载|下载文档)$/.test((e.innerText||'').trim()))[0];
      return a ? a.href : '';
    })()`);

    const clicked = await cdp.ev(`(() => {
      const b = [].slice.call(document.querySelectorAll('a,button,span,div'))
        .filter(e => e.getClientRects().length && /^(文档下载|附件下载|下载文档)$/.test((e.innerText||'').trim()))[0];
      if (!b) return 'NO_BUTTON';
      b.click(); return 'OK';
    })()`);
    if (clicked !== 'OK') return degradeDoc(task, '无「文档下载」按钮');

    // ① 浏览器自己落盘（快路径）
    const graceMs = Math.max(0, Math.min(downloadTimeoutMs, docClickGraceMs));
    const got = await waitNewDocFile(task, before, graceMs);
    if (got) return 'ok';

    // ② 浏览器不落盘（B3-5 实测 Edge → 无新标签也无文件）→ 按直链自取
    if (typeof href === 'string' && /^https?:/i.test(href)) {
      const saved = await fetchDocToDisk(task, href, `点了「文档下载」但 ${graceMs}ms 内无文件落盘`);
      if (saved) return 'ok';
      return degradeDoc(task, `浏览器 ${graceMs}ms 内没落盘，直链自取也失败`);
    }
    return degradeDoc(task, `${graceMs}ms 内没有文件落盘（页面也没有可用的直链）`);
  }

  /** 媒体 verify：视频看「同页 ended 且 ct>=d-1」；文档看「落盘新文件 size>0」；learned 只进 value.weak */
  async function verifyMedia(task) {
    const key = keyOf(task);
    const as = playedAs.get(key) || (task && task.type === 'video' ? 'video' : 'doc');
    let ok = false;
    let detail;
    if (as === 'video') {
      const st = await readPlayer();
      ok = !!(st.hasVideo && st.ended && st.duration > 0 && st.ct >= st.duration - 1);
      detail = { evidence: 'player', ...st };
    } else {
      const art = docArtifacts.get(key);
      const file = art ? art.file : null;
      let size = 0;
      if (file) { try { size = fs.statSync(file).size; } catch (_) { size = 0; } }
      ok = size > 0;
      detail = { evidence: 'download', file, size, via: art ? art.via || 'browser' : null };
    }
    // learned 只是弱信号：写进 value.weak，不参与判定
    const learned = await learnedOf(task);
    const value = { kind: as, ok, ...detail, weak: { learned } };
    log(`    verify(媒体): ${JSON.stringify(value)}`);
    return { event: ok ? 'ok' : 'mismatch', value };
  }

  return {
    /** ① 定位：按任务类型开门（quiz 等题块 / video 等播放器 / doc 等下载锚点） */
    async locate(task) {
      const pop = await popupSettle('locate');
      if (!pop.ok) return 'missing';
      const idBefore = await checkPageIdentity(task, { requireCid: false });
      if (!idBefore.ok) {
        log(`    locate 失败（kind=${(task && task.type) || 'quiz'}）：页面身份不符 site-changed（${idBefore.detail || idBefore.reason}）`);
        return 'missing';
      }
      // 类型先定下来：后面的等待条件和诊断 JSON 都要带它（别再让人读日志猜是哪个类型卡住）
      const kind = (task && task.type) || 'quiz';
      // 必须先回目录（上一题跑完可能停在其他页面）
      await cdp.clickText('^课件$', 6);
      const onList = await cdp.waitFor('document.querySelectorAll("[data-cid]").length > 0', 8000);
      if (!onList.ok) {
        await cdp.send('Page.navigate', { url: BASE_URL + '#/learn/content' });
        await cdp.waitFor('document.querySelectorAll("[data-cid]").length > 0', 20000);
      }
      // 回目录后默认只展开一章，目标 cid 可能在别的单元里 → 先全展开
      const anyRow = await cdp.ev(`!!document.querySelector('[data-cid="${task.cid}"]')`);
      if (!anyRow) {
        await expandUnits(cdp);
        await sleep(800);
      }
      const hit = await cdp.ev(`(() => {
        const el = document.querySelector('[data-cid="${task.cid}"]');
        if (!el) return 0;
        el.click(); return 1;
      })()`);
      if (hit !== 1) {
        const diag = await cdp.ev(`JSON.stringify({
          kind: ${JSON.stringify(kind)},
          url: location.href,
          rows: document.querySelectorAll('[data-cid]').length,
          hasCid: !!document.querySelector('[data-cid="${task.cid}"]'),
          modal: [].slice.call(document.querySelectorAll('.ux-modal_content,.ux-modal')).map(e => (e.innerText||'').replace(/\\s+/g,' ').slice(0,40)).slice(0, 2),
          text: (document.body.innerText||'').replace(/\\s+/g,' ').slice(0, 120)
        })`);
        log(`    locate 失败（kind=${kind}）：cid 不在目录里（${diag}）`);
        return 'missing';
      }

      // 门按类型分叉（B5-1：测验等题块；视频等播放器；文档等下载锚点/视频页）
      const readyExpr = LOCATE_READY[kind] || LOCATE_READY.quiz;
      let ok = await cdp.waitFor(readyExpr, 20000);
      if (!ok.ok) {
        // 目标没出现可能是限流弹窗挡住了：先识别→关闭→退避，再等一次（只重等，不重做任何写动作）
        const pop2 = await popupSettle('locate-retry');
        if (pop2.throttled && pop2.ok) ok = await cdp.waitFor(readyExpr, 20000);
      }
      if (!ok.ok) {
        const diag = await cdp.ev(`JSON.stringify({
          kind: ${JSON.stringify(kind)},
          url: location.href,
          blocks: document.querySelectorAll('.u-questionItem').length,
          video: (() => { const v = document.querySelector('video'); if (!v) return null;
            const d = Number(v.duration);
            return { duration: Number.isFinite(d) ? d : null, ct: Number(v.currentTime) || 0, ended: !!v.ended }; })(),
          docAnchor: [].slice.call(document.querySelectorAll('a,button,span,div')).some(e => e.getClientRects().length && /^(文档下载|附件下载|下载文档)$/.test((e.innerText||'').trim())),
          modal: [].slice.call(document.querySelectorAll('.ux-modal_content')).map(e => (e.innerText||'').replace(/\\s+/g,' ').slice(0,40)).slice(0, 2),
          text: (document.body.innerText||'').replace(/\\s+/g,' ').slice(0, 120)
        })`);
        log(`    locate 失败（kind=${kind}）：目标没出现（cid=${task.cid}，${diag}）`);
        return 'missing';
      }
      const idAfter = await checkPageIdentity(task, { requireCid: !!task.cid });
      if (!idAfter.ok) {
        log(`    locate 失败（kind=${kind}）：页面身份不符 site-changed（${idAfter.detail || idAfter.reason}）`);
        return 'missing';
      }
      log(`    located ${task.unit}/${task.title}（kind=${kind}）`);
      return 'found';
    },

    /** ② 可作答：已交过的先点「重做」；顺带读题块 */
    async read(task) {
      if (await captchaDetected(task)) {
        log('    read：检测到验证码/滑块，停给人工（不点击、不求解）');
        return 'needsHumanStart';
      }
      const idCheck = await checkPageIdentity(task, { requireCid: !!task.cid });
      if (!idCheck.ok) {
        log(`    read：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}），停给人工`);
        return 'needsHumanStart';
      }
      const pop = await popupSettle('read');
      if (!pop.ok) return 'needsHumanStart';
      const redo = await cdp.ev(`(() => {
        const b = [].slice.call(document.querySelectorAll('a,button,div,span'))
          .filter(e => e.getClientRects().length && e.children.length === 0 && (e.innerText||'').trim() === '重做');
        if (!b.length) return 'NONE';
        b[0].click(); return 'REDO';
      })()`);

      if (redo === 'REDO') {
        const editable = await cdp.waitFor(
          '!!document.querySelector(".u-questionItem textarea:not([disabled]), .u-questionItem input[type=text]:not([disabled])") || document.querySelectorAll(".u-questionItem input[type=radio]:not([disabled])").length > 0',
          10000
        );
        if (!editable.ok) return 'needsRedo';
      }

      const blocks = await cdp.blockInfo();
      if (!blocks.length) return 'missing';
      const weird = blocks.filter(b => !b.hasBlank && b.radios === 0 && b.checks === 0);
      if (weird.length) {
        const decision = safetyGateImpl.guard(ACTIONS.QUIZ_UNKNOWN, {
          task,
          weird: weird.length,
          blocks: blocks.length
        });
        log('    read 未知题型：第 ' + weird.map(b => b.i + 1).join(',') + ' 题无输入控件；题块数 '
          + blocks.length + '；按 ' + decision.ruleId + ' 暂停（不猜）');
        return 'unknownType';
      }

      return { event: 'ok', question: { blocks } };
    },

    /** ③ 取答案：answer.lookup provider 链（平台接口第一跳，可注入后续），再用纯函数判成下标 */
    async answer(task, question) {
      const pop = await popupSettle('answer');
      if (!pop.ok) return 'noAnswer';
      const blocks = (question && question.blocks) || [];
      const questions = blocks.map((b, i) => {
        const stem = (b && b.stems) || '';
        return {
          i,
          type: blockAnswerType(b),
          stem,
          hash: stemHash(stem),
          optionCount: blockOptionCount(b)
        };
      });
      const result = await answerChain.lookup({ task, question, blocks, questions });
      if (!result || !result.ok || !result.payload) {
        denyAnswerMissing(task, 'answer 取不到答案');
        return 'noAnswer';
      }
      const { items: applied, unresolved = [] } = result.payload;
      // 认得题型但一道都解不出 → 视为无答案（provider 映射层已拦；这里再兜一层）
      if (!Array.isArray(applied) || !applied.length) {
        denyAnswerMissing(task, 'answer 一道都没解出');
        return 'noAnswer';
      }
      // IL-06：解析不唯一（有题解不出）也是无答案：不写出半套答案、不进 fill。
      if (unresolved.length) {
        denyAnswerMissing(task, `answer 有 ${unresolved.length} 题解析不唯一`, { unresolved: unresolved.length });
        return 'noAnswer';
      }

      // 新跑边存：把「题干指纹 → 接口答案」写回库（record 关闭时什么都不做）。
      // 只有平台接口（source=api）的答案才写；下游 provider 不冒充权威答案。
      if (record && result.payload.platform === true) {
        try {
          const entries = applied.map(a => ({
            stem: (blocks[a.i] && blocks[a.i].stems) || '',
            answer: String(a.answer || ''),
            unit: task.unit,
            q: a.i + 1,
            source: 'api'
          })).filter(e => e.stem && e.answer);
          const w = recordStems(record === true ? BANK : record, entries);
          if (w.added) log(`    指纹 +${w.added}（库内 ${w.total}，冲突 ${w.conflicted}）`);
        } catch (e) {
          log('    指纹记录失败（不影响答题）：' + (e && e.message ? e.message : e));
        }
      }

      return { event: 'ok', answer: { items: applied, unresolved } };
    },

    /** ④ 作答：真键盘填空 / 点选项 */
    async fill(task, answer) {
      const { items = [], unresolved = [] } = answer || {};
      if (!Array.isArray(items) || !items.length) {
        denyAnswerMissing(task, 'fill 没有可填答案');
        return 'noAnswer';
      }
      if (unresolved.length) {
        denyAnswerMissing(task, `fill 有 ${unresolved.length} 题解析不唯一`, { unresolved: unresolved.length });
        return 'noAnswer';
      }
      const results = [];

      for (const it of items) {
        const pop = await popupSettle('fill');
        if (!pop.ok) return 'mismatch';
        let r;
        if (it.type === 'completion') {
          r = await cdp.ev(`(() => {
            const b = [].slice.call(document.querySelectorAll('.u-questionItem'))[${it.i}];
            if (!b) return 'NO_BLOCK';
            const f = b.querySelector('textarea, input[type=text], [contenteditable="true"]');
            if (!f) return 'NO_FIELD';
            if (f.disabled || f.readOnly) return 'DISABLED';
            f.focus(); return 'OK';
          })()`);
          if (r === 'OK') {
            await cdp.send('Input.insertText', { text: it.text || '' });
            await cdp.ev(`(() => { const b=[].slice.call(document.querySelectorAll('.u-questionItem'))[${it.i}];
              if(b){const f=b.querySelector('textarea, input[type=text]'); if(f) f.blur();} return 1; })()`);
          }
        } else if (it.type === 'judgement' && it.truth) {
          // 判断题按图标点：u-icon-correct=对，u-icon-wrong=错（不看 A/B）
          const icon = it.truth === 'T' ? 'correct' : 'wrong';
          r = await cdp.ev(`(() => {
            const b = [].slice.call(document.querySelectorAll('.u-questionItem'))[${it.i}];
            if (!b) return 'NO_BLOCK';
            const li = [].slice.call(b.querySelectorAll('li')).find(x => /u-icon-${icon}/.test(x.innerHTML));
            if (!li) return 'NO_ICON';
            const inp = li.querySelector('input');
            if (inp && inp.disabled) return 'DISABLED';
            (inp || li.querySelector('label') || li).click();
            return 'OK';
          })()`);
        } else {
          const multiIdx = Array.isArray(it.indices) && it.indices.length ? it.indices : null;
          const idx = it.dec && Number.isInteger(it.dec.index) ? it.dec.index : -1;
          // 选择题：优先按「答案原文」匹配选项文本；字母只做兜底（选项顺序会变）
          const wantText = String(it.text || '').trim();
          r = await cdp.ev(`(() => {
            const b = [].slice.call(document.querySelectorAll('.u-questionItem'))[${it.i}];
            if (!b) return 'NO_BLOCK';
            const lis = [].slice.call(b.querySelectorAll('li'));
            const want = ${JSON.stringify(it.letter || '')};
            const wantText = ${JSON.stringify(wantText)}.toLowerCase().replace(/\\s+/g, '');
            let hit = null;
            let exact = null; let partial = null; let partialLen = 1e9;
            if (wantText) {
              for (const li of lis) {
                const t = (li.innerText || '').toLowerCase().replace(/[\\u200b-\\u200f\\ufeff\\u00a0]/g, '').replace(/\\s+/g, '');
                const bare = t.replace(/^[a-z]\\s*[.、．:：]\\s*/, '');
                // 真机回归（2026-12-15 U2）：wantText="onsale" 时 "on sales" 也会被 includes 命中，
                // 结果错点了 on sales（D. on sale 才是正确选项）。必须先精确匹配，再取最短的包含项。
                if (bare === wantText || t === wantText) { exact = li; break; }
                if (t && t.includes(wantText) && t.length < partialLen) { partial = li; partialLen = t.length; }
              }
              hit = exact || partial;
            }
            if (!hit && want) {
              for (const li of lis) {
                const p = li.querySelector('.optionPos');
                const pos = p ? (p.innerText || '') : '';
                if (pos && new RegExp('^\\\\s*' + want + '\\\\s*[.、．]', 'i').test(pos)) { hit = li; break; }
              }
            }
            const multi = ${JSON.stringify(multiIdx)};
            if (multi) {
              let clicked = 0;
              for (const mi of multi) {
                const li = lis[mi];
                if (!li) continue;
                const cb = li.querySelector('input[type=checkbox]') || li.querySelector('input');
                if (cb && cb.disabled) continue;
                (cb || li.querySelector('label') || li).click();
                clicked++;
              }
              return clicked === multi.length ? 'OK' : ('PARTIAL:' + clicked);
            }
            if (!hit && ${idx} >= 0) hit = lis[${idx}] || null;
            if (!hit) return 'NO_OPTION';
            const radio = hit.querySelector('input[type=radio]') || hit.querySelector('input');
            if (radio && radio.disabled) return 'DISABLED';
            (radio || hit.querySelector('label') || hit).click();
            return 'OK';
          })()`);
        }
        results.push({ i: it.i, r });
        await pause();
      }

      const bad = results.filter(x => x.r !== 'OK');
      if (bad.length || unresolved.length) {
        log(`    fill 未完成：动作失败 ${bad.length}、解析失败 ${unresolved.length}`);
        return 'mismatch';
      }
      return 'ok';
    },

    /** ③' 媒体：locate 已点开这一行 → 直接等目标就绪；视频推到结束，文档点下载（media 流程的 play 步） */
    async play(task) {
      const kind = (task && task.type) || 'video';
      // 门只有一套：和 locate 共用 LOCATE_READY（video=video 且 duration>0；doc=下载锚点或视频页）
      const readyExpr = LOCATE_READY[kind] || LOCATE_READY.video;

      // B3-5：locate 已经把这一行点开了，这里绝不再回目录查 cid（B5-1 的同类漏点）
      let ready = await cdp.waitFor(readyExpr, 15000);
      if (!ready.ok) {
        // 兜底：目标行可能在被折叠的单元里 → 复用 locate 的展开，再等同一套条件，不写第三套查找
        await expandUnits(cdp);
        await sleep(800);
        ready = await cdp.waitFor(readyExpr, 15000);
      }
      if (!ready.ok && kind === 'video') {
        await pauseVideo('播放器没就绪');
        log(`    play 失败（kind=video）：目标没就绪（cid=${task.cid}）`);
        return 'stalled';
      }

      const hasVideo = await cdp.waitFor('!!document.querySelector("video")', 5000);
      if (!hasVideo.ok) {
        playedAs.set(keyOf(task), 'doc');
        return playDoc(task);
      }
      playedAs.set(keyOf(task), 'video');

      // 先等元数据拿到 duration，超时按视频时长动态给（不再有未定义变量）
      const meta = await cdp.waitFor(
        '(() => { const v = document.querySelector("video"); return !!v && Number.isFinite(v.duration) && v.duration > 0; })()',
        15000
      );
      const duration = meta.ok
        ? Number(await cdp.ev('(() => { const v = document.querySelector("video"); return v ? Number(v.duration) : 0; })()')) || 0
        : 0;
      const videoTimeoutMs = Math.max(30000, Math.ceil(duration * 1000 * 1.6));

      // 上游实证：跳 99% 再等 ended，不用倍速（倍速会被平台限）
      const started = await cdp.ev(`(() => {
        const v = document.querySelector('video');
        if (!v) return 0;
        v.muted = true;
        const d = Number(v.duration);
        if (Number.isFinite(d) && d > 0) v.currentTime = Math.max(0, d * 0.99);
        try { const p = v.play(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (_) {}
        return 1;
      })()`);
      if (started !== 1) {
        await pauseVideo('播放器起不来');
        return 'stalled';
      }

      // 完成判定：ended 与 ct>=d-1 必须同时成立（B5-2）；卡住会再 play 一把（见 VIDEO_DONE_EXPR）
      const done = await cdp.waitFor(VIDEO_DONE_EXPR, videoTimeoutMs, 1500);
      if (!done.ok) {
        await pauseVideo('超时未播完');
        log(`    视频：超时未播完（duration ${Math.round(duration)}s，超时 ${videoTimeoutMs}ms）`);
        return 'stalled';
      }
      log(`    视频：播完（ended 且 ct>=d-1，duration ${Math.round(duration)}s，等待 ${done.ms || 0}ms）`);
      return 'ok';
    },

    /**
     * ⑤ 提交：随堂测验机器交；单元测验默认 declined（IL-02）。
     * auto 模式下单元测验仍必须先做提交前页面回读（blocks>0 / 未填=0 / 未选=0），
     * 预检通过后由 SafetyGate(ALLOW-AUTO-SUBMIT) 放行一次；绝不点「开始测验」。
     */
    async submit(task) {
      // 运行期可信源：Worker 只在任务边界切换；本任务内读取到的模式即本任务模式。
      const mode = readSubmitMode();
      // IL-07：点击提交前先核验页面身份（课程 key / 期望 cid）。不符 → declined（不点击、不写完成态）。
      const idCheck = await checkPageIdentity(task, { requireCid: !!task.cid });
      if (!idCheck.ok) {
        log(`    submit：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}），拒绝提交`);
        return 'declined';
      }
      const unitQuiz = !!(task && task.kind === 'unit-quiz');
      const autoUnit = mode === 'auto' && unitQuiz;
      let preSubmitOk = false;

      if (autoUnit) {
        // auto 单元测验：同一任务至多尝试一次；预检失败也直接停，不自动重点。
        const key = keyOf(task);
        if (autoSubmitAttempted.has(key)) {
          log('    提交前预检：该单元测验已尝试过 auto 提交，不重试（停在 awaiting-human）');
          return 'declined';
        }
        autoSubmitAttempted.add(key);
        const pre = await readPreSubmit();
        preSubmitOk = pre.ok === true;
        if (preSubmitOk) {
          log(`    提交前预检通过：题块 ${pre.blocks}，未填 0 / 未选 0`);
        } else {
          log(`    提交前预检未通过：题块 ${pre.blocks}，未填 ${pre.missFill} / 未选 ${pre.missPick}（${pre.reason}）→ 不点击提交`);
        }
      }

      // 红线出口（ADR-0007 / IL-02 / AUTO-03）：点击提交前必须先过 SafetyGate。
      // act 拒绝时不会调用内层函数 —— 一个点击都不会发。
      // 安全 context 带 submitMode/unitQuiz/preSubmitOk；submitMode 只认运行期可信 mode 源
      // （未给 modeSource 时退回创建端口时的显式选项），绝不读 task.submitMode。
      const out = await safetyGateImpl.act(ACTIONS.QUIZ_SUBMIT, {
        task,
        unitQuiz,
        submitMode: mode,
        preSubmitOk
      }, async () => {
        // 限流弹窗扫描只放在 SafetyGate 已放行之后、真正点击之前：
        // 被 gate 拒绝的路径仍保持“零 DOM 查询”的红线（旧测试守住）。
        const popBefore = await popupSettle('submit-before');
        if (!popBefore.ok) return 'declined';
        // 双保险：即使被注入的 gate 错误放行，auto 单元测验没有通过预检也绝不点击。
        if (unitQuiz && mode === 'auto' && preSubmitOk !== true) {
          log('    submit：自动提交缺少通过的提交前预检，拒绝点击');
          return 'declined';
        }
        // IL-09：auto 单元测验的终局校验（提交前回读预检）必须通过；失败拒绝点击。
        if (unitQuiz && mode === 'auto') {
          const finalDecision = safetyGateImpl.guard(ACTIONS.QUIZ_FINAL_CHECK, {
            finalCheckOk: preSubmitOk === true,
            task,
            unitQuiz: true
          });
          if (!finalDecision.allow) {
            log(`    submit：终局校验未通过（${finalDecision.ruleId}），拒绝点击提交`);
            return 'declined';
          }
        }
        if (!(unitQuiz && mode === 'auto') && task && task.submit === 'human') {
          log('    单元测验：不自动提交，停在 awaiting-human');
          return 'declined';
        }
        const r = await cdp.ev(`(() => {
          const b = [].slice.call(document.querySelectorAll('a,button,div,span'))
            .filter(e => e.getClientRects().length && e.children.length === 0 && /^(提交|提交答案)$/.test((e.innerText||'').trim()));
          if (!b.length) return 'NO_SUBMIT';
          b[0].click(); return 'OK';
        })()`);
        if (r !== 'OK') { log('    submit 失败：找不到提交按钮'); return 'declined'; }

        // 提交后可能弹「确定要提交吗」。只点确定/确认类按钮，取消/关闭一律不碰。
        // 提速：点完立刻判一次；没有可见弹窗（本课实测就是这样）直接返回，不空等。
        // 有弹窗才进 submitConfirmTries × submitConfirmPollMs 的慢等，正确性不降。
        // 实测：这一段原来无条件先 sleep，白烧 1.7s，是第二慢的一步。
        let confirm = 'NO_MODAL';
        let rateAfterClick = false;
        for (let i = 0; i < submitConfirmTries; i++) {
          if (i > 0) await sleep(submitConfirmPollMs);
          // 限流弹窗也是 .ux-modal 且也有「确定」：必须先用文本识别，绝不能把它的“确定”当提交确认。
          const pd = await popupGuard.dismissOnce();
          if (pd && pd.found) {
            rateAfterClick = true;
            try { await sleep((popupGuard.snapshot().backoffMs[0] ?? 2000)); } catch (_) { await sleep(2000); }
            break;
          }
          confirm = await cdp.ev(`(() => {
            const visible = e => !!(e && e.getClientRects && e.getClientRects().length);
            const dlgs = [].slice.call(document.querySelectorAll('.u-dialog,.m-dialog,.u-popup,.u-layer,[class*="dialog"],[class*="modal"]'))
              .filter(visible);
            if (!dlgs.length) return 'NO_MODAL';
            for (const d of dlgs) {
              // 平台的确认键是 <span class="ux-btn ... ux-modal-btn">确定</span>（叶子节点），
              // 不是 button/a，所以要把 .ux-btn / .ux-modal-btn / 叶子 span、div 也算进来。
              const btns = [].slice.call(d.querySelectorAll('button,a,.u-btn,.m-btn,.ux-btn,.ux-modal-btn,[role="button"],input[type="submit"],span,div'))
                .filter(e => visible(e) && !e.disabled && e.children.length === 0);
              for (const b of btns) {
                const t = (b.innerText || b.textContent || b.value || '').replace(/\\s+/g, ' ').trim();
                if (/^(确定|确认|确认提交|确定提交|继续|是的|好的|提交)$/.test(t)) { b.click(); return 'CONFIRMED'; }
              }
            }
            return 'NO_CONFIRM';
          })()`);
          if (confirm === 'CONFIRMED') break;
          // 无可见弹窗 = 本平台就是"点完直接提交"，立刻返回；不要再空转 6 次（每次 300ms）
          if (confirm === 'NO_MODAL') break;
        }
        if (rateAfterClick) {
          log('    提交点击后出现限流弹窗：已按文本识别并关闭/退避；提交结果不确定，不把限流当成功、不重试，停在 awaiting-human');
          return 'declined';
        }
        if (confirm === 'NO_CONFIRM') {
          log('    submit：确认层出现但找不到「确定」按钮，停给人工');
          return 'declined';
        }
        log(confirm === 'CONFIRMED' ? '    submit：已点提交并确认' : '    submit：无确认层，直接提交');
        return 'ok';
      });
      if (out === 'ok' || out === 'declined') return out;
      // 联锁拒绝（或 gate 返回非端口事件）：保持 declined 语义 → FSM 停在 awaiting-human
      if (!autoUnit && task && task.submit === 'human') log('    单元测验：不自动提交，停在 awaiting-human');
      if (out && out.blocked) log(`    提交被安全联锁拒绝（${out.ruleId || 'unknown'}）：${out.reason || ''}`);
      else log('    submit 未经 SafetyGate 放行，按拒绝处理');
      return 'declined';
    },

    /** ⑥ 校验：测验看「未填=0 且 未选=0」；媒体看主证据（同页播放器 / 落盘文件），learned 只作弱信号 */
    async verify(task) {
      if (task && (task.type === 'video' || task.type === 'doc')) return verifyMedia(task);
      const pop = await popupSettle('verify');
      if (!pop.ok) return 'mismatch';
      await cdp.waitFor('(document.body.innerText||"").indexOf("正确答案")>=0 || (document.body.innerText||"").indexOf("你没有填写答案")>=0', 15000);
      const e = await cdp.evidence();
      log(`    verify: 未填 ${e.missFill} / 未选 ${e.missPick}`);
      return (e.missFill === 0 && e.missPick === 0) ? 'ok' : 'mismatch';
    },

    /**
     * IL-04：受保护的“伪造学习心跳”入口。
     * 当前代码没有真实的伪造学习心跳路径；这里只留一个显式入口并永远拒绝（规则 HEARTBEAT_FAKE 永远不放行）。
     * 不碰任何 DOM / 网络；即使注入的 gate 错误放行，内层也只返回 declined，不发送心跳。
     * 注意：**不要**把本入口和 Controller 的租约心跳混用（租约心跳是 controller.heartbeat，不受 IL-04 限制）。
     */
    async fakeHeartbeat(task) {
      const out = await safetyGateImpl.act(ACTIONS.HEARTBEAT_FAKE, { task }, async () => {
        log('    heartbeat：规则不允许伪造学习心跳，拒绝发送');
        return { event: 'declined', ruleId: 'IL-04', reason: '不伪造学习心跳' };
      });
      if (out && out.blocked) {
        log(`    安全联锁拒绝（${out.ruleId}）：${out.reason}`);
        return { event: 'declined', blocked: true, ruleId: out.ruleId, reason: out.reason };
      }
      return { event: 'declined' };
    },
    /** 暴露给上层/测试：限流弹窗的识别、关闭次数与文本统计 */
    popupGuard
  };
}
