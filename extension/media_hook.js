/* 在页面最早阶段拦截 fetch / XHR，记录所有媒体地址（m3u8/mp4/mp3/m4a/ts）。 */
(function () {
    if (window.__moocMediaHooked) return;
    window.__moocMediaHooked = true;
    window.__moocMedia = [];

    var RE = /\.(m3u8|mp4|mp3|m4a|ts)(\?|$|#)/i;

    function push(u) {
        try {
            if (!u || typeof u !== 'string') return;
            if (!/^https?:\/\//i.test(u)) return;
            if (!RE.test(u)) return;
            if (window.__moocMedia.indexOf(u) < 0) {
                window.__moocMedia.push(u);
                if (window.__moocMedia.length > 200) window.__moocMedia.shift();
            }
        } catch (e) { }
    }

    function inspectBody(body) {
        try {
            if (!body) return;
            var s = '';
            if (typeof body === 'string') s = body;
            else if (body instanceof URLSearchParams) s = body.toString();
            else return;
            var m = s.match(/https?:\/\/[^\s&"'<>]+\.(?:m3u8|mp4|mp3|m4a|ts)(?:\?[^\s&"'<>]*)?/gi);
            if (m) m.forEach(push);
        } catch (e) { }
    }

    var origFetch = window.fetch;
    if (origFetch) {
        window.fetch = function (input, init) {
            try {
                var u = (typeof input === 'string') ? input : (input && input.url);
                push(u);
                if (init && init.body) inspectBody(init.body);
            } catch (e) { }
            return origFetch.apply(this, arguments);
        };
    }

    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
        try { push(url); } catch (e) { }
        return origOpen.apply(this, arguments);
    };

    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
        try { inspectBody(body); } catch (e) { }
        return origSend.apply(this, arguments);
    };

    // 也快速扫一遍已存在的 video/source
    try {
        [].slice.call(document.querySelectorAll('video, video source, audio, audio source')).forEach(function (el) {
            push(el.currentSrc || el.src || el.getAttribute('src'));
        });
    } catch (e) { }
})();


// 定期把抓到的地址广播给隔离世界的内容脚本（跨世界只能用 postMessage）
setInterval(function () {
    try {
        if (window.__moocMedia && window.__moocMedia.length) {
            window.postMessage({ type: 'MOOC_MEDIA_URLS', urls: window.__moocMedia.slice() }, '*');
        }
    } catch (e) { }
}, 2000);
