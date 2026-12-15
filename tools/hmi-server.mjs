#!/usr/bin/env node
/**
 * tools/hmi-server.mjs —— Phase 0B/1B2a HMI（本地上位机：监控 + 受限命令）
 *
 * 定位（设计 §6 / ADR-0010）：HMI 是监督层，不执行业务、不点浏览器、
 * 不改 control.json / state.json。只读从 read-model 取投影；唯一写入口是
 * POST /api/commands：把 pause/resume/estop/mode-manual/mode-auto 意图原子写进当前最新 controller run
 * 的 commands/ 队列，由 --controller 的 worker 在安全点消费。
 *
 * 端点：
 *   GET /               HTML 看板（自动刷新，全部用户/平台文本用 textContent 写入）
 *   GET /api/latest     最新 run 的 run.json + 最近 events + evidence + alarms/permits 投影
 *   GET /api/runs       run 列表
 *   POST /api/commands  写命令意图（需 X-HMI-Token；只接受 pause/resume/estop/mode-manual/mode-auto；
 *                       只写当前最新且带 control.json 的 controller run）
 *   POST /api/alarms/ack|reset  受控确认/复位报警（需 X-HMI-Token + body.confirm=true）
 *   POST /api/permits/grant|revoke  受控授予/撤销人工许可（需 X-HMI-Token + body.confirm=true）
 * 其他 POST/PUT/DELETE 仍 405。token 随机生成、只内嵌页面、不写日志。
 * 报警/许可接口只读写 artifacts/control 下的记录与审计事件，不改 state.json / 浏览器，
 * 不新增任务执行命令，不放行自动提交。
 *
 * 用法：
 *   node tools/hmi-server.mjs                          # 127.0.0.1:8734
 *   node tools/hmi-server.mjs --port=8734
 *   node tools/hmi-server.mjs --port=0 --run-dir=<运行根目录>
 *
 * 红线：只绑定本机回环 127.0.0.1；不暴露到外部网卡；不新增依赖；不常驻。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  readLatestRun,
  listRuns,
  DEFAULT_EVENTS_LIMIT,
  DEFAULT_EVIDENCE_LIMIT,
  DEFAULT_RUNS_LIMIT
} from '../packages/control/read-model.mjs';
import {
  writeCommand,
  readControllerState,
  listCommands,
  COMMAND_TYPES,
  MAX_COMMAND_BYTES
} from '../packages/control/commands.mjs';
import {
  DEFAULT_ALARM_FILE,
  createAlarmStore
} from '../packages/control/alarms.mjs';
import {
  DEFAULT_PERMIT_FILE,
  createPermitStore
} from '../packages/control/permits.mjs';
import { sanitizeForJournal } from '../packages/control/journal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

export const DEFAULT_PORT = 8734;
export const HOST = '127.0.0.1';
export const DEFAULT_RUNS_DIR = path.join(REPO_ROOT, 'artifacts', 'runs');
export const DEFAULT_AUDIT_FILE = path.join(path.dirname(DEFAULT_ALARM_FILE), 'hmi-events.jsonl');
export const COMMAND_TOKEN_HEADER = 'x-hmi-token';

export const USAGE = `用法:
  node tools/hmi-server.mjs [--port=<n>] [--run-dir=<path>]

  --port=<n>        监听端口（默认 ${DEFAULT_PORT}；0 = 由系统分配临时端口）
  --run-dir=<path>  运行根目录（默认 ${DEFAULT_RUNS_DIR}）
  --help            显示帮助

看板默认地址: http://${HOST}:${DEFAULT_PORT}/
API: GET /api/latest · GET /api/runs · POST /api/commands（需页面内嵌 X-HMI-Token）
     命令只接受 ${COMMAND_TYPES.join('/')}；mode 命令只在下一个任务边界生效；
     报警/许可: POST /api/alarms/ack|reset · POST /api/permits/grant|revoke
     （同样需 X-HMI-Token，且 body 带 confirm=true；只读写控制记录，不改 state.json）
     其他 POST/PUT/DELETE 返回 405`;

/** HTML 转义：任何要拼进 HTML 的文本都必须先过这里 */
export function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

/**
 * 解析命令行参数。
 * @param {string[]} [argv]
 * @returns {{port:number, runsDir:string, help:boolean}}
 */
export function parseArgs(argv = process.argv.slice(2)) {
  const out = { port: DEFAULT_PORT, runsDir: DEFAULT_RUNS_DIR, help: false };
  for (const a of argv || []) {
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a.startsWith('--port=')) {
      const raw = a.slice('--port='.length);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`无效端口: ${raw}`);
      out.port = n;
      continue;
    }
    if (a.startsWith('--run-dir=')) {
      const raw = a.slice('--run-dir='.length);
      if (!raw) throw new Error('--run-dir 不能为空');
      out.runsDir = path.resolve(process.cwd(), raw);
      continue;
    }
  }
  return out;
}

/**
 * 看板 HTML（监控 + 受限命令）。runsDir 只作为已转义的静态提示出现；
 * 所有运行数据都在客户端用 textContent / createElement 写入，不拼 HTML。
 * @param {{runsDir?: string, token?: string}} [opts]
 */
export function renderBoardHtml({ runsDir = DEFAULT_RUNS_DIR, token = '' } = {}) {
  const dirText = escapeHtml(runsDir);
  const tokenText = escapeHtml(token);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="hmi-token" content="${tokenText}">
<title>MOOC 运行看板（监控 + 受限命令）</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 24px; font: 14px/1.6 system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; background: #111; color: #e5e7eb; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 14px; margin: 22px 0 8px; color: #93c5fd; }
  .badge { display: inline-block; margin-left: 8px; padding: 1px 8px; border-radius: 999px; background: #1f2937; color: #9ca3af; font-size: 12px; font-weight: normal; }
  .muted { color: #9ca3af; }
  .mono { font-family: ui-monospace, Consolas, "Courier New", monospace; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
  .card { background: #1b1b1b; border: 1px solid #2b2b2b; border-radius: 8px; padding: 10px 12px; }
  .card .k { color: #9ca3af; font-size: 12px; }
  .card .v { font-size: 16px; font-weight: 600; margin-top: 2px; word-break: break-all; }
  .empty { background: #1b1b1b; border: 1px dashed #374151; border-radius: 8px; padding: 20px; color: #9ca3af; }
  .row { margin: 6px 0; padding: 8px 10px; background: #1b1b1b; border-radius: 6px; white-space: pre-wrap; word-break: break-word; overflow-x: auto; }
  .bar { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; color: #9ca3af; font-size: 12px; margin-bottom: 16px; }
  .ok { color: #4ade80; } .bad { color: #f87171; }
  button { background: #1f2937; color: #e5e7eb; border: 1px solid #374151; border-radius: 6px; padding: 6px 12px; font: inherit; cursor: pointer; }
  input { background: #1b1b1b; color: #e5e7eb; border: 1px solid #374151; border-radius: 6px; padding: 6px 8px; font: inherit; min-width: 180px; }
  button:hover:not(:disabled) { background: #374151; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  button.danger { background: #7f1d1d; border-color: #991b1b; color: #fecaca; }
  button.danger:hover:not(:disabled) { background: #991b1b; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<h1>MOOC 运行看板 <span class="badge">监控 + 受限命令 · 本地</span></h1>
<div class="bar">
  <span>数据目录: <span id="runsDir" class="mono">${dirText}</span></span>
  <span>自动刷新: 2s</span>
  <span>最近更新: <span id="updatedAt">—</span></span>
</div>
<h2>控制命令（仅 --controller run 可接收）</h2>
<div class="bar">
  <button id="btnPause" type="button" disabled>Pause 暂停</button>
  <button id="btnResume" type="button" disabled>Resume 继续</button>
  <button id="btnEstop" type="button" class="danger" disabled>E-Stop 急停</button>
  <span>命令状态: <span id="commandStatus">—</span></span>
  <span>控制态: <span id="commandState">—</span></span>
</div>
<h2>提交模式（只影响下一个任务；当前任务不变）</h2>
<div class="bar">
  <button id="btnModeManual" type="button" disabled>Mode Manual（手动）</button>
  <button id="btnModeAuto" type="button" disabled>Mode Auto（自动）</button>
  <span>当前模式: <span id="modeCurrent">—</span></span>
  <span>待生效: <span id="modePending">—</span></span>
</div>
<div class="muted">切换前会二次确认；初始模式来自 CLI（默认 manual），HMI 切换不持久化。Auto 仍只允许“人工已开始 + 提交前预检通过”的单元测验自动提交一次，且不自动开始。</div>
<div id="commands"><div class="muted">暂无命令</div></div>
<h2>报警（当前 alarms）</h2>
<div class="bar">
  <span>active: <span id="alarmActiveCount">—</span></span>
  <span>未确认 critical: <span id="alarmCriticalCount">—</span></span>
  <span>操作结果: <span id="alarmStatus">—</span></span>
</div>
<div id="alarms"><div class="muted">暂无报警</div></div>
<h2>人工许可（active permits）</h2>
<div class="bar">
  <span>active: <span id="permitActiveCount">—</span></span>
  <span>总数: <span id="permitTotalCount">—</span></span>
  <span>操作结果: <span id="permitStatus">—</span></span>
</div>
<div class="bar">
  <input id="permitAction" type="text" placeholder="action（如 unit-quiz.submit）" />
  <input id="permitTaskKey" type="text" placeholder="taskKey" />
  <button id="btnGrantPermit" type="button" disabled>Grant Permit（二次确认）</button>
</div>
<div id="permits"><div class="muted">暂无 active permit</div></div>
<div class="muted">Ack/Reset/Grant/Revoke 都要二次确认；只读写 artifacts/control 下的记录与审计事件，不改 state.json，不执行任务，不改 SafetyGate，不自动放行自动提交。Grant 只是登记一次性人工许可，仍需执行路径显式校验。</div>
<div id="empty" class="empty">暂无运行数据（加载中…）</div>
<div id="content" hidden>
  <div class="cards">
    <div class="card"><div class="k">runId</div><div class="v mono" id="runId">—</div></div>
    <div class="card"><div class="k">status</div><div class="v" id="status">—</div></div>
    <div class="card"><div class="k">开始时间</div><div class="v" id="startedAt">—</div></div>
    <div class="card"><div class="k">结束时间</div><div class="v" id="endedAt">—</div></div>
  </div>

  <h2>当前 / 最近 step</h2>
  <div id="latestStep" class="row mono">—</div>

  <h2>任务计数</h2>
  <div class="cards">
    <div class="card"><div class="k">总数</div><div class="v" id="countTotal">—</div></div>
    <div class="card"><div class="k">完成 done</div><div class="v ok" id="countDone">—</div></div>
    <div class="card"><div class="k">失败 failed</div><div class="v bad" id="countFailed">—</div></div>
    <div class="card"><div class="k">等人工 awaiting-human</div><div class="v" id="countAwaiting">—</div></div>
    <div class="card"><div class="k">暂停 paused</div><div class="v" id="countPaused">—</div></div>
    <div class="card"><div class="k">进行中 running</div><div class="v" id="countRunning">—</div></div>
  </div>

  <h2>证据摘要（最近 20 条）</h2>
  <div id="evidence"><div class="muted">暂无证据</div></div>

  <h2>最近事件（最近 20 条）</h2>
  <div id="events"><div class="muted">暂无事件</div></div>
</div>
<script>
(function () {
  'use strict';
  function byId(id) { return document.getElementById(id); }
  function setText(id, value) {
    var node = byId(id);
    if (!node) return;
    node.textContent = (value == null || value === '') ? '—' : String(value);
  }
  function fmtTime(value) {
    if (value == null || value === '') return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleString();
  }
  function renderRows(boxId, items, emptyText) {
    var box = byId(boxId);
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!items || !items.length) {
      var empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = emptyText;
      box.appendChild(empty);
      return;
    }
    for (var i = 0; i < items.length; i++) {
      var row = document.createElement('div');
      row.className = 'row mono';
      row.textContent = JSON.stringify(items[i]);
      box.appendChild(row);
    }
  }
  var currentRunId = null;
  var hmiToken = '';
  (function () {
    var meta = document.querySelector('meta[name="hmi-token"]');
    if (meta) hmiToken = meta.getAttribute('content') || '';
  })();
  function setButtons(enabled) {
    var ids = ['btnPause', 'btnResume', 'btnEstop', 'btnModeManual', 'btnModeAuto'];
    for (var i = 0; i < ids.length; i++) {
      var btn = byId(ids[i]);
      if (btn) btn.disabled = !enabled;
    }
  }
  function commandText(cmd) {
    if (!cmd) return '—';
    var type = String(cmd.type || '');
    var status = String(cmd.status || 'pending');
    var label;
    if (status === 'applied') {
      if (type === 'pause') label = '已生效（已暂停）';
      else if (type === 'resume') label = '已生效（已继续）';
      else if (type === 'estop') label = '已停止（急停锁定）';
      else if (type === 'mode-manual') label = '已生效（提交模式=manual）';
      else if (type === 'mode-auto') label = '已生效（提交模式=auto）';
      else label = '已生效';
    } else if (status === 'rejected') {
      var reason = (cmd.result && cmd.result.reason) ? cmd.result.reason : '';
      label = '已拒绝' + (reason ? '：' + reason : '');
    } else {
      label = '等待 worker 消费';
    }
    return label + ' · ' + type + ' · ' + String(cmd.id || '') + ' · ' + fmtTime(cmd.createdAt);
  }
  function renderCommands(items) {
    var box = byId('commands');
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!items || !items.length) {
      var empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = '暂无命令';
      box.appendChild(empty);
      return;
    }
    for (var i = items.length - 1; i >= 0; i--) {
      var row = document.createElement('div');
      row.className = 'row mono';
      row.textContent = commandText(items[i]);
      box.appendChild(row);
    }
  }
  function clearBox(box) {
    while (box.firstChild) box.removeChild(box.firstChild);
  }
  function renderAlarms(info) {
    var data = info || {};
    var counts = data.counts || {};
    setText('alarmActiveCount', counts.active);
    setText('alarmCriticalCount', counts.unackedCritical);
    var box = byId('alarms');
    if (!box) return;
    clearBox(box);
    var items = data.active || [];
    if (!items.length) {
      var empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = '暂无 active 报警';
      box.appendChild(empty);
      return;
    }
    for (var i = 0; i < items.length; i++) {
      var a = items[i] || {};
      var row = document.createElement('div');
      row.className = 'row mono';
      row.textContent = String(a.severity || '') + ' · ' + String(a.code || '') + ' · '
        + String(a.message || '') + ' · ' + String(a.id || '') + ' · '
        + (a.ackAt ? '已确认' : '未确认');
      var ackBtn = document.createElement('button');
      ackBtn.type = 'button';
      ackBtn.textContent = 'Ack 确认';
      ackBtn.disabled = !!a.ackAt;
      (function (alarm) {
        ackBtn.addEventListener('click', function () { sendAlarmAction('ack', alarm.id); });
      })(a);
      var resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.textContent = 'Reset 复位';
      (function (alarm) {
        resetBtn.addEventListener('click', function () { sendAlarmAction('reset', alarm.id); });
      })(a);
      row.appendChild(ackBtn);
      row.appendChild(document.createTextNode(' '));
      row.appendChild(resetBtn);
      box.appendChild(row);
    }
  }
  function renderPermits(info) {
    var data = info || {};
    var counts = data.counts || {};
    setText('permitActiveCount', counts.active);
    setText('permitTotalCount', counts.total);
    var box = byId('permits');
    if (!box) return;
    clearBox(box);
    var items = data.active || [];
    if (!items.length) {
      var empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = '暂无 active permit';
      box.appendChild(empty);
      return;
    }
    for (var i = 0; i < items.length; i++) {
      var p = items[i] || {};
      var row = document.createElement('div');
      row.className = 'row mono';
      row.textContent = String(p.action || '') + ' · ' + String(p.taskKey || '') + ' · '
        + String(p.id || '') + ' · 到期 ' + fmtTime(p.expiresAt);
      var revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'danger';
      revokeBtn.textContent = 'Revoke 撤销';
      (function (permit) {
        revokeBtn.addEventListener('click', function () { sendPermitRevoke(permit.id); });
      })(p);
      row.appendChild(revokeBtn);
      box.appendChild(row);
    }
  }
  function applyControl(data) {
    currentRunId = null;
    var run = data && data.run ? data.run : null;
    var canControl = !!(data && data.isControllerRun && run);
    if (canControl) currentRunId = run.runId || data.runId || null;
    setButtons(canControl);
    var commands = (data && data.commands) || [];
    renderCommands(commands);
    if (commands.length) {
      setText('commandStatus', commandText(commands[commands.length - 1]));
    } else {
      setText('commandStatus', canControl ? '暂无命令' : '无 controller run（仅 --controller 可接收命令）');
    }
    var state = (data && data.commandState) || {};
    if (state.estop) setText('commandState', '急停锁定（不自动恢复；需要新 run / 人工处理）');
    else if (state.paused) setText('commandState', '已暂停（等待 Resume）');
    else setText('commandState', canControl ? '运行/可接收命令' : '—');
    var mode = (data && data.mode) || {};
    setText('modeCurrent', mode.current || '—');
    setText('modePending', mode.pending || '无');
  }
  function render(data) {
    var empty = byId('empty');
    var content = byId('content');
    if (data && data.runsDir) setText('runsDir', data.runsDir);
    renderAlarms(data && data.alarms);
    renderPermits(data && data.permits);
    applyControl(data);
    if (!data || data.empty || !data.run) {
      content.hidden = true;
      empty.hidden = false;
      empty.textContent = '暂无运行数据。运行 node bin/mooc.mjs run … 后这里会自动刷新。';
      return;
    }
    empty.hidden = true;
    content.hidden = false;
    var run = data.run;
    setText('runId', run.runId || data.runId);
    setText('status', run.status);
    setText('startedAt', fmtTime(run.startedAt));
    setText('endedAt', fmtTime(run.endedAt));
    var step = data.latestStep || null;
    setText('latestStep', step
      ? (step.type + ' · ' + (step.step || '') + ' · ' + (step.task || '') + (step.ms == null ? '' : ' · ' + step.ms + 'ms'))
      : '—');
    var counts = (run && typeof run.total === 'number') ? run : (data.counts || {});
    setText('countTotal', counts.total);
    setText('countDone', counts.done);
    setText('countFailed', counts.failed);
    setText('countAwaiting', counts.awaitingHuman);
    setText('countPaused', counts.paused);
    setText('countRunning', counts.running);
    var events = (data.events || []).slice(-20).reverse();
    var evidence = (data.evidence || []).slice(-20).reverse();
    renderRows('events', events, '暂无事件');
    renderRows('evidence', evidence, '暂无证据');
  }
  async function sendCommand(type) {
    if (!currentRunId) {
      setText('commandStatus', '已拒绝 · 没有可控制的 controller run');
      return;
    }
    if (!hmiToken) {
      setText('commandStatus', '已拒绝 · 缺少本地 token（刷新页面重试）');
      return;
    }
    var isModeCommand = type === 'mode-manual' || type === 'mode-auto';
    if (isModeCommand) {
      // 1B2b 的最小操作员 Permit：HMI 二次确认后才会发出 mode 命令（取消/异常一律不发送）。
      var confirmText = type === 'mode-auto'
        ? '确认切到 Auto 提交模式？\n只影响下一个任务，当前任务不变；\nauto 单元测验仍需人工已开始 + 提交前预检通过；不自动开始。'
        : '确认切回 Manual 提交模式？\n只影响下一个任务，当前任务不变。';
      var confirmed = false;
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        confirmed = window.confirm(confirmText);
      }
      if (!confirmed) {
        setText('commandStatus', '已取消 · ' + (type === 'mode-auto' ? 'Mode Auto' : 'Mode Manual') + '（未发送）');
        return;
      }
    }
    var labels = {
      pause: 'Pause 暂停', resume: 'Resume 继续', estop: 'E-Stop 急停',
      'mode-manual': 'Mode Manual（手动）', 'mode-auto': 'Mode Auto（自动）'
    };
    var waitingText = isModeCommand ? '等待 worker 在下一个任务边界生效…' : '等待 worker 消费…';
    setText('commandStatus', '已发送 · ' + (labels[type] || type) + ' · ' + waitingText);
    try {
      var res = await fetch('/api/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-HMI-Token': hmiToken },
        body: JSON.stringify({ runId: currentRunId, type: type })
      });
      var body = null;
      try { body = await res.json(); } catch (_) {}
      if (!res.ok || !body || body.ok === false) {
        setText('commandStatus', '已拒绝 · ' + ((body && (body.error || body.reason)) || ('HTTP ' + res.status)));
        return;
      }
      setText('commandStatus', '已发送 · ' + (labels[type] || type) + ' · ' + waitingText);
      tick();
    } catch (err) {
      setText('commandStatus', '发送失败 · ' + String((err && err.message) || err));
    }
  }
  async function postControl(pathname, payload, statusId) {
    try {
      var res = await fetch(pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-HMI-Token': hmiToken },
        body: JSON.stringify(payload)
      });
      var body = null;
      try { body = await res.json(); } catch (_) {}
      if (!res.ok || !body || body.ok === false) {
        setText(statusId, '已拒绝 · ' + ((body && (body.error || body.reason)) || ('HTTP ' + res.status)));
        return false;
      }
      return true;
    } catch (err) {
      setText(statusId, '发送失败 · ' + String((err && err.message) || err));
      return false;
    }
  }
  function confirmAction(text) {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      return window.confirm(text);
    }
    return false;
  }
  function sendAlarmAction(op, id) {
    if (!hmiToken) {
      setText('alarmStatus', '已拒绝 · 缺少本地 token（刷新页面重试）');
      return;
    }
    if (!id) {
      setText('alarmStatus', '已拒绝 · 缺少报警 id');
      return;
    }
    var label = op === 'ack' ? 'Ack 确认报警' : 'Reset 复位报警';
    var confirmed = confirmAction('确认' + label + '？\n\n报警 id: ' + id + '\n只改报警记录，不执行任务。');
    if (!confirmed) {
      setText('alarmStatus', '已取消 · ' + label + '（未发送）');
      return;
    }
    setText('alarmStatus', '已发送 · ' + label + '（等待结果…）');
    postControl('/api/alarms/' + (op === 'ack' ? 'ack' : 'reset'), { id: id, confirm: true }, 'alarmStatus')
      .then(function (success) {
        if (success) {
          setText('alarmStatus', '已生效 · ' + label);
          tick();
        }
      });
  }
  function sendPermitRevoke(id) {
    if (!hmiToken) {
      setText('permitStatus', '已拒绝 · 缺少本地 token（刷新页面重试）');
      return;
    }
    if (!id) {
      setText('permitStatus', '已拒绝 · 缺少许可 id');
      return;
    }
    var confirmed = confirmAction('确认撤销许可？\n\n许可 id: ' + id + '\n撤销后该许可不可再用。');
    if (!confirmed) {
      setText('permitStatus', '已取消 · Revoke 撤销许可（未发送）');
      return;
    }
    setText('permitStatus', '已发送 · Revoke 撤销许可（等待结果…）');
    postControl('/api/permits/revoke', { id: id, confirm: true }, 'permitStatus')
      .then(function (success) {
        if (success) {
          setText('permitStatus', '已生效 · Revoke 撤销许可');
          tick();
        }
      });
  }
  function sendPermitGrant() {
    if (!hmiToken) {
      setText('permitStatus', '已拒绝 · 缺少本地 token（刷新页面重试）');
      return;
    }
    var actionInput = byId('permitAction');
    var taskInput = byId('permitTaskKey');
    var action = actionInput ? String(actionInput.value || '').trim() : '';
    var taskKey = taskInput ? String(taskInput.value || '').trim() : '';
    if (!action || !taskKey) {
      setText('permitStatus', '已拒绝 · 需要填写 action 与 taskKey');
      return;
    }
    var confirmed = confirmAction('确认授予人工许可？\naction: ' + action + '\ntaskKey: ' + taskKey
      + '\n\nPermit 只登记一次性人工许可，不改 SafetyGate，不自动放行自动提交，不执行任务。');
    if (!confirmed) {
      setText('permitStatus', '已取消 · Grant 授予许可（未发送）');
      return;
    }
    setText('permitStatus', '已发送 · Grant 授予许可（等待结果…）');
    postControl('/api/permits/grant', { action: action, taskKey: taskKey, confirm: true }, 'permitStatus')
      .then(function (success) {
        if (success) {
          setText('permitStatus', '已生效 · Grant 授予许可');
          tick();
        }
      });
  }
  async function tick() {
    try {
      var res = await fetch('/api/latest', { cache: 'no-store' });
      var data = await res.json();
      render(data);
      setText('updatedAt', new Date().toLocaleTimeString());
    } catch (err) {
      var empty = byId('empty');
      empty.hidden = false;
      empty.textContent = '无法连接本地看板服务（刷新重试）';
      var content = byId('content');
      if (content) content.hidden = true;
    }
  }
  var btnPause = byId('btnPause');
  if (btnPause) btnPause.addEventListener('click', function () { sendCommand('pause'); });
  var btnResume = byId('btnResume');
  if (btnResume) btnResume.addEventListener('click', function () { sendCommand('resume'); });
  var btnEstop = byId('btnEstop');
  if (btnEstop) btnEstop.addEventListener('click', function () { sendCommand('estop'); });
  var btnModeManual = byId('btnModeManual');
  if (btnModeManual) btnModeManual.addEventListener('click', function () { sendCommand('mode-manual'); });
  var btnModeAuto = byId('btnModeAuto');
  if (btnModeAuto) btnModeAuto.addEventListener('click', function () { sendCommand('mode-auto'); });
  var btnGrantPermit = byId('btnGrantPermit');
  if (btnGrantPermit) {
    btnGrantPermit.disabled = !hmiToken;
    btnGrantPermit.addEventListener('click', function () { sendPermitGrant(); });
  }
  tick();
  setInterval(tick, 2000);
})();
</script>
</body>
</html>`;
}

function jsonHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, jsonHeaders());
  res.end(text);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY'
  });
  res.end(html);
}

function tokenEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

/** 有上限地读请求体；超限返回 BODY_TOO_LARGE（不无限缓存）。 */
function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) resolve({ ok: false, code: 'BODY_TOO_LARGE' });
      else resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('request-aborted')));
  });
}

/**
 * 创建 HTTP 服务对象（不 listen；方便测试/嵌入）。
 * 随机 token 每次 createHmiServer 生成一个；也可由调用方显式传入（测试）。
 * @param {{
 *   runsDir?: string, eventsLimit?: number, evidenceLimit?: number, runsLimit?: number,
 *   token?: string, alarmFile?: string, permitFile?: string, auditFile?: string
 * }} [opts]
 */
export function createHmiServer({
  runsDir = DEFAULT_RUNS_DIR,
  eventsLimit = DEFAULT_EVENTS_LIMIT,
  evidenceLimit = DEFAULT_EVIDENCE_LIMIT,
  runsLimit = DEFAULT_RUNS_LIMIT,
  token,
  alarmFile = DEFAULT_ALARM_FILE,
  permitFile = DEFAULT_PERMIT_FILE,
  auditFile = DEFAULT_AUDIT_FILE
} = {}) {
  const controlToken = typeof token === 'string' && token ? token : crypto.randomBytes(32).toString('hex');
  const alarmStore = createAlarmStore({ file: alarmFile });
  const permitStore = createPermitStore({ file: permitFile });
  const auditPath = path.resolve(String(auditFile));

  /** 追加一条控制面审计事件（不写 token；写失败不影响操作结果）。 */
  function audit(event) {
    try {
      const safe = sanitizeForJournal({ at: new Date().toISOString(), ...event }) || {};
      fs.mkdirSync(path.dirname(auditPath), { recursive: true });
      fs.appendFileSync(auditPath, JSON.stringify(safe) + '\n', 'utf8');
    } catch (_) { /* 审计失败不改变控制结果 */ }
  }

  function tokenOk(req) {
    const supplied = req.headers[COMMAND_TOKEN_HEADER];
    return tokenEquals(Array.isArray(supplied) ? supplied[0] : supplied, controlToken);
  }

  /** 报警/许可接口通用：读 body；失败时返回 null 并已回响应。 */
  async function readControlPayload(req, res) {
    let body;
    try {
      body = await readRequestBody(req, MAX_COMMAND_BYTES);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'bad-request', reason: String((e && e.message) || e) });
      return null;
    }
    if (!body.ok) {
      sendJson(res, 413, { ok: false, error: 'body-too-large', maxBytes: MAX_COMMAND_BYTES });
      return null;
    }
    let payload;
    try {
      payload = JSON.parse(body.text || '');
    } catch (_) {
      sendJson(res, 400, { ok: false, error: 'invalid-json' });
      return null;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, { ok: false, error: 'invalid-body' });
      return null;
    }
    return payload;
  }

  function statusForReason(reason) {
    if (reason === 'not-found') return 404;
    if (reason === 'persist-failed') return 500;
    if (reason === 'unacked-critical') return 409;
    return 400;
  }

  function deny(res, status, op, reason, extra = {}) {
    audit({ type: 'hmi.denied', op, reason: reason || 'failed', ...extra });
    sendJson(res, status, { ok: false, error: reason || 'failed', reason: reason || null });
  }

  async function handleAlarmPost(req, res, op) {
    if (!tokenOk(req)) {
      audit({ type: 'hmi.denied', op, reason: 'unauthorized' });
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    const payload = await readControlPayload(req, res);
    if (!payload) return;
    if (payload.confirm !== true) {
      audit({ type: 'hmi.denied', op, reason: 'confirmation-required' });
      sendJson(res, 400, { ok: false, error: 'confirmation-required', reason: '需要二次确认（confirm:true）' });
      return;
    }
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) {
      deny(res, 400, op, 'missing-id');
      return;
    }
    const result = op === 'alarm.ack'
      ? alarmStore.ack(id, { by: 'hmi' })
      : alarmStore.reset(id);
    if (!result.ok) {
      deny(res, statusForReason(result.reason), op, result.reason, { id });
      return;
    }
    const alarm = result.alarm || {};
    audit({
      type: op === 'alarm.ack' ? 'alarm.acked' : 'alarm.reset',
      op,
      id: alarm.id || id,
      by: 'hmi',
      severity: alarm.severity,
      code: alarm.code,
      already: !!result.already
    });
    sendJson(res, 200, { ok: true, alarm: result.alarm, already: !!result.already });
  }

  async function handlePermitPost(req, res, op) {
    if (!tokenOk(req)) {
      audit({ type: 'hmi.denied', op, reason: 'unauthorized' });
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    const payload = await readControlPayload(req, res);
    if (!payload) return;
    if (payload.confirm !== true) {
      audit({ type: 'hmi.denied', op, reason: 'confirmation-required' });
      sendJson(res, 400, { ok: false, error: 'confirmation-required', reason: '需要二次确认（confirm:true）' });
      return;
    }

    if (op === 'permit.grant') {
      const action = typeof payload.action === 'string' ? payload.action.trim() : '';
      const taskKey = typeof payload.taskKey === 'string' ? payload.taskKey.trim() : '';
      const ttlMs = Number(payload.ttlMs);
      const result = permitStore.grant({
        action,
        taskKey,
        grantedBy: 'hmi',
        ...(Number.isFinite(ttlMs) && ttlMs > 0 ? { ttlMs } : {})
      });
      if (!result.ok) {
        deny(res, statusForReason(result.reason), op, result.reason, { action, taskKey });
        return;
      }
      const permit = result.permit;
      audit({
        type: 'permit.granted',
        op,
        id: permit.id,
        action: permit.action,
        taskKey: permit.taskKey,
        grantedBy: permit.grantedBy
      });
      sendJson(res, 200, { ok: true, permit });
      return;
    }

    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) {
      deny(res, 400, op, 'missing-id');
      return;
    }
    const result = permitStore.revoke(id, { by: 'hmi' });
    if (!result.ok) {
      deny(res, statusForReason(result.reason), op, result.reason, { id });
      return;
    }
    audit({
      type: 'permit.revoked',
      op,
      id: result.permit ? result.permit.id : id,
      by: 'hmi',
      already: !!result.already
    });
    sendJson(res, 200, { ok: true, permit: result.permit, already: !!result.already });
  }

  async function handleCommandPost(req, res) {
    const supplied = req.headers[COMMAND_TOKEN_HEADER];
    if (!tokenEquals(Array.isArray(supplied) ? supplied[0] : supplied, controlToken)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    let body;
    try {
      body = await readRequestBody(req, MAX_COMMAND_BYTES);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'bad-request', reason: String((e && e.message) || e) });
      return;
    }
    if (!body.ok) {
      sendJson(res, 413, {
        ok: false,
        error: 'body-too-large',
        maxBytes: MAX_COMMAND_BYTES
      });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(body.text || '');
    } catch (_) {
      sendJson(res, 400, { ok: false, error: 'invalid-json' });
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, { ok: false, error: 'invalid-body' });
      return;
    }

    const runId = typeof payload.runId === 'string' ? payload.runId.trim() : '';
    if (!runId) {
      sendJson(res, 400, { ok: false, error: 'missing-run-id' });
      return;
    }
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(runId)) {
      sendJson(res, 400, { ok: false, error: 'invalid-run-id' });
      return;
    }
    const type = typeof payload.type === 'string' ? payload.type.trim() : '';
    if (!COMMAND_TYPES.includes(type)) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid-command-type',
        allowed: [...COMMAND_TYPES]
      });
      return;
    }

    // 只写"当前最新 run"的队列，且必须是带 control.json 的 controller run；
    // 路径永远来自 read-model 解析出的最新 run 目录，不用请求里的 runId 拼路径。
    const listed = listRuns({ runsDir, limit: 1 });
    if (!listed.ok) {
      sendJson(res, 500, { ok: false, error: 'list-runs-failed', reason: listed.error || null });
      return;
    }
    if (!listed.runs.length) {
      sendJson(res, 409, { ok: false, error: 'no-run' });
      return;
    }
    const latest = /** @type {any} */ (listed.runs[0]);
    if (latest.runId !== runId) {
      sendJson(res, 409, { ok: false, error: 'run-not-latest' });
      return;
    }
    if (!readControllerState(latest.dir)) {
      sendJson(res, 409, { ok: false, error: 'not-controller-run' });
      return;
    }

    // 1B2b：estop 锁存后 mode 命令必须拒绝。命令队列消费端也会拒绝（estop-latched），
    // 这里在写入前再挡一次，保证 worker 已退出时也不会留下误导性的 mode 意图。
    if (type === 'mode-manual' || type === 'mode-auto') {
      const listedCommands = listCommands({ runDir: latest.dir, limit: 0 });
      const pendingEstop = listedCommands.items.some(c => c.type === 'estop' && c.status === 'pending');
      if ((listedCommands.state && listedCommands.state.estop) || pendingEstop) {
        sendJson(res, 409, {
          ok: false,
          error: 'estop-latched',
          reason: '急停已锁存：拒绝切换提交模式'
        });
        return;
      }
    }

    const written = writeCommand({
      runDir: latest.dir,
      runId,
      type,
      requestedBy: 'hmi'
    });
    if (!written.ok) {
      sendJson(res, written.status || 400, {
        ok: false,
        error: written.code || 'command-write-failed',
        reason: written.error || null
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      accepted: true,
      runId,
      command: written.command
    });
  }

  async function route(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${HOST}`);
    } catch (_) {
      sendJson(res, 400, { ok: false, error: 'bad-request' });
      return;
    }

    if (req.method === 'GET') {
      if (url.pathname === '/') {
        sendHtml(res, renderBoardHtml({ runsDir, token: controlToken }));
        return;
      }
      if (url.pathname === '/api/latest') {
        const data = readLatestRun({ runsDir, eventsLimit, evidenceLimit, alarmFile, permitFile });
        sendJson(res, 200, { ...data, at: new Date().toISOString() });
        return;
      }
      if (url.pathname === '/api/runs') {
        const data = listRuns({ runsDir, limit: runsLimit });
        sendJson(res, 200, { ...data, at: new Date().toISOString() });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not-found' });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/commands') {
      await handleCommandPost(req, res);
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/api/alarms/ack' || url.pathname === '/api/alarms/reset')) {
      await handleAlarmPost(req, res, url.pathname === '/api/alarms/ack' ? 'alarm.ack' : 'alarm.reset');
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/api/permits/grant' || url.pathname === '/api/permits/revoke')) {
      await handlePermitPost(req, res, url.pathname === '/api/permits/grant' ? 'permit.grant' : 'permit.revoke');
      return;
    }

    // 其他 POST/PUT/DELETE/PATCH 仍 405；不提供其他写入口
    res.setHeader('Allow', 'GET');
    sendJson(res, 405, { ok: false, error: 'method-not-allowed', allow: ['GET'] });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch(e => {
      try {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
        else res.end();
      } catch (_) { /* 连接已断开 */ }
    });
  });
  return server;
}

function main() {
  let opts;
  try {
    opts = parseArgs();
  } catch (e) {
    console.error('参数错误: ' + String((e && e.message) || e));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const server = createHmiServer({ runsDir: opts.runsDir });
  server.on('error', e => {
    console.error('HMI 启动失败: ' + String((e && e.message) || e));
    process.exitCode = 1;
  });
  server.listen(opts.port, HOST, () => {
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : opts.port;
    console.log(`HMI 看板已启动: http://${HOST}:${port}/`);
    console.log(`API: http://${HOST}:${port}/api/latest · /api/runs`);
    console.log(`命令: POST http://${HOST}:${port}/api/commands（需页面内嵌 X-HMI-Token；${COMMAND_TYPES.join('/')}）`);
    console.log(`报警/许可: POST /api/alarms/ack|reset · /api/permits/grant|revoke（需 X-HMI-Token + confirm:true）`);
    console.log(`数据目录: ${opts.runsDir}`);
    console.log('监控 + 受限命令：命令只写当前最新 controller run 的队列；其他 POST/PUT/DELETE 返回 405。Ctrl+C 结束。');
  });
}

// 只在被 `node tools/hmi-server.mjs` 直接执行时启动；被 import 时不监听端口
const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
const self = fileURLToPath(import.meta.url);
if (invoked && invoked.toLowerCase() === self.toLowerCase()) main();
