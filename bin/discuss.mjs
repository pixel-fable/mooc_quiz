#!/usr/bin/env node
/**
 * bin/discuss.mjs —— 讨论端口（M3 卡）的 CLI（B2 新增；不改 bin/mooc.mjs）
 *
 * 为什么单独一个入口：讨论/互评没有 flow 分支（屏幕契约 §5 G1），
 * `bin/mooc.mjs run` 的 `--task=` 只认 quiz/video/doc，硬塞进去会走 read/answer/fill/submit。
 *
 * 三种模式：
 *   --dry            只盘点（0 次点击、0 次写值）：列出讨论任务，不发布
 *   --snapshot       对当前页面只读取楼层快照（0 次点击）
 *   --live --text=…  真的发一条（**必须显式 --live**，否则一律按 dry 处理）
 *
 * 用法：
 *   node bin/discuss.mjs --units=1 --max=5 --dry
 *   node bin/discuss.mjs --cid=1322373681 --snapshot
 *   node bin/discuss.mjs --cid=1322373681 --live --text-file=reply.txt
 *   node bin/discuss.mjs --units=1 --max=1 --live --text="Nice to meet you!" --json
 *
 * 纪律：
 *   - 没有 `--live` 就**一个字都不发**（AGENTS 硬规矩 1：不自动提交）
 *   - 正文由调用方给（`--text` / `--text-file`），端口不编造
 *   - 完成信号只认「新增楼层」（契约 §1.4.1），不看 learned
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from '../packages/site-icourse163/cdp.mjs';
import { discover } from '../packages/site-icourse163/ports.mjs';
import { createDiscussPorts, discussOk, DISCUSS_LIMITS } from '../packages/site-icourse163/discuss.mjs';
import { createObserver } from '../packages/core/observer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const has = k => argv.includes('--' + k);
const arg = (k, d) => {
  const a = argv.find(x => x.startsWith('--' + k + '='));
  return a ? a.slice(k.length + 3) : d;
};

function usage() {
  console.log(`用法：
  node bin/discuss.mjs --units=1 --max=5 --dry                 盘点讨论任务（不点击、不发布）
  node bin/discuss.mjs --cid=<cid> --snapshot                   只读取楼层快照
  node bin/discuss.mjs --units=1 --max=1 --live --text="..."    真发一条（必须 --live）
  node bin/discuss.mjs --cid=<cid> --live --text-file=reply.txt [--json]

可选：--pace=1500  --wait=15000  --course=oral-english  --json  --show-matrix
`);
}

/** 策略层的正文：只从文件/参数取，端口不编造 */
function readStrategyText() {
  const file = arg('text-file', '');
  if (file) {
    const p = path.resolve(process.cwd(), file);
    if (!fs.existsSync(p)) throw new Error('--text-file 不存在：' + p);
    return fs.readFileSync(p, 'utf8').trim();
  }
  return String(arg('text', '') || '').trim();
}

async function main() {
  if (has('help') || has('h') || !argv.length) return usage();

  const units = arg('units', '') ? arg('units').split(',').map(s => Number(s.trim())).filter(n => !Number.isNaN(n)) : [1];
  const max = arg('max') != null ? Number(arg('max')) : 99;
  const pace = Number(arg('pace', '1500'));
  const wait = Number(arg('wait', String(15000)));
  const dry = has('dry') || !has('live');       // 没有 --live 就一律 dry
  const base = arg('base', 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457');
  const log = (...a) => { if (!has('json')) console.log(...a); };

  const cdp = await connect({ base, urlRe: /learn\/JSSVC/ });
  try {
    // ① --snapshot：只读。给了 --cid 就先点开那一行（1 次导航点击，不发布），再读快照
    if (has('snapshot')) {
      const ports = createDiscussPorts(cdp, { text: '', base, log });
      const cid = arg('cid', '');
      if (cid) {
        const loc = await ports.locate({ unit: Number(arg('unit', '1')), type: 'discuss', cid, title: 'snapshot' });
        const ev = loc && loc.event ? loc.event : loc;
        log(`  locate(${cid}) → ${ev}`);
        if (ev === 'missing') {
          console.error('这个 cid 打不开讨论页，不生成快照');
          process.exitCode = 1;
          return;
        }
      }
      const s = await ports.snapshot();
      console.log(JSON.stringify({
        mode: 'snapshot',
        url: s.url,
        cid: s.cid,
        count: s.count,
        viaList: s.viaList,
        listCls: s.listCls,
        floors: s.floors.map((f, i) => ({ i, author: f.author, at: f.at, likes: f.likes, text: String(f.text).slice(0, 60) })),
        weak: s.weak
      }, null, 2));
      return;
    }

    // ② 盘点讨论任务
    log('→ 盘点讨论任务…');
    const all = await discover(cdp, { units, maxPerUnit: max, kinds: ['discuss'], base });
    const picked = arg('cid', '') ? all.filter(t => String(t.cid) === String(arg('cid'))) : all;
    log(`  发现 ${picked.length} 个讨论任务` + (picked.length ? '：' + picked.map(t => `U${t.unit}/${t.cid}`).join(' ') : ''));
    if (picked.length) {
      for (const t of picked) log(`    - U${t.unit} cid=${t.cid} 「${t.title}」`);
    }

    if (dry) {
      const text = readStrategyText();
      const report = {
        mode: 'dry',
        engine: 'discuss',
        discovered: picked.length,
        wouldPublish: has('live') ? 'yes' : 'no（缺 --live）',
        strategyText: text ? `${text.length} 字：${text.slice(0, 40)}` : '（未提供，真跑会 stalled:no-strategy-text）',
        tasks: picked.map(t => ({ unit: t.unit, cid: t.cid, kind: t.kind, title: t.title }))
      };
      console.log(JSON.stringify(report, null, 2));
      if (!picked.length) log('\n（0 条讨论任务：检查 --units 是否覆盖到有讨论的单元）');
      return;
    }

    // ③ --live：真发。逐条 locate → publish → verify，observer 出矩阵
    const text = readStrategyText();
    if (!text) {
      console.error('--live 需要 --text=… 或 --text-file=…（端口不编造正文）');
      process.exitCode = 2;
      return;
    }
    const ob = createObserver();
    const results = [];
    for (const task of picked) {
      const key = `u${task.unit}:${task.type}:${task.cid}`;
      ob.onEvent({ type: 'task.start', task: key, flow: 'media', unit: task.unit, kind: task.type });
      const ports = createDiscussPorts(cdp, { text, base, log, waitNewFloorMs: wait, pace });
      let state = 'failed';
      try {
        const loc = await ports.locate(task);
        log(`  ▸ ${key} locate → ${loc && loc.event ? loc.event : loc}`);
        const locEvent = loc && loc.event ? loc.event : loc;
        if (locEvent === 'found') {
          const pub = await ports.publish(task);
          const pubEvent = pub && pub.event ? pub.event : pub;
          log(`  ▸ ${key} publish → ${pubEvent}${pub && pub.value && pub.value.reason ? '（' + pub.value.reason + '）' : ''}`);
          const ver = await ports.verify(task);
          const verEvent = ver && ver.event ? ver.event : ver;
          log(`  ▸ ${key} verify → ${verEvent}`);
          state = verEvent === 'ok' ? 'done' : 'failed';
          results.push({ key, locate: locEvent, publish: pubEvent, verify: verEvent, value: ver && ver.value });
        } else {
          results.push({ key, locate: locEvent });
        }
      } catch (e) {
        ob.onEvent({ type: 'step.error', step: 'publish', task: key, message: String(e && e.message ? e.message : e) });
        log(`  ! ${key}: ${e && e.message ? e.message : e}`);
      }
      ob.onEvent({ type: 'task.end', task: key, state });
      await new Promise(r => setTimeout(r, pace));
    }

    console.log('\n=== 结果 ===');
    console.log(ob.render());
    if (has('json') || true) {
      console.log(JSON.stringify({ mode: 'live', results, matrix: ob.matrix() }, null, 2));
    }
    process.exitCode = ob.ok() ? 0 : 1;
  } finally {
    cdp.close();
  }
}

main().catch(e => { console.error('执行失败:', e && e.message ? e.message : e); process.exitCode = 1; });
