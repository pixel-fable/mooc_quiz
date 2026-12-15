/**
 * packages/site-icourse163/discuss.mjs —— 讨论端口（M3 卡：locate / publish / verify）
 *
 * 迁移来源：weiy02/ChinaMOOC-Auto v2.1.3 · MIT · _ref/chinaMOOC/main.js
 *   每个移植点上方都留了 `[来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:行号]`
 *
 * 为什么单独一个文件：讨论/互评没有 flow 分支（屏幕契约 §5 G1），
 * 所以这里**不接 `driveTask`**。端口词汇借用 media 的三个事件位（契约 §4 M3）：
 *   locate  → found | missing
 *   publish → ok | stalled          （publish 就是 media 的 play 位，语义＝发表一条回复）
 *   verify  → ok | mismatch
 *
 * 与上游的三处“不抄”（捷径包 §4）：
 *   1. 完成信号＝**发布后回读新增楼层**（契约 §1.4.1 `discuss_ok`），**不许用 learned**；
 *      本文件里出现的 `learned` 只有一处，是用来**断言它没参与判定**的注释，代码不读 `.className`。
 *   2. 写值走 `Input.insertText`（真键盘，AGENTS 硬规矩 7），不抄 setNativeValue / execCommand。
 *   3. 宿主是 CDP：点击用 `Input.dispatchMouseEvent`，不是页面内 `.click()`。
 *
 * 纯函数（computeFloorSnapshot / computeNewFloors / discussOk / decidePublish）不碰 DOM，
 * 交给 `quizauto/tests/discuss.test.mjs` 用假 DOM + 假 CDP 直接测。
 */

import { ACTIONS, createSafetyGate } from '../safety/index.mjs';
import { verifyPageIdentity, resolveHighRiskPermit } from './site.mjs';

/** 讨论回复 Permit 的动作名（grant / check / consume 三处必须一致）。 */
export const DISCUSS_PERMIT_ACTION = 'social.reply';

/**
 * 讨论发表 Permit 的任务键（与 core/taskKey 同一形状）。
 * 形如 `u1:discuss:1322373681`；无 unit 时退回 0，无 cid 时退回 'unknown'。
 */
export function discussPermitTaskKey(task) {
  const t = task && typeof task === 'object' ? task : {};
  const unit = t.unit != null && String(t.unit).trim() !== '' ? String(t.unit).trim() : '0';
  const type = t.type != null && String(t.type).trim() !== '' ? String(t.type).trim() : 'discuss';
  const cid = t.cid != null && String(t.cid).trim() !== '' ? String(t.cid).trim() : 'unknown';
  return `u${unit}:${type}:${cid}`;
}

/**
 * Permit 证据复核（纯校验，补在 store 判定之上；防止坏 store 给出不符证据）。
 * 只对证据里出现的字段做严格校验：已用/已撤销/动作或任务不符/过期一律拒绝。
 */
function verifyPermitEvidence(d, { action, taskKey }, { afterConsume = false } = {}) {
  if (!d || typeof d !== 'object') return { ok: false, reason: 'permit-check-invalid' };
  if (d.ok !== true) return { ok: false, reason: String(d.reason || 'permit-denied') };
  if (!d.permit || typeof d.permit !== 'object') return { ok: false, reason: 'permit-evidence-missing' };
  const p = d.permit;
  if (p.action !== undefined && p.action !== action) return { ok: false, reason: 'permit-action-mismatch' };
  if (p.taskKey !== undefined && p.taskKey !== taskKey) return { ok: false, reason: 'permit-task-mismatch' };
  if (p.revokedAt) return { ok: false, reason: 'permit-revoked' };
  if (!afterConsume) {
    if (p.usedAt) return { ok: false, reason: 'permit-already-used' };
    const uses = Number(p.uses) || 0;
    const maxUses = Number.isFinite(Number(p.maxUses)) && Number(p.maxUses) > 0 ? Number(p.maxUses) : 1;
    if (p.uses !== undefined && uses >= maxUses) return { ok: false, reason: 'permit-uses-exhausted' };
  }
  if (p.expiresAt !== undefined) {
    const expiresMs = Date.parse(String(p.expiresAt));
    if (!Number.isFinite(expiresMs)) return { ok: false, reason: 'permit-expiry-invalid' };
    if (expiresMs <= Date.now()) return { ok: false, reason: 'permit-expired' };
  }
  return { ok: true, permit: { ...p } };
}

/** Permit 只读检查；缺 store / 抛错 / 形状不对一律 fail-closed 拒绝（不抛给上层）。 */
function checkDiscussPermit(store, { action, taskKey }) {
  if (!store || typeof store.check !== 'function') return { ok: false, reason: 'permit-store-missing' };
  let d;
  try {
    d = store.check({ action, taskKey });
  } catch (_) {
    return { ok: false, reason: 'permit-check-error' };
  }
  return verifyPermitEvidence(d, { action, taskKey });
}

/** Permit 一次性消费；失败不抛出、不发布，交给上层按拒绝处理。 */
function consumeDiscussPermit(store, { action, taskKey }) {
  if (!store || typeof store.consume !== 'function') return { ok: false, reason: 'permit-store-missing' };
  let d;
  try {
    d = store.consume({ action, taskKey });
  } catch (_) {
    return { ok: false, reason: 'permit-consume-error' };
  }
  const v = verifyPermitEvidence(d, { action, taskKey }, { afterConsume: true });
  if (!v.ok && v.reason === 'permit-check-invalid') return { ok: false, reason: 'permit-consume-invalid' };
  return v;
}

/* ------------------------------------------------------------------ *
 * 0. 选择器表（照搬上游 DISCUSS，只保留本校探针命中过的分支；其余留注释）
 * ------------------------------------------------------------------ */

/**
 * 上游 DISCUSS.listSelectors/itemSelectors/... 的整张表。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:923-1044]
 *
 * 本校探针结论（tools/probe_b2_discuss.mjs，2026-12-14）：见下方 `PROBE_HIT` 注释。
 * 没命中的分支**没有删**，只是排到后面（保留顺序即优先级，不影响行为），
 * 因为换个课程/SPOC 版式就可能是另一套。
 */
export const DISCUSS_SEL = {
  // 楼层容器 —— [来源 main.js:923-943]
  list: [
    '[class*="reply-list"]', '[class*="replyList"]', '[class*="reply_list"]',
    '[class*="comment-list"]', '[class*="commentList"]', '[class*="comment_list"]',
    '[class*="post-list"]', '[class*="postList"]',
    '[class*="answer-list"]', '[class*="answerList"]',
    '[class*="discuss-list"]', '[class*="discussion-list"]',
    '[class*="forum-list"]', '[class*="reply-area"]', '[class*="replyArea"]',
    '[class*="comment-area"]', '[class*="topic-reply"]',
    '.j-replyList', '.m-replyList', '.j-commentList', '.m-commentList',
    '.j-comment-list', '.reply-list', '.comment-list', '.j-comment-list-wrapper',
    '.replies-wrapper', '[class*="replies"]', '[class*="topic-replies"]',
    // 新版论坛（tailwind 类名，楼层是 <article class="soft-shell p-5">）
    // 动作栏 forum-reply-actions 也含 "forum"，要排掉
    '[class*="forum"]:not([class*="actions"])',
    // 新版 UI（mooc- 前缀，BEM 命名）
    '[class*="mooc-comment"]', '[class*="mooc-discuss"]', '[class*="mooc-reply"]',
    '[class*="mooc-comment__list"]', '[class*="mooc-discuss__list"]', '[class*="mooc-reply__list"]',
    // SPOC（.m-data-lists 下每个直接子 div 是一条回复）
    '.m-data-lists', '[class*="m-data-lists"]'
  ],

  // 容器之内的楼层节点 —— [来源 main.js:945-963]
  item: [
    '[class*="reply-item"]', '[class*="replyItem"]',
    '[class*="comment-item"]', '[class*="commentItem"]',
    '[class*="post-item"]', '[class*="postItem"]',
    '[class*="answer-item"]', '[class*="answerItem"]',
    '[class*="discuss-item"]', '[class*="discussion-item"]',
    '[class*="floor"]', '[class*="reply-card"]', '[class*="replyCard"]',
    // 新版论坛：一条回复就是一个 article（软卡片），动作栏 forum-reply-actions 也在里面，靠 noiseZone 排除
    'article', '.soft-shell',
    '.j-reply-item', '.reply-item', '.j-comment-item', '.reply-container', '.reply-main',
    // 新版 UI
    '[class*="mooc-comment__item"]', '[class*="mooc-discuss__item"]', '[class*="mooc-reply__item"]',
    '[class*="mooc-comment-item"]', '[class*="mooc-discuss-item"]', '[class*="mooc-reply-item"]',
    // SPOC：正文节点本身就是一条回复
    '.f-richEditorText', '[class*="f-richEditorText"]',
    'li', '.item'
  ],

  // 楼层里的正文节点 —— [来源 main.js:965-981]
  content: [
    '[class*="reply-content"]', '[class*="replyContent"]',
    '[class*="comment-content"]', '[class*="commentContent"]',
    '[class*="post-content"]', '[class*="postContent"]',
    '[class*="answer-content"]', '[class*="answerContent"]',
    '[class*="reply-text"]', '[class*="comment-text"]', '[class*="post-text"]',
    '[class*="content"]', '[class*="text"]', '[class*="body"]', '[class*="desc"]',
    '.reply-content', '.j-reply-content', '.j-topic-content', '.topic-content',
    '[class*="article-content"]',
    // 新版 UI
    '[class*="mooc-comment__content"]', '[class*="mooc-discuss__content"]', '[class*="mooc-reply__content"]',
    '[class*="mooc-comment__text"]', '[class*="mooc-comment-content"]',
    // SPOC：富文本正文
    '.f-richEditorText', '[class*="f-richEditorText"]',
    'p'
  ],

  // 点赞数所在节点 —— [来源 main.js:983-991]
  like: [
    '[class*="like"]', '[class*="praise"]', '[class*="thumb"]',
    '[class*="vote"]', '[class*="agree"]', '[class*="zan"]', '[class*="up-count"]',
    '.j-icon-up', '.u-icon-vote', '.j-num',
    '[class*="mooc-comment__like"]', '[class*="mooc-comment__vote"]', '[class*="mooc-like"]', '[class*="mooc-vote"]',
    // 新版论坛：赞/踩包在 [data-forum-vote] 里，按钮带 aria-label
    '[data-forum-vote]', '[aria-label="赞同"]', '[aria-label="赞"]'
  ],

  // 时间所在节点 —— [来源 main.js:993-997]
  time: [
    'time', '[class*="time"]', '[class*="date"]', '[class*="create"]', '[class*="publish"]',
    '.reply-item-info', '[class*="replyInfo"]'
  ],

  // 动作栏 / 元信息区：整块都不是正文 —— [来源 main.js:999-1008]
  noiseZone: [
    '[class*="actions"]', '[class*="action-bar"]', '[class*="actionbar"]',
    '[class*="meta"]', '[class*="footer"]', '[class*="toolbar"]',
    '[class*="operat"]', '[data-forum-vote]'
  ],

  // 编辑器所在作用域 —— [来源 main.js:1010-1021]
  editorScope: [
    '[class*="reply-editor"]', '[class*="replyEditor"]', '[class*="reply-input"]',
    '[class*="comment-editor"]', '[class*="comment-input"]', '[class*="post-editor"]',
    '[class*="editor"]', '[class*="reply-box"]', '[class*="replyBox"]',
    '[class*="comment-box"]', '[class*="reply-area"]', '[class*="replyArea"]',
    '[class*="discuss"]', '[class*="forum"]', 'form',
    '.j-editor-wrapper', '[class*="editor-textarea"]', '.editor-textarea', '.reply-editor',
    // 新版 UI
    '[class*="mooc-comment"]', '[class*="mooc-discuss"]', '[class*="mooc-reply"]',
    '[class*="mooc-comment__editor"]', '[class*="mooc-comment__input"]', '[class*="mooc-comment__submit"]'
  ],

  // 作者昵称所在节点 —— [来源 main.js:1031-1039]
  author: [
    // 新版论坛：昵称是 <a href="/mooc/learn/xxx/forum/personal?tid=..&uid=..">，类名全是 tailwind，只能靠 href 认
    'a[href*="forum/personal"]', 'a[href*="uid="]', '[data-forum-user]',
    '[class*="author"]', '[class*="nick"]', '[class*="avatar"]',
    '[class*="user-name"]', '[class*="userName"]', '[class*="username"]',
    '[class*="user"] [class*="name"]', '[class*="user"]',
    '.f-fl', 'a'
  ]
};

/** 发布按钮的文本：整串相等才算 —— [来源 main.js:1024 `submitText`] */
export const SUBMIT_TEXT = /^(发布|发表|回复|提交|发送|评论|发表回复|发布回复|提交回复|提交答案|发表评论|发布评论|确定)$/;

/** 输入框占位提示：看到这类文本当“空的” —— [来源 main.js:1026 `placeholderText`] */
export const PLACEHOLDER_TEXT = /请输入|说点什么|写下|来说两句|回复一下|发表你的|添加回复|写回复|期待你的|分享你的/;

/** 正文候选要排掉的类名 —— [来源 main.js:1028 `metaClass`] */
export const META_CLASS = /name|author|user|avatar|nick|time|date|like|praise|vote|agree|tool|oper|action/i;

/** 要从正文里剥掉的元信息类名（特意不含 tool|oper|action） —— [来源 main.js:1043 `noiseClass`] */
export const NOISE_CLASS = /author|avatar|nick|user-name|username|userName|time|date|like|praise|vote|agree/i;

/** 上游 CONFIG 里讨论相关的四个值 —— [来源 main.js:36-44] */
export const DISCUSS_LIMITS = {
  MAX_LEN: 200,        // 回复正文上限（超了从句子边界截断）
  MIN_LEN: 2,          // 比这更短的不当“答复”
  MAX_ITEMS: 300,      // 单个讨论最多解析多少个答复
  HISTORY_MAX: 300,    // 本地留痕最多多少条
  FILL_WAIT: 600       // 填入后到点发布之间的等待（给富文本框架同步）
};

/* ------------------------------------------------------------------ *
 * 1. 8 个依赖小工具（捷径包 §1.1：少了任何一个，正文提取就退化成“整层文本”）
 * ------------------------------------------------------------------ */

/**
 * 按选择器表找候选，去重 + 保持顺序。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1063-1075]
 */
export function collectCandidates(scope, selectors, limit = DISCUSS_LIMITS.MAX_ITEMS) {
  const out = [];
  const seen = [];
  for (let s = 0; s < selectors.length && out.length < limit; s++) {
    let found;
    try { found = scope.querySelectorAll(selectors[s]); } catch (_) { continue; }
    for (let i = 0; i < found.length && out.length < limit; i++) {
      if (seen.indexOf(found[i]) !== -1) continue;
      seen.push(found[i]);
      out.push(found[i]);
    }
  }
  return out;
}

/**
 * 只保留最外层：楼层里嵌套的子回复会被反复统计，也会让正文串成一大坨。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1078-1085]
 */
export function keepOutermost(els) {
  return els.filter(el => {
    for (let i = 0; i < els.length; i++) {
      if (els[i] !== el && els[i].contains(el)) return false;
    }
    return true;
  });
}

/**
 * 压空白并去零宽字符。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1087-1089]
 * 我们加了 U+200B–U+200F / U+FEFF / U+00A0（契约 §1.4.1 `norm()` 里那几个），
 * 否则正文比对会被不可见字符卡住。
 */
export function cleanText(s) {
  return String(s === null || s === undefined ? '' : s)
    // 零宽字符先换成普通空格再压，否则「a\u200bb」会粘成「ab」——正文比对要靠它
    .replace(/[\u200b-\u200f\ufeff\u00a0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 契约 §1.4.1 的 `norm()`：比对正文用（去掉所有空白与零宽字符） */
export function norm(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/[\s\u200b-\u200f\ufeff\u00a0]/g, '')
    .trim();
}

/** 是不是占位提示 —— [来源 main.js:1091-1093 `isPlaceholderText`] */
export function isPlaceholderText(t) {
  return !t || PLACEHOLDER_TEXT.test(t);
}

/**
 * 正文节点判定：作者名 / 时间 / 点赞条这些元信息不是正文，
 * 误取它们会把「张三 2026-10-11 12」当回复发出去。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1196-1200]
 */
export function looksLikeMeta(el) {
  const cls = (typeof el.className === 'string') ? el.className : '';
  if (META_CLASS.test(cls)) return true;
  return !!(el.closest && el.closest('time, [class*="time"], [class*="like"], [class*="praise"]'));
}

/**
 * 节点是否落在动作栏 / 元信息区里（昵称、时间、赞踩、举报都在那里）。
 * root 自己命中这类类名时不算 —— 否则整个楼层被判成动作栏就没得解析了。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1204-1212]（坑 1 的解药）
 */
export function inNoiseZone(node, root) {
  if (!node || !node.closest) return false;
  for (let i = 0; i < DISCUSS_SEL.noiseZone.length; i++) {
    let z;
    try { z = node.closest(DISCUSS_SEL.noiseZone[i]); } catch (_) { continue; }
    if (z && z !== root) return true;
  }
  return false;
}

/**
 * 去掉动作栏之后的整层文本。
 * 新版论坛的 textContent 是「正文 + 昵称 + 时间 + 0 0 评论(0) 举报」拼起来的，
 * 挨个片段剥容易卡在纯数字上，直接克隆一份把动作栏整块摘掉最干净。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1217-1227]
 */
export function textWithoutMeta(el) {
  let clone;
  try { clone = el.cloneNode(true); } catch (_) { return cleanText(el.textContent); }
  const sels = DISCUSS_SEL.noiseZone.join(',');
  let junk;
  try { junk = clone.querySelectorAll(sels); } catch (_) { junk = []; }
  for (const j of [].slice.call(junk)) {
    if (j.parentNode) j.parentNode.removeChild(j);
  }
  return cleanText(clone.textContent);
}

/**
 * 楼层里的元信息文本（昵称、头像替代文字、时间、点赞数），正文提取后要从文本里剥掉。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1232-1250]
 */
export function collectMetaTexts(item) {
  const out = [];
  let nodes = [];
  try { nodes = item.querySelectorAll('*'); } catch (_) { return out; }
  for (const el of [].slice.call(nodes)) {
    const tag = String(el.tagName || '').toUpperCase();
    const cls = (typeof el.className === 'string') ? el.className : '';
    const isMeta = tag === 'TIME' || tag === 'IMG' || tag === 'SVG' || tag === 'I'
      || NOISE_CLASS.test(cls)
      || /^(name|u-name|user-name|username|nick-name)$/i.test(cls)
      || inNoiseZone(el, item);
    if (!isMeta) continue;
    const t = cleanText(el.textContent);
    if (!t || t.length > 30) continue;          // 太长的多半是包裹层，不是元信息
    if (out.indexOf(t) === -1) out.push(t);
  }
  return out;
}

/**
 * 从文本里剥掉落在开头 / 结尾的元信息片段。只剥首尾，不动中间
 * —— 正文里出现「张三」是正常的，删掉反而改错了内容。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1254-1273]
 * 其中「纯数字跳过」这一条是上游踩过的坑：点赞数 / 楼层号是纯数字，剥了容易误伤正文。
 */
export function stripMetaText(text, metas = []) {
  let t = cleanText(text);
  let pass = 0;
  let changed = true;
  while (changed && pass++ < 10) {
    changed = false;
    for (let i = 0; i < metas.length && t; i++) {
      const m = cleanText(metas[i]);
      if (!m || m.length > 30) continue;
      if (/^\d+$/.test(m)) continue;            // 点赞数 / 楼层号是纯数字，剥了容易误伤正文
      if (t === m) { t = ''; changed = true; break; }
      if (t.indexOf(m) === 0) { t = cleanText(t.slice(m.length)); changed = true; break; }
      if (t.length > m.length && t.slice(t.length - m.length) === m) {
        t = cleanText(t.slice(0, t.length - m.length));
        changed = true;
        break;
      }
    }
  }
  return cleanText(t.replace(/^[：:，,、·•\-\u200b\s]+/, ''));
}

/**
 * 认作者昵称。只用于「这串字是昵称」的判断，不参与正文。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1276-1293]
 * 坑 5：新版的昵称是「312420030212软件2402王千硕」——学号打头，
 * 所以不能一看到数字开头就排除，能读出中文/字母就算昵称。
 *
 * [我们的微调] 本校探针（2026-12-14，cid=1322373681）看到的昵称是
 *   `<a href="#/learn/forumpersonal?uid=…" title="mooc35157783777862247">mooc35157783...</a>`
 * 可见文本被平台**省略号截断**，完整昵称在 `title` 上。上游只读 textContent，
 * 读出来是「mooc35157783...」，拿去和契约 §1.4.1 的 `currentUser` 比对永远对不上。
 * 所以这里先认 `title` / `aria-label`，读不到才退回 textContent。
 */
export function readAuthor(item) {
  for (const sel of DISCUSS_SEL.author) {
    let hit;
    try { hit = item.querySelectorAll(sel); } catch (_) { continue; }
    for (const el of [].slice.call(hit)) {
      const fromAttr = cleanText(
        (el.getAttribute && (el.getAttribute('title') || el.getAttribute('aria-label'))) || ''
      );
      const fromText = cleanText(el.textContent);
      // title 里常是完整昵称；textContent 可能是被截断的「mooc35157783...」
      const candidates = [fromAttr, fromText].filter(Boolean);
      for (const t of candidates) {
        if (!t || t.length > 30) continue;
        if (/\.\.\.$|…$/.test(t)) continue;                 // 省略号截断的不算可归属昵称
        if (/^\d+$/.test(t)) continue;                      // 楼层号、纯数字学号
        if (/^\d{4}\s*[-/.年]\s*\d{1,2}/.test(t)) continue;  // 日期
        if (isPlaceholderText(t)) continue;
        if (!/[\u4e00-\u9fa5a-zA-Z]/.test(t)) continue;      // 能读出中文/字母才算昵称
        return t;
      }
    }
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * 2. 正文提取（捷径包第 4 步是精华）
 * ------------------------------------------------------------------ */

/**
 * 在一条楼层里挑正文：先按区块排掉动作栏（`inNoiseZone`），再按候选找最长正文。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1295-1333]
 * 返回 `{ text, author, viaContent }`；挑不出返回 null。
 */
export function pickContent(el) {
  const metas = collectMetaTexts(el);
  const author = readAuthor(el);
  const cands = collectCandidates(el, DISCUSS_SEL.content, 40);
  const viable = [];

  for (const c of cands) {
    // 动作栏里的 p / span 也是 text-sm、也够长，必须按区块挡掉，
    // 否则命中的就是「昵称 + 时间」那一条 —— [来源 main.js:1302-1304]
    if (inNoiseZone(c, el)) continue;
    if (looksLikeMeta(c)) continue;
    const raw = cleanText(c.textContent);
    if (!raw || raw.length > 1500) continue;
    if (isPlaceholderText(raw)) continue;
    const t = stripMetaText(raw, metas);
    if (t.length < DISCUSS_LIMITS.MIN_LEN) continue;  // 剥完还没昵称长，就不是正文
    if (isPlaceholderText(t)) continue;
    if (author && t === author) continue;             // 候选就是昵称本身
    viable.push(t);
  }

  if (viable.length > 0) {
    // 取最长的：同一层里可能有摘要、折叠态之类的短副本 —— [来源 main.js:1316-1322]
    let best = viable[0];
    for (let s = 1; s < viable.length; s++) if (viable[s].length > best.length) best = viable[s];
    return { text: best, viaContent: true, author };
  }

  // 没有正文型子节点：退到整层文本，但先把动作栏整块摘掉，再剥首尾元信息
  // —— 否则发出去的就是一句「张三 2026-10-31 23:48」。 [来源 main.js:1325-1331]
  const selfText = stripMetaText(textWithoutMeta(el), metas);
  if (selfText.length >= DISCUSS_LIMITS.MIN_LEN && selfText.length <= 1500
    && !isPlaceholderText(selfText) && (!author || selfText !== author)) {
    return { text: selfText, viaContent: false, author };
  }
  return null;
}

/** 点赞数：取「属性优先、文本兜底、多条取最大」；认不出来返回 null（不是 0）—— [来源 main.js:1112-1130] */
export function readLikeCount(item) {
  const firstNumberInText = t => { const m = String(t || '').match(/\d+/); return m ? parseInt(m[0], 10) : null; };
  const readAttrNumber = (el, attrs) => {
    for (const a of attrs) {
      const v = el.getAttribute ? el.getAttribute(a) : null;
      if (!v) continue;
      const n = parseFloat(v);
      if (!isNaN(n)) return n;
    }
    return null;
  };
  // 新版论坛：赞数就是「赞同」按钮的文本，比按类名猜可靠得多
  let agree = null;
  try { agree = item.querySelector('[aria-label="赞同"], [aria-label="赞"]'); } catch (_) { agree = null; }
  if (agree) {
    const n = firstNumberInText(agree.textContent);
    if (n !== null) return n;
  }
  const els = collectCandidates(item, DISCUSS_SEL.like, 30);
  let best = null;
  for (const el of els) {
    let n = readAttrNumber(el, ['data-count', 'data-num', 'data-number', 'data-like', 'data-praise', 'data-total']);
    if (n === null) n = readAttrNumber(el, ['title', 'aria-label']);
    if (n === null) n = firstNumberInText(el.textContent);
    if (n === null || isNaN(n)) continue;
    if (best === null || n > best) best = n;
  }
  return best;
}

/** 时间文本 → 毫秒；解析不出来返回 null（上层退化成按页面顺序）—— [来源 main.js:1133-1163] */
export function parseTimeToMs(text) {
  const s = cleanText(text);
  if (!s) return null;
  const now = Date.now();
  let m = s.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10),
      parseInt(m[4] || '0', 10), parseInt(m[5] || '0', 10), parseInt(m[6] || '0', 10)).getTime();
  }
  m = s.match(/(\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (m) {
    const mo = parseInt(m[1], 10), d = parseInt(m[2], 10);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      const dt = new Date(new Date().getFullYear(), mo - 1, d, parseInt(m[3] || '0', 10), parseInt(m[4] || '0', 10));
      if (dt.getTime() > now + 86400000) dt.setFullYear(dt.getFullYear() - 1);
      return dt.getTime();
    }
  }
  m = s.match(/(\d+)\s*(秒|分钟|分|小时|天|周|个月|月)前/);
  if (m) {
    const unit = { 秒: 1000, 分钟: 60000, 分: 60000, 小时: 3600000, 天: 86400000, 周: 604800000, 个月: 2592000000, 月: 2592000000 };
    return now - parseInt(m[1], 10) * (unit[m[2]] || 0);
  }
  if (/刚刚|刚才/.test(s)) return now;
  if (/昨天/.test(s)) return now - 86400000;
  if (/前天/.test(s)) return now - 2 * 86400000;
  return null;
}

/**
 * 时间信息。新版论坛把时间放在 <span class="text-xs text-neutral-400"> 里，
 * 类名里既没有 time 也没有 date，只能按文本形态认。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1165-1192]
 */
export function readTimeInfo(item) {
  const els = collectCandidates(item, DISCUSS_SEL.time, 20);
  let firstText = '';
  for (const el of els) {
    const attr = el.getAttribute ? el.getAttribute('datetime') : null;
    if (attr) {
      const fromAttr = parseTimeToMs(attr);
      if (fromAttr !== null) return { text: cleanText(el.textContent) || attr, ts: fromAttr };
    }
    const t = cleanText(el.textContent);
    if (!t) continue;
    if (!firstText) firstText = t;
    const ts = parseTimeToMs(t);
    if (ts !== null) return { text: t, ts };
  }
  let all = [];
  try { all = item.querySelectorAll('span, a, div, p, time, small, em'); } catch (_) { all = []; }
  const arr = [].slice.call(all);
  for (let k = 0; k < arr.length && k < 80; k++) {
    const tx = cleanText(arr[k].textContent);
    if (!tx || tx.length > 30) continue;
    if (!/20\d{2}\s*[年/.-]|\d{1,2}月\d{1,2}日|刚刚|分钟前|小时前|昨天/.test(tx)) continue;
    const tms = parseTimeToMs(tx);
    if (tms !== null) return { text: tx, ts: tms };
  }
  return { text: firstText, ts: null };
}

/**
 * 元信息锚点：正文节点自己读不到作者时，往上找**唯一**一个作者所在的祖先。
 *
 * [我们的微调] 上游没有这一步。本校探针（2026-12-14，cid=1322373681）的 SPOC 版式是：
 *   div.m-detailInfoItem
 *     ├─ div.f-richEditorText.j-content   ← 命中 itemSelectors 的“正文节点”
 *     └─ div.bar  → div.j-name(a[title]) / div.j-time / p.j-num(title="0")
 * 也就是说**昵称/时间/赞数在正文节点的兄弟里**，`readAuthor(正文节点)` 永远是空。
 * 直接照搬，`authorOK` 会退化成恒真、`ts` 恒为 null（排序退化成页面顺序）。
 *
 * 约束（宁可漏认，不可乱认）：
 *   1. 只往上找 ≤3 层；
 *   2. 那层里**必须只有一个**作者候选，多个就停（否则会抓到整页第一个昵称）；
 *   3. 只用于读 author / ts / likes，**不参与正文**（正文仍取自原节点）。
 * 返回 `{ el, climbed }`；climbed=false 表示原节点就够了。
 */
/** 严选作者选择器：去掉 authorSelectors 末尾的 `.f-fl` / `a` 两条兜底
 *  （它们会命中赞数、时间等一堆兄弟节点，拿来判“唯一作者”必然误判）。 */
export const STRONG_AUTHOR_SEL = DISCUSS_SEL.author.filter(s => s !== '.f-fl' && s !== 'a');

export function findMetaAnchor(el) {
  const countAuthors = node => {
    let n = 0;
    for (const sel of STRONG_AUTHOR_SEL) {
      let hit = [];
      try { hit = node.querySelectorAll(sel); } catch (_) { continue; }
      if (hit.length > n) n = hit.length;
    }
    return n;
  };
  if (!el) return { el, climbed: false };
  if (readAuthor(el)) return { el, climbed: false };
  let node = el;
  for (let up = 0; up < 3; up++) {
    node = node && node.parentElement;
    if (!node) break;
    const n = countAuthors(node);
    if (n === 0) continue;              // 这层还没有昵称，再往上
    if (n === 1) {
      // 唯一作者 + 必须真能读出昵称，才认这一层
      if (readAuthor(node)) return { el: node, climbed: true };
      break;
    }
    break;                              // >1：这层是列表/页面级容器，认了会错
  }
  return { el, climbed: false };
}

/**
 * 单条楼层 → 结构化记录。strict 时要求必须命中正文节点（整页兜底模式用）。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1337-1352]
 * [我们的微调] 元信息改走 `findMetaAnchor`（见上），正文仍只取自 `el`。
 */
export function parseReplyItem(el, index, strict) {
  const content = pickContent(el);
  if (!content) return null;
  if (strict && !content.viaContent) return null;
  const anchor = findMetaAnchor(el);
  const metaEl = anchor.climbed ? anchor.el : el;
  const author = content.author || (anchor.climbed ? readAuthor(metaEl) : '');
  const time = readTimeInfo(metaEl);
  return {
    el,
    index,
    text: content.text,
    author: author || '',
    likes: readLikeCount(metaEl),
    timeText: time.text,
    ts: time.ts,
    viaContent: content.viaContent,
    metaClimbed: anchor.climbed
  };
}

/**
 * 解析全部楼层：**取「解析条数最多」的容器，不是第一个命中的**。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1354-1416]
 * 上游踩过的坑：新版论坛里 forum-* 的包裹层很多，先命中的可能只是某条回复的卡片，
 * 只认第一个会漏掉同页其余楼层。
 * @param {Document} doc
 */
export function parseReplyItems(doc) {
  const lists = collectCandidates(doc, DISCUSS_SEL.list, 40);
  let best = null;
  for (const list of lists) {
    const raw = keepOutermost(collectCandidates(list, DISCUSS_SEL.item, DISCUSS_LIMITS.MAX_ITEMS));
    const items = [];
    for (const r of raw) {
      const it = parseReplyItem(r, items.length, false);
      if (it) items.push(it);
    }
    if (items.length > 0 && (!best || items.length > best.items.length)) {
      const cls = typeof list.className === 'string' ? list.className : '';
      best = { items, listEl: list, viaList: true, cls };
      if (items.length >= 8) break;   // 已经够多，不必再试后面的容器
    }
  }
  if (best) return best;

  // 容器全没命中：整页兜底，此时必须命中正文节点才算数
  const fallback = keepOutermost(collectCandidates(doc, DISCUSS_SEL.item, DISCUSS_LIMITS.MAX_ITEMS));
  const items = [];
  for (const f of fallback) {
    const it = parseReplyItem(f, items.length, true);
    if (it) items.push(it);
  }
  // 最后一招：按“点赞/投票元素”反查楼层。新版 UI 若改了楼层类名，
  // 只要点赞图标还在，就能兜住大部分版式 —— [来源 main.js:1388-1414]
  if (items.length === 0) {
    const votes = doc.querySelectorAll('[class*="vote"], [class*="like"], [class*="zan"], [class*="praise"], [class*="thumb"], .j-icon-up');
    const seenFloor = [];
    for (const v of [].slice.call(votes)) {
      if (items.length >= DISCUSS_LIMITS.MAX_ITEMS) break;
      if (!visible(v)) continue;
      let floor = null;
      if (v.closest) {
        floor = v.closest('article, li')
          || v.closest('[class*="reply-item"], [class*="comment-item"], [class*="post-item"], [class*="floor"], [class*="reply-card"]')
          || v.closest('[class*="reply"], [class*="comment"], [class*="post"], [class*="discuss"]');
      }
      if (!floor || seenFloor.indexOf(floor) !== -1) continue;
      // 命中的是动作栏本身（而不是楼层）就直接跳过
      const floorCls = typeof floor.className === 'string' ? floor.className : '';
      if (/actions|toolbar|meta|footer/i.test(floorCls)) continue;
      const it = parseReplyItem(floor, items.length, true);
      if (it) { seenFloor.push(floor); items.push(it); }
    }
  }
  return { items, listEl: null, viaList: false };
}

/** 可见性判定（上游 isVisible 的最小实现；happy-dom 下 getClientRects 被桩住也能用） */
export function visible(el) {
  if (!el || !el.getClientRects) return false;
  if (typeof el.getClientRects === 'function' && el.getClientRects().length) return true;
  return false;
}

/* ------------------------------------------------------------------ *
 * 3. 挑来源 / 截断
 * ------------------------------------------------------------------ */

/**
 * 按来源挑一条：最新 / 点赞最多。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1419-1451]
 * 契约没要求，先用「最新」（捷径包 §1 第 7 步）。
 */
export function pickSourceReply(items, source = 'latest') {
  if (!items || items.length === 0) return null;
  const byNewest = (a, b) => {
    const ta = a.ts === null || a.ts === undefined ? -Infinity : a.ts;
    const tb = b.ts === null || b.ts === undefined ? -Infinity : b.ts;
    if (ta !== tb) return tb - ta;
    return b.index - a.index;
  };
  if (source === 'liked') {
    const liked = items.filter(it => it.likes !== null && it.likes > 0);
    if (liked.length === 0) {
      return { item: items.slice().sort(byNewest)[0], note: '本页没解析到点赞数，已退回「最新答复」' };
    }
    liked.sort((a, b) => (b.likes !== a.likes ? b.likes - a.likes : byNewest(a, b)));
    return { item: liked[0], note: `取自点赞最多的答复（${liked[0].likes} 个赞）` };
  }
  const sorted = items.slice().sort(byNewest);
  const anyTs = sorted.some(it => it.ts !== null && it.ts !== undefined);
  return {
    item: sorted[0],
    note: anyTs ? '取自时间最新的答复' : '没能解析出楼层时间，按页面顺序取最后一条'
  };
}

/**
 * 超长就截到句子边界 —— 整段照搬既显眼，又容易撞上站点字数上限。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1454-1466]
 */
export function clipReplyText(s, max = DISCUSS_LIMITS.MAX_LEN) {
  const t = cleanText(s);
  if (t.length <= max) return t;
  let cut = t.slice(0, max);
  let idx = -1;
  for (const mark of ['。', '！', '？', '；', '. ', '! ', '? ']) {
    const p = cut.lastIndexOf(mark);
    if (p > idx) idx = p;
  }
  if (idx > max * 0.4) cut = cut.slice(0, idx + 1);
  return cut;
}

/* ------------------------------------------------------------------ *
 * 4. 编辑器 / 发布按钮（捷径包第 8、10 步）
 * ------------------------------------------------------------------ */

/** 编辑器「空的」＝ 没内容，或只有占位提示 —— [来源 main.js:1481-1487] */
function isEmptyEditor(el) {
  const tag = String(el.tagName || '').toUpperCase();
  const v = (tag === 'TEXTAREA' || tag === 'INPUT') ? (el.value || '') : (el.textContent || '');
  const v2 = cleanText(v);
  if (!v2) return true;
  return isPlaceholderText(v2);
}

/**
 * 这个元素**真的能写字**吗（编辑器候选的最终闸门）。
 *
 * [我们的微调] 上游的 `isEditable` 只看 getClientRects，于是 Quill 的
 * `.ql-clipboard`（`contenteditable=true`、`position:absolute;left:-100000px;width:0;height:0`）
 * 会被当成“第一个可编辑元素”——把字打进剪贴板容器里，点发布时正文是空的。
 * 本校讨论页用的就是 Quill（探针 2026-12-14：`.ql-editor.ql-blank` + `.ql-clipboard`），
 * 所以这里加两道：**按类名排除 clipboard**、**尺寸过小的不算**（宁可找不到，也不写错地方）。
 */
export function plausibleEditor(el) {
  if (!el || !visible(el)) return false;
  const cls = typeof el.className === 'string' ? el.className : '';
  if (/ql-clipboard/i.test(cls)) return false;
  if (el.getBoundingClientRect) {
    let r = null;
    try { r = el.getBoundingClientRect(); } catch (_) { r = null; }
    if (r && (Number(r.width) || 0) < 8 && (Number(r.height) || 0) < 8) return false;
  }
  return true;
}

/** 页面内也能用：挑一个真的能写字的编辑器（先在回复区作用域，找不到才全页） */
export function pickEditorInPage(doc) {
  const root = doc || document;
  const sel = 'textarea, input[type="text"], [contenteditable]';
  const eq = el => {
    if (!plausibleEditor(el)) return false;
    if (el.disabled || el.readOnly) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' && String(el.type || '').toLowerCase() !== 'text') return false;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
    const ce = el.getAttribute ? el.getAttribute('contenteditable') : null;
    return ce !== null && ce !== 'false';
  };
  // ① SPOC / 新版：优先 .ql-editor（Quill 真身）
  let ql = [];
  try { ql = [].slice.call(root.querySelectorAll('.ql-editor')); } catch (_) { ql = []; }
  for (const el of ql) if (eq(el) && isEmptyEditor(el)) return el;
  // ② 回复区作用域
  for (const s of DISCUSS_SEL.editorScope) {
    let scopes = [];
    try { scopes = [].slice.call(root.querySelectorAll(s)); } catch (_) { continue; }
    for (const sc of scopes) {
      let els = [];
      try { els = [].slice.call(sc.querySelectorAll(sel)); } catch (_) { continue; }
      for (const el of els) if (eq(el) && isEmptyEditor(el)) return el;
    }
  }
  // ③ 全页兜底
  let all = [];
  try { all = [].slice.call(root.querySelectorAll(sel)); } catch (_) { all = []; }
  for (const el of all) if (eq(el) && isEmptyEditor(el)) return el;
  return null;
}

function isEditable(el) {
  if (!el || !visible(el)) return false;
  if (el.disabled || el.readOnly) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return String(el.type || '').toLowerCase() === 'text';
  const ce = el.getAttribute ? el.getAttribute('contenteditable') : null;
  return ce !== null && ce !== 'false';
}

function findEditorsIn(scope) {
  const out = [];
  let els = [];
  try { els = scope.querySelectorAll('textarea, input[type="text"], [contenteditable]'); } catch (_) { return out; }
  for (const el of [].slice.call(els)) {
    if (plausibleEditor(el) && isEditable(el) && isEmptyEditor(el)) out.push(el);
  }
  return out;
}

/**
 * 找回复输入框：**先在回复区作用域里找，找不到才全页**；SPOC 先认 `.ql-editor`。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1501-1516]
 * 顺序很重要：页面上可能有搜索框、笔记框等其它可编辑区，直接全页扫第一个输入框会写错地方。
 * @param {Document} doc
 * @param {{spoc?:boolean}} [opts]
 */
export function findReplyEditor(doc, opts = {}) {
  if (opts.spoc) {
    const ql = doc.querySelector('.ql-editor');
    if (ql && plausibleEditor(ql) && isEditable(ql) && isEmptyEditor(ql)) return ql;
  }
  const scopes = collectCandidates(doc, DISCUSS_SEL.editorScope, 40);
  for (const s of scopes) {
    const found = findEditorsIn(s);
    if (found.length > 0) return found[0];
  }
  const found = findEditorsIn(doc);
  return found.length > 0 ? found[0] : null;
}

/** 在一个作用域里找发布按钮（文本整串相等、可见、未禁用） —— [来源 main.js:1572-1583] */
function findButtonIn(scope) {
  if (!scope || !scope.querySelectorAll) return null;
  let els = [];
  try { els = scope.querySelectorAll('button, a, div[role="button"], input[type="submit"], span[role="button"]'); } catch (_) { return null; }
  for (const el of [].slice.call(els)) {
    if (!visible(el) || el.disabled) continue;
    const t = cleanText(el.textContent || el.value || '');
    if (!t || t.length > 6) continue;
    if (SUBMIT_TEXT.test(t)) return el;
  }
  return null;
}

/** 按钮是否落在某个楼层里（坑 2 的解药） —— [来源 main.js:1585-1591] */
export function insideAnyItem(el, items) {
  if (!items) return false;
  for (const it of items) {
    if (it.el && it.el.contains(el)) return true;
  }
  return false;
}

/**
 * 找发布按钮：**从编辑器往上爬 6 层找**；全页兜底时**跳过落在楼层内的按钮**
 * （那通常是楼层自己的「回复」小链接）。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1546-1570]
 *
 * [我们的微调] 上游爬到 body/html 时，`findButtonIn(document)` 会把**整页第一个**匹配按钮返回，
 * 楼层的「回复」小链接正好可能排在前面——等于绕过了 `insideAnyItem` 这道解药（坑 2）。
 * 所以这里改成：爬到 body/html 就等于“没爬上去”，直接进全页兜底分支，让 `insideAnyItem` 生效。
 * 这也是契约 §4 M3 第 5 步「排除楼层内『回复』」的字面要求。
 */
export function findSubmitButton(doc, editor, items = [], opts = {}) {
  // SPOC 的发布按钮是 .j-edit-btn / .editbtn，文字不一定是「发布」
  // [来源 main.js:1548-1551] [本校实测 2026-12-14：<a class="j-edit-btn editbtn ...">发表回复</a>]
  const spocBtn = doc.querySelector('.j-edit-btn, .editbtn');
  if (spocBtn && visible(spocBtn) && !spocBtn.disabled) return spocBtn;
  let scope = editor;
  let up = 0;
  while (scope && up < 6 && scope !== doc && scope !== (doc.body || null) && scope !== (doc.documentElement || null)) {
    const btn = findButtonIn(scope);
    if (btn) return btn;
    scope = scope.parentElement;
    up++;
  }
  let all = [];
  try { all = doc.querySelectorAll('button, a, div[role="button"], input[type="submit"], span[role="button"]'); } catch (_) { return null; }
  // 多个候选时取“最具体”的（「发表回复」优先于楼层的「回复」），不取 DOM 里第一个
  const cands = [];
  for (const el of [].slice.call(all)) {
    if (!visible(el) || el.disabled) continue;
    const t = cleanText(el.textContent || el.value || '');
    if (!t || t.length > 6) continue;
    if (!SUBMIT_TEXT.test(t)) continue;
    if (insideAnyItem(el, items)) continue;
    cands.push({ el, t });
  }
  cands.sort((a, b) => b.t.length - a.t.length);
  return cands.length ? cands[0].el : null;
}

/* ------------------------------------------------------------------ *
 * 5. 纯函数：完成信号（契约 §1.4.1 `discuss_ok`）
 * ------------------------------------------------------------------ */

/**
 * 楼层快照。字段与契约 §1.4.1 的 `S = { url, cid, count, floors }` 完全一致。
 * 注意：**这里没有 learned，也没有「已参与」**——契约明令它们不在表达式里。
 */
export function computeFloorSnapshot({ url = '', cid = '', items = [], submittedText = '' } = {}) {
  const floors = items.map((it, i) => ({
    id: it.id || '',
    index: Number.isInteger(it.index) ? it.index : i,
    author: it.author || '',
    text: it.text || '',
    at: it.ts || null
  }));
  // `已参与` 只写进 value.weak，不能单独判 ok（契约 §1.4.1）
  const engaged = floors.some(f => /已参与/.test(f.text));
  return {
    url,
    cid,
    count: floors.length,
    maxIndex: floors.length ? Math.max(...floors.map(f => f.index)) : -1,
    ids: floors.map(f => f.id).filter(Boolean),
    floors,
    submittedHash: hashOf(submittedText),
    weak: { engaged }   // 辅助信号：只记录，不参与判定
  };
}

/** 简单稳定哈希（只为证据里能对上「提交的是哪段」，不做安全用途） */
export function hashOf(s) {
  const t = norm(s);
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return 'h' + h.toString(16);
}

/**
 * 新增楼层：有 id 按 id 差集，无 id 按 index > before.maxIndex。
 * 契约 §1.4.1：
 *   newFloors = after.floors.filter(f => f.id ? !before.ids.has(f.id) : f.index > before.maxIndex)
 */
export function computeNewFloors(before, after) {
  if (!after || !Array.isArray(after.floors)) return [];
  const ids = new Set(((before && before.ids) || []).filter(Boolean));
  const maxIndex = before && Number.isInteger(before.maxIndex) ? before.maxIndex : -1;
  return after.floors.filter(f => (f.id ? !ids.has(f.id) : f.index > maxIndex));
}

/**
 * `discuss_ok`（契约 §1.4.1）：
 *   discuss_ok = newFloors.length > 0
 *             AND count(newFloors, hit) === 1
 *             AND authorOK(theOnlyHit)
 * **表达式里不得出现 `learned` 或 `已参与`**（断言 C9）。
 * @param {{before?:any, after?:any, submittedText?:string, currentUser?:string|null}} [p]
 * @returns {{ok:boolean, reason?:string, newFloors:Array, hit?:any, hits?:Array}}
 */
export function discussOk({ before, after, submittedText = '', currentUser = null } = {}) {
  const newFloors = computeNewFloors(before, after);
  const want = norm(submittedText);
  if (newFloors.length === 0) return { ok: false, reason: 'no-new-floor', newFloors };
  if (!want) return { ok: false, reason: 'no-submitted-text', newFloors };
  const hits = newFloors.filter(f => norm(f.text).includes(want));
  if (hits.length === 0) return { ok: false, reason: 'no-new-floor', newFloors, hits };
  if (hits.length > 1) return { ok: false, reason: 'ambiguous-floor', newFloors, hits };
  const theOnlyHit = hits[0];
  const currentUserKnown = !!currentUser;
  const authorOK = !currentUserKnown || !theOnlyHit.author || theOnlyHit.author === currentUser;
  if (!authorOK) return { ok: false, reason: 'author-mismatch', newFloors, hits, hit: theOnlyHit };
  return { ok: true, newFloors, hit: theOnlyHit, hits };
}

/**
 * 页面级判定：是不是讨论页（捷径包第 1 步 / 上游 hasDiscussion）。
 * [来源 weiy02/ChinaMOOC-Auto v2.1.3 · MIT · main.js:1721-1728]
 * 「有回复列表容器 或 有多行输入框」两个判据；**不把单行 input 算进去**
 * —— 搜索框、筛选框满页都是，算上会几乎永远为真。
 */
export function hasDiscussion(doc) {
  if (collectCandidates(doc, DISCUSS_SEL.list, 10).length > 0) return true;
  const els = doc.querySelectorAll('textarea, [contenteditable="true"]');
  for (const el of [].slice.call(els)) if (visible(el)) return true;
  return false;
}

/**
 * 发布前姿态判定（坑 3）：编辑器没展开时先点一下再找。
 * 契约失败四类 R：编辑器未展开 → 原地重试 1 次（不重复发）。
 * 这里只给决策，动作由端口做。
 */
export function decidePublish({ editor, submit, text, hasThread }) {
  if (!text || !norm(text)) return { action: 'refuse', reason: 'no-strategy-text' };   // 端口不编造内容
  if (!editor) return { action: 'probe-editor', reason: 'no-editor' };
  if (!submit) return { action: 'refuse', reason: 'no-publish-button' };
  if (!hasThread) return { action: 'refuse', reason: 'no-thread' };
  return { action: 'publish' };
}

/* ------------------------------------------------------------------ *
 * 6. 端口（createDiscussPorts）—— 唯一 IO 边界
 * ------------------------------------------------------------------ */

/** 在页面里跑：取楼层快照（只读）。返回 JSON 字符串。 */
export const FLOOR_SNAPSHOT_JS = `(function () {
  const SELS = ${JSON.stringify(DISCUSS_SEL)};
  const LIMITS = ${JSON.stringify(DISCUSS_LIMITS)};
  /* 以下函数体逐字来自 packages/site-icourse163/discuss.mjs 的同名导出（打包进页面用） */
  const collectCandidates = ${collectCandidates.toString()};
  const keepOutermost = ${keepOutermost.toString()};
  const cleanText = ${cleanText.toString()};
  const isPlaceholderText = ${isPlaceholderText.toString()};
  const looksLikeMeta = ${looksLikeMeta.toString()};
  const inNoiseZone = ${inNoiseZone.toString()};
  const textWithoutMeta = ${textWithoutMeta.toString()};
  const collectMetaTexts = ${collectMetaTexts.toString()};
  const stripMetaText = ${stripMetaText.toString()};
  const readAuthor = ${readAuthor.toString()};
  const pickContent = ${pickContent.toString()};
  const readLikeCount = ${readLikeCount.toString()};
  const parseTimeToMs = ${parseTimeToMs.toString()};
  const readTimeInfo = ${readTimeInfo.toString()};
  const STRONG_AUTHOR_SEL = ${JSON.stringify(STRONG_AUTHOR_SEL)};
  const findMetaAnchor = ${findMetaAnchor.toString()};
  const parseReplyItem = ${parseReplyItem.toString()};
  const parseReplyItems = ${parseReplyItems.toString()};
  const visible = ${visible.toString()};
  const META_CLASS = ${META_CLASS.toString()};
  const NOISE_CLASS = ${NOISE_CLASS.toString()};
  const SUBMIT_TEXT = ${SUBMIT_TEXT.toString()};
  const PLACEHOLDER_TEXT = ${PLACEHOLDER_TEXT.toString()};
  const DISCUSS_SEL = SELS;
  const DISCUSS_LIMITS = LIMITS;
  const parsed = parseReplyItems(document);
  // 给每条楼层打标：发布按钮的“全页兜底”要靠它排除楼层内的「回复」小链接。
  // [我们的微调] 上游的 insideAnyItem 用楼层**元素身份**判断；本校楼层是 .f-richEditorText，
  // 而「回复」链接在兄弟节点 .bar 里，身份判断拦不住 —— 只能靠祖先上有这个标记。
  try {
    parsed.items.forEach((it, i) => {
      if (it && it.el && it.el.setAttribute) it.el.setAttribute('data-b2-floor', String(i));
    });
  } catch (_) {}
  const hashParam = k => (new URLSearchParams((location.hash.split('?')[1] || '')).get(k) || '');
  return JSON.stringify({
    url: location.href,
    /* 本校实测（2026-12-14）：任务行 cid 1322373681 打开后 URL 是
       #/learn/content?type=detail&id=1279515655&cid=1322373681 —— 所以**任务 cid 在 cid 参数**，
       id 参数是知识点 id。这里优先报 cid，读不到才退回 id。 */
    cid: hashParam('cid') || hashParam('id') || '',
    kpId: hashParam('id') || '',
    count: parsed.items.length,
    viaList: parsed.viaList,
    listCls: parsed.cls || '',
    floors: parsed.items.map((it, i) => ({
      id: it.el && it.el.getAttribute ? (it.el.getAttribute('data-floor-id') || it.el.getAttribute('data-id') || '') : '',
      index: i,
      author: it.author || '',
      text: it.text || '',
      at: it.ts || null,
      likes: it.likes
    }))
  });
})()`;

/**
 * 讨论端口
 * @param {any} cdp  cdp.mjs 的连接对象（send/ev/waitFor/clickText）
 * @param {{text?:string|((ctx:object)=>string), source?:'latest'|'liked', log?:Function,
 *          base?:string, currentUser?:string|null, waitNewFloorMs?:number, pace?:number,
 *          probeWaitMs?:number, safety?:any, safetyGate?:any, gate?:any, permit?:any,
 *          permitOk?:any, requirePermit?:boolean, permitStore?:any, permitAction?:string,
 *          permitTaskKey?:(task:object)=>string}} [opts]
 *
 * `text` 是**策略层给的正文**，端口一个字都不改、不编造（契约 §1.4.1 / M3 第 4 步）。
 */
export function createDiscussPorts(cdp, {
  text,
  source = 'latest',
  log = () => {},
  base,
  currentUser = null,
  waitNewFloorMs = 15000,
  pace = 0,
  probeWaitMs = 600,
  safety,
  safetyGate,
  gate,
  permit,
  permitOk,
  // opt-in 一次性 Permit：默认不要求；不传 requirePermit/permitStore 时行为完全不变。
  requirePermit = false,
  permitStore,
  permitAction,
  permitTaskKey
} = {}) {
  if (typeof requirePermit !== 'boolean') {
    throw new TypeError(`requirePermit 只接受 boolean（收到 ${JSON.stringify(requirePermit)}）`);
  }
  if (permitAction !== undefined && (typeof permitAction !== 'string' || !permitAction.trim())) {
    throw new TypeError(`permitAction 只接受非空字符串（收到 ${JSON.stringify(permitAction)}）`);
  }
  if (permitTaskKey !== undefined && typeof permitTaskKey !== 'function') {
    throw new TypeError(`permitTaskKey 只接受函数（收到 ${JSON.stringify(typeof permitTaskKey)}）`);
  }
  const permitEnabled = requirePermit === true;
  const permitActionValue = permitAction !== undefined ? permitAction : DISCUSS_PERMIT_ACTION;
  const permitTaskKeyOf = permitTaskKey || discussPermitTaskKey;
  const BASE_URL = base || (cdp && cdp.base) || '';
  const last = { before: null, submittedText: '', after: null, published: false };
  const safetyGateImpl = safety || safetyGate || gate || createSafetyGate({
    log: ev => { if (ev && ev.type === 'safety.blocked') log(`    安全联锁拒绝（${ev.ruleId}）：${ev.reason}`); }
  });

  const pause = () => (pace > 0 ? new Promise(r => setTimeout(r, pace)) : Promise.resolve());

  /** IL-07：动作前页面身份核验；旧假 cdp 没有 pageIdentity() 时跳过（保持离线测试形状）。 */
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
      return { ok: false, pageVerified: false, ruleId: decision.ruleId, reason: decision.reason, detail: v.reason };
    }
    return { ok: true, pageVerified: true, reason: v.reason };
  }

  /**
   * IL-10：高风险动作须有人工许可。默认许可语义见报告：
   * 生产入口（CLI）已用显式 --live 做过人工门，因此默认 permitOk=true 以保持既有 --live 行为；
   * 调用方可注入 permit / permitOk=false 收紧。未显式放宽任何东西。
   * opt-in requirePermit=true 时：先只读检查一次性 PermitStore，有效才放行；
   * 真正的 consume 在页面身份核验之后、任何写入/点击之前。
   */
  function highRiskDecision(task) {
    if (permitEnabled) {
      let key = '';
      try { key = permitTaskKeyOf(task); } catch (_) { key = ''; }
      const taskKey = typeof key === 'string' ? key.trim() : '';
      if (!taskKey) {
        log(`    discuss.publish：Permit taskKey 无效，拒绝发布（action=${permitActionValue}）`);
        return { allow: false, ruleId: 'IL-10', reason: 'Permit taskKey 无效' };
      }
      const checked = checkDiscussPermit(permitStore, { action: permitActionValue, taskKey });
      if (!checked.ok) {
        log(`    discuss.publish：缺少有效 Permit（${checked.reason}），拒绝发布（action=${permitActionValue}，taskKey=${taskKey}）`);
        return { allow: false, ruleId: 'IL-10', reason: `缺少有效 Permit（${checked.reason}）` };
      }
      const decision = safetyGateImpl.guard(ACTIONS.HIGH_RISK, { permitOk: true, permit: checked.permit, task });
      return { ...decision, __permit: { action: permitActionValue, taskKey, id: checked.permit.id || '' } };
    }
    const ok = resolveHighRiskPermit({ permitOk, permit, defaultPermitOk: true });
    return safetyGateImpl.guard(ACTIONS.HIGH_RISK, { permitOk: ok, task });
  }

  /** 真鼠标点一个元素（CDP，不走页面 .click()） */
  async function realClick(selectorExpr) {
    const box = await cdp.ev(`(() => {
      const el = ${selectorExpr};
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) });
    })()`);
    if (!box || typeof box !== 'string') return false;
    let p;
    try { p = JSON.parse(box); } catch (_) { return false; }
    if (!p.w || !p.h) return false;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    return true;
  }

  /** 取一次楼层快照（只读） */
  async function snapshot() {
    const raw = await cdp.ev(FLOOR_SNAPSHOT_JS);
    if (typeof raw !== 'string' || !raw.trim().startsWith('{')) {
      // 结构不符 → 抛错（契约 §2.3：结构错误不许伪装成 mismatch / ok）
      throw new Error('讨论楼层快照读不出（页面内快照没有返回 JSON）：' + String(raw).slice(0, 160));
    }
    const s = JSON.parse(raw);
    const floors = Array.isArray(s.floors) ? s.floors : [];
    return {
      url: s.url || '',
      cid: s.cid || '',
      count: Number(s.count) || floors.length,
      maxIndex: floors.length ? Math.max(...floors.map(f => Number(f.index) || 0)) : -1,
      ids: floors.map(f => f.id).filter(Boolean),
      floors,
      viaList: !!s.viaList,
      listCls: s.listCls || '',
      submittedHash: last.submittedText ? hashOf(last.submittedText) : '',
      weak: { engaged: floors.some(f => /已参与/.test(f.text || '')) }
    };
  }

  return {
    /**
     * locate：点开这一行 → 等讨论线程出现。
     * 返回 found | missing（契约 §2.2 media.locate 的事件位）。
     */
    async locate(task) {
      const idCheck = await checkPageIdentity(task, { requireCid: false });
      if (!idCheck.ok) {
        log(`    discuss.locate：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}）`);
        return 'missing';
      }
      const hit = await cdp.ev(`(() => { const el = document.querySelector('[data-cid="${task.cid}"]'); if (!el) return 0; el.click(); return 1; })()`);
      if (hit !== 1) { log('    discuss.locate：目录里找不到 cid=' + task.cid); return 'missing'; }
      const ok = await cdp.waitFor('(() => { const d = document; return !!(d.querySelector("textarea, [contenteditable=\\"true\\"]")); })()', 15000);
      const snap = await snapshot();
      const hasThread = snap.count > 0;
      if (!ok.ok && !hasThread) {
        log('    discuss.locate：没有讨论区（编辑器与楼层都没有）cid=' + task.cid);
        return 'missing';
      }
      last.before = snap;
      log(`    discuss.located ${task.unit}/${task.title}（楼层 ${snap.count}，viaList=${snap.viaList}）`);
      return { event: 'found', value: { url: snap.url, cid: task.cid, count: snap.count, viaList: snap.viaList } };
    },

    /**
     * publish（＝ media.play 位，语义＝发表一条回复）。
     * 顺序照抄上游 replyDiscussion 的“先点一下编辑器再找”（坑 3）：
     *   1) 点一下候选编辑器 → 2) 重新找编辑器 → 3) Input.insertText 真键盘写入
     *   → 4) 回读编辑器文本一致 → 5) 从编辑器往上爬 6 层找发布按钮 → 6) 点一次
     * 返回 ok | stalled。
     */
    async publish(task) {
      const body = typeof text === 'function' ? await text({ task, cdp }) : text;
      if (!body || !norm(body)) {
        log('    discuss.publish：策略层没给正文，端口不编造 → stalled（no-strategy-text）');
        return { event: 'stalled', value: { reason: 'no-strategy-text' } };
      }
      // IL-10：发表回复是高风险平台动作，必须先取得人工许可（默认沿用入口处的 --live 人工门）。
      const risk = highRiskDecision(task);
      if (!risk.allow) {
        log(`    discuss.publish：高风险动作缺少人工许可（${risk.ruleId}），拒绝发布`);
        return { event: 'declined', value: { reason: 'high-risk-denied', ruleId: risk.ruleId, detail: risk.reason } };
      }
      // IL-07：发布前核验页面身份（课程 key / cid）；不符 → fail-closed，不写任何状态。
      const idCheck = await checkPageIdentity(task, { requireCid: !!task.cid });
      if (!idCheck.ok) {
        log(`    discuss.publish：页面身份不符 site-changed（${idCheck.detail || idCheck.reason}），拒绝发布`);
        return { event: 'declined', value: { reason: 'site-changed', ruleId: idCheck.ruleId, detail: idCheck.detail || idCheck.reason } };
      }
      // opt-in 一次性 Permit：所有既有预检通过后、第一次写入/点击前消费；失败不碰页面。
      if (risk.__permit) {
        const consumed = consumeDiscussPermit(permitStore, risk.__permit);
        if (!consumed.ok) {
          log(`    discuss.publish：Permit 一次性消费失败（${consumed.reason}），拒绝发布（action=${risk.__permit.action}，taskKey=${risk.__permit.taskKey}）`);
          return { event: 'declined', value: { reason: 'high-risk-permit-consume-failed', detail: consumed.reason } };
        }
        log(`    discuss.publish：Permit 已核验并一次性消费（${consumed.permit && consumed.permit.id ? consumed.permit.id : 'unknown'}；action=${risk.__permit.action}，taskKey=${risk.__permit.taskKey}）`);
      }
      last.submittedText = String(body);

      // ① 先点一下候选编辑器（有的站要点击才展开真正编辑区）—— 坑 3
      //    用 data-b2-probe 打标再点，避免 realClick 的表达式里塞一长串选择器。
      await cdp.ev(`(function () {
        const pickEditorInPage = ${pickEditorInPage.toString()};
        const plausibleEditor = ${plausibleEditor.toString()};
        const visible = ${visible.toString()};
        const collectCandidates = ${collectCandidates.toString()};
        const isEmptyEditor = ${isEmptyEditor.toString()};
        const isPlaceholderText = ${isPlaceholderText.toString()};
        const cleanText = ${cleanText.toString()};
        const PLACEHOLDER_TEXT = ${PLACEHOLDER_TEXT.toString()};
        const META_CLASS = ${META_CLASS.toString()};
        const NOISE_CLASS = ${NOISE_CLASS.toString()};
        const SUBMIT_TEXT = ${SUBMIT_TEXT.toString()};
        const DISCUSS_SEL = ${JSON.stringify(DISCUSS_SEL)};
        const el = pickEditorInPage(document);
        if (!el) return 'NO_EDITOR';
        el.setAttribute('data-b2-probe', '1');
        return 'MARKED';
      })()`);
      await realClick(`document.querySelector('[data-b2-probe="1"]')`);
      await pause();

      // ② 重新找编辑器（点开之后才是真的编辑区），打上 data-b2-ed 供后续读写
      const found = await cdp.ev(`(function () {
        const pickEditorInPage = ${pickEditorInPage.toString()};
        const plausibleEditor = ${plausibleEditor.toString()};
        const visible = ${visible.toString()};
        const collectCandidates = ${collectCandidates.toString()};
        const isEmptyEditor = ${isEmptyEditor.toString()};
        const isPlaceholderText = ${isPlaceholderText.toString()};
        const cleanText = ${cleanText.toString()};
        const PLACEHOLDER_TEXT = ${PLACEHOLDER_TEXT.toString()};
        const META_CLASS = ${META_CLASS.toString()};
        const NOISE_CLASS = ${NOISE_CLASS.toString()};
        const SUBMIT_TEXT = ${SUBMIT_TEXT.toString()};
        const DISCUSS_SEL = ${JSON.stringify(DISCUSS_SEL)};
        const old = document.querySelectorAll('[data-b2-ed]');
        for (const o of [].slice.call(old)) o.removeAttribute('data-b2-ed');
        const el = pickEditorInPage(document);
        if (!el) return 'NO_EDITOR';
        el.setAttribute('data-b2-ed', '1');
        return 'OK:' + el.tagName + '.' + String(el.className || '').slice(0, 40);
      })()`);
      if (String(found).indexOf('OK') !== 0) {
        log('    discuss.publish：找不到回复输入框 → stalled（no-editor）');
        return { event: 'stalled', value: { reason: 'no-editor' } };
      }

      // ③ 聚焦 + 真键盘写入（AGENTS 硬规矩 7：Input.insertText，不碰 .value / execCommand）
      const focus = await cdp.ev(`(() => {
        const el = document.querySelector('[data-b2-ed="1"]');
        if (!el) return 'NO_EDITOR';
        el.focus();
        if (el.isContentEditable) {
          const sel = window.getSelection(); const r = document.createRange();
          r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
        } else if (typeof el.select === 'function') { el.select(); }
        return 'FOCUSED';
      })()`);
      if (focus !== 'FOCUSED') {
        log('    discuss.publish：编辑器聚焦失败 → stalled（no-editor）');
        return { event: 'stalled', value: { reason: 'no-editor' } };
      }
      await cdp.send('Input.insertText', { text: String(body) });
      await pause();

      // ④ 回读编辑器文本（契约 M3 第 4 步：回读一致才往下走）
      const readback = cleanText(await cdp.ev(`(() => {
        const a = document.querySelector('[data-b2-ed="1"]') || document.activeElement;
        if (!a) return '';
        const tag = String(a.tagName || '').toUpperCase();
        return (tag === 'TEXTAREA' || tag === 'INPUT') ? (a.value || '') : (a.textContent || '');
      })()`));
      const same = norm(readback).includes(norm(body));
      log(`    discuss.publish：编辑器回读 ${readback.length} 字，一致=${same}`);
      if (!same) return { event: 'stalled', value: { reason: 'fill-mismatch', readbackLen: readback.length } };

      // ⑤ 发布按钮：SPOC 先认 .j-edit-btn/.editbtn → 从编辑器往上爬 6 层 → 全页兜底（跳过楼层内按钮）
      const btn = await cdp.ev(`(() => {
        const SUBMIT = ${SUBMIT_TEXT.toString()};
        const clean = ${cleanText.toString()};
        const vis = e => !!(e && e.getClientRects && e.getClientRects().length);
        const inside = (el, sels) => sels.some(s => { try { return !!el.closest(s); } catch (e) { return false; } });
        const itemSels = ${JSON.stringify(DISCUSS_SEL.item)};
        // 本队的楼层标记（见 FLOOR_SNAPSHOT_JS）；「回复」小链接在楼层兄弟节点里，只能靠祖先标记排
        const inFloor = el => { try { return !!el.closest('[data-b2-floor]'); } catch (e) { return false; } };
        const findBtn = scope => {
          if (!scope || !scope.querySelectorAll) return null;
          const els = [].slice.call(scope.querySelectorAll('button, a, div[role="button"], input[type="submit"], span[role="button"]'));
          for (const el of els) {
            if (!vis(el) || el.disabled) continue;
            const t = clean(el.textContent || el.value || '');
            if (!t || t.length > 6) continue;
            if (SUBMIT.test(t)) return el;
          }
          return null;
        };
        // ① SPOC（本校实测：<a class="j-edit-btn editbtn ...">发表回复</a>）
        const spoc = document.querySelector('.j-edit-btn, .editbtn');
        if (spoc && vis(spoc) && !spoc.disabled) {
          spoc.setAttribute('data-b2-publish', '1');
          return 'SPOC_BTN';
        }
        // ② 从编辑器往上爬 6 层
        let scope = document.querySelector('[data-b2-ed="1"]') || document.activeElement, up = 0;
        while (scope && up < 6) {
          const b = findBtn(scope);
          if (b) { b.setAttribute('data-b2-publish', '1'); return 'EDITOR_SCOPE'; }
          scope = scope.parentElement; up++;
        }
        // ③ 全页兜底：排除楼层内（含兄弟 .bar 里的「回复」），并在多个候选里取“最具体”的那个
        //    （「发表回复」比「回复」具体；不取 DOM 里第一个，否则会点到楼层回复）
        const cands = [].slice.call(document.querySelectorAll('button, a, div[role="button"], input[type="submit"], span[role="button"]'))
          .filter(el => vis(el) && !el.disabled)
          .map(el => ({ el, t: clean(el.textContent || el.value || '') }))
          .filter(x => x.t && x.t.length <= 6 && SUBMIT.test(x.t))
          .filter(x => !inside(x.el, itemSels) && !inFloor(x.el))
          .sort((a, b) => b.t.length - a.t.length);
        if (cands.length) {
          cands[0].el.setAttribute('data-b2-publish', '1');
          return 'PAGE_FALLBACK:' + cands[0].t;
        }
        return 'NONE';
      })()`);
      if (String(btn).indexOf('NONE') === 0) {
        log('    discuss.publish：找不到发布按钮 → stalled（no-publish-button）');
        return { event: 'stalled', value: { reason: 'no-publish-button' } };
      }
      log(`    discuss.publish：发布按钮来自 ${btn}`);

      // ⑥ 点一次（真鼠标），然后等新增楼层
      await realClick(`document.querySelector('[data-b2-publish="1"]')`);
      last.published = true;
      await pause();
      const t0 = Date.now();
      let after = await snapshot();
      while (Date.now() - t0 < waitNewFloorMs) {
        const r = discussOk({ before: last.before, after, submittedText: last.submittedText, currentUser });
        if (r.ok) {
          last.after = after;
          const hitAuthor = (r.hit && r.hit.author) || '作者未知';
          log(`    discuss.publish：新增楼层命中（${hitAuthor}）`);
          return { event: 'ok', value: { url: after.url, cid: task.cid, counts: { before: last.before && last.before.count, after: after.count } } };
        }
        await new Promise(r2 => setTimeout(r2, 1000));
        after = await snapshot();
      }
      // 契约 §1.4.1：SPA 不更新 → reload 当前任务 URL 再取一次
      const here = await cdp.ev('location.href');
      if (here && String(here).startsWith('http')) {
        await cdp.send('Page.navigate', { url: String(here) });
        await cdp.waitFor('document.readyState === "complete"', 15000);
        await new Promise(r2 => setTimeout(r2, 2000));
        after = await snapshot();
      }
      last.after = after;
      const fin = discussOk({ before: last.before, after, submittedText: last.submittedText, currentUser });
      if (fin.ok) return { event: 'ok', value: { url: after.url, cid: task.cid, counts: { before: last.before && last.before.count, after: after.count }, reload: true } };
      log(`    discuss.publish：发布后没等到新增楼层（${fin.reason}）`);
      return { event: 'stalled', value: { reason: fin.reason, counts: { before: last.before && last.before.count, after: after.count } } };
    },

    /**
     * verify：重新读一次楼层快照，与发布前快照比，走 `discuss_ok`。
     * **只认楼层**；`learned` 与本表达式无关（契约 §1.1 / 断言 C9）。
     */
    async verify(task) {
      const after = await snapshot();
      if (!last.before) last.before = computeFloorSnapshot({});
      const r = discussOk({ before: last.before, after, submittedText: last.submittedText, currentUser });
      const value = {
        url: after.url,
        cid: task.cid,
        countBefore: last.before.count,
        countAfter: after.count,
        newFloors: r.newFloors.map(f => ({ id: f.id, index: f.index, author: f.author, text: f.text })),
        submittedHash: after.submittedHash || hashOf(last.submittedText),
        reason: r.reason,
        weak: { engaged: after.weak && after.weak.engaged, authorKnown: !!currentUser }
      };
      log(`    discuss.verify：楼层 ${last.before.count} → ${after.count}，discuss_ok=${r.ok}${r.reason ? '（' + r.reason + '）' : ''}`);
      return { event: r.ok ? 'ok' : 'mismatch', value };
    },

    /** 只读：探针用（不点、不写） */
    async snapshot() { return snapshot(); }
  };
}
