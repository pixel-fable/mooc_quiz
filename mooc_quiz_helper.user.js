// ==UserScript==
// @name         MOOC 测验自动翻页抓题与辅助勾选（Win11）
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  自动点“下一题”拼接全卷题面、兜底导出 txt、按答案整卷自动勾选（绝不自动提交）
// @author       DSH
// @match        *://*.icourse163.org/*
// @grant        GM_setClipboard
// @grant        GM_setValue
// @grant        GM_getValue
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // ======================= 可调参数 =======================
    const CFG = {
        POLL: 200,            // 翻页后轮询新题的间隔 (ms)
        SETTLE: 500,          // 题面变化后还要“静止”多久才算加载完 (ms)
        MAX_WAIT: 20000,      // 单次翻页最多等多久 (ms)，等不到就停，绝不盲点
        MAX_PAGES: 80,        // 安全上限：最多翻多少屏
        MAX_NO_PROGRESS: 3,   // 连续 N 次翻页拿不到新题就停
        MAX_PREENABLE: 12,    // 结果页上“重做”类链接最多翻多少屏
        MIN_STEM: 8,          // 题面文本少于这个长度视为没抓到
        MAX_BODY: 2000,       // 兜底提取时截断长度
    };

    const SK = {
        PANEL: 'mooc_quiz_panel_x',
        MIN: 'mooc_quiz_panel_y',
        ANSWERS: 'mooc_quiz_answers_v1',    // 跨页共享的答案串（results / 翻页后消失都能续上）
        LOG: 'mooc_quiz_log_v1',            // 断点续抓进度
        LAST_CAPTURE: 'mooc_quiz_last_capture_v1',
    };

    // ======================= 工具 =======================
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const norm = (s) => (s || '').replace(/\ufeff|\u200b/g, '').replace(/\s+/g, ' ').trim();
    // 指纹取整屏全文（原版只取前 300 字，英文卷题干相近时会误判为“题没变”）
    const fp = (s) => norm(s).slice(0, 4000);
    const $ = (id) => document.getElementById(id);
    function setStatus(msg, kind) {
        const el = $('mooc-status');
        if (!el) return;
        el.textContent = msg;
        el.style.color = kind === 'err' ? '#f87171' : kind === 'ok' ? '#34d399' : '#9ca3af';
    }
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));


    // 面板位置/答案串等偏好（GM_* 存储优先，localStorage 兜底）
    const gv = (k, d) => { try { const v = GM_getValue(k, d); return v === undefined ? d : v; } catch (e) { return lsGet(k, d); } };
    const sv = (k, v) => {
        let ok = false;
        try { GM_setValue(k, v); ok = true; } catch (e) { /* 未授权 grant 时降级 */ }
        if (!ok) lsSet(k, v);
    };
    function lsGet(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
    function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }

    // ======================= 页面状态探测 =======================
    // 所有点击/勾选前都要求“能找到具体的问题容器”，避免只抓到页面外壳导致 0 题
    const SEL = {
        shared: '.u-questionItem, .j-question-item',
        containers: [
            '.u-questionItem', '.j-question-item', '.question-item',
            '[class*="questionItem"]', '[class*="question-item"]',
            '.m-question', '[class*="examQuestion"]',
        ],
        optionGroups: [
            '.option', '.u-option', '.optionItem', '[class*="optionItem"]',
            '[class*="option-item"]', '.m-option', 'label',
        ],
        root: '.j-question-content, .m-quiz-box, .j-course-learn-content, .m-learnbox, main, #g-body, .g-mn',
        navNext: 'a, button, [role="button"], .u-btn, .btn',
        preenable: 'a, span, div, button',
    };

    function firstNonEmpty(list) {
        for (const sel of list) {
            const els = [...document.querySelectorAll(sel)].filter((el) => el.offsetParent !== null || el.getClientRects().length);
            if (els.length) return { sel, els };
        }
        return { sel: null, els: [] };
    }

    function textOf(el) {
        // 兼容 hidden 元素：innerText 在隐藏容器里是 ''，这里用 textContent 兜底
        const t = norm(el.innerText);
        return t || norm(el.textContent);
    }

    function getQuestionContainers() {
        // 只接受“看起来是题目”的容器：含题干 + 至少两行选项。
        // 原版只判断 text>12，会把“本次成绩 96 分”这类外壳当成一道题，导致 0 题或错位。
        const looksLikeQuestion = (el) => {
            const t = textOf(el);
            if (t.length < CFG.MIN_STEM) return false;
            const optLines = (t.match(/(^|\s)\(?[A-H][\)）]?\s*[\.、．\):：]/g) || []).length;
            return optLines >= 2 || /(填空|简答|判断|问答)/.test(t);
        };
        let found = [];
        for (const sel of SEL.containers) {
            const els = [...document.querySelectorAll(sel)].filter(looksLikeQuestion);
            if (els.length) { found = els; break; }
        }
        if (!found.length) found = [...document.querySelectorAll(SEL.shared)].filter(looksLikeQuestion);
        return found;
    }

    function extractCurrentViewText() {
        const containers = getQuestionContainers();
        if (containers.length) return containers.map((el) => textOf(el)).join('\n\n');
        // 兜底：抓测验容器纯文本，但必须含选项行，否则不当作题面
        const root = document.querySelector(SEL.root);
        if (!root) return '';
        const body = textOf(root);
        const hasOption = /(^|\s)([A-H])\s*[\.、．\):：]/.test(body);
        return hasOption ? body.slice(0, CFG.MAX_BODY) : '';
    }

    function isInteractiveEl(el) {
        if (!el || !el.isConnected) return false;
        if (/^(SCRIPT|STYLE|INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return false;
        return true;
    }

    function isDisabled(el) {
        if (!el) return true;
        // 向上最多看 4 层：DISABLED 只对表单控件本身生效，祖先有 disabled 属性不影响按钮
        let node = el;
        for (let i = 0; i < 4 && node; i++, node = node.parentElement) {
            if (node.disabled === true) return true;
            if (node.getAttribute && node.getAttribute('disabled') !== null &&
                /^(BUTTON|INPUT|A|SELECT|TEXTAREA)$/.test(node.tagName)) return true;
            if (node.getAttribute && node.getAttribute('aria-disabled') === 'true') return true;
            const cn = `${node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className || ''}`;
            if (/(^|\s|_|-)(disabled|is-disabled|u-btn-disabled|z-dis|z-disable)/i.test(cn)) return true;
        }
        return false;
    }

    function findNavButton(words) {
        const hits = [];
        for (const el of document.querySelectorAll(SEL.navNext)) {
            if (!isInteractiveEl(el)) continue;
            const t = norm(el.innerText || el.textContent);
            if (!t || t.length > 12) continue;
            if (words.some((w) => t === w || t === `${w}>` || t.replace(/\s/g, '') === w)) hits.push(el);
        }
        if (!hits.length) return null;
        // 同一屏如果出现两个“下一题”（分页器 + 底部按钮），取最外层且可见的那个
        const visible = hits.filter((el) => el.getClientRects().length);
        const list = visible.length ? visible : hits;
        return list.find((el) => !isDisabled(el)) || null;
    }
    const findNextButton = () => findNavButton(['下一题', '下一页', 'NEXT', 'Next', 'next']);
    const findPrevButton = () => findNavButton(['上一题', '上一页', 'PREV', 'Prev']);

    function hasQuestion() {
        const t = extractCurrentViewText();
        return !!(t && t.length >= CFG.MIN_STEM && /(^|\s)([A-H])\s*[\.、．\):：]/.test(t));
    }

    function isResultsPage() {
        const body = norm(document.body.innerText).slice(0, 6000);
        return /(答题结果|答题详情|查看详情|我的答案|正确答案|参考答案|本次成绩|已完成|得分)/.test(body) &&
            !findNextButton() && !findPrevButton();
    }

    /**
     * 点翻页按钮并等待“新题真正渲染完”。
     * 原版死穴：网络慢时 4 秒后放弃，但按钮已经点了 -> 后面继续点“下一题”
     * 会跳过刚加载好的那题。这里的做法是：先用“等待条件”把当前屏标记为 done，
     * 等不到再说，绝不因为超时接着点。
     */
    async function clickAndWait(btn, oldFp, opts = {}) {
        const poll = opts.poll || CFG.POLL;
        const maxWait = opts.maxWait || CFG.MAX_WAIT;
        const accept = opts.accept || (() => { const t = extractCurrentViewText(); return t && fp(t) !== oldFp ? t : ''; });
        btn.click();
        const t0 = Date.now();
        let last = oldFp;
        let lastChange = 0;
        while (Date.now() - t0 < maxWait) {
            await sleep(poll);
            const t = extractCurrentViewText();
            const f = fp(t);
            if (f !== oldFp && t && accept(t)) {
                if (f !== last) { last = f; lastChange = Date.now(); }
                if (Date.now() - lastChange >= CFG.SETTLE) return t;  // 已稳定
            }
        }
        return null; // 超时：调用方必须停
    }

    // ======================= 剪贴板 / 导出 =======================
    async function writeClipboardSafe(text) {
        try {
            if (typeof GM_setClipboard === 'function') { GM_setClipboard(text, 'text'); return 'gm'; }
        } catch (e) { }
        try {
            if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return 'api'; }
        } catch (e) { }
        // 最后兜底：隐藏 textarea + execCommand（无需权限，用户手势内可用）
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;top:-1000px;left:-9999px;';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return ok ? 'exec' : false;
        } catch (e) { return false; }
    }

    function downloadTxt(content, filename = 'mooc_questions.txt') {
        const blob = new Blob(['\ufeff' + content], { type: 'text/plain;charset=utf-8' }); // 带 BOM，Win11 记事本不乱码
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    }

    // ======================= 抓全卷 =======================

    async function crawlAllPages(state) {
        const collected = [];
        const seen = new Set();
        let step = 0, noProgress = 0;

        const take = (viewText) => {
            const f = fp(viewText);
            if (seen.has(f)) return false;
            seen.add(f);
            collected.push(`【第 ${collected.length + 1} 屏题面】\n${viewText}`);
            return true;
        };

        while (state.run && step < CFG.MAX_PAGES) {
            step++;
            const view = extractCurrentViewText();
            if (!view) { setStatus('当前屏抓不到题面（选择器失效），请点【导出当前页】人工兜底', 'err'); break; }
            if (!take(view)) noProgress++; else noProgress = 0;
            setStatus(`已抓 ${collected.length} 屏 (第 ${step} 次翻页)，查找“下一题”...`);

            const next = findNextButton();
            if (!next) { setStatus(`已到最后一题，共 ${collected.length} 屏`, 'ok'); break; }

            const ok = await clickAndWait(next, fp(view));
            if (!ok) { setStatus(`点“下一题”后 ${CFG.MAX_WAIT / 1000}s 内没等到新题，已停止（不会跳题）`, 'err'); break; }
            if (noProgress >= CFG.MAX_NO_PROGRESS) { setStatus(`连续 ${noProgress} 次没有新题，停止`, 'err'); break; }
            await sleep(80);
        }
        return collected;
    }

    async function buildAndCopy(collected, prefix) {
        if (!collected.length) { setStatus('没抓到任何题目'); return ''; }
        const finalOutput = `${prefix || ''}${collected.join('\n\n========================\n\n')}`;
        // ① 首选：交给终端（不碰剪贴板）
        if (pingPython({ type: 'questions', text: finalOutput })) {
            setStatus(`抓取完成（${collected.length} 屏），已发给终端，等答案…`, 'ok');
        } else {
            const how = await writeClipboardSafe(finalOutput);
            if (how) setStatus(`抓取完成（${collected.length} 屏），已写入剪贴板（${how}），等待终端出答案…`, 'ok');
            else { downloadTxt(finalOutput); setStatus('剪贴板写入失败，已导出 mooc_questions.txt', 'err'); }
        }
        sv(SK.LOG, { at: Date.now(), pages: collected.length });
        return finalOutput;
    }

    // ======================= 与终端对接（零剪贴板） =======================
    // 原理：在页面里放一个「输入框」。Python 把这个输入框里的题面读走，答完把答案
    // 写回同一个输入框，再对这个输入框派发一次 Ctrl+V —— 输入框的 input 事件就会
    // 触发本函数，答案自动填进面板的答案框。剪贴板全程不被占用。
    const MONITOR_PREFIX = 'MOOCQ|';
    let monitorBox = null;

    function pingPython(payload) {
        const box = monitorBox || document.getElementById('mooc-python-io');
        if (!box) return false;
        box.value = MONITOR_PREFIX + JSON.stringify(payload);
        box.focus();
        box.select();
        return true;
    }

    function applyMonitoredAnswer(quick) {
        if (!quick) return;
        const ta = $('ans-input');
        const old = ta.value;
        ta.value = quick;
        sv(SK.ANSWERS, quick);
        setStatus(`已收到终端答案（${quick.split(' ').length} 题），点【勾选整卷】开始回填`, 'ok');
        if (old !== quick && document.activeElement === ta) ta.blur();
    }

    // ======================= 结果页逐屏提取（交卷后复习用） =======================
    const PREENABLE = /^重做$|^重答$|^重做本题$|^重新做$|^重做全部$/;

    function preenableButtons() {
        return [...document.querySelectorAll(SEL.preenable)]
            .filter((el) => !el.closest('#mooc-helper-panel'))
            .filter((el) => el.children.length <= 2 && PREENABLE.test(norm(el.innerText || el.textContent)))
            .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    }

    async function crawlResults() {
        const collected = [];
        const seen = new Set();
        let step = 0;

        const grab = () => {
            // 结果页里优先抓整块“题目 + 我的答案 + 正确答案 + 得分”
            const root = document.querySelector('.j-question-content, .m-quiz-box, [class*="questionWrap"], [class*="question-wrap"]') || document.body;
            const tt = textOf(root).slice(0, CFG.MAX_BODY * 2);
            if (tt && tt.length > 20 && !seen.has(fp(tt))) {
                seen.add(fp(tt));
                collected.push(`【第 ${collected.length + 1} 屏题面】\n${tt}`);
            }
        };

        while (state.run && step < CFG.MAX_PREENABLE) {
            grab();
            setStatus(`结果页已提取 ${collected.length} 屏…，查找“重做/下一题”…`);
            const btns = preenableButtons().filter((el) => !isDisabled(el));
            if (!btns.length) {
                if (step === 0 && !collected.length) setStatus('没找到“重做”按钮，结果页无法逐题提取', 'err');
                break;
            }
            step++;
            // 多个“重做”时点最靠下的那个（通常对应“下一题”位置）
            const btn = btns[btns.length - 1];
            const before = fp(readPageAnswerBlock());
            const ok = await clickAndWait(btn, before, {
                accept: (t) => t.length > 20 && !t.includes('mooc-quiz'),
            });
            if (!ok) { setStatus(`结果页翻屏 ${step} 次后没有新内容，停止提取`, ''); break; }
            await sleep(150);
        }
        grab();
        return collected;
    }

    function readPageAnswerBlock() {
        const root = document.querySelector('.j-question-content, .m-quiz-box, [class*="questionWrap"], [class*="question-wrap"]') || document.body;
        return textOf(root).slice(0, CFG.MAX_BODY * 2);
    }

    // ======================= 答案解析 =======================
    const QUICK_RE = /QUICK_ANSWERS\s*[:：]\s*([^\n]*)/i;

    function parseAnswers(raw) {
        const map = {};
        let m;
        // 终端直接整段粘贴时，先抓 QUICK_ANSWERS 那一行，避免被理由里的字母干扰
        const qm = raw.match(QUICK_RE);
        const main = qm ? qm[1] : raw;

        // 0) 题目反馈里的 “我的答案: A” / “正确答案: B” 这种，必须忽略“我的答案”
        const cleaned = main.replace(/我的答案\s*[:：][^\s，,；;]*/g, ' ');

        // 1) 1:C / 1：C / 1=C / 1.C / 1:C,D / 4:AC / 判断题 4:T 10:F
        const pair = /(\d{1,3})\s*[:：=．.\-、]\s*([A-HTFa-htf][A-HTFa-htf,，、\/]*)/g;
        let matchedPairs = 0;
        while ((m = pair.exec(cleaned)) !== null) {
            const num = parseInt(m[1], 10);
            const letters = (m[2].toUpperCase().match(/[A-HTF]/g) || []);
            if (num >= 1 && num <= 200 && letters.length) { map[num] = [...new Set(letters)].sort().join(''); matchedPairs++; }
        }
        if (matchedPairs >= 1) {
            if (matchedPairs >= 2 || /^\s*\d{1,3}\s*[:：=]/.test(cleaned)) return { map, mode: 'pairs' };
            return { map, mode: 'pairs?' };
        }

        // 2) 纯字母串 CDAB... / ABCBCD / CACD（≥20 个字母才按“总题数 20”均分，避免错位）
        const lettersOnly = main.toUpperCase().replace(/[^A-HTF]/g, '');
        if (lettersOnly.length >= 20) {
            const chunk = Math.max(1, Math.round(lettersOnly.length / 20));
            for (let i = 0; i < 20; i++) {
                const seg = lettersOnly.slice(i * chunk, (i + 1) * chunk);
                if (seg) map[i + 1] = [...new Set(seg.split(''))].sort().join('');
            }
            return { map, mode: `letters(每${chunk}个字母/题)` };
        }
        return { map: {}, mode: 'none' };
    }

    function detectQuestionNumber(qEl, pageIdx, headerNum) {
        const text = textOf(qEl);
        let m = text.match(/^\s*(?:第\s*)?(\d{1,3})\s*(?:题)?\s*[、.．\s]/);
        if (m && +m[1] >= 1 && +m[1] <= 200) return +m[1];
        m = text.match(/\((\d{1,3})\s*分\)/); // 不要用“分数”当题号
        if (headerNum) return headerNum;     // 顶部“第 7 题 / 20”最可靠
        return pageIdx;
    }

    function headerQuestionNumber() {
        const heads = [...document.querySelectorAll('.j-question-header, [class*="questionHeader"], [class*="q-number"], h1, h2, h3, span, div')]
            .filter((el) => el.children.length <= 6)
            .slice(0, 800);
        for (const el of heads) {
            const t = norm(el.innerText);
            if (!t || t.length > 24) continue;
            let m = t.match(/^(?:第\s*)?(\d{1,3})\s*题\s*(?:\/\s*\d{1,3})?$/);
            if (m) return +m[1];
            m = t.match(/^\((\d{1,3})\s*\/\s*\d{1,3}\)$/);
            if (m) return +m[1];
            m = t.match(/^题\s*(\d{1,3})\s*\/\s*\d{1,3}$/);
            if (m) return +m[1];
        }
        return null;
    }

    function optionElements(qEl) {
        // 优先“一组”选项；找不到再退回 li/label
        for (const sel of SEL.optionGroups) {
            const els = [...qEl.querySelectorAll(sel)].filter((el) => {
                const t = textOf(el);
                return t && t.length <= 600 && /^[（(]?[A-H][）)]?\s*[\.、．\):：]?/.test(t);
            });
            // 去掉互相嵌套的：保留最内层的“单选项”
            const inner = els.filter((el) => !els.some((o) => o !== el && el.contains(o)));
            if (inner.length >= 2) return inner;
            if (els.length >= 2) return els.filter((el) => !els.some((o) => o !== el && o.contains(el)));
        }
        return [...qEl.querySelectorAll('li')].filter((el) => /^[（(]?[A-H]/.test(textOf(el)));
    }

    function optionLetter(el) {
        const t = textOf(el);
        const m = t.match(/^\s*[（(]?([A-Ha-h])[）)]?\s*[\.、．\):：]?/);
        if (m) return m[1].toUpperCase();
        const attr = el.getAttribute && (el.getAttribute('data-index') || el.getAttribute('data-value'));
        if (attr && /^[A-Ha-h]$/.test(attr)) return attr.toUpperCase();
        return '';
    }

    /** 当前屏能勾选的题：{ container, num, letters[] } */
    function scanPageOptions() {
        const header = headerQuestionNumber();
        const containers = getQuestionContainers();
        const out = [];
        containers.forEach((qEl, idx) => {
            const opts = optionElements(qEl);
            if (opts.length < 2) return;
            out.push({
                container: qEl,
                num: detectQuestionNumber(qEl, idx + 1, containers.length === 1 ? header : null),
                options: opts.map((el) => ({ el, letter: optionLetter(el) })),
            });
        });
        return out;
    }

    function checkOne(optEl) {
        const input = optEl.querySelector('input[type="radio"], input[type="checkbox"]');
        const target = input || optEl;
        // 先点掉“已经选中但不是我想要的”？不需要：我们要选它才点
        target.click();
        // 有些框架只认外层 click
        if (input) optEl.click();
        return true;
    }

    function verifyChecked(optEl) {
        const input = optEl.querySelector('input[type="radio"], input[type="checkbox"]');
        if (input) return input.checked;
        const cn = `${optEl.className && optEl.className.baseVal !== undefined ? optEl.className.baseVal : optEl.className || ''}`;
        return /(selected|checked|active|u-option-active)/i.test(cn);
    }

    // 判断题：终端给 T/F，页面选项却是 “A. 对 / B. 错” 或 “A. True / B. False”
    // 按选项文本判断哪一个是“对”，拿不到文本时退回 A=对、B=错。
    function resolveTargetLetters(q, target) {
        if (!/[TF]/.test(target)) return target.split('');
        const isTrueOpt = (o) => /对|正确|是|true|yes|√|^t$/i.test(textOf(o.el).replace(/^\s*[（(]?[A-Ha-h][）)]?\s*[.、．):：]?\s*/, '').trim());
        const isFalseOpt = (o) => /错|错误|否|false|no|×|^f$/i.test(textOf(o.el).replace(/^\s*[（(]?[A-Ha-h][）)]?\s*[.、．):：]?\s*/, '').trim());
        const trueOpt = q.options.find(isTrueOpt) || q.options[0];
        const falseOpt = q.options.find((o) => o !== trueOpt && isFalseOpt(o)) || q.options[1] || q.options[0];
        return target.split('').map((ch) => {
            if (ch === 'T') return trueOpt.letter;
            if (ch === 'F') return falseOpt.letter;
            return ch;
        }).filter(Boolean);
    }

    function checkCurrentPage(ansMap, pageIdxFallback) {
        const page = scanPageOptions();
        let checked = 0;
        const report = [];
        page.forEach((q) => {
            let target = ansMap[q.num];
            if (!target && pageIdxFallback) target = ansMap[pageIdxFallback];
            if (!target) { report.push(`第${q.num}题：答案缺`); return; }
            const want = resolveTargetLetters(q, target);
            const hits = q.options.filter((o) => want.includes(o.letter));
            if (!hits.length) { report.push(`第${q.num}题：页面上找不到选项 ${target}`); return; }
            hits.forEach((o) => {
                checkOne(o.el);
                o.el.style.outline = '2px solid #10b981';
                o.el.style.outlineOffset = '2px';
                checked++;
            });
            const gotAll = hits.every((o) => verifyChecked(o.el));
            report.push(`第${q.num}题 → ${target}${gotAll ? '' : '(点击后未确认选中，请手动)'}`);
        });
        return { checked, report };
    }

    async function fillAllPages(state, ansMap) {
        let pageIdx = 0, total = 0;
        const all = [];
        while (state.run && pageIdx < CFG.MAX_PAGES) {
            pageIdx++;
            const { checked, report } = checkCurrentPage(ansMap, pageIdx);
            total += checked;
            all.push(...report);
            setStatus(`第 ${pageIdx} 屏已勾选 ${checked} 处（累计 ${total}），继续翻页…`);
            const next = findNextButton();
            if (!next) { setStatus(`自动勾选完成：累计 ${total} 处，已到最后一题（未提交）`, 'ok'); break; }
            const viewBefore = extractCurrentViewText();
            const ok = await clickAndWait(next, fp(viewBefore), { settle: 300 });
            if (!ok) { setStatus(`翻页超时，勾选可能不完整（累计 ${total} 处，未提交）`, 'err'); break; }
            await sleep(120);
        }
        const uniq = [...new Set(all)];
        return { total, details: uniq };
    }

    // ======================= 自动抓取（零点击） =======================
    // 打开测验页时自动把整页题目文字写进剪贴板，Python 端直接读，不需要任何人点按钮。
    // 只在「看起来像测验页」时触发，避免污染剪贴板。
    function isQuizPage() {
        const u = location.href;
        if (!/icourse163\.org/.test(u)) return false;
        if (!/#\/learn\/(quiz|testlist|homework)/.test(u) && !/quiz\?id=/.test(u)) return false;
        const body = norm(document.body.innerText || '');
        // 至少要有若干道带字母选项的题
        const optLines = (body.match(/(^|\s)[A-H]\s*[\.、．\):：]/g) || []).length;
        return optLines >= 2 && body.length > 100;
    }

    async function autoCapture(reason) {
        if (!isQuizPage()) return false;
        const text = readPageAnswerBlock() || norm(document.body.innerText || '');
        if (!text || text.length < 80) return false;
        const payload = `===== MOOC CAPTURE (${reason}) =====\nURL: ${location.href}\n${text}\n===== END =====`;
        const how = await writeClipboardSafe(payload);
        if (how) {
            setStatus(`已自动抓取本页题目（${text.length} 字）→ 剪贴板，可直接去终端取`, 'ok');
            sv(SK.LAST_CAPTURE, payload);
            return true;
        }
        return false;
    }

    function installAutoCapture() {
        // 页面加载后 2s 抓一次；SPA 路由变化后再抓一次（防止没渲染完）
        setTimeout(() => autoCapture('load'), 2000);
        setTimeout(() => autoCapture('load+8s'), 8000);
        let lastHref = location.href;
        setInterval(() => {
            if (location.href !== lastHref) {
                lastHref = location.href;
                setTimeout(() => autoCapture('route'), 2500);
            }
        }, 1000);
    }

    // ======================= UI =======================
    const PANEL_HTML = () => `
        <div id="mooc-head" title="点击折叠" style="font-weight:700;font-size:13px;display:flex;justify-content:space-between;align-items:center;">
            <span>MOOC 翻页测验助手 v1.0</span><span id="mooc-fold" style="cursor:pointer;opacity:.7;">─</span>
        </div>
        <div id="mooc-body" style="display:flex;flex-direction:column;gap:6px;">
            <button id="btn-auto-crawl" class="mbtn" style="background:#2563eb;">① 抓全卷并复制</button>
            <button id="btn-resume-crawl" class="mbtn" style="background:#1d4ed8;">①' 从当前题续抓到最后</button>
            <button id="btn-result-crawl" class="mbtn" style="background:#7c3aed;">提取结果页（重做翻页）</button>
            <div style="display:flex;gap:6px;">
                <button id="btn-pause" class="mbtn" style="background:#b45309;flex:1;">暂停</button>
                <button id="btn-stop" class="mbtn" style="background:#dc2626;flex:1;">停止</button>
            </div>
            <button id="btn-grab-once" class="mbtn" style="background:#374151;">仅导出当前页 .txt</button>
            <textarea id="ans-input" rows="2" placeholder="粘贴 1:C 2:D 3:A 或 CDAB…（终端输出可整段粘）" style="width:100%;box-sizing:border-box;border-radius:6px;padding:6px;font-size:12px;color:#111;background:#fff;"></textarea>
            <div style="display:flex;gap:6px;">
                <button id="btn-auto-check" class="mbtn" style="background:#059669;flex:1;">勾选当前页</button>
                <button id="btn-auto-fill-all" class="mbtn" style="background:#0d9488;flex:1;">勾选整卷</button>
            </div>
            <div style="font-size:11px;color:#94a3b8;">本脚本绝不会点击“提交”，请人工核对后再提交。</div>
            <div id="mooc-status" style="color:#9ca3af;line-height:1.4;word-break:break-all;max-height:120px;overflow:auto;">就绪：打开测验第 1 题后点【①】</div>
            <div id="mooc-report" style="color:#cbd5e1;line-height:1.35;font-size:11px;max-height:140px;overflow:auto;"></div>
        </div>`;

    const state = { run: true, busy: false };

    function buildPanel() {
        if ($('mooc-helper-panel')) return;
        const panel = document.createElement('div');
        panel.id = 'mooc-helper-panel';
        const x = parseInt(gv(SK.PANEL, -1), 10);
        const y = parseInt(gv(SK.MIN, -1), 10);
        panel.style.cssText = `
            position:fixed;${x >= 0 ? `left:${x}px;top:${y}px;` : 'right:18px;bottom:65px;'}
            z-index:2147483000;background:#111827;color:#f9fafb;padding:10px;border-radius:10px;
            font:12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;width:252px;
            box-shadow:0 8px 24px rgba(0,0,0,.45);user-select:none;`;
        panel.innerHTML = PANEL_HTML();
        const style = document.createElement('style');
        style.textContent = `#mooc-helper-panel .mbtn{padding:6px;cursor:pointer;color:#fff;border:none;border-radius:6px;font-weight:600;font-size:12px;width:100%}
        #mooc-helper-panel .mbtn:disabled{opacity:.45;cursor:not-allowed}`;
        panel.appendChild(style);
        document.body.appendChild(panel);

        // 拖动 + 折叠 + 位置记忆
        const head = $('mooc-head');
        let drag = null;
        head.addEventListener('mousedown', (e) => { drag = { x: e.clientX, y: e.clientY, l: panel.offsetLeft, t: panel.offsetTop }; e.preventDefault(); });
        window.addEventListener('mousemove', (e) => {
            if (!drag) return;
            panel.style.right = 'auto'; panel.style.bottom = 'auto';
            panel.style.left = `${Math.max(0, drag.l + e.clientX - drag.x)}px`;
            panel.style.top = `${Math.max(0, drag.t + e.clientY - drag.y)}px`;
        });
        window.addEventListener('mouseup', () => {
            if (!drag) return;
            drag = null;
            sv(SK.PANEL, panel.style.left.replace('px', ''));
            sv(SK.MIN, panel.style.top.replace('px', ''));
        });
        $('mooc-fold').addEventListener('click', (e) => {
            e.stopPropagation();
            const b = $('mooc-body');
            const hidden = b.style.display === 'none';
            b.style.display = hidden ? 'flex' : 'none';
            $('mooc-fold').textContent = hidden ? '─' : '＋';
        });

        // 跨页恢复答案
        const saved = gv(SK.ANSWERS, '');
        if (saved && !$('ans-input').value) $('ans-input').value = saved;
        $('ans-input').addEventListener('input', () => sv(SK.ANSWERS, $('ans-input').value));
        installMonitorBox();
        bindButtons();
        if (isResultsPage()) setStatus('检测到“答题结果/已完成”页面：可直接用【提取结果页】或【勾选整卷】重做');
    }

    // 与 Python --monitor 对接的隐藏输入框：
    //  - 面板里那个「输出框序号」告诉你它是本页第几个输入框（1 起算）
    //  - 终端每次收到 Ctrl+V，就从这里读走内容（题面）或写回内容（答案）
    function installMonitorBox() {
        if (document.getElementById('mooc-python-io')) return;
        const box = document.createElement('input');
        box.id = 'mooc-python-io';
        box.type = 'text';
        box.autocomplete = 'off';
        box.style.cssText = 'position:fixed;left:50%;top:2px;transform:translateX(-50%);width:220px;' +
            'height:16px;opacity:.55;z-index:2147483001;font:11px system-ui;border:1px dashed #64748b;' +
            'border-radius:6px;background:#0f172a;color:#94a3b8;padding:1px 4px;';
        box.placeholder = '终端通信框';
        box.addEventListener('input', () => {
            const v = box.value || '';
            if (!v.startsWith(MONITOR_PREFIX)) return;
            try {
                const msg = JSON.parse(v.slice(MONITOR_PREFIX.length));
                if (msg && msg.quick) applyMonitoredAnswer(String(msg.quick));
            } catch (e) { }
            box.value = '';
        });
        document.body.appendChild(box);
        monitorBox = box;
        // 告诉用户这是第几个输入框（Python 读取顺序 = DOM 顺序）
        const idx = () => [...document.querySelectorAll('input, textarea')].indexOf(box) + 1;
        box.addEventListener('focus', () => setStatus(`通信框已就绪（本页第 ${idx()} 个输入框）`));
        setTimeout(() => setStatus(`就绪。终端请用 --monitor 并设置输出框序号 = ${idx()}`), 1500);
    }

    function guardBusy(fn) {
        return async () => {
            if (state.busy) { setStatus('上一个任务还在跑，先点【停止】'); return; }
            state.busy = true;
            state.run = true;
            const LOCK = ['btn-auto-crawl', 'btn-resume-crawl', 'btn-result-crawl', 'btn-auto-fill-all'];
            LOCK.forEach((id) => { if ($(id)) $(id).disabled = true; });
            try { await fn(); } catch (e) { setStatus(`出错：${e && e.message ? e.message : e}`, 'err'); }
            finally {
                state.busy = false;
                LOCK.forEach((id) => { if ($(id)) $(id).disabled = false; });
            }
        };
    }

    function bindButtons() {
        $('btn-auto-crawl').addEventListener('click', guardBusy(async () => {
            // 抓全卷前必须回到第 1 题，否则题目不完整
            const header = headerQuestionNumber();
            if (header && header > 1) {
                setStatus('当前不在第 1 题，正在自动回到第 1 题（最多退 30 屏）…');
                for (let i = 0; i < 30; i++) {
                    const prev = findPrevButton();
                    if (!prev) break;
                    const before = extractCurrentViewText();
                    const ok = await clickAndWait(prev, fp(before));
                    if (!ok) break;
                    const h = headerQuestionNumber();
                    if (!h || h <= 1) break;
                }
            }
            const collected = await crawlAllPages(state);
            await buildAndCopy(collected, '');
            $('mooc-report').innerHTML = '';
        }));

        $('btn-resume-crawl').addEventListener('click', guardBusy(async () => {
            const collected = await crawlAllPages(state);
            await buildAndCopy(collected, '');
        }));

        $('btn-result-crawl').addEventListener('click', guardBusy(async () => {
            const collected = await crawlResults();
            await buildAndCopy(collected, '此页面是【已提交结果页】。请优先依据页面上的“正确答案/我的答案/得分”整理，其他题目自行作答。\n');
        }));

        $('btn-pause').addEventListener('click', () => { state.run = false; setStatus('已暂停（当前屏处理完即停）'); });
        $('btn-stop').addEventListener('click', () => { state.run = false; setStatus('已停止自动翻页'); });

        $('btn-grab-once').addEventListener('click', () => {
            const text = extractCurrentViewText();
            if (!text) { setStatus('当前页抓不到题面', 'err'); return; }
            downloadTxt(`【单页兜底提取】\n${text}`, 'mooc_questions.txt');
            setStatus(`已导出 mooc_questions.txt（${text.length} 字）`, 'ok');
        });

        $('btn-auto-check').addEventListener('click', () => {
            const raw = $('ans-input').value.trim();
            if (!raw) { setStatus('请先填入答案'); return; }
            const { map, mode } = parseAnswers(raw);
            if (!Object.keys(map).length) { setStatus('答案串解析失败，请用 1:C 2:D 格式', 'err'); return; }
            const { checked, report } = checkCurrentPage(map, null);
            setStatus(`当前页已勾选 ${checked} 处（未提交，mode=${mode}）`, checked ? 'ok' : 'err');
            $('mooc-report').innerHTML = report.map((r) => `<div>${esc(r)}</div>`).join('');
        });

        $('btn-auto-fill-all').addEventListener('click', guardBusy(async () => {
            const raw = $('ans-input').value.trim();
            if (!raw) { setStatus('请先填入答案'); return; }
            const { map, mode } = parseAnswers(raw);
            const n = Object.keys(map).length;
            if (!n) { setStatus('答案串解析失败，请用 1:C 2:D 格式', 'err'); return; }
            setStatus(`解析到 ${n} 题答案（mode=${mode}），开始逐页勾选…`);
            const { total, details } = await fillAllPages(state, map);
            $('mooc-report').innerHTML = details.map((r) => `<div>${esc(r)}</div>`).join('');
            setStatus(`整卷勾选结束：累计 ${total} 处（未提交，请人工核对）`, 'ok');
        }));
    }

    // ======================= 启动 =======================
    function boot() {
        if (!$('mooc-helper-panel') && document.body) buildPanel();
    }

    let lastUrl = location.href;
    function onUrlMaybeChanged() {
        if (location.href === lastUrl) return;
        lastUrl = location.href;
        // SPA 路由切换后旧面板可能被 DOM 重建吞掉，稍后补回
        setTimeout(() => { if (!$('mooc-helper-panel') && document.body) buildPanel(); }, 800);
    }
    setInterval(onUrlMaybeChanged, 1200);

    function bootAll() {
        boot();
        installAutoCapture();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootAll);
    else bootAll();
})();
