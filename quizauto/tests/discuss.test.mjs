/**
 * tests/discuss.test.mjs —— 讨论端口（M3 卡）的假 DOM 断言（0 浏览器，毫秒级）
 *
 * 守的契约：
 *   §1.1 / §1.4.1 `discuss_ok`：完成信号只认「发布后新增楼层」，**learned 不得出现在表达式里**
 *   §4 M3：locate foun d/missing；publish ok/stalled；verify ok/mismatch；
 *           编辑器在线程作用域内找、发布按钮跳过楼层内「回复」小链接
 *   AGENTS 硬规矩 7：写值走 Input.insertText（真键盘），不走页面 setter / execCommand
 *   断言 C9：learned=false 也 ok；learned=true 但没新楼层 → false；新增 2 条同文 → false
 *
 * 跑：node tests/discuss.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import {
  createDiscussPorts,
  computeFloorSnapshot,
  computeNewFloors,
  discussOk,
  parseReplyItems,
  pickContent,
  pickSourceReply,
  clipReplyText,
  stripMetaText,
  cleanText,
  norm,
  findReplyEditor,
  findSubmitButton,
  keepOutermost,
  collectCandidates,
  hasDiscussion,
  findMetaAnchor,
  plausibleEditor,
  pickEditorInPage,
  FLOOR_SNAPSHOT_JS
} from '../../packages/site-icourse163/discuss.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const failures = [];
function eq(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}\n      实际: ${a}\n      期望: ${e}`); }
}
function ok(label, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; failures.push(label); console.log(`  ❌ ${label}  ${extra == null ? '' : extra}`); }
}

/** 造一个 happy-dom 窗口，所有元素都“可见” */
function makeWindow(html) {
  const win = new Window({ url: 'https://example.test/learn/JSSVC-1207554802?tid=1#/learn/content?type=detail&id=2222' });
  win.HTMLElement.prototype.getClientRects = function () { return [{ width: 10, height: 10, top: 0, left: 0 }]; };
  win.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 10, height: 10, top: 20, left: 20, right: 30, bottom: 30 }; };
  win.HTMLElement.prototype.scrollIntoView = function () {};
  win.document.body.innerHTML = html;
  return win;
}

console.log('\n[1] 8 个小工具（捷径包 §1.1）：少了任何一个，正文会退化成“整层文本”');
{
  const win = makeWindow(`
    <div class="thread">
      <div class="comment-list">
        <div class="comment-item"><p class="comment-content">第一层正文</p><div class="actions">张三 2026-10-01 10:00 赞 3 举报</div></div>
        <div class="comment-item"><p class="comment-content">第二层正文</p></div>
      </div>
    </div>`);
  const d = win.document;
  eq('collectCandidates 去重', collectCandidates(d, ['.comment-item', '.comment-item', '.comment-content'], 50).length, 4);
  const nested = [...d.querySelectorAll('.comment-item, .comment-content')];
  eq('keepOutermost 只留最外层', keepOutermost(nested).length, 2);
  eq('cleanText 压空白 + 去零宽', cleanText('  a\u200b  b\u00a0c  '), 'a b c');
  eq('norm 去掉所有空白（契约 §1.4.1）', norm(' a\u200b b\nc '), 'abc');

  // 坑 1：动作栏里的「昵称+时间」必须整块排除，不能进正文
  const item = d.querySelectorAll('.comment-item')[0];
  const pc = pickContent(item);
  eq('pickContent 取正文，不取动作栏', pc && pc.text, '第一层正文');
  ok('pickContent 不把「张三 2026-10-01」当正文', pc && !/张三/.test(pc.text), pc && pc.text);

  // stripMetaText：只剥首尾、跳过纯数字（楼层号/赞数）
  eq('stripMetaText 剥首尾昵称', stripMetaText('张三 正文内容 李四', ['张三', '李四']), '正文内容');
  eq('stripMetaText 不剥中间出现的人名', stripMetaText('正文里提到张三没问题', ['张三']), '正文里提到张三没问题');
  eq('stripMetaText 跳过纯数字（不误伤正文开头的数字）', stripMetaText('3 个理由如下', ['3']), '3 个理由如下');
}

console.log('\n[2] parseReplyItems：取「解析条数最多」的容器（上游踩过的坑）');
{
  const win = makeWindow(`
    <div class="forum-list">
      <div class="article-card">
        <p class="comment-content">只有一层的假容器</p>
      </div>
    </div>
    <div class="comment-list">
      <div class="comment-item"><div class="user-name">312420030212软件2402王千硕</div><p class="comment-content">英语口语要多练。</p><span class="time">2026-10-31 23:48</span></div>
      <div class="comment-item"><div class="user-name">李四</div><p class="comment-content">听力最难。</p><span class="time">2026-11-01 08:00</span></div>
      <div class="comment-item"><div class="user-name">王五</div><p class="comment-content">坚持每天读课文。</p><span class="time">2026-11-02 09:00</span></div>
    </div>`);
  const r = parseReplyItems(win.document);
  eq('选到条数最多的容器（3 条，不是先命中的 1 条）', r.items.length, 3);
  eq('正文不带昵称', r.items[0].text, '英语口语要多练。');
  eq('作者读得出来（学号打头的昵称也要认，坑 5）', r.items[0].author, '312420030212软件2402王千硕');
  ok('时间解析成 ts', typeof r.items[0].ts === 'number', r.items[0].ts);

  const src = pickSourceReply(r.items, 'latest');
  eq('pickSourceReply latest 取时间最新一条', src.item.text, '坚持每天读课文。');
  const liked = pickSourceReply(r.items.map((x, i) => ({ ...x, likes: i === 1 ? 9 : null })), 'liked');
  eq('pickSourceReply liked 取点赞最多', liked.item.text, '听力最难。');
  eq('clipReplyText 短文本原样返回', clipReplyText('短'), '短');
  ok('clipReplyText 长文本按句号截断且不超长', clipReplyText('一。'.repeat(300), 200).length <= 200);
}

console.log('\n[3] 编辑器与发布按钮：作用域优先 + 跳过楼层内「回复」（坑 2 / 坑 3）');
{
  const win = makeWindow(`
    <input type="text" id="search" placeholder="搜索">
    <div class="comment-list">
      <div class="comment-item"><p class="comment-content">别人的回复</p><button>回复</button></div>
    </div>
    <div class="reply-editor">
      <textarea placeholder="说点什么"></textarea>
      <button>发布</button>
    </div>`);
  const d = win.document;
  const ed = findReplyEditor(d);
  eq('findReplyEditor 不抓全页第一个输入框（搜索框）', ed && ed.tagName, 'TEXTAREA');
  const items = [...d.querySelectorAll('.comment-item')].map((el, i) => ({ el, index: i }));
  const btn = findSubmitButton(d, ed, items);
  ok('findSubmitButton 先爬编辑器作用域，拿到「发布」', btn && cleanText(btn.textContent) === '发布', btn && btn.textContent);
  // 强制走全页兜底：编辑器挂在一个与任何按钮都无关的外壳里
  // （把两个按钮各自包进容器：happy-dom 下“爬 6 层”会先爬到 body，包一层才能真正考到全页兜底）
  const e1 = d.createElement('div'); e1.className = 'comment-list';
  e1.appendChild(d.querySelector('.comment-list'));
  d.body.appendChild(e1);
  const e2 = d.createElement('div'); e2.className = 'reply-editor';
  e2.appendChild(d.querySelector('.reply-editor'));
  d.body.appendChild(e2);
  const orphanWrap = d.createElement('div');
  const orphan = d.createElement('textarea');
  orphanWrap.appendChild(orphan);
  d.body.insertBefore(orphanWrap, d.body.firstChild);
  const fallbackBtn = findSubmitButton(d, orphan, items);
  ok('全页兜底时会跳过楼层内的「回复」', fallbackBtn && cleanText(fallbackBtn.textContent) === '发布', fallbackBtn && fallbackBtn.textContent);
  eq('hasDiscussion 有回复列表容器 → true', hasDiscussion(d), true);
}

console.log('\n[4] 完成信号 discuss_ok（契约 §1.4.1；断言 C9）');
{
  const before = computeFloorSnapshot({
    url: 'u', cid: 'c1',
    items: [
      { index: 0, text: '第一层', author: '张三', ts: 1 },
      { index: 1, text: '第二层', author: '李四', ts: 2 }
    ]
  });
  eq('快照 count', before.count, 2);
  eq('快照 maxIndex', before.maxIndex, 1);
  ok('快照里没有 learned 字段（契约 §1.1）', !('learned' in before) && !JSON.stringify(before).includes('learned'));

  const after1 = computeFloorSnapshot({
    url: 'u', cid: 'c1',
    items: [
      { index: 0, text: '第一层', author: '张三', ts: 1 },
      { index: 1, text: '第二层', author: '李四', ts: 2 },
      { index: 2, text: '我的新回复：英语口语要多练。', author: '我', ts: 3 }
    ]
  });
  eq('新增楼层 1 条', computeNewFloors(before, after1).length, 1);
  const r1 = discussOk({ before, after: after1, submittedText: '我的新回复：英语口语要多练。', currentUser: '我' });
  eq('新增 1 条内容包含提交内容 → discuss_ok', r1.ok, true);
  ok('表达式与 learned 无关：给 after1 挂 learned=true 结果不变',
    discussOk({ before, after: { ...after1, learned: true }, submittedText: '我的新回复：英语口语要多练。', currentUser: '我' }).ok === true);

  const r2 = discussOk({ before, after: before, submittedText: '我的新回复' });
  eq('learned=true 但新增 0 条 → false', r2.ok, false);
  eq('learned=true 但新增 0 条 → reason=no-new-floor', r2.reason, 'no-new-floor');

  const after2 = computeFloorSnapshot({
    url: 'u', cid: 'c1',
    items: [
      { index: 0, text: '第一层', author: '张三', ts: 1 },
      { index: 1, text: '第二层', author: '李四', ts: 2 },
      { index: 2, text: '同一句话', author: '我', ts: 3 },
      { index: 3, text: '同一句话', author: '我', ts: 4 }
    ]
  });
  const r3 = discussOk({ before, after: after2, submittedText: '同一句话', currentUser: '我' });
  eq('新增 2 条同文 → false（ambiguous）', r3.ok, false);
  eq('ambiguous 的 reason', r3.reason, 'ambiguous-floor');

  const after3 = computeFloorSnapshot({
    url: 'u', cid: 'c1',
    items: [
      { index: 0, text: '第一层' },
      { index: 1, text: '第二层' },
      { index: 2, text: '别人也说了这句', author: '王五' }
    ]
  });
  eq('作者对不上 → false（author-mismatch）', discussOk({ before, after: after3, submittedText: '别人也说了这句', currentUser: '我' }).reason, 'author-mismatch');
  ok('作者读不到时不否决（authorOK=true，只记 weak）',
    discussOk({ before, after: computeFloorSnapshot({ items: [{ index: 2, text: '提交内容' }] }), submittedText: '提交内容', currentUser: '我' }).ok === true);

  // 带 id 的楼层按 id 差集
  const bId = computeFloorSnapshot({ items: [{ id: 'f1', index: 0, text: 'a' }, { id: 'f2', index: 1, text: 'b' }] });
  const aId = computeFloorSnapshot({ items: [{ id: 'f2', index: 0, text: 'b' }, { id: 'f9', index: 1, text: '新' }] });
  eq('有 id 时按 id 差集（不按下标）', computeNewFloors(bId, aId).map(f => f.id), ['f9']);

  // 已参与只作辅助
  const withEngaged = computeFloorSnapshot({ items: [{ index: 0, text: '已参与 的讨论' }] });
  eq('「已参与」只写进 weak，不参与判定', withEngaged.weak.engaged, true);
  eq('只有「已参与」没有新楼层 → false', discussOk({ before, after: computeFloorSnapshot({ items: [{ index: 0, text: 'x' }] }), submittedText: 'x' }).ok, false);

  // 表达式审计：源码里的 discuss_ok 判定不得引用 learned
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'packages', 'site-icourse163', 'discuss.mjs'), 'utf8');
  const body = src.slice(src.indexOf('export function discussOk'), src.indexOf('export function hasDiscussion'));
  ok('discussOk 函数体里没有 learned', !/learned/.test(body), body.slice(0, 80));
  ok('discussOk 函数体里没有「已参与」判定', !/已参与/.test(body));
  ok('快照构造里不读 className（learned 的唯一来源）', !/computeFloorSnapshot[\s\S]{0,2000}className/.test(src));
}

console.log('\n[5] 端口 createDiscussPorts：假 CDP（不碰浏览器）');
{
  // 假 CDP：ev 走 happy-dom；send 记录 Input.insertText / dispatchMouseEvent
  const win = makeWindow(`
    <div class="comment-list">
      <div class="comment-item"><div class="user-name">张三</div><p class="comment-content">已有回复</p></div>
    </div>
    <div class="reply-editor">
      <textarea id="ed"></textarea>
      <button id="pub">发布</button>
    </div>`);
  const sends = [];
  const newFloors = [];
  const cdp = {
    base: 'https://example.test',
    async send(method, params) {
      sends.push({ method, params });
      if (method === 'Input.insertText') {
        win.document.getElementById('ed').value = params.text;
      }
      if (method === 'Input.dispatchMouseEvent') {
        // 点「发布」＝追加一条新楼层
        if (params.type === 'mousePressed' && sends.filter(s => s.method === 'Input.dispatchMouseEvent' && s.params.type === 'mousePressed').length >= 2) {
          const list = win.document.querySelector('.comment-list');
          const div = win.document.createElement('div');
          div.className = 'comment-item';
          div.innerHTML = `<div class="user-name">学生甲</div><p class="comment-content">${win.document.getElementById('ed').value}</p>`;
          list.appendChild(div);
          newFloors.push(1);
        }
      }
      return {};
    },
    async ev(expr) {
      // 只桩「点目录行」这一条（locate 的第一步），别误伤快照表达式
      if (expr.includes('querySelector(\'[data-cid="')) return 1;
      return win.eval(expr);
    },
    async waitFor(expr, ms) {
      try { return { ok: !!win.eval(expr), ms: 1 }; } catch (_) { return { ok: false, ms: 1 }; }
    }
  };
  const logs = [];
  const ports = createDiscussPorts(cdp, { text: '我的新回复', pace: 0, log: (...a) => logs.push(a.join(' ')), waitNewFloorMs: 50, currentUser: '学生甲' });
  const lr = await ports.locate({ unit: 1, type: 'discuss', cid: '2222', title: '讨论 1' });
  eq('locate → found', lr && lr.event, 'found');
  ok('locate 的快照里没有 learned', !JSON.stringify(lr).includes('learned'));
  const pr = await ports.publish({ unit: 1, type: 'discuss', cid: '2222' });
  eq('publish → ok（回读到新增楼层）', pr && pr.event, 'ok');
  ok('写值走 Input.insertText（真键盘）', sends.some(s => s.method === 'Input.insertText' && s.params.text === '我的新回复'));
  ok('点击走 Input.dispatchMouseEvent，不在页面里 .click()', sends.some(s => s.method === 'Input.dispatchMouseEvent'));
  ok('没有任何 execCommand / setter 写法', !logs.join(' ').includes('execCommand'));
  const vr = await ports.verify({ unit: 1, type: 'discuss', cid: '2222' });
  eq('verify → ok', vr && vr.event, 'ok');
  eq('verify 证据：楼层 1 → 2', [vr.value.countBefore, vr.value.countAfter], [1, 2]);
  ok('verify 证据里没有 learned 判定字段', !('learned' in vr.value) && !('learned' in (vr.value.weak || {})));
}
{
  // 策略层没给正文：端口不编造，publish 必须 stalled
  const win = makeWindow('<div class="comment-list"></div><textarea></textarea><button>发布</button>');
  const cdp = { async send() { return {}; }, async ev(e) { return win.eval(e); }, async waitFor() { return { ok: true }; } };
  const ports = createDiscussPorts(cdp, { text: '', pace: 0, waitNewFloorMs: 10 });
  const r = await ports.publish({ unit: 1, type: 'discuss', cid: 'x' });
  eq('无策略正文 → stalled', r.event, 'stalled');
  eq('无策略正文 reason = no-strategy-text', r.value.reason, 'no-strategy-text');
}
{
  // 找不到发布按钮：不许假报 ok
  const win = makeWindow('<div class="comment-list"><div class="comment-item"><p class="comment-content">a</p></div></div><textarea id="ed"></textarea>');
  const cdp = {
    async send(m, p) { if (m === 'Input.insertText') win.document.getElementById('ed').value = p.text; return {}; },
    async ev(e) { return win.eval(e); },
    async waitFor() { return { ok: true }; }
  };
  const ports = createDiscussPorts(cdp, { text: '正文', pace: 0, waitNewFloorMs: 10 });
  const r = await ports.publish({ unit: 1, type: 'discuss', cid: 'x' });
  eq('无发布按钮 → stalled', r.event, 'stalled');
  eq('无发布按钮 reason = no-publish-button', r.value.reason, 'no-publish-button');
}
{
  // 发了但楼层不增：verify 必须 mismatch，且 reason 可读
  const win = makeWindow('<div class="comment-list"><div class="comment-item"><p class="comment-content">a</p></div></div><textarea id="ed"></textarea><button>发布</button>');
  const cdp = {
    async send(m, p) { if (m === 'Input.insertText') win.document.getElementById('ed').value = p.text; return {}; },
    async ev(e) { return win.eval(e); },
    async waitFor() { return { ok: true }; }
  };
  const ports = createDiscussPorts(cdp, { text: '正文', pace: 0, waitNewFloorMs: 10 });
  await ports.locate({ unit: 1, type: 'discuss', cid: 'x' });
  const r = await ports.publish({ unit: 1, type: 'discuss', cid: 'x' });
  eq('楼层不增 → stalled', r.event, 'stalled');
  const v = await ports.verify({ unit: 1, type: 'discuss', cid: 'x' });
  eq('verify → mismatch', v.event, 'mismatch');
  eq('mismatch reason = no-new-floor', v.value.reason, 'no-new-floor');
}

console.log('\n[6] 页面内快照表达式（FLOOR_SNAPSHOT_JS）在真 DOM 里也能跑');
{
  const win = makeWindow(`
    <div class="comment-list">
      <div class="comment-item" data-id="f1"><div class="user-name">张三</div><p class="comment-content">第一层</p></div>
      <div class="comment-item" data-id="f2"><div class="user-name">李四</div><p class="comment-content">第二层</p></div>
    </div>`);
  const raw = win.eval(FLOOR_SNAPSHOT_JS);
  const snap = JSON.parse(raw);
  eq('页面内快照 count', snap.count, 2);
  eq('页面内快照楼层 id', snap.floors.map(f => f.id), ['f1', 'f2']);
  eq('页面内快照正文不带昵称', snap.floors[0].text, '第一层');
  ok('页面内快照不含 learned', !String(raw).includes('learned'));
}

console.log('\n[7] 本校真实版式（SPOC / 新版论坛，探针 2026-12-14 cid=1322373681）');
{
  // 骨架逐字取自线上 DOM（省略外层 auto-* 哈希类名）：
  //   .m-data-lists > div > div.m-detailInfoItem
  //     > div.f-richEditorText.j-content  ← 正文
  //     > div.bar  ← 昵称(a[title]) / 时间 / 举报 / 评论(0) / 赞踩(j-num title="0")
  const win = makeWindow(`
    <div class="m-data-lists f-cb f-pr j-data-list">
      <div class="f-pr">
        <div class="m-detailInfoItem f-pr">
          <div class="tagCt f-cb j-tagBox" style="display:none">
            <div class="u-forumtag u-forumtag1 j-tagTopNode">置顶</div>
            <div class="u-forumtag j-tagAgreeNode">赞同</div>
          </div>
          <div class="f-richEditorText j-content">nice to meet you</div>
          <div class="bar f-cb">
            <div class="f-fl name j-name"><span><span class="anonyInfo j-anonyInfo" style="display:none">匿名发表</span><span class="userInfo j-userInfo"><a class="f-fcgreen" href="#/learn/forumpersonal?uid=1619418258" title="mooc35157783777862247">mooc35157783...</a></span></span></div>
            <div class="f-fl f-fc9 time j-time">5分钟前</div>
            <a class="f-fr f-fc9 opt delBtn j-reportBtn">举报</a>
            <a class="f-fr f-fc9 opt cmtBtn j-cmtBtn">评论(0)</a>
            <div class="f-fr votebox j-vote"><p class="num f-fl f-thide j-num" title="0">0</p></div>
          </div>
        </div>
      </div>
      <div class="f-pr">
        <div class="m-detailInfoItem f-pr">
          <div class="f-richEditorText j-content">We can begin with polite greetings. After that, we may talk about hobbies and daily life.</div>
          <div class="bar f-cb">
            <div class="f-fl name j-name"><span><span class="userInfo j-userInfo"><a class="f-fcgreen" href="#/learn/forumpersonal?uid=1619320871" title="Jasmiinee">Jasmiinee</a></span></span></div>
            <div class="f-fl f-fc9 time j-time">18分钟前</div>
            <a class="f-fr f-fc9 opt delBtn j-reportBtn">举报</a>
            <a class="f-fr f-fc9 opt cmtBtn j-cmtBtn">评论(0)</a>
            <div class="f-fr votebox j-vote"><p class="num f-fl f-thide j-num" title="7">7</p></div>
          </div>
        </div>
      </div>
    </div>
    <div class="ql-editor ql-blank" contenteditable="true"></div>`);
  const d = win.document;
  const r = parseReplyItems(d);
  eq('真实版式：命中容器 .m-data-lists，解析 2 层', [r.viaList, r.items.length], [true, 2]);
  eq('真实版式：正文只有正文，不含昵称/时间/举报/评论/赞', r.items[0].text, 'nice to meet you');
  eq('真实版式：作者取 title 上的完整昵称（不是被截断的 mooc35157783...）', r.items[0].author, 'mooc35157783777862247');
  eq('真实版式：作者取得到文字昵称', r.items[1].author, 'Jasmiinee');
  ok('真实版式：时间解析成 ts', typeof r.items[0].ts === 'number', r.items[0].ts);
  eq('真实版式：点赞数取 j-num 的 title', r.items[1].likes, 7);
  eq('真实版式：0 赞读成 0，不是 null', r.items[0].likes, 0);
  ok('真实版式：整层文本兜底也会应声', /nice to meet you/.test(r.items[0].text));

  const snap = JSON.parse(win.eval(FLOOR_SNAPSHOT_JS));
  eq('页面内快照：楼层数', snap.count, 2);
  eq('页面内快照：任务 cid 取 hash 的 cid=（不是知识点 id）', snap.cid, '2222');
}

console.log('\n[8] 元信息锚点：宁可漏认，不可乱认（多作者容器不许爬到）');
{
  // 一个包了两层的容器：里面有两个作者。正文节点自己读不到作者时，
  // 往上爬会先遇到「含 2 个作者」的容器 → 必须停手，不能把第一条昵称当成这层的。
  const win = makeWindow(`
    <div class="comment-list">
      <div class="floor-wrap">
        <div class="f-richEditorText">第一层正文</div>
        <div class="bar"><a href="#/learn/forumpersonal?uid=1" title="张三">张三</a><span class="j-time">1小时前</span></div>
      </div>
      <div class="floor-wrap">
        <div class="f-richEditorText">第二层正文</div>
        <div class="bar"><a href="#/learn/forumpersonal?uid=2" title="李四">李四</a><span class="j-time">2小时前</span></div>
      </div>
    </div>`);
  const d = win.document;
  const anchors = [...d.querySelectorAll('.f-richEditorText')].map(el => findMetaAnchor(el));
  eq('爬到唯一作者的那一层', anchors.map(a => a.climbed), [true, true]);
  eq('锚点是 .floor-wrap（不是整个列表）', anchors[0].el.className, 'floor-wrap');
  const r = parseReplyItems(d);
  eq('两层各归各的作者，没有串台', r.items.map(i => i.author), ['张三', '李四']);
  eq('正文没有被元信息污染', r.items.map(i => i.text), ['第一层正文', '第二层正文']);

  // 容器本身就是“有作者但读不出昵称” → 不许认
  const win2 = makeWindow(`
    <div class="comment-list">
      <div class="floor-wrap">
        <div class="f-richEditorText">正文</div>
        <div class="bar"><a href="#/learn/forumpersonal?uid=9" title="...">...</a></div>
      </div>
    </div>`);
  const a2 = findMetaAnchor(win2.document.querySelector('.f-richEditorText'));
  eq('读不出昵称时不认这一层（宁可漏认）', a2.climbed, false);
}

console.log('\n[9] Quill 陷阱：把字打进 .ql-clipboard 等于没发（写错地方）');
{
  // 本校讨论页就是 Quill：.ql-editor（真身）和 .ql-clipboard（隐藏剪贴板）都是 contenteditable
  const win = makeWindow(`
    <div class="ql-clipboard" contenteditable="true"></div>
    <div class="ql-editor ql-blank" contenteditable="true"></div>
    <button>发布</button>`);
  const d = win.document;
  ok('.ql-clipboard 被判定为不可写', plausibleEditor(d.querySelector('.ql-clipboard')) === false);
  ok('.ql-editor 可写', plausibleEditor(d.querySelector('.ql-editor')) === true);
  eq('pickEditorInPage 选 .ql-editor，不选 .ql-clipboard', pickEditorInPage(d).className, 'ql-editor ql-blank');
  eq('findReplyEditor(spoc) 同样选 .ql-editor', findReplyEditor(d, { spoc: true }).className, 'ql-editor ql-blank');

  // 0 尺寸的元素（Quill 剪贴板的真实形态）也不许选
  const win2 = makeWindow('<div contenteditable="true" id="tiny"></div><textarea id="real"></textarea>');
  win2.document.getElementById('tiny').getBoundingClientRect = () => ({ width: 0, height: 0 });
  eq('0 尺寸可编辑元素被跳过', pickEditorInPage(win2.document).id, 'real');
}

console.log('\n[10] 真实版式发布：必须点「发表回复」，不能点楼层里的「回复」');
{
  // 骨架照线上（2026-12-14 cid=1322373681）：
  //   楼层 = .f-richEditorText，而「回复」小链接在**兄弟** .bar 里（不在楼层元素内部）
  //   → 上游的 insideAnyItem 按“元素身份”拦不住，必须靠 data-b2-floor 标记
  //   发布按钮 = <a class="j-edit-btn editbtn">发表回复</a>
  const win = makeWindow(`
    <div class="m-data-lists">
      <div class="m-detailInfoItem">
        <div class="f-richEditorText j-content">老楼层的正文</div>
        <div class="bar">
          <div class="name"><a href="#/learn/forumpersonal?uid=1" title="张三">张三</a></div>
          <div class="time j-time">1小时前</div>
          <a class="replyBtn u-btn u-btn-sm j-replyBtn">回复</a>
        </div>
      </div>
    </div>
    <div class="j-editor">
      <pre class="ql-container"><div class="ql-editor ql-blank" contenteditable="true"></div></pre>
    </div>
    <a class="j-edit-btn editbtn u-btn u-btn-sm u-btn-primary">发表回复</a>`);
  const d = win.document;
  const clicked = [];
  let published = 0;
  const cdp = {
    base: 'https://example.test',
    async send(method, params) {
      if (method === 'Input.insertText') {
        const ed = d.querySelector('[data-b2-ed="1"]');
        if (ed) ed.textContent = params.text;
      }
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        const t = d.querySelector('[data-b2-publish="1"]');
        if (t) {
          clicked.push((t.textContent || '').trim());
          if (/发表回复/.test(t.textContent || '')) {
            const list = d.querySelector('.m-data-lists');
            const wrap = d.createElement('div');
            wrap.className = 'm-detailInfoItem';
            wrap.innerHTML = `<div class="f-richEditorText j-content">${d.querySelector('[data-b2-ed="1"]').textContent}</div>`
              + `<div class="bar"><div class="name"><a href="#/forumpersonal?uid=9" title="我">我</a></div><div class="time j-time">刚刚</div></div>`;
            list.appendChild(wrap);
            published++;
          }
        }
      }
      return {};
    },
    async ev(expr) {
      if (expr.includes('querySelector(\'[data-cid="')) return 1;
      return win.eval(expr);
    },
    async waitFor(expr) { try { return { ok: !!win.eval(expr), ms: 1 }; } catch (_) { return { ok: false, ms: 1 }; } }
  };
  const ports = createDiscussPorts(cdp, { text: '我的新回复', pace: 0, waitNewFloorMs: 60, currentUser: '我', log: () => {} });
  const loc = await ports.locate({ unit: 1, type: 'discuss', cid: 'x' });
  eq('locate 读得到楼层', [loc.event, loc.value.count], ['found', 1]);
  const pub = await ports.publish({ unit: 1, type: 'discuss', cid: 'x' });
  eq('publish 成功', pub.event, 'ok');
  ok('点的是「发表回复」而不是楼层「回复」', clicked.includes('发表回复') && !clicked.includes('回复'), JSON.stringify(clicked));
  eq('只追加了 1 条新楼层', published, 1);
  const v = await ports.verify({ unit: 1, type: 'discuss', cid: 'x' });
  eq('verify ok', v.event, 'ok');
  eq('楼层 1 → 2', [v.value.countBefore, v.value.countAfter], [1, 2]);
  eq('新楼层作者归属正确', v.value.newFloors[0].author, '我');
}

console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) {
  console.log('失败断言:', failures.join('; '));
  process.exitCode = 1;
} else {
  console.log('全部通过（0 浏览器）');
}
