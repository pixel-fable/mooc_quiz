/**
 * tests/legacy-spoc.test.mjs — 旧版 SPOC 分支隔离、复合锚点快照、真鼠标点击/发评适配
 * 全部 happy-dom + 假 CDP；不连 9222、不发任何真实平台请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { openStore } from '../../packages/storage/sqlite-store.mjs';
import {
  contentSnippet,
  publishAreaFromUrl
} from '../../packages/like-exchange/model.mjs';
import { createLikeRelayWorker } from '../../packages/like-exchange/worker.mjs';
import {
  createLegacySpocAdapter,
  snapshotLegacySpocDocument
} from '../../packages/site-icourse163/legacy-spoc.mjs';

const PAGE_A = 'https://www.icourse163.org/spoc/learn/ENG-1?tid=1488#/learn/content?type=detail&id=11&cid=222';
const AREA_A = publishAreaFromUrl(PAGE_A);

function rect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
}

function itemHtml({
  uid = '1001',
  nick = 'Alice',
  display = nick,
  time = '刚刚',
  text = 'Hello everyone, nice to meet you!',
  likes = 3,
  upClass = '',
  upExtra = ''
} = {}) {
  return `<div class="m-detailInfoItem">
    <div class="f-richEditorText j-content"><p>${text}</p></div>
    <div class="bar">
      <div class="j-name"><span class="userInfo"><a class="f-fcgreen" href="#/learn/forumpersonal?uid=${uid}" title="${nick}">${display}</a></span></div>
      <span class="j-time">${time}</span>
      <a href="javascript:;" class="j-up ${upClass}" ${upExtra}><i class="u-icon-thumb-up"></i></a>
      <span class="j-num" title="${likes}">${likes}</span>
      <a href="javascript:;" class="j-down">踩</a>
      <a href="javascript:;" class="j-cmtBtn">评论</a>
    </div>
  </div>`;
}

function legacyHtml(items, extra = '') {
  return `<div class="m-data-lists f-cb f-pr j-data-list auto-1797000000000">${items.join('')}</div>${extra}`;
}

function editorHtml() {
  return `<div class="editor-wrap">
    <div class="ql-editor" contenteditable="true"></div>
    <a href="javascript:;" class="j-edit-btn editbtn">发表回复</a>
    <a href="javascript:;" class="editBtn j-reportBtn">举报</a>
  </div>`;
}

/**
 * 造 happy-dom 页面并给关键元素装上可控几何。
 * 文档绝对坐标：首个 .m-detailInfoItem top=800，后续每条 +300；.j-up 相对 item 偏移 (25,8)，尺寸 20×20。
 */
function makeWindow(html, { url = PAGE_A, scrollY = 0 } = {}) {
  const win = new Window({ url });
  let scroll = scrollY;
  win.__obscureLike = false;
  win.__clicks = 0;
  Object.defineProperty(win, 'scrollX', { get: () => 0, configurable: true });
  Object.defineProperty(win, 'scrollY', { get: () => scroll, configurable: true });
  win.scrollTo = (x, y) => {
    // 适配器用标准的 window.scrollTo({top, behavior:'instant'})；老测试辅助也兼容 (x,y)。
    const top = x && typeof x === 'object' ? x.top : y;
    scroll = Math.max(0, Number(top) || 0);
  };
  const doc = win.document;
  doc.body.innerHTML = html;
  const proto = win.HTMLElement.prototype;
  const rectOf = function () {
    if (this.matches && this.matches('.m-detailInfoItem')) {
      const list = this.closest('.m-data-lists.j-data-list');
      const idx = list ? [].slice.call(list.querySelectorAll('.m-detailInfoItem')).indexOf(this) : 0;
      return rect(100, 800 + idx * 300 - scroll, 600, 120);
    }
    if (this.matches && this.matches('.j-up')) {
      const item = this.closest('.m-detailInfoItem');
      if (!item) return rect(0, 0, 0, 0);
      const r = item.getBoundingClientRect();
      return rect(r.left + 25, r.top + 8, 20, 20);
    }
    if (this.matches && this.matches('.ql-editor')) return rect(50, 150 - scroll, 500, 80);
    if (this.matches && this.matches('.j-edit-btn')) return rect(70, 250 - scroll, 110, 30);
    return rect(0, 0, 0, 0);
  };
  proto.getBoundingClientRect = rectOf;
  proto.getClientRects = function () {
    const r = this.getBoundingClientRect();
    return r.width > 0 ? [r] : [];
  };
  // 模拟浏览器 scrollIntoView：把元素移到视口中部，更新共享的 scroll。
  proto.scrollIntoView = function () {
    const r = this.getBoundingClientRect();
    scroll = Math.max(0, scroll + r.top - 100);
  };
  const inside = (r, x, y) => r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  doc.elementFromPoint = (x, y) => {
    if (win.__obscureLike) return null;
    const ed = doc.querySelector('.ql-editor');
    if (ed && inside(ed.getBoundingClientRect(), x, y)) return ed;
    const btn = doc.querySelector('.j-edit-btn');
    if (btn && inside(btn.getBoundingClientRect(), x, y)) return btn;
    for (const up of [].slice.call(doc.querySelectorAll('.j-up'))) {
      if (inside(up.getBoundingClientRect(), x, y)) return up;
    }
    return null;
  };
  return { win, doc, getScroll: () => scroll };
}

function anchorFromItem(item, extra = {}) {
  return {
    moocNickname: item.moocNickname,
    moocUid: item.uid,
    contentSnippet: contentSnippet(item.text, 50),
    publishTimeStr: item.publishTimeStr,
    docX: item.docX,
    docY: item.docY,
    publishArea: AREA_A,
    ...extra
  };
}

function fakeClock(start = 1000) {
  const state = { value: start };
  return {
    state,
    now: () => state.value,
    sleep: async ms => { state.value += Math.max(1, Number(ms) || 1); }
  };
}

function clickCdp(win, { noLikeChange = false } = {}) {
  const sends = [];
  return {
    sends,
    async ev(expr) { return win.eval(expr); },
    async send(method, params = {}) {
      sends.push({ method, params });
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        for (const up of [].slice.call(win.document.querySelectorAll('.j-up'))) {
          const r = up.getBoundingClientRect();
          if (params.x < r.left || params.x > r.right || params.y < r.top || params.y > r.bottom) continue;
          win.__clicks++;
          if (!noLikeChange) {
            const item = up.closest('.m-detailInfoItem');
            const num = item.querySelector('.j-num');
            const next = Number(num.getAttribute('title')) + 1;
            num.setAttribute('title', String(next));
            num.textContent = String(next);
            up.classList.add('voted');
          }
          break;
        }
      }
      return {};
    }
  };
}

test('旧版 SPOC 快照：严格只认 .m-data-lists.j-data-list，字段/坐标/偏移/uid/已赞态齐全', () => {
  const html = legacyHtml([
    itemHtml({ uid: '1001', nick: 'Alice', display: 'Ali...', text: '  Hello   everyone  ', time: '刚刚', likes: 7 }),
    itemHtml({ uid: '2002', nick: 'Bob', upClass: 'voted', likes: '12', text: 'Second comment' })
  ]);
  const { win, doc } = makeWindow(html, { scrollY: 120 });
  const snap = snapshotLegacySpocDocument(doc);
  assert.equal(snap.kind, 'legacy-spoc');
  assert.equal(snap.hasNewForumMarkers, false);
  assert.equal(snap.count, 2);
  const a = snap.items[0];
  assert.equal(a.moocNickname, 'Alice'); // title 是完整昵称，优先于被省略号截断的 textContent
  assert.equal(a.uid, '1001');
  assert.equal(a.text, 'Hello everyone');
  assert.equal(a.publishTimeStr, '刚刚');
  assert.equal(a.likeCount, 7);
  assert.equal(a.liked, false);
  assert.equal(a.hasLikeButton, true);
  assert.equal(a.docX, 100);
  assert.equal(a.docY, 800); // rect.top(680) + scrollY(120)
  assert.equal(a.likeBtnOffsetX, 25);
  assert.equal(a.likeBtnOffsetY, 8);
  assert.equal(a.clickX, 135);
  assert.equal(a.clickY, 698); // 视口 rect.top=680 → up.top=688 → 中心 +10
  assert.equal(a.hitOk, true);
  const b = snap.items[1];
  assert.equal(b.uid, '2002');
  assert.equal(b.liked, true);
  assert.equal(b.likeCount, 12);
  assert.equal(b.docY, 1100);
  assert.deepEqual(snap, snapshotLegacySpocDocument(doc)); // 纯只读、可重复
  assert.ok(win.__clicks === 0);
});

test('分支隔离：新版论坛/歧义页/空页都不交给旧版处理器；动态 auto 类不参与定位', () => {
  const newOnly = makeWindow(`<article class="soft-shell p-5">${itemHtml({ nick: 'Alice' })}</article>`).doc;
  assert.equal(snapshotLegacySpocDocument(newOnly).kind, 'new-forum');
  assert.equal(snapshotLegacySpocDocument(newOnly).count, 0);
  const voteProbe = makeWindow(`<div data-forum-vote="1">${itemHtml({ nick: 'Alice' })}</div>`).doc;
  assert.equal(snapshotLegacySpocDocument(voteProbe).kind, 'new-forum');
  assert.equal(snapshotLegacySpocDocument(voteProbe).count, 0);
  const both = makeWindow(legacyHtml([itemHtml()], '<article class="soft-shell"></article>')).doc;
  const ambiguous = snapshotLegacySpocDocument(both);
  assert.equal(ambiguous.kind, 'ambiguous');
  assert.equal(ambiguous.count, 0);
  assert.equal(snapshotLegacySpocDocument(makeWindow('<div>blank</div>').doc).kind, 'unknown');
});

test('适配器点赞成功：滚到 docY-250、复合锚点锁定、CDP 鼠标点击中心一次、回读 3→4', async () => {
  const { win, doc, getScroll } = makeWindow(legacyHtml([
    itemHtml({ nick: 'Alice', uid: '1001', text: 'Hello everyone, nice to meet you!', likes: 3 })
  ]));
  const snap = snapshotLegacySpocDocument(doc);
  const anchor = anchorFromItem(snap.items[0]);
  const cdp = clickCdp(win);
  const clock = fakeClock();
  const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 30, now: clock.now, sleep: clock.sleep });
  const out = await adapter.likeMatch({ anchor, job: { publishArea: AREA_A, pageUrl: null } });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.numBefore, 3);
  assert.equal(out.numAfter, 4);
  assert.equal(out.alreadyLiked, false);
  assert.equal(out.score, 100);
  assert.equal(getScroll(), 550); // docY=800 → 800-250
  assert.equal(win.__clicks, 1);
  const mouse = cdp.sends.filter(x => x.method === 'Input.dispatchMouseEvent');
  assert.deepEqual(mouse.map(x => x.params.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  for (const ev of mouse) {
    assert.equal(ev.params.x, 135);
    assert.equal(ev.params.y, 268); // 点击时视口：item top=250, up top=258, center=268
  }
  assert.equal(mouse[1].params.button, 'left');
  assert.equal(mouse[2].params.button, 'left');
  assert.equal(snap.items[0].liked, false);
  assert.equal(snapshotLegacySpocDocument(doc).items[0].liked, true);
});

test('适配器点赞：.j-up 已激活时绝不发鼠标事件，直接回写已赞（计数可为 null 形态）', async () => {
  const { win, doc } = makeWindow(legacyHtml([
    itemHtml({ nick: 'Alice', uid: '1001', upClass: 'voted', likes: 9, text: 'Already liked comment' })
  ]), { scrollY: 50 });
  const snap = snapshotLegacySpocDocument(doc);
  const anchor = anchorFromItem(snap.items[0]);
  const cdp = clickCdp(win);
  const clock = fakeClock();
  const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 20, now: clock.now, sleep: clock.sleep });
  const out = await adapter.likeMatch({ anchor, job: { publishArea: AREA_A, pageUrl: null } });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.alreadyLiked, true);
  assert.equal(out.numBefore, 9);
  assert.equal(out.numAfter, 9);
  assert.equal(win.__clicks, 0);
  assert.equal(cdp.sends.filter(x => x.method === 'Input.dispatchMouseEvent').length, 0);
});

test('适配器点赞：楼层找不到→missing；被遮挡/未确认→failed；均不重复点击', async () => {
  // 楼层不匹配（昵称和正文都不对）→ 等超时后 missing，一次也没点。
  {
    const { win, doc } = makeWindow(legacyHtml([itemHtml({ nick: 'Alice', text: 'Totally unrelated text' })]));
    const anchor = { moocNickname: 'Zoe', moocUid: '999', contentSnippet: 'The comment was deleted', publishTimeStr: '刚刚', docY: 800, publishArea: AREA_A };
    const cdp = clickCdp(win);
    const clock = fakeClock();
    const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 20, now: clock.now, sleep: clock.sleep });
    const out = await adapter.likeMatch({ anchor, job: { publishArea: AREA_A, pageUrl: null } });
    assert.equal(out.status, 'missing');
    assert.equal(out.reason, 'target-anchor-not-found');
    assert.equal(win.__clicks, 0);
  }
  // 按钮被别的层盖住（elementFromPoint 非 .j-up）→ failed/obscured，不盲点。
  {
    const { win, doc } = makeWindow(legacyHtml([itemHtml({ nick: 'Alice', text: 'Hello everyone' })]));
    const anchor = anchorFromItem(snapshotLegacySpocDocument(doc).items[0]);
    win.__obscureLike = true;
    const cdp = clickCdp(win);
    const clock = fakeClock();
    const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 20, now: clock.now, sleep: clock.sleep });
    const out = await adapter.likeMatch({ anchor, job: { publishArea: AREA_A, pageUrl: null } });
    assert.equal(out.status, 'failed');
    assert.equal(out.reason, 'like-button-obscured');
    assert.equal(win.__clicks, 0);
    assert.equal(cdp.sends.filter(x => x.method === 'Input.dispatchMouseEvent').length, 0);
  }
  // 点了以后计数没涨 → failed/unconfirmed，只点一次，不自动再点一次。
  {
    const { win, doc } = makeWindow(legacyHtml([itemHtml({ nick: 'Alice', text: 'Hello everyone', likes: 4 })]));
    const anchor = anchorFromItem(snapshotLegacySpocDocument(doc).items[0]);
    const cdp = clickCdp(win, { noLikeChange: true });
    const clock = fakeClock();
    const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 12, now: clock.now, sleep: clock.sleep });
    const out = await adapter.likeMatch({ anchor, job: { publishArea: AREA_A, pageUrl: null } });
    assert.equal(out.status, 'failed');
    assert.equal(out.reason, 'like-unconfirmed');
    assert.equal(win.__clicks, 1);
    assert.equal(cdp.sends.filter(x => x.params && x.params.type === 'mousePressed').length, 1);
  }
  // 新版论坛结构：拒绝进入旧版适配器，连滚屏/鼠标都不发。
  {
    const { win, doc } = makeWindow(`<article class="soft-shell">${itemHtml({ nick: 'Alice', text: 'Hello everyone' })}</article>`);
    const anchor = { moocNickname: 'Alice', moocUid: '1001', contentSnippet: 'Hello', publishTimeStr: '刚刚', docY: 800, publishArea: AREA_A };
    const cdp = clickCdp(win);
    const clock = fakeClock();
    const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 20, now: clock.now, sleep: clock.sleep });
    const out = await adapter.likeMatch({ anchor, job: { publishArea: AREA_A, pageUrl: null } });
    assert.equal(out.status, 'failed');
    assert.match(out.reason, /legacy-spoc-branch-required/);
    assert.equal(cdp.sends.filter(x => x.method === 'Input.dispatchMouseEvent').length, 0);
  }
});

function publishCdp(win, { appendText = null, fixedPageSize = null } = {}) {
  const sends = [];
  const doc = win.document;
  return {
    sends,
    async ev(expr) { return win.eval(expr); },
    async send(method, params = {}) {
      sends.push({ method, params });
      if (method === 'Input.insertText') {
        const ed = doc.querySelector('.ql-editor');
        if (ed) ed.textContent = params.text;
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        // 点赞按钮（端到端离线用例会先用同一连接点赞）
        for (const up of [].slice.call(doc.querySelectorAll('.j-up'))) {
          const ur = up.getBoundingClientRect();
          if (params.x >= ur.left && params.x <= ur.right && params.y >= ur.top && params.y <= ur.bottom) {
            win.__clicks++;
            const num = up.closest('.m-detailInfoItem').querySelector('.j-num');
            const next = Number(num.getAttribute('title')) + 1;
            num.setAttribute('title', String(next));
            num.textContent = String(next);
            up.classList.add('voted');
            return {};
          }
        }
        const btn = doc.querySelector('.j-edit-btn');
        if (!btn) return {};
        const r = btn.getBoundingClientRect();
        if (params.x >= r.left && params.x <= r.right && params.y >= r.top && params.y <= r.bottom) {
          const list = doc.querySelector('.m-data-lists.j-data-list');
          const wrapper = doc.createElement('div');
          wrapper.innerHTML = itemHtml({
            uid: '2002', nick: 'Bob', text: appendText == null ? doc.querySelector('.ql-editor').textContent : appendText,
            likes: 0, time: '刚刚'
          }).trim();
          list.appendChild(wrapper.firstElementChild);
          if (fixedPageSize && list.querySelectorAll('.m-detailInfoItem').length > fixedPageSize) {
            list.querySelector('.m-detailInfoItem').remove(); // 翻页列表：新楼顶掉旧楼，卡片数保持不变
          }
        }
      }
      return {};
    }
  };
}

test('适配器发评：Input.insertText 写入→回读一致→CDP 鼠标点“发表回复”→回读新楼层锚点', async () => {
  const html = legacyHtml([itemHtml({ nick: 'Alice', uid: '1001', text: 'Existing comment' })], editorHtml());
  const { win, doc } = makeWindow(html);
  const cdp = publishCdp(win);
  const clock = fakeClock(2000);
  const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 30, now: clock.now, sleep: clock.sleep });
  const text = 'My brand new comment about hobbies';
  const out = await adapter.publishAndAnchor({
    job: { publishArea: AREA_A, pageUrl: PAGE_A },
    text
  });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.text, text);
  assert.equal(out.candidate.moocNickname, 'Bob');
  assert.equal(out.candidate.moocUid, '2002');
  assert.equal(out.candidate.contentSnippet, text);
  assert.equal(out.candidate.publishTimeStr, '刚刚');
  assert.equal(out.candidate.initialPlatformLikes, 0);
  assert.equal(out.candidate.docY, 1100); // 第二条，800 + 300
  assert.equal(out.candidate.likeBtnOffsetX, 25);
  assert.equal(out.candidate.likeBtnOffsetY, 8);
  assert.equal(doc.querySelectorAll('.m-detailInfoItem').length, 2);
  assert.equal(cdp.sends.filter(x => x.method === 'Input.insertText').length, 1);
  assert.equal(cdp.sends.find(x => x.method === 'Input.insertText').params.text, text);
  const presses = cdp.sends.filter(x => x.method === 'Input.dispatchMouseEvent' && x.params.type === 'mousePressed');
  assert.equal(presses.length, 2); // 先点编辑器，再点发布按钮
  assert.equal(presses[0].params.x, 300);
  assert.equal(presses[0].params.y, 190); // editor 在首屏内（scroll=0），中心为 150+40
  assert.ok(presses[1].params.x >= 70 && presses[1].params.x <= 180);
  assert.ok(presses[1].params.y >= 250 && presses[1].params.y <= 280); // 发布按钮在首屏内，中心约 265
  // 发评阶段的锚点快照不依赖 auto-xxxx 类名。
  const after = snapshotLegacySpocDocument(doc);
  assert.equal(after.items[1].text, text);
});

test('适配器发评：缺编辑器/缺发布按钮时不假报成功', async () => {
  {
    const { win } = makeWindow(legacyHtml([itemHtml()], '<a class="j-edit-btn editbtn">发表回复</a>'));
    const cdp = publishCdp(win);
    const clock = fakeClock();
    const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 10, now: clock.now, sleep: clock.sleep });
    const out = await adapter.publishAndAnchor({ job: { publishArea: AREA_A, pageUrl: PAGE_A }, text: 'x' });
    assert.equal(out.status, 'failed');
    assert.equal(out.reason, 'no-editor');
    assert.equal(cdp.sends.filter(x => x.method === 'Input.dispatchMouseEvent').length, 0);
  }
  {
    const { win } = makeWindow(legacyHtml([itemHtml()], '<div class="ql-editor" contenteditable="true"></div>'));
    const cdp = publishCdp(win);
    const clock = fakeClock();
    const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 10, now: clock.now, sleep: clock.sleep });
    const out = await adapter.publishAndAnchor({ job: { publishArea: AREA_A, pageUrl: PAGE_A }, text: 'x' });
    assert.equal(out.status, 'failed');
    assert.equal(out.reason, 'no-publish-button');
  }
});

test('适配器发评回归：第一页固定 15 条，新楼顶掉旧楼、items.length 不变时仍能按同文新楼确认', async () => {
  const old = Array.from({ length: 15 }, (_, i) => itemHtml({
    uid: String(2100 + i), nick: `Old${i}`, text: `old reply ${i}`, likes: 0
  }));
  const html = legacyHtml(old, editorHtml());
  const { win, doc } = makeWindow(html);
  const before = snapshotLegacySpocDocument(doc);
  assert.equal(before.count, 15);
  const cdp = publishCdp(win, { fixedPageSize: 15 });
  const clock = fakeClock(4000);
  const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 30, now: clock.now, sleep: clock.sleep });
  const text = 'A new reply when the page is already full.';
  const out = await adapter.publishAndAnchor({ job: { publishArea: AREA_A, pageUrl: PAGE_A }, text });
  assert.equal(out.status, 'succeeded', JSON.stringify(out));
  const after = snapshotLegacySpocDocument(doc);
  assert.equal(after.count, 15); // 列表没有变长，旧实现会卡在 items.length > beforeCount
  assert.equal(after.replyTotal, 15); // 这个假 DOM 没有 .j-reply-info 时退回卡片数
  assert.equal(after.items[14].text, text);
  assert.equal(out.candidate.moocNickname, 'Bob');
  assert.equal(out.candidate.docY, 800 + 14 * 300);
});

test('端到端离线：真实 repo + Worker + 旧版 SPOC 适配器（先赞成功→等待→发评入池→SSE事件）', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-legacy-worker-'));
  let seq = 0;
  const store = openStore(path.join(root, 'relay.sqlite3'), { idFactory: () => 'id-' + (++seq), now: () => 1_800_000_000_000 });
  t.after(() => { try { store.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  const html = legacyHtml([
    itemHtml({ nick: 'Alice', uid: '1001', text: 'Alice original comment about hobbies', likes: 2 }),
    itemHtml({ nick: 'Carol', uid: '3003', text: 'Carol is not the target here', likes: 0 })
  ], editorHtml());
  const { win, doc } = makeWindow(html);
  const clock = fakeClock(3000);
  const cdp = publishCdp(win);
  const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 30, now: clock.now, sleep: clock.sleep });
  const snap = snapshotLegacySpocDocument(doc);
  const original = store.likeExchange.createAnchor({
    runId: 'run-a',
    ownerAccountId: 'A',
    moocNickname: snap.items[0].moocNickname,
    moocUid: snap.items[0].uid,
    publishArea: AREA_A,
    pageUrl: PAGE_A,
    publishTimeStr: snap.items[0].publishTimeStr,
    contentSnippet: contentSnippet(snap.items[0].text, 50),
    docX: snap.items[0].docX,
    docY: snap.items[0].docY,
    likeBtnOffsetX: snap.items[0].likeBtnOffsetX,
    likeBtnOffsetY: snap.items[0].likeBtnOffsetY,
    initialPlatformLikes: 2,
    targetLikes: 1
  });
  const job = store.likeExchange.enqueueJob({
    type: 'COMMENT_AND_RELAY_LIKE',
    actorAccountId: 'B',
    pageUrl: PAGE_A,
    publishArea: AREA_A,
    matchStrategy: 'RELAY_NEXT',
    prompt: 'Share one tip for starting a conversation.'
  });
  const waits = [];
  const worker = createLikeRelayWorker({
    repo: store.likeExchange,
    workerId: 'worker-B',
    accountId: 'B',
    adapter,
    random: () => 0,
    sleep: async ms => { waits.push(ms); clock.state.value += ms; },
    delayMinMs: 1500,
    delayMaxMs: 3500
  });
  const result = await worker.runOnce();
  assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result));
  assert.equal(result.result.like.status, 'succeeded');
  assert.equal(result.result.like.numBefore, 2);
  assert.equal(result.result.like.numAfter, 3);
  assert.equal(result.result.like.targetAccountId, 'A');
  assert.equal(result.result.post.status, 'succeeded');
  assert.deepEqual(waits, [1500]);
  assert.equal(store.likeExchange.getJob(job.id).status, 'SUCCEEDED');
  assert.equal(store.likeExchange.getAnchor(original.id).currentLikes, 1);
  assert.equal(store.likeExchange.getAnchor(original.id).poolStatus, 'FULFILLED');
  const newAnchor = store.likeExchange.getAnchor(result.result.post.anchorId);
  assert.equal(newAnchor.ownerAccountId, 'B');
  assert.equal(newAnchor.moocNickname, 'Bob');
  assert.equal(newAnchor.moocUid, '2002');
  assert.equal(newAnchor.contentSnippet, 'Share one tip for starting a conversation.');
  assert.equal(newAnchor.docY, 1400); // 初始两条（Alice/Carol），新楼层追加为第三条：800 + 2×300
  assert.equal(newAnchor.currentLikes, 0);
  assert.equal(newAnchor.poolStatus, 'OPEN');
  const events = store.likeExchange.listEventsAfter(0).map(e => e.type);
  assert.deepEqual(events, ['anchor.created', 'like.succeeded', 'anchor.created']);
  assert.equal(win.__clicks, 1); // 复合任务里先赞了一次，发评没有误点赞
  assert.equal(store.getRun(job.runId).status, 'done');
});

test('端到端离线：POST_AND_SELF_LIKE 发评后立刻给刚发的评论自赞（同一账号、无其他账号）', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mooc-legacy-self-like-'));
  let seq = 0;
  const clock = fakeClock(5000);
  const store = openStore(path.join(root, 'relay.sqlite3'), {
    idFactory: () => 'self-' + (++seq), now: () => clock.state.value
  });
  t.after(() => { try { store.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  const html = legacyHtml([
    itemHtml({ nick: 'Carol', uid: '3003', text: 'Someone else comment', likes: 4 })
  ], editorHtml());
  const { win, doc } = makeWindow(html);
  const cdp = publishCdp(win);
  const adapter = createLegacySpocAdapter(cdp, { pollMs: 1, actionTimeoutMs: 30, now: clock.now, sleep: clock.sleep });
  const job = store.likeExchange.enqueueJob({
    type: 'POST_AND_SELF_LIKE',
    actorAccountId: 'B',
    pageUrl: PAGE_A,
    publishArea: AREA_A,
    matchStrategy: 'SELF',
    prompt: 'This is my comment and I will like it myself.'
  });
  const worker = createLikeRelayWorker({
    repo: store.likeExchange, workerId: 'worker-B', accountId: 'B', adapter
  });
  const result = await worker.runOnce();
  assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result));
  assert.equal(result.result.post.status, 'succeeded');
  assert.equal(result.result.like.status, 'succeeded');
  assert.equal(result.result.like.selfLike, true);
  assert.equal(result.result.like.anchorId, result.result.post.anchorId);
  assert.equal(result.result.like.targetAccountId, 'B');
  assert.equal(result.result.like.numBefore, 0);
  assert.equal(result.result.like.numAfter, 1);
  assert.equal(result.result.like.currentSystemLikes, 1);
  assert.equal(store.likeExchange.getJob(job.id).status, 'SUCCEEDED');
  assert.equal(store.getRun(job.runId).status, 'done');

  const anchor = store.likeExchange.getAnchor(result.result.post.anchorId);
  assert.equal(anchor.ownerAccountId, 'B');
  assert.equal(anchor.moocNickname, 'Bob');
  assert.equal(anchor.moocUid, '2002');
  assert.equal(anchor.contentSnippet, 'This is my comment and I will like it myself.');
  assert.equal(anchor.docY, 1100); // 初始 1 条 + 新发布第 2 条
  assert.equal(anchor.initialPlatformLikes, 0);
  assert.equal(anchor.currentLikes, 1);
  assert.equal(anchor.poolStatus, 'FULFILLED');
  const exchange = store.likeExchange.getExchange(result.result.like.exchangeId);
  assert.equal(exchange.actorAccountId, 'B');
  assert.equal(exchange.targetAccountId, 'B');
  assert.equal(exchange.matchStrategy, 'SELF');
  assert.equal(exchange.status, 'SUCCEEDED');
  const events = store.likeExchange.listEventsAfter(0);
  assert.deepEqual(events.map(e => e.type), ['anchor.created', 'like.succeeded']);
  assert.equal(events[1].payload.actorAccount, 'B');
  assert.equal(events[1].payload.targetAccount, 'B');
  assert.equal(events[1].payload.matchStrategy, 'SELF');
  assert.equal(events[1].payload.selfLike, true);
  assert.equal(events[1].payload.numBefore, 0);
  assert.equal(events[1].payload.numAfter, 1);
  assert.equal(win.__clicks, 1); // 只点了刚发的评论一次；发布过程本身没有点赞
  const snap = snapshotLegacySpocDocument(doc);
  assert.equal(snap.items.length, 2);
  assert.equal(snap.items[1].liked, true);
  assert.equal(snap.items[1].likeCount, 1);
  assert.equal(snap.items[1].moocNickname, 'Bob');
});
