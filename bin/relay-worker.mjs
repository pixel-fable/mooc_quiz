#!/usr/bin/env node
/**
 * bin/relay-worker.mjs — 绑定一个系统账号的互赞 Worker
 *
 * 每个账号一个 Worker 进程，连到该账号已登录的独立 Edge/CDP 实例。
 * 没有 --live 时只打印用法并退出，不打开数据库、不领租约、不碰浏览器。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, DEFAULT_DB_FILE } from '../packages/storage/sqlite-store.mjs';
import { connect } from '../packages/site-icourse163/cdp.mjs';
import { createLegacySpocAdapter } from '../packages/site-icourse163/legacy-spoc.mjs';
import { createLikeRelayWorker, runWorkerLoop } from '../packages/like-exchange/worker.mjs';
import { createCommentGenerator } from '../packages/like-exchange/comment-generator.mjs';

export const USAGE = `用法:
  node bin/relay-worker.mjs --live --account-id=<系统账号ID> [选项]

必填:
  --live                       明确允许执行页面写入（不加则拒绝运行）
  --account-id=<ID>            本 Worker 绑定的系统账号；只领该账号的 Job

选项:
  --worker-id=<ID>             默认 worker-<accountId>-<pid>
  --db=<path>                  默认 data/mooc.sqlite3
  --cdp=<http://host:port>     该账号独立 Edge 的 CDP 地址，默认 http://127.0.0.1:9222
  --target-id=<CDP page id>    指定标签；不填则按 --url-re 找
  --url-re=<regex>             默认 icourse163\\.org/(spoc/)?learn/
  --once                       最多处理 1 个 Job
  --max-jobs=<n>               最多处理 n 个 Job（默认一直轮询）
  --idle-ms=<ms>               队列为空时的轮询间隔，默认 1000
  --job-lease-ms=<ms>          默认 300000
  --match-lease-ms=<ms>        互赞记录租约，默认 120000
  --min-delay-ms=<ms>          先赞后评的最小间隔，默认 1500
  --max-delay-ms=<ms>          先赞后评的最大间隔，默认 3500
  --action-timeout-ms=<ms>     发评/点赞后等待页面回读的上限，默认 15000
  --comment-generator=direct|deepseek
                               direct=把 API 的 prompt 当正文（默认）
                               deepseek=用 DEEPSEEK_API_KEY 调模型（key 只在环境变量）

多账号示例（三个账号各有自己的 Edge profile / 调试端口）:
  node bin/relay-worker.mjs --live --account-id=A --cdp=http://127.0.0.1:9222
  node bin/relay-worker.mjs --live --account-id=B --cdp=http://127.0.0.1:9223
  node bin/relay-worker.mjs --live --account-id=C --cdp=http://127.0.0.1:9224

Worker 不会停/启 Edge、不切标签、不提供验证码求解。`;

function intArg(arg, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = arg.slice(name.length + 1);
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < min || n > max) throw new Error(`invalid-${name.slice(2)}: ${raw}`);
  return n;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    help: false,
    live: false,
    accountId: '',
    workerId: '',
    db: DEFAULT_DB_FILE,
    cdp: 'http://127.0.0.1:9222',
    targetId: null,
    urlRe: 'icourse163\\.org/(spoc/)?learn/',
    maxJobs: Infinity,
    idleMs: 1000,
    jobLeaseMs: 300_000,
    matchLeaseMs: 120_000,
    minDelayMs: 1500,
    maxDelayMs: 3500,
    actionTimeoutMs: 15_000,
    commentGenerator: 'direct'
  };
  for (const arg of argv || []) {
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--live') out.live = true;
    else if (arg === '--once') out.maxJobs = 1;
    else if (arg.startsWith('--account-id=')) out.accountId = arg.slice('--account-id='.length).trim();
    else if (arg.startsWith('--worker-id=')) out.workerId = arg.slice('--worker-id='.length).trim();
    else if (arg.startsWith('--db=')) out.db = path.resolve(process.cwd(), arg.slice('--db='.length));
    else if (arg.startsWith('--cdp=')) out.cdp = arg.slice('--cdp='.length).replace(/\/$/, '');
    else if (arg.startsWith('--target-id=')) out.targetId = arg.slice('--target-id='.length).trim() || null;
    else if (arg.startsWith('--url-re=')) out.urlRe = arg.slice('--url-re='.length);
    else if (arg.startsWith('--max-jobs=')) out.maxJobs = intArg(arg, '--max-jobs', { min: 1 });
    else if (arg.startsWith('--idle-ms=')) out.idleMs = intArg(arg, '--idle-ms');
    else if (arg.startsWith('--job-lease-ms=')) out.jobLeaseMs = intArg(arg, '--job-lease-ms', { min: 1 });
    else if (arg.startsWith('--match-lease-ms=')) out.matchLeaseMs = intArg(arg, '--match-lease-ms', { min: 1 });
    else if (arg.startsWith('--min-delay-ms=')) out.minDelayMs = intArg(arg, '--min-delay-ms');
    else if (arg.startsWith('--max-delay-ms=')) out.maxDelayMs = intArg(arg, '--max-delay-ms');
    else if (arg.startsWith('--action-timeout-ms=')) out.actionTimeoutMs = intArg(arg, '--action-timeout-ms', { min: 1 });
    else if (arg.startsWith('--comment-generator=')) out.commentGenerator = arg.slice('--comment-generator='.length).trim();
    else throw new Error('unknown-argument: ' + arg);
  }
  if (!out.help) {
    if (!out.live) throw new Error('live-required: 不给 --live 不执行/不领租约');
    if (!out.accountId) throw new Error('account-id-required');
    if (out.maxDelayMs < out.minDelayMs) throw new Error('invalid-delay-range');
    try { new RegExp(out.urlRe, 'i'); } catch (_) { throw new Error('invalid-url-re'); }
  }
  return out;
}

async function main() {
  let opts;
  try { opts = parseArgs(); } catch (e) {
    console.error(JSON.stringify({ ok: false, error: String(e.message || e) }));
    console.error('加 --help 看用法；实际执行必须显式 --live。');
    process.exitCode = 2;
    return;
  }
  if (opts.help) { console.log(USAGE); return; }

  const store = openStore(opts.db);
  let cdp = null;
  let abort = false;
  try {
    const generateComment = createCommentGenerator(opts.commentGenerator);
    cdp = await connect({ cdpBase: opts.cdp, targetId: opts.targetId, urlRe: new RegExp(opts.urlRe, 'i') });
    const adapter = createLegacySpocAdapter(cdp, { actionTimeoutMs: opts.actionTimeoutMs });
    const worker = createLikeRelayWorker({
      repo: store.likeExchange,
      workerId: opts.workerId || `worker-${opts.accountId}-${process.pid}`,
      accountId: opts.accountId,
      adapter,
      generateComment,
      jobLeaseMs: opts.jobLeaseMs,
      matchLeaseMs: opts.matchLeaseMs,
      delayMinMs: opts.minDelayMs,
      delayMaxMs: opts.maxDelayMs,
      log: message => console.error(message)
    });
    console.log(JSON.stringify({
      ok: true, event: 'worker.ready', accountId: opts.accountId, workerId: worker.workerId,
      cdp: opts.cdp, db: store.file, commentGenerator: opts.commentGenerator
    }));
    const signal = { get aborted() { return abort; } };
    process.once('SIGINT', () => { abort = true; });
    process.once('SIGTERM', () => { abort = true; });
    const results = await runWorkerLoop(worker, { maxJobs: opts.maxJobs, idleMs: opts.idleMs, signal });
    for (const r of results) {
      console.log(JSON.stringify({
        ok: r.status === 'SUCCEEDED', event: 'job.finished', jobId: r.job && r.job.id,
        type: r.job && r.job.type, status: r.status, result: r.result || null, error: r.error || r.job && r.job.error || null
      }));
    }
    console.log(JSON.stringify({ ok: true, event: 'worker.stopped', processed: results.length }));
  } finally {
    try { if (cdp) cdp.close(); } catch (_) {}
    store.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error('relay-worker failed:', error && error.message ? error.message : error);
    process.exitCode = 1;
  });
}
