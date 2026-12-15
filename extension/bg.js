/* 后台服务：创建标签页 + 批量下载文档 */
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg) return;

    if (msg.type === 'open-tab' && msg.url) {
        try {
            chrome.tabs.create({ url: msg.url, active: false }, function (tab) {
                if (tab && tab.id) {
                    setTimeout(function () { chrome.tabs.remove(tab.id, function () { }); }, 60000);
                }
                sendResponse({ ok: true, tabId: tab && tab.id });
            });
        } catch (e) {
            sendResponse({ ok: false, error: String(e) });
        }
        return true;
    }

    if (msg.type === 'download' && msg.url) {
        try {
            chrome.downloads.download({
                url: msg.url,
                filename: 'MOOC-DOCS/' + (msg.name || 'doc.pdf'),
                conflictAction: 'uniquify'
            }, function (id) {
                if (chrome.runtime.lastError) {
                    console.log('[MOOC] 下载失败', chrome.runtime.lastError.message);
                }
                sendResponse({ ok: !!id, id: id });
            });
        } catch (e) {
            sendResponse({ ok: false, error: String(e) });
        }
        return true;
    }
});
