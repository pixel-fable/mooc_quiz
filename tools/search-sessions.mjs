#!/usr/bin/env node
/**
 * tools/search-sessions.mjs —— 全局检索所有历史对话
 *
 * 为什么需要：DSH 的会话日志是 zstd 压缩的 JSONL，普通 grep 搜不到；
 * 每次靠手工解压再找很慢，而且容易漏会话。
 *
 * 用法：
 *   node tools/search-sessions.mjs "开屏动画"              # 关键词
 *   node tools/search-sessions.mjs "disabledClips" --ctx=200  # 上下文宽度
 *   node tools/search-sessions.mjs "最短" --user-only       # 只看我（用户）说的
 *   node tools/search-sessions.mjs "boot" --session=9c74    # 只搜某个会话
 *   node tools/search-sessions.mjs "素材池" --json          # 机器可读
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
const kw = argv.find(a => !a.startsWith('--'));
const opt = (k, d) => { const a = argv.find(x => x.startsWith('--' + k + '=')); return a ? a.split('=')[1] : d; };
const has = k => argv.includes('--' + k);
if (!kw) {
  console.log('用法: node tools/search-sessions.mjs "<关键词>" [--ctx=200] [--user-only] [--session=xxxx] [--json]');
  process.exit(1);
}
const CTX = Number(opt('ctx', 120));
const USER_ONLY = has('user-only');
const ONLY = opt('session', '');
const JSON_OUT = has('json');

const ROOT = path.join(process.env.USERPROFILE || process.env.HOME, '.dsh', 'sessions');
const re = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

const files = [];
for (const proj of fs.existsSync(ROOT) ? fs.readdirSync(ROOT) : []) {
  const pd = path.join(ROOT, proj);
  if (!fs.statSync(pd).isDirectory()) continue;
  for (const sid of fs.readdirSync(pd)) {
    if (ONLY && !sid.includes(ONLY)) continue;
    const f = path.join(pd, sid, 'session.v4.jsonl.zstd');
    if (fs.existsSync(f)) files.push({ sid, f });
  }
}

const results = [];
for (const { sid, f } of files) {
  let raw;
  try { raw = zlib.zstdDecompressSync(fs.readFileSync(f)).toString('utf8'); }
  catch (_) { continue; }
  if (!re.test(raw)) continue;

  for (const line of raw.split('\n')) {
    if (!line || !re.test(line)) continue;
    let o; try { o = JSON.parse(line); } catch (_) { continue; }

    // 只关心对话内容，跳过工具调用的原始参数噪音（可用 --all 打开）
    const kind = o.type;
    if (!/user\/message|assistant\/message|agent\/inbox\/spliced|tool\/result/.test(kind)) continue;
    if (USER_ONLY && !/user\/message|agent\/inbox\/spliced/.test(kind)) continue;

    const parts = [];
    const walk = v => {
      if (typeof v === 'string') parts.push(v);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(o);
    const text = parts.join(' ').replace(/\s+/g, ' ');
    const m = text.match(re);
    if (!m) continue;
    const i = text.indexOf(m[0]);
    results.push({
      session: sid,
      kind,
      role: /user/.test(kind) ? '我' : 'AI',
      snippet: text.slice(Math.max(0, i - CTX), i + m[0].length + CTX)
    });
    if (results.length >= 200) break;
  }
  if (results.length >= 200) break;
}

if (JSON_OUT) {
  console.log(JSON.stringify({ keyword: kw, count: results.length, results }, null, 2));
} else {
  console.log(`关键词: "${kw}"  命中 ${results.length} 条（搜了 ${files.length} 个会话）\n`);
  for (const r of results) {
    console.log(`[${r.session.slice(-8)}] ${r.role}`);
    console.log(`  …${r.snippet}…\n`);
  }
}
