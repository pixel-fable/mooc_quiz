/**
 * packages/control/alarms.mjs —— 报警存储（离线库）
 *
 * 对应设计 §6.3：critical / warning / info；关键报警需人工确认；
 * 严重故障不自动恢复。本文件只做存储与状态迁移，不接 HMI、不自动执行复位。
 * 纪律：坏文件不崩；写入原子；ack/reset 都留事件回调；不记录敏感信息。
 */
import fs from 'node:fs';
import path from 'node:path';

export const ALARM_SEVERITIES = Object.freeze(['critical', 'warning', 'info']);
export const DEFAULT_ALARM_FILE = path.resolve('artifacts', 'control', 'alarms.json');

function toMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? ms : Date.now();
}

function iso(ms) { return new Date(ms).toISOString(); }

function safeText(v, max = 500) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

function safeKey(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

function writeAtomic(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * @param {{file?:string, now?:()=>any, onEvent?:(event:object)=>void, limit?:number}} [opts]
 */
export function createAlarmStore({
  file = DEFAULT_ALARM_FILE,
  now = () => new Date(),
  onEvent = () => {},
  limit = 500
} = {}) {
  const filePath = path.resolve(String(file));
  const emit = typeof onEvent === 'function' ? onEvent : () => {};
  let alarms = [];
  let loadError = null;
  let seq = 0;

  function load() {
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.alarms) ? raw.alarms : []);
      alarms = list.filter(a => a && typeof a === 'object' && a.id).map(a => ({ ...a }));
    } catch (e) {
      loadError = String((e && e.message) || e);
      alarms = [];
    }
  }
  load();

  function persist() {
    try {
      writeAtomic(filePath, { version: 1, updatedAt: iso(toMs(now())), alarms });
      return true;
    } catch (_) {
      return false;
    }
  }

  function publicAlarm(a) {
    return { ...a };
  }

  /**
   * @param {{severity?:'critical'|'warning'|'info', code?:string, message?:string, taskKey?:string}} [opts]
   */
  function raise({ severity = 'warning', code, message, taskKey } = {}) {
    if (!ALARM_SEVERITIES.includes(severity)) {
      return { ok: false, reason: 'invalid-severity' };
    }
    const c = safeText(code, 80);
    const m = safeText(message, 500);
    if (!c || !m) return { ok: false, reason: 'invalid-alarm' };
    const ms = toMs(now());
    seq++;
    const alarm = {
      id: `al-${ms.toString(36)}-${seq.toString(36)}`,
      severity,
      code: c,
      message: m,
      taskKey: safeKey(taskKey),
      at: iso(ms),
      ackAt: null,
      ackBy: null,
      resetAt: null,
      requiresAck: severity === 'critical'
    };
    alarms.push(alarm);
    if (alarms.length > limit) alarms = alarms.slice(alarms.length - limit);
    if (!persist()) return { ok: false, reason: 'persist-failed', alarm: publicAlarm(alarm) };
    emit({ type: 'alarm.raised', id: alarm.id, severity: alarm.severity, code: alarm.code, taskKey: alarm.taskKey });
    return { ok: true, alarm: publicAlarm(alarm) };
  }

  function find(id) {
    return alarms.find(a => a.id === id) || null;
  }

  function ack(id, { by = 'human' } = {}) {
    const a = find(id);
    if (!a) return { ok: false, reason: 'not-found' };
    if (a.ackAt) return { ok: true, alarm: publicAlarm(a), already: true };
    const ms = toMs(now());
    a.ackAt = iso(ms);
    a.ackBy = safeText(by, 80) || 'human';
    if (!persist()) return { ok: false, reason: 'persist-failed' };
    emit({ type: 'alarm.acked', id: a.id, by: a.ackBy, severity: a.severity, code: a.code });
    return { ok: true, alarm: publicAlarm(a) };
  }

  function reset(id) {
    const a = find(id);
    if (!a) return { ok: false, reason: 'not-found' };
    if (a.resetAt) return { ok: true, alarm: publicAlarm(a), already: true };
    if (a.severity === 'critical' && a.requiresAck && !a.ackAt) {
      return { ok: false, reason: 'unacked-critical', alarm: publicAlarm(a) };
    }
    const ms = toMs(now());
    a.resetAt = iso(ms);
    if (!persist()) return { ok: false, reason: 'persist-failed' };
    emit({ type: 'alarm.reset', id: a.id, severity: a.severity, code: a.code });
    return { ok: true, alarm: publicAlarm(a) };
  }

  function list({ activeOnly = false } = {}) {
    return (activeOnly ? alarms.filter(a => !a.resetAt) : alarms).map(publicAlarm);
  }

  function snapshot() {
    const active = alarms.filter(a => !a.resetAt);
    const counts = { total: alarms.length, active: active.length, acked: 0, unackedCritical: 0 };
    for (const a of alarms) {
      if (a.ackAt) counts.acked++;
      if (a.severity === 'critical' && !a.ackAt && !a.resetAt) counts.unackedCritical++;
    }
    return {
      ok: loadError === null,
      file: filePath,
      loadError,
      counts,
      active: active.map(publicAlarm),
      alarms: alarms.map(publicAlarm)
    };
  }

  return { raise, ack, reset, list, snapshot, file: filePath };
}

export default { ALARM_SEVERITIES, DEFAULT_ALARM_FILE, createAlarmStore };
