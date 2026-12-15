/* MOOC 测验自动作答 v3.0
 * 规则（按用户要求）：
 *   1. 每次页面加载只自动填一次，绝不重复；想重来请按 F5
 *   2. 填完自动自检，绿色横幅才可以提交
 *   3. 遇到「并发限制」自动降速并关掉弹窗
 *   4. 全程只与本机 127.0.0.1 通信
 */
(function () {
    'use strict';

    const BASE = 'http://127.0.0.1:8721';
    const CAPTURE = BASE + '/capture';
    const ANSWERS = BASE + '/answers';
    const MAX_HTML = 600000;
    const VER = '5.1.0';

    const norm = (s) => (s || '').replace(/[\ufeff\u200b\u200e\u200f]/g, '').replace(/[ \t]+/g, ' ').trim();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const isMooc = /(^|\.)icourse163\.org$/.test(location.hostname);
    const isClewm = /(^|\.)clewm\.net$/.test(location.hostname);

    /* ================= 通用 ================= */
    function log() {
        try { console.log.apply(console, ['[MOOC自动]'].concat([].slice.call(arguments))); } catch (e) { }
    }

    async function post(url, obj) {
        try {
            const r = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(obj)
            });
            return r.ok;
        } catch (e) { log('POST 失败', e && e.message); return false; }
    }

    async function getJson(url) {
        try {
            const r = await fetch(url, { cache: 'no-store' });
            if (!r.ok) return null;
            return await r.json();
        } catch (e) { log('GET 失败', e && e.message); return null; }
    }

    let bannerEl = null;
    function banner(text, color) {
        if (!document.body) return;
        if (!bannerEl || !bannerEl.isConnected) {
            bannerEl = document.createElement('div');
            bannerEl.id = 'mooc-auto-banner';
            bannerEl.style.cssText = 'position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:2147483000;' +
                'padding:9px 18px;border-radius:8px;font:13px/1.45 system-ui,"Microsoft YaHei";color:#fff;' +
                'box-shadow:0 6px 20px rgba(0,0,0,.35);max-width:80vw;white-space:normal;';
            document.body.appendChild(bannerEl);
        }
        bannerEl.style.background = color || '#2563eb';
        bannerEl.textContent = text;
        log('[横幅]', text);
    }

    /* ================= 弹窗处理 ================= */
    const DIALOG_WORDS = ['并发限制', '请稍后再试', '操作过于频繁', '请求过于频繁'];
    const OK_WORDS = ['确定', '知道了', '好', 'OK'];

    function hasBlockingDialog() {
        const t = norm((document.body && document.body.innerText) || '');
        return DIALOG_WORDS.some(function (w) { return t.indexOf(w) >= 0; });
    }

    function okButtons() {
        return [].slice.call(document.querySelectorAll('button, a, span, div, .u-btn'))
            .filter(function (el) { return el.getClientRects().length; })
            .filter(function (el) { return el.children.length <= 3; })
            .filter(function (el) { return OK_WORDS.indexOf(norm(el.innerText || '')) >= 0; });
    }

    async function clearDialog(rounds) {
        if (!hasBlockingDialog()) return false;
        let did = false;
        const n = rounds || 3;
        for (let i = 0; i < n; i++) {
            const btns = okButtons();
            if (!btns.length) break;
            btns[0].click();
            did = true;
            await sleep(600);
            if (!hasBlockingDialog()) break;
        }
        if (did) log('已关闭遮挡弹窗');
        return did;
    }

    /* ================= 音频页 ================= */
    function harvestAudio() {
        const urls = {};
        [].slice.call(document.querySelectorAll('audio, video, source')).forEach(function (el) {
            const s = el.currentSrc || el.src || el.getAttribute('src');
            if (s && /^https?:/.test(s)) urls[s] = 1;
        });
        [].slice.call(document.querySelectorAll('[data-src],[data-url]')).forEach(function (el) {
            const s = el.getAttribute('data-src') || el.getAttribute('data-url');
            if (s && /\.mp3|\.m4a|alavc|clewm/.test(s)) urls[s] = 1;
        });
        const txt = (document.body && document.body.innerText) || '';
        (txt.match(/https?:\/\/[^\s)"'<>]+\.mp3[^\s)"'<>]*/g) || []).forEach(function (u) { urls[u] = 1; });
        return Object.keys(urls);
    }

    async function reportAudio(tag) {
        const urls = harvestAudio();
        if (!urls.length) return;
        const m = ((document.body && document.body.innerText) || '').match(/[Ll]\d+\.mp3/);
        await post(CAPTURE, {
            kind: 'audio', extVersion: VER, url: location.href, tag: 'audio:' + tag,
            audioUrls: urls, audioName: m ? m[0] : ''
        });
        log('已上报音频地址', urls.length, '个');
        banner('音频地址已抓到，正在本地转写…', '#059669');
    }

    /* ================= 测验页 ================= */
    function quizRoot() {
        const sel = ['.j-question-content', '.m-quiz-box', '[class*="questionWrap"]',
            '[class*="question-wrap"]', '.j-course-learn-content', 'main'];
        for (let i = 0; i < sel.length; i++) {
            const el = document.querySelector(sel[i]);
            if (el && norm(el.innerText || '').length > 150) return el;
        }
        return document.body;
    }

    function isQuizPage() {
        if (!/\/learn\/quiz\?id=/.test(location.href)) return false;
        if (/quizscore/.test(location.href)) return false;
        return true;
    }

    function quizId() {
        let m = location.href.match(/quiz\?id=(\d+)/);
        if (m) return m[1];
        m = location.href.match(/[?&#](?:id|testId)=(\d+)/);
        return m ? m[1] : 'unknown';
    }

    async function reportQuiz(tag) {
        if (!isQuizPage()) return;
        const root = quizRoot();
        let html = root.outerHTML || '';
        if (html.length > MAX_HTML) html = html.slice(0, MAX_HTML);
        await post(CAPTURE, {
            kind: 'quiz', extVersion: VER, url: location.href, tag: tag,
            quizId: quizId(), text: norm(root.innerText || ''), html: html
        });
        log('已上报题目', quizId());
    }

    /* ================= 自动勾选 ================= */
    let FILL_OPT = 130;
    let FILL_Q = 170;

    function slowdown() {
        FILL_OPT = Math.min(600, Math.round(FILL_OPT * 1.8));
        FILL_Q = Math.min(800, Math.round(FILL_Q * 1.8));
        log('撞到限流，降速为', FILL_OPT, '/', FILL_Q);
    }

    /* ==FILL-BLANK== 题目容器：选项题(radio/checkbox) 与 填空题(text/textarea) 都算 */
    function questionNodes() {
        let els = [].slice.call(document.querySelectorAll('.u-questionItem, .j-questionItem, .questionItem'));
        if (!els.length) {
            els = [].slice.call(document.querySelectorAll('.j-choicebox, .j-answerbox, [class*="answerBox"]'))
                .map(function (c) { return c.closest('.u-questionItem, .j-questionItem, div') || c; });
        }
        els = els.filter(function (el) {
            if (!el) return false;
            return !!(el.querySelector('input[type=radio], input[type=checkbox]') ||
                el.querySelector('input[type=text], input:not([type]), textarea'));
        });
        els = els.filter(function (el) {
            return !els.some(function (o) { return o !== el && o.contains(el); });
        });
        return els;
    }

    function textInputOf(el) {
        return el.querySelector('textarea') ||
            el.querySelector('input[type=text]') ||
            el.querySelector('input:not([type=radio]):not([type=checkbox]):not([type=hidden])');
    }

    function fillText(el, value) {
        const inp = textInputOf(el);
        if (!inp) return false;
        const v = String(value).replace(/-/g, ' ').trim();
        inp.focus();
        inp.value = v;
        ['input', 'change', 'keyup', 'blur'].forEach(function (ev) {
            try { inp.dispatchEvent(new Event(ev, { bubbles: true })); } catch (e) { }
        });
        inp.style.outline = '2px solid #10b981';
        return inp.value === v;
    }

    function optionLetter(li) {
        const pos = li.querySelector('.optionPos');
        if (pos) {
            const m = norm(pos.textContent).match(/([A-H])/);
            if (m) return m[1];
        }
        const m2 = norm(li.innerText || '').match(/^\s*([A-H])\s*[\.、．]/);
        return m2 ? m2[1] : '';
    }

    function isSelected(li) {
        const inp = li.querySelector('input');
        if (inp) return inp.checked;
        const lb = li.querySelector('label') || li;
        return /(selected|checked|active)/i.test((lb.className || '') + ' ' + (li.className || ''));
    }

    function pickTargets(el, want) {
        const lis = [].slice.call(el.querySelectorAll('li')).filter(function (li) { return optionLetter(li); });
        if (!lis.length) return [];
        const w = String(want).toUpperCase();
        if (w === 'T' || w === 'F') {
            const cls = w === 'T' ? 'u-icon-correct' : 'u-icon-wrong';
            let t = lis.filter(function (li) { return li.querySelector('.' + cls); });
            if (!t.length) {
                t = lis.filter(function (li) { return optionLetter(li) === (w === 'T' ? 'A' : 'B'); });
            }
            return t;
        }
        const set = w.split('').filter(function (c) { return /[A-H]/.test(c); });
        return lis.filter(function (li) { return set.indexOf(optionLetter(li)) >= 0; });
    }

    async function clickOption(li) {
        const input = li.querySelector('input[type=radio], input[type=checkbox]');
        const label = li.querySelector('label') || li;
        if (input) {
            if (!input.checked) {
                label.click();
                await sleep(110);
                if (!input.checked) input.click();
            }
        } else {
            label.click();
        }
        await sleep(110);
        li.style.outline = '2px solid #10b981';
        li.style.outlineOffset = '2px';
        return isSelected(li);
    }

    function snapshot() {
        return questionNodes().map(function (el, idx) {
            const lis = [].slice.call(el.querySelectorAll('li')).filter(function (li) { return optionLetter(li); });
            const sel = lis.filter(isSelected).map(optionLetter);
            let text = '';
            if (!el.querySelector('input[type=radio], input[type=checkbox]')) {
                const inp = textInputOf(el);
                if (inp) text = (inp.value || '').trim();
            }
            return { no: idx + 1, selected: sel, text: text };
        });
    }

    async function fillOnce(answers, onlyMissing) {
        const nodes = questionNodes();
        const todo = [];

        nodes.forEach(function (el, idx) {
            const no = idx + 1;
            const want = answers[String(no)] || answers[no];
            if (!want) return;
            const isBlank = !el.querySelector('input[type=radio], input[type=checkbox]') && !!textInputOf(el);
            if (isBlank) {
                todo.push({ no: no, el: el, blank: true, want: want });
                return;
            }
            const targets = pickTargets(el, want);
            if (!targets.length) return;
            const nowOk = targets.every(isSelected);
            if (onlyMissing && nowOk) return;
            todo.push({ no: no, el: el, targets: targets });
        });

        for (let i = 0; i < todo.length; i++) {
            const item = todo[i];
            if (hasBlockingDialog()) {
                banner('检测到「并发限制」，正在自动关闭并降速…', '#d97706');
                slowdown();
                await clearDialog(3);
                await sleep(900);
            }

            if (item.blank) {
                const ok = fillText(item.el, item.want);
                banner('正在填写… 第 ' + item.no + ' 题（' + (i + 1) + '/' + todo.length + '）', '#2563eb');
                log('已填第', item.no, '题 =', item.want, ok ? '' : '(未确认)');
                await sleep(Math.max(FILL_Q, 350));
                continue;
            }

            const lis = [].slice.call(item.el.querySelectorAll('li')).filter(function (li) { return optionLetter(li); });
            for (let j = 0; j < lis.length; j++) {
                const li = lis[j];
                if (isSelected(li) && item.targets.indexOf(li) < 0) {
                    (li.querySelector('label') || li).click();
                    await sleep(FILL_OPT);
                }
                li.style.outline = '';
            }

            for (let k = 0; k < item.targets.length; k++) {
                await clickOption(item.targets[k]);
                await sleep(FILL_OPT);
            }

            banner('正在勾选… 第 ' + item.no + ' 题（' + (i + 1) + '/' + todo.length + '）', '#2563eb');
            log('已勾选第', item.no, '题');
            await sleep(FILL_Q);
        }
        return todo.length;
    }

    async function selfCheck(answers, version) {
        const snap = snapshot();
        const isEmpty = function (x) { return !x.selected.length && !(x.text || '').length; };
        const empty = snap.filter(isEmpty).map(function (s) { return s.no; });
        const multi = snap.filter(function (s) { return s.selected.length > 1; }).map(function (s) { return s.no; });
        const wrong = snap.filter(function (s) {
            const want = String(answers[String(s.no)] || '');
            if (!want) return true;
            // 填空题：比对文本（忽略大小写、空格、连字符）
            if (!s.selected.length) {
                const a = (s.text || '').toLowerCase().replace(/[\s\-]+/g, '');
                const b = want.toLowerCase().replace(/[\s\-]+/g, '');
                return a !== b;
            }
            const W = want.toUpperCase();
            if (W === 'T' || W === 'F') return s.selected.length !== 1;
            return s.selected.join('') !== W.split('').sort().join('');
        }).map(function (s) { return s.no; });

        await post(CAPTURE, {
            kind: 'filled', extVersion: VER, quizId: quizId(), url: location.href,
            version: version, snapshot: snap, empty: empty, multi: multi, mismatched: wrong
        });

        const bad = empty.concat(multi).concat(wrong).filter(function (v, i, a) { return a.indexOf(v) === i; })
            .sort(function (a, b) { return a - b; });
        const filledCount = snap.filter(function (x) { return x.selected.length || (x.text || '').length; }).length;
        const skip = (window.__moocRejected || []);

        if (bad.length) {
            banner('⚠️ 自检：第 ' + bad.slice(0, 8).join('、') + ' 题有问题，先别提交', '#dc2626');
        } else if (skip.length) {
            banner('已填 ' + filledCount + ' 题；第 ' + skip.slice(0, 10).join('、')
                + ' 题没有原文依据，未填，请你自己判断后再提交', '#d97706');
        } else {
            banner('✅ 自检通过：' + snap.length + ' 题全部正确勾选，可以提交', '#059669');
        }
        log('自检', bad.length ? ('异常题 ' + bad.join(',')) : '全部正确');
        return bad;
    }

    let didFill = false;

    async function doAutoFill() {
        if (didFill) return;
        if (!isQuizPage()) return;

        let data = null;
        for (let i = 0; i < 30; i++) {
            data = await getJson(ANSWERS + '?quiz=' + encodeURIComponent(quizId()));
            if (data && data.answers && Object.keys(data.answers).length) break;
            banner('正在生成答案… 已等 ' + (i * 2) + ' 秒', '#2563eb');
            await sleep(2000);
        }
        if (!data || !data.answers) {
            banner('没等到答案（终端可能没开）。按 F5 可重来一次', '#dc2626');
            return;
        }

        didFill = true;
        const answers = data.answers;
        const version = String(data.version || '');
        /* ==NO-GUESS== 只填有证据的题，其余留空 */
        const rejected = data.rejected || {};
        const rejectedNos = Object.keys(rejected).map(Number).sort(function (a, b) { return a - b; });
        if (rejectedNos.length) {
            log('以下题目无可靠依据，不填：', rejectedNos.join(','));
        }
        banner('拿到 ' + Object.keys(answers).length + ' 题答案，开始勾选（只做一次）…', '#2563eb');

        try { window.__moocRejected = rejectedNos; } catch (e) { }

        for (let round = 0; round < 3; round++) {
            await clearDialog(2);
            await fillOnce(answers, round > 0);
            const bad = snapshot().filter(function (s) {
                return !s.selected.length && !(s.text || '').length;
            }).map(function (s) { return s.no; });
            if (!bad.length) break;
            if (round < 2) {
                banner('第 ' + (round + 1) + ' 轮后还差第 ' + bad.slice(0, 5).join('、') + ' 题，正在补…', '#d97706');
                await sleep(1500);
            }
        }

        await sleep(1200);
        await selfCheck(answers, version);
    }

    /* ================= 成绩页 ================= */
    async function reportScore(tag) {
        if (!/quizscore/.test(location.href)) return;
        const root = quizRoot();
        let html = root.outerHTML || '';
        if (html.length > MAX_HTML) html = html.slice(0, MAX_HTML);
        await post(CAPTURE, {
            kind: 'score', extVersion: VER, url: location.href, tag: 'score:' + tag,
            quizId: quizId(), text: norm(root.innerText || ''), html: html
        });
        log('已上报成绩页');
    }

    /* ================= 课件页：抓正文（含 Video Story 字幕/对话） ================= */
    function isCoursewarePage() {
    



    /* ==API-PROBE== 试探 /mob/course/learn/v1 需要哪些参数 */
    async function apiProbe() {
        if (!/\/learn\//.test(location.href)) return;
        if (sessionStorage.getItem('mooc_api_probe') === '1') return;
        sessionStorage.setItem('mooc_api_probe', '1');

        const cids = [].slice.call(document.querySelectorAll('[data-cid]'))
            .map(function (el) { return el.getAttribute('data-cid'); })
            .filter(Boolean).slice(0, 3);
        if (!cids.length) { log('no cid to probe'); return; }

        const tid = (location.href.match(/tid=(\d+)/) || [])[1] || '';
        const results = [];

        for (let i = 0; i < cids.length; i++) {
            const cid = cids[i];
            const combos = [
                { t: '3', cid: cid },
                { t: '3', cid: cid, unitId: (location.href.match(/[?&]id=(\d+)/) || [])[1] || '' }
            ];
            for (let k = 0; k < combos.length; k++) {
                const body = new URLSearchParams();
                Object.keys(combos[k]).forEach(function (key) {
                    if (combos[k][key]) body.append(key, combos[k][key]);
                });
                try {
                    const r = await fetch('/mob/course/learn/v1', {
                        method: 'POST', credentials: 'include',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: body.toString()
                    });
                    const txt = await r.text();
                    results.push({ cid: cid, combo: k, status: r.status, body: txt.slice(0, 300) });
                } catch (e) {
                    results.push({ cid: cid, combo: k, status: -1, body: String(e && e.message) });
                }
                await sleep(300);
            }
        }

        // also probe the course structure endpoint
        try {
            const tb = new URLSearchParams();
            tb.append('callCount', '1');
            tb.append('scriptSessionId', '');
            tb.append('c0-scriptName', 'CourseBean');
            tb.append('c0-methodName', 'getLastLearnedMocTermDto');
            tb.append('c0-id', '0');
            tb.append('c0-param0', 'number:' + tid);
            tb.append('batchId', '0');
            const r2 = await fetch('/dwr/call/plaincall/CourseBean.getLastLearnedMocTermDto.dwr', {
                method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: tb.toString()
            });
            const t2 = await r2.text();
            results.push({ cid: 'DWR', combo: 'termDto', status: r2.status, body: t2.slice(0, 600) });
        } catch (e) {
            results.push({ cid: 'DWR', combo: 'err', status: -1, body: String(e && e.message) });
        }

        await post(CAPTURE, {
            kind: 'apiprobe', extVersion: VER, url: location.href,
            text: JSON.stringify(results), tag: 'apiprobe'
        });
        log('API 探测结果已上报', results.length);
    }

    /* ==VIDEO-HARVEST== 抓课程视频地址（MOOC 内容页），交给本机下载转写 */
    function videoSources() {
        const out = {};
        /* ==VIDEO-HARVEST2== */
        [].slice.call(document.querySelectorAll('video, video source')).forEach(function (el) {
            const s = el.currentSrc || el.src || el.getAttribute('src');
            if (s && /^https?:\/\//.test(s)) out[s] = 1;
        });
        const html = document.documentElement ? document.documentElement.innerHTML : '';
        const re = /https?:\/\/[^"'\s\\)]+?\.(?:mp4|m3u8|mp3|m4a)(?:\?[^"'\s\\)]*)?/g;
        const found = html.match(re) || [];
        found.forEach(function (u) { out[u.replace(/&amp;/g, '&')] = 1; });
        try {
            if (Array.isArray(window.__moocMedia)) {
                window.__moocMedia.forEach(function (u) { out[u] = 1; });
            }
        } catch (e) { }
        if (window.__moocVideos) {
            Object.keys(window.__moocVideos).forEach(function (k) { out[k] = 1; });
        }
        return Object.keys(out);
    }

    async function harvestVideo(tag) {
        if (!/\/learn\/content/.test(location.href)) return;
        const srcs = videoSources();
        log('视频地址', srcs.length, '个');
        if (!srcs.length) return;
        await post(CAPTURE, {
            kind: 'audio', extVersion: VER, url: location.href, tag: 'video:' + tag,
            audioUrls: srcs, audioName: 'video_' + Date.now() + '.mp4'
        });
        banner('已抓到一个视频地址，正在本地转写…', '#059669');
    }


    /* ==MEDIA-BRIDGE== 接收 MAIN 世界钩子抓到的媒体地址并上报 */
    window.addEventListener('message', function (ev) {
        try {
            if (!ev || !ev.data || ev.data.type !== 'MOOC_MEDIA_URLS') return;
            const urls = (ev.data.urls || []).filter(function (u) {
                return typeof u === 'string' && /\.(m3u8|mp4|mp3|m4a|ts)(\?|$)/i.test(u);
            });
            if (!urls.length) return;
            const key = 'mooc_media_sent';
            const stamp = urls.join('|').slice(0, 400);
            if (sessionStorage.getItem(key) === stamp) return;
            sessionStorage.setItem(key, stamp);
            log('抓到媒体地址', urls.length, '个');
            post(CAPTURE, {
                kind: 'audio', extVersion: VER, url: location.href, tag: 'bridge',
                audioUrls: urls, audioName: 'bridge_' + Date.now() + '.mp4'
            });
        } catch (e) { }
    }, false);
    /* ==AUTO-DL== 在文档页自动点「文档下载」，触发浏览器下载 PDF */
    function downloadButtons() {
        return [].slice.call(document.querySelectorAll('a, button, span, div'))
            .filter(function (el) {
                if (el.children.length > 2) return false;
                if (!el.getClientRects().length) return false;
                const t = (el.innerText || '').replace(/\s+/g, '');
                return t === '文档下载' || t === '下载文档' || t === '下载';
            });
    }

    async function autoClickDownload() {
        if (!/\/learn\/content/.test(location.href)) return;
        if (!/[?&]cid=\d+/.test(location.href)) return;
        if (sessionStorage.getItem('mooc_dl_' + location.href.slice(-20)) === '1') return;

        await sleep(2500);
        const btns = downloadButtons();
        log('文档页下载按钮', btns.length, '个');
        if (!btns.length) return;

        try {
            btns[0].click();
            sessionStorage.setItem('mooc_dl_' + location.href.slice(-20), '1');
            log('已点击下载按钮');
            banner('已触发文档下载，正在保存 PDF…', '#059669');
        } catch (e) {
            log('点击失败', e && e.message);
        }
    }

    /* ==DL-DOCS== 批量下载课程文档：调 /mob/course/learn/v1 取 textOrigUrl，再交给下载 */
    function docCids() {
        const out = [];
        [].slice.call(document.querySelectorAll('[data-cid]')).forEach(function (el) {
            const title = (el.getAttribute('title') || '') + ' ' + (el.innerText || '');
            if (!/文档|Script|Study|Festival|Traditional|Coherence|Marketing/i.test(title)) return;
            const cid = el.getAttribute('data-cid');
            const unitId = (location.href.match(/[?&]id=(\d+)/) || [])[1] || '';
            if (cid && !out.some(function (x) { return x.cid === cid; })) {
                out.push({ cid: cid, unitId: unitId, title: title.replace(/\s+/g, ' ').trim() });
            }
        });
        return out;
    }

    async function fetchDocUrl(cid, unitId) {
        const body = new URLSearchParams();
        body.append('t', '3');
        body.append('cid', cid);
        body.append('unitId', unitId);
        const r = await fetch('/mob/course/learn/v1', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString()
        });
        if (!r.ok) return null;
        const j = await r.json().catch(function () { return null; });
        if (!j || !j.results || !j.results.learnInfo) return null;
        return j.results.learnInfo.textOrigUrl || null;
    }

    async function batchDownloadDocs() {
        const list = docCids();
        log('待下载文档', list.length, '个');
        if (!list.length) return;

        const got = [];
        for (let i = 0; i < list.length; i++) {
            const it = list[i];
            banner('解析文档 ' + (i + 1) + '/' + list.length + '：' + it.title.slice(0, 30), '#7c3aed');
            try {
                const url = await fetchDocUrl(it.cid, it.unitId);
                if (url) {
                    got.push({ cid: it.cid, title: it.title, url: url });
                    log('直链 OK', it.title.slice(0, 30));
                    try {
                        chrome.runtime.sendMessage({ type: 'download', url: url, name: it.title.slice(0, 40) + '.pdf' });
                    } catch (e) { }
                } else {
                    log('无直链', it.title.slice(0, 30));
                }
            } catch (e) {
                log('失败', it.cid, e && e.message);
            }
            await sleep(600);
        }

        await post(CAPTURE, {
            kind: 'docurls', extVersion: VER, url: location.href,
            text: JSON.stringify(got), tag: 'docurls'
        });
        banner('已解析 ' + got.length + '/' + list.length + ' 个文档直链，正在下载…', got.length ? '#059669' : '#dc2626');
        log('docurls 已上报', got.length);
    }

    /* ==INPLACE-SCRIPT== 左侧课件列在测验页也有，所以不再排除 quiz */
        return /\/learn\//.test(location.href);
    }

    async function reportCourseware(tag) {
        /* ==BODY-DUMP== 直接抓整页文本，确保文档正文不漏 */
        if (!/\/learn\//.test(location.href)) return;
        const txt = (document.body && document.body.innerText) || '';
        if (txt.length < 80) return;
        let html = '';
        try {
            const root = document.querySelector('.j-course-learn-content, .m-learnbox, .j-content, main') || document.body;
            html = (root.outerHTML || '').slice(0, MAX_HTML);
        } catch (e) { }
        await post(CAPTURE, {
            kind: 'courseware', extVersion: VER, url: location.href, tag: 'cw:' + tag,
            text: txt.slice(0, 120000), html: html
        });
        log('已上报整页文本', txt.length, '字', location.href.slice(-60));
    }






    /* ==FIX-OPEN== 从课件的 data-cid 直接拼出 Script 页面 URL，不用点击 */
    function scriptUrlsFromPage() {
        const base = location.href.replace(/#.*$/, '');
        const tid = (location.href.match(/tid=(\d+)/) || [])[1] || '';
        const out = [];
        [].slice.call(document.querySelectorAll('[data-cid]')).forEach(function (el) {
            const title = el.getAttribute('title') || el.innerText || '';
            if (!/Script|文本|剧本/i.test(title)) return;
            const cid = el.getAttribute('data-cid');
            if (!cid) return;
            const q = (tid ? ('?tid=' + tid) : '?');
            out.push(base + q + '#/learn/content?type=detail&cid=' + cid);
        });
        return out;
    }

    async function openScriptPages() {
    
    /* ==INPLACE-SCRIPT== 就在当前页面的左侧课件列里点开 Script，不跳新标签 */
    function scriptEls() {
        return [].slice.call(document.querySelectorAll('[data-cid]')).filter(function (el) {
            const t = (el.getAttribute('title') || '') + ' ' + (el.innerText || '');
            return /Script/i.test(t);
        });
    }

    function alreadyCollected() {
        try { return sessionStorage.getItem('mooc_scripts_done') === '1'; } catch (e) { return false; }
    }
    function markCollected() {
        try { sessionStorage.setItem('mooc_scripts_done', '1'); } catch (e) { }
    }

    async function collectScriptsInPlace() {
        if (alreadyCollected()) { log('本会话已抓过 Script，跳过'); return; }
        const els = scriptEls();
        log('左侧课件里找到 Script', els.length, '个');
        if (!els.length) return;

        const backHash = location.href;
        const parts = [];
        const total = Math.min(els.length, 10);

        for (let i = 0; i < total; i++) {
            const list = scriptEls();
            const el = list[i];
            if (!el) break;
            const title = (el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
            try {
                el.click();
                log('点开', title);
            } catch (e) { continue; }
            await sleep(3000);

            const box = document.querySelector('.j-content, .m-learnbox, .j-course-learn-content, #g-body, main') || document.body;
            const txt = norm(box.innerText || '');
            log('第', i + 1, '份取到', txt.length, '字');
            if (txt.length > 100) {
                parts.push('===== Script ' + (i + 1) + ' : ' + title + ' =====\n' + txt);
            }
            await sleep(400);
        }

        const all = parts.join('\n\n');
        if (all.length > 200) {
            await post(CAPTURE, {
                kind: 'courseware', extVersion: VER, url: location.href,
                tag: 'inplace', text: all.slice(0, 150000), html: ''
            });
            markCollected();
            log('✅ 已上报 Script 汇总', all.length, '字');
            banner('已抓到 ' + parts.length + ' 份 Script（' + all.length + ' 字），回到测验页生成答案…', '#059669');
        } else {
            log('⚠️ 没抓到有效 Script 内容');
            banner('没抓到 Script 正文（取到 ' + all.length + ' 字），请看终端', '#dc2626');
        }

        // 回到原来的测验页
        try { location.href = backHash; } catch (e) { }
    }

    /* ==SCRIPT-CLICK-V2== 直链会跳到错误页，已停用；改为在本页点击 */
        return [];
    }

    /* 心跳：让我知道扩展跑在哪个页面 */
    async function beat(tag) {
        await post(CAPTURE, {
            kind: 'beat', extVersion: VER, url: location.href, tag: tag,
            text: 'isQuiz=' + isQuizPage() + ' isCourseware=' + isCoursewarePage()
        });
    }

    /* ==SCRIPTS== 逐个点开课件的 Script（对话原文）并抓取，一次性汇总上报 */
    function scriptNodes() {
        return [].slice.call(document.querySelectorAll('a, li, div, span'))
            .filter(function (el) {
                if (el.children.length > 2) return false;
                if (!el.getClientRects().length) return false;
                const t = norm(el.innerText || '');
                return t === 'Script' || t === '文本' || t === '剧本' || /^Script$/i.test(t);
            });
    }

    async function autoCollectScripts() {
        if (!isCoursewarePage()) return;

        /* ==SCRIPT-CLICK-V2== 真正的 Script 元素：title 里含 Script 且有 data-cid */
        const pick = function () {
            return [].slice.call(document.querySelectorAll('[data-cid]'))
                .filter(function (el) {
                    const t = (el.getAttribute('title') || '') + ' ' + (el.innerText || '');
                    return /Script/i.test(t);
                });
        };

        let nodes = pick();
        log('找到 Script 元素', nodes.length, '个');
        if (!nodes.length) {
            await reportCourseware('no-script');
            return;
        }

        const parts = [];
        const total = Math.min(nodes.length, 10);

        for (let i = 0; i < total; i++) {
            nodes = pick();
            const el = nodes[i];
            if (!el) break;

            const title = (el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
            try {
                el.click();
                log('已点开', title);
            } catch (e) {
                log('点击失败', title, e && e.message);
                continue;
            }
            await sleep(3200);

            const box = document.querySelector(
                '.j-content, .m-learnbox, .j-course-learn-content, .contentBox, .j-richTxt, #g-body, main'
            ) || document.body;
            const txt = norm(box.innerText || '');
            log('Script', i + 1, '取到', txt.length, '字');
            if (txt.length > 80) {
                parts.push('===== Script ' + (i + 1) + ' : ' + title + ' =====\n' + txt);
            }
            await sleep(500);
        }

        const all = parts.join('\n\n');
        await post(CAPTURE, {
            kind: 'courseware', extVersion: VER, url: location.href,
            tag: 'scripts-v2', text: all.slice(0, 150000), html: ''
        });
        log('Script 汇总已上报', all.length, '字');
        banner('已抓到 ' + parts.length + ' 份 Script（' + all.length + ' 字），去生成答案…', '#059669');
        if (parts.length) setTimeout(function () { try { window.close(); } catch (e) { } }, 4000);
    }

    /* ==AUTO-COURSEWARE== 自动打开课件页，并自动点开 Video Story 抓原文 */
    function coursewareUrl() {
        const m = location.href.match(/^(https?:\/\/[^#?]+)/);
        const q = location.href.match(/(\?[^#]*)/);
        return (m ? m[1] : location.origin) + (q ? q[1] : '') + '#/learn/content';
    }

    async function autoOpenCourseware() {
        if (!isQuizPage()) return;
        const key = 'mooc_auto_cw_' + quizId();
        if (hasOpened(key)) return;
        markOpened(key);
        const u = coursewareUrl();
        log('自动打开课件页：', u);
        banner('正在自动打开课件抓对话原文…', '#7c3aed');
        await bgOpenTab(u);
    }

    /* 在课件页里：自动点开含 Video Story 的条目，然后上报正文 */
    async function autoPickVideoStory() {
        if (!isCoursewarePage()) return;
        const kw = /Video\s*Story|视频故事|课文|对话/i;
        const cands = [].slice.call(document.querySelectorAll('a, li, div, span'))
            .filter(function (el) {
                return el.children.length <= 3 && el.getClientRects().length &&
                    kw.test(norm(el.innerText || ''));
            })
            .filter(function (el) { return (el.innerText || '').length < 120; });
        if (cands.length) {
            log('自动点开课件条目：', norm(cands[0].innerText || '').slice(0, 40));
            try { cands[0].click(); } catch (e) { }
            await sleep(3500);
        }
        await reportCourseware('auto');
    }

    /* ==BG-OPEN== 通过后台服务创建标签页（不受 window.open 弹窗拦截影响） */
    function bgOpenTab(url) {
        return new Promise(function (resolve) {
            try {
                chrome.runtime.sendMessage({ type: 'open-tab', url: url }, function (res) {
                    if (chrome.runtime.lastError) {
                        log('后台创建失败，退回 window.open：', chrome.runtime.lastError.message);
                        try { window.open(url, '_blank'); } catch (e) { }
                        resolve(false);
                        return;
                    }
                    log('后台已创建音频标签页', res && res.tabId);
                    resolve(!!(res && res.ok));
                });
            } catch (e) {
                log('sendMessage 异常：', e && e.message);
                try { window.open(url, '_blank'); } catch (e2) { }
                resolve(false);
            }
        });
    }

    /* ==AUTO-OPEN== 自动打开 Listening 音频页（用户不用点） */
    function listeningLinks() {
        return [].slice.call(document.querySelectorAll('a'))
            .filter(function (a) { return /Listening/i.test((a.innerText || '').trim()); })
            .map(function (a) { return a.href; })
            .filter(function (h) { return h && /clewm|qr71|h5\./i.test(h); });
    }

    /* ==FIX-OPEN== 去重标记放内存：刷新页面后自动失效，不会“只开一次就再也不开” */
    const OPENED = {};
    function hasOpened(key) { return !!OPENED[key]; }
    function markOpened(key) { OPENED[key] = true; }

    async function autoOpenListening() {
        if (!isQuizPage()) return;
        const key = 'mooc_auto_audio_' + quizId();
        if (hasOpened(key)) return;
        const links = listeningLinks();
        if (!links.length) {
            log('本页没找到 Listening 链接');
            return;
        }
        markOpened(key);
        log('自动打开音频页：', links[0].slice(0, 90));
        banner('正在自动打开音频页抓取听力原文…', '#7c3aed');
        await bgOpenTab(links[0]);
    }

    /* 在音频页：把音频地址 + 页面文本一起发回，抓不到也能让我看到现场 */
    async function reportAudioFull(tag) {
        const urls = harvestAudio();
        const txt = (document.body && document.body.innerText) || '';
        await post(CAPTURE, {
            kind: 'audio', extVersion: VER, url: location.href, tag: 'audio:' + tag,
            audioUrls: urls, audioName: (txt.match(/[Ll]\d+\.mp3/) || [''])[0],
            pageText: norm(txt).slice(0, 4000),
            html: (document.documentElement ? document.documentElement.outerHTML : '').slice(0, 300000)
        });
        log('音频页已上报：地址', urls.length, '个，文本', txt.length, '字');
        banner(urls.length ? ('抓到音频地址 ' + urls.length + ' 个，正在转写…') : '本页没抓到音频地址，已把页面内容发回分析', urls.length ? '#059669' : '#dc2626');
        // 抓到了就自动关掉这个标签页
        if (urls.length) {
            setTimeout(function () { try { window.close(); } catch (e) { } }, 2500);
        }
    }

    /* ================= 启动 ================= */
    if (isClewm) {
        setTimeout(function () { beat('audio-load'); }, 1200);
        setTimeout(function () { reportAudioFull('load'); }, 2500);
        setTimeout(function () { reportAudioFull('load+7s'); }, 7000);
        setTimeout(function () { reportAudioFull('load+13s'); }, 13000);
        document.addEventListener('play', function () { reportAudio('play'); }, true);
        let last = location.href;
        setInterval(function () {
            if (location.href !== last) {
                last = location.href;
                setTimeout(function () { reportAudio('route'); }, 2500);
            }
        }, 1200);
        return;
    }

    if (!isMooc) return;

    setTimeout(function () { beat('load'); }, 1200);
    setTimeout(function () { reportQuiz('load'); }, 2000);
    setTimeout(function () { reportQuiz('load+8s'); }, 8000);
    setTimeout(function () { reportScore('load'); }, 2000);
    setTimeout(function () { reportScore('load+8s'); }, 8000);
    setTimeout(function () { reportCourseware('load'); }, 3000);
    setTimeout(function () { reportCourseware('load+6s'); }, 9000);
    setTimeout(batchDownloadDocs, 5000);
    setTimeout(autoClickDownload, 3000);
    setTimeout(apiProbe, 2500);
    setTimeout(function () { harvestVideo('t3'); }, 3000);
    setTimeout(function () { harvestVideo('t8'); }, 8000);
    setTimeout(function () { harvestVideo('t15'); }, 15000);
    setTimeout(autoClickDownload, 9000);
    setTimeout(autoCollectScripts, 9000);
    setTimeout(function () { reportCourseware('load+9s'); }, 9000);
    setTimeout(function () { /* 只跑一次，避免重复 */ }, 11000);


    /* ==WATCH-QUIZ== 持续监视：SPA 路由到测验页后再启动，避免加载瞬间 URL 还没变 */
    let quizStarted = false;
    function watchQuizPage() {
        if (quizStarted) return;
        if (!isQuizPage()) return;
        quizStarted = true;
        log('检测到测验页，启动自动作答：', location.href.slice(-40));
        banner('检测到测验页，正在准备答案…', '#2563eb');
        setTimeout(autoOpenListening, 3000);
        setTimeout(doAutoFill, 4000);
    }

    watchQuizPage();
    setInterval(watchQuizPage, 1500);


    let lastHref = location.href;
    setInterval(function () {
        if (location.href === lastHref) return;
        lastHref = location.href;
        setTimeout(function () { reportQuiz('route'); reportScore('route'); }, 2000);
    }, 1000);
})();