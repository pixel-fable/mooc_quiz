#!/usr/bin/env node
/**
 * tools/probe_b2_discuss.mjs —— B2 讨论页只读探针（不点「发布」、不写值）
 *
 * 用途：确认本校讨论页命中上游 DISCUSS 的哪一套选择器（捷径包 §0）。
 *   1) 打开 #/learn/content，只读列出标题含「讨论」的行；
 *   2) --cid=<cid> 时点开该行（唯一一次点击，进入讨论详情），等 wait 后只读统计选择器命中；
 *   3) --snapshot：按契约 §1.4.1 的取法输出楼层快照 {url,cid,count,floors[]}。
 *
 * 用法：
 *   node tools/probe_b2_discuss.mjs                        # 只列讨论行
 *   node tools/probe_b2_discuss.mjs --cid=<cid>            # 点开该行后统计命中
 *   node tools/probe_b2_discuss.mjs --cid=<cid> --snapshot # 输出楼层快照
 */
import { connect, sleep, BASE } from '../packages/site-icourse163/cdp.mjs';
import { DISCUSS_SEL, FLOOR_SNAPSHOT_JS } from '../packages/site-icourse163/discuss.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.slice(k.length + 3) : d; };
const has = k => argv.includes('--' + k);
const cdp_available_timeout = 25000;

async function main() {
  const base = arg('base', BASE);
  const cdp = await connect({ base });
  const out = { base, rows: [], hits: null, snapshot: null };
  try {
    await cdp.send('Page.navigate', { url: base + '#/learn/content' });
    const ready = await cdp.waitFor('document.querySelectorAll("[data-cid]").length > 0', cdp_available_timeout);
    if (!ready.ok) throw new Error('课件目录没出来（登录失效？）');
    // 展开全部单元，只为读到所有行（不点任务行）
    await cdp.ev(`(() => {
      const hs = [].slice.call(document.querySelectorAll('h3.j-titleName'));
      for (const h of hs) {
        const box = h.closest('.m-learnChapterNormal');
        const lesson = box && box.querySelector('.lessonBox.j-lessoBox');
        const count = lesson ? lesson.querySelectorAll('[data-cid]').length : 0;
        if (!count && h.getClientRects().length) h.click();
      }
      return 1;
    })()`);
    await sleep(1500);
    out.rows = JSON.parse(String(await cdp.ev(`JSON.stringify([].slice.call(document.querySelectorAll('[data-cid]'))
      .map(e => ({ cid: e.getAttribute('data-cid'), t: (e.getAttribute('title') || e.innerText || '').replace(/\\s+/g,' ').trim().slice(0,40) }))
      .filter(r => /讨论/.test(r.t)))`) || '[]'));

    const cid = arg('cid', '');
    if (cid) {
      const hit = await cdp.ev(`(() => { const el = document.querySelector('[data-cid="${cid}"]'); if (!el) return 0; el.click(); return 1; })()`);
      if (hit !== 1) throw new Error('目录里没有这个 cid: ' + cid);
      await sleep(Number(arg('wait', '9000')));
      // 统计每套选择器的命中数（只读 querySelectorAll）
      out.hits = JSON.parse(String(await cdp.ev(`JSON.stringify((() => {
        const sels = ${JSON.stringify(DISCUSS_SEL)};
        const out = { url: location.href, text: (document.body.innerText||'').replace(/\\s+/g,' ').slice(0, 600) };
        for (const k of Object.keys(sels)) {
          out[k] = sels[k].map(s => { let n = -1; try { n = document.querySelectorAll(s).length; } catch (e) { n = -2; } return { s, n }; }).filter(x => x.n !== 0);
        }
        return out;
      })())`) || '{}'));
    }

    if (has('snapshot')) {
      out.snapshot = JSON.parse(String(await cdp.ev(FLOOR_SNAPSHOT_JS) || '{}'));
    }
    console.log(JSON.stringify(out, null, 2));
  } finally {
    cdp.close();
  }
}

main().catch(e => { console.error('探针失败:', e && e.message ? e.message : e); process.exitCode = 1; });
