/**
 * packages/site-icourse163/site.mjs —— 站点 IO 表
 *
 * 纪律：**换平台只改这个文件**；core 里不许出现这里的选择器字符串。
 */
export default {
  name: 'icourse163',

  /** 页面 URL 模板（{courseKey} {termId} {lessonId} {contentId}） */
  urls: {
    content: 'https://www.icourse163.org/learn/{courseKey}?tid={termId}#/learn/content',
    detail: 'https://www.icourse163.org/learn/{courseKey}?tid={termId}#/learn/content?type=detail&id={lessonId}&cid={contentId}'
  },

  /** 接口路径 */
  api: {
    unitPage: '/front-mooc-learn/api/learn/content/unit-page'
  },

  /** 选择器表 —— 全部站内细节集中在这 */
  selectors: {
    catalogRow: '[data-cid]',
    catalogLearned: 'learned',
    block: '.u-questionItem',
    title: '.j-richTxt',
    options: 'ul.choices li',
    optionPos: '.optionPos',
    optionInput: 'input.u-tbi',
    blank: 'textarea, input[type=text]',
    submitText: '提交',
    redoText: '重做'
  },

  /** 文案常量（按钮按文本定位，不按类名） */
  texts: {
    coursewareTab: '课件',
    submit: ['提交', '提交答案'],
    redo: '重做',
    resultMark: '正确答案',
    missFill: '你没有填写答案',
    missPick: '你未选择答案'
  },

  /**
   * 验证码/滑块识别表（IL-03）：**只读识别，绝不点击/求解**。
   * 识别到就交人工（awaiting-human），机器不得尝试任何绕过动作。
   */
  captcha: {
    selectors: [
      '.captcha', '[class*="captcha"]', 'img[src*="captcha" i]',
      '#captcha', 'input[name*="captcha" i]', 'input[id*="captcha" i]',
      '.yidun', '.yidun_intelli-tips', '[class*="slide-verify"]', '[class*="slider-verify"]',
      '.geetest_panel', '.geetest_holder', '[class*="geetest"]',
      '.ux-captcha', '[class*="verify-wrap"]', '[class*="verify-box"]',
      '.nc_wrapper', '.nc-container'
    ],
    slider: [
      '.yidun_slider', '.yidun_slide_indicator', '.geetest_slider_button',
      '.nc_iconfont.btn_slide', '[class*="slider-btn"]', '[class*="slide-btn"]',
      '[class*="verify-slider"]', '[class*="slider-verify"]'
    ],
    texts: ['拖动滑块', '请完成安全验证', '安全验证', '滑动验证', '点击验证', '请输入验证码', '验证码']
  },

  /**
   * DOM 题块 → 题型名（'single'|'multiple'|'judgement'|'completion'|'unknown'）
   * 这是唯一需要 DOM 的判定点；纯逻辑在 core/resolve.mjs
   */
  typeOf(block) {
    if (!block || !block.querySelector) return 'unknown';
    const hasBlank = !!block.querySelector('textarea, input[type=text]');
    if (hasBlank) return 'completion';
    const multi = !!block.querySelector('input[type=checkbox]');
    if (multi) return 'multiple';
    const radios = block.querySelectorAll('input[type=radio]');
    if (radios && radios.length) {
      // 两个选项且是"正确/错误"→判断（后续可用文本判定，这里保守返回 single）
      const texts = [...block.querySelectorAll('li')].map(li => (li.innerText || '').replace(/\s+/g, ''));
      const judge = texts.length === 2 && texts.every(t => /^(正确|错误|对|错|是|否|true|false)/i.test(t));
      return judge ? 'judgement' : 'single';
    }
    return 'unknown';
  }
};

/**
 * 从站点 baseUrl 里取课程 key：https://host/learn/<courseKey>?tid=...
 * 解析不出来返回空串（调用方按身份未核验处理）。
 */
export function courseKeyOfUrl(baseUrl) {
  try {
    const u = new URL(String(baseUrl || ''));
    const m = String(u.pathname || '').match(/\/learn\/([^/]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  } catch (_) {
    return '';
  }
}

/** 从 URL（含 hash 路由的查询串）里读 cid / id（cid 优先） */
export function contentIdOfUrl(url) {
  try {
    const u = new URL(String(url || ''));
    const hash = String(u.hash || '');
    const hi = hash.indexOf('?');
    const hashParams = hi >= 0 ? new URLSearchParams(hash.slice(hi + 1)) : null;
    const fromHash = hashParams ? (hashParams.get('cid') || hashParams.get('id') || '') : '';
    return fromHash || u.searchParams.get('cid') || u.searchParams.get('id') || '';
  } catch (_) {
    return '';
  }
}

/**
 * 页面身份核验（IL-07，纯函数）：
 *   - 页面 URL 必须可读且是 http(s)；
 *   - URL 里的课程 key 必须与站点配置 base 的 /learn/<courseKey> 一致；
 *   - requireCid 且任务有 cid 时，URL 的 cid（或 quiz 的 id）必须与 task.cid 一致；
 *   - 任一读不到/不一致 → pageVerified=false，reason 明确写 site-changed。
 * 页面 title 仅作证据返回，不拿它做硬判据（不同版式标题差异大，容易误杀）。
 * @returns {{pageVerified:boolean, reason:string, courseKey?:string, cid?:string}}
 */
export function verifyPageIdentity(
  /** @type {{page?: any, base?: any, task?: any, requireCid?: boolean}} */
  { page, base, task, requireCid = false } = {}
) {
  const p = page && typeof page === 'object' ? page : {};
  const url = typeof p.url === 'string' ? p.url.trim() : '';
  if (!url) return { pageVerified: false, reason: 'site-changed: 页面 URL 读不到' };
  let u;
  try { u = new URL(url); } catch (_) {
    return { pageVerified: false, reason: `site-changed: 页面 URL 非法（${url.slice(0, 80)}）` };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { pageVerified: false, reason: `site-changed: 页面协议不符（${u.protocol}）` };
  }
  const wantKey = courseKeyOfUrl(base);
  if (!wantKey) return { pageVerified: false, reason: 'site-changed: 站点配置无法解析 courseKey' };
  const m = String(u.pathname || '').match(/\/learn\/([^/]+)/);
  const gotKey = m ? decodeURIComponent(m[1]) : '';
  if (gotKey !== wantKey) {
    return {
      pageVerified: false,
      reason: `site-changed: 课程 key 不符（期望 ${wantKey}，当前 ${gotKey || '（空）'}）`,
      courseKey: gotKey
    };
  }
  const wantTid = (() => { try { return new URL(String(base)).searchParams.get('tid') || ''; } catch (_) { return ''; } })();
  if (wantTid) {
    const gotTid = u.searchParams.get('tid') || '';
    if (gotTid && gotTid !== wantTid) {
      return {
        pageVerified: false,
        reason: `site-changed: 学期 tid 不符（期望 ${wantTid}，当前 ${gotTid}）`,
        courseKey: gotKey
      };
    }
  }
  const wantCid = task && task.cid != null ? String(task.cid) : '';
  if (requireCid && wantCid) {
    const gotCid = contentIdOfUrl(url);
    if (gotCid !== wantCid) {
      return {
        pageVerified: false,
        reason: `site-changed: 期望 cid=${wantCid}，当前 cid=${gotCid || '（空）'}`,
        courseKey: gotKey,
        cid: gotCid
      };
    }
    return { pageVerified: true, reason: '页面身份已核验', courseKey: gotKey, cid: gotCid };
  }
  return { pageVerified: true, reason: '页面身份已核验', courseKey: gotKey };
}

/**
 * 高风险动作的许可判定（IL-10，纯函数）。
 * 优先使用显式注入的 permitOk（boolean 或返回 boolean 的函数）或 permit 证据对象；
 * 都没有时才退回调用方给的 defaultPermitOk（默认 false，fail-closed）。
 *   - permitOk === true/false：直接采用；
 *   - permit 对象：只有 permit.ok === true 或 permit.permitOk === true 才算有许可；
 *   - 缺省/形状不符：false（除非 defaultPermitOk === true）。
 */
export function resolveHighRiskPermit(
  /** @type {{permitOk?: any, permit?: any, defaultPermitOk?: boolean}} */
  { permitOk, permit, defaultPermitOk = false } = {}
) {
  if (permitOk === true || permitOk === false) return permitOk;
  if (typeof permitOk === 'function') {
    try { return permitOk() === true; } catch (_) { return false; }
  }
  if (permit && typeof permit === 'object') {
    return permit.ok === true || permit.permitOk === true;
  }
  return defaultPermitOk === true;
}
