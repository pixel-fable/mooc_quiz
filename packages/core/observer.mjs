/**
 * packages/core/observer.mjs —— 订阅 task.end，出「完成矩阵」
 *
 * 为什么单独一个文件：`runner.mjs` 已经有 `onEvent` 注入点，够用；
 * 但报表（矩阵/汇总/失败归因）不该塞进 runner，也不该塞进 HUD。
 * 这里只做一件事：**吃事件流，出矩阵**，零 IO、零 DOM、零 sleep。
 *
 * 事件来源（runner.mjs:68 / runner.mjs:89）：`emit({ type: 'task.start', ... })` / `emit({ type: 'task.end', ... })`
 *   task.start: { type, task, flow, unit, kind }
 *   task.end:   { type, task, state }        ← state 只有 done/paused/failed/awaiting-human（flow.mjs:17）
 *   step.error: { type, step, task, message }（middleware.events 发）
 *
 * 契约约束（屏幕契约 §1.2 / §2.2）：
 *   1. 矩阵只体现**终态**，不自己发明状态；端口返回事件、状态机产生状态。
 *   2. `learned` 不进矩阵的完成判定（讨论/互评更是禁用）；它只能当附注列。
 *   3. 讨论/互评没有 flow 分支（§5 G1），它们的事件是端口词汇——本文件只按 `kind` 分栏，
 *      不去猜它们走了哪条 flow。
 *
 * 用法：
 *   const ob = createObserver();
 *   await runPipeline({ ..., onEvent: ob.onEvent });
 *   console.log(ob.render());
 *   const m = ob.matrix();
 */

/** 终态（与 flow.mjs TERMINAL 同源；这里只做展示顺序） */
export const STATES = ['done', 'awaiting-human', 'paused', 'failed'];
export const STATE_LABEL = {
  done: '完成',
  'awaiting-human': '等人工',
  paused: '暂停',
  failed: '失败',
  running: '进行中'
};

/** kind → 中文列名（只影响显示，不影响判定） */
export const KIND_LABEL = {
  'lesson-quiz': '随堂测验',
  quiz: '测验',
  video: '视频',
  doc: '文档',
  discuss: '讨论',
  review: '互评',
  unknown: '未知'
};

/**
 * 从一条 task.end 的 `task` 字段里拆出 (unit, kind)。
 * runner 发的是 `taskKey(task)`，形如 `u1:lesson-quiz:1322373681`（reconcile.mjs 的口径）；
 * 万一上游改形状，这里要能退化而不炸。
 */
export function parseTaskKey(key) {
  const s = String(key == null ? '' : key);
  const parts = s.split(':');
  const unitOf = x => {
    const m = String(x).match(/^u(\d+)$/i);
    return m ? Number(m[1]) : null;
  };
  if (parts.length >= 3) {
    return { unit: unitOf(parts[0]), kind: parts[1], cid: parts.slice(2).join(':') };
  }
  if (parts.length === 2) {
    // `u3:video`（没有 cid）与 `video:123`（没有 unit）都要认，别按位置硬猜
    const u = unitOf(parts[0]);
    return u != null
      ? { unit: u, kind: parts[1], cid: '' }
      : { unit: null, kind: parts[0], cid: parts[1] };
  }
  const u = unitOf(s);
  if (u != null) return { unit: u, kind: '', cid: '' };
  return { unit: null, kind: s, cid: '' };
}

/**
 * 观察者
 * @param {{now?:() => number, warn?:Function}} [opts]
 *        now: 注入时钟，测试里给固定值；warn: 重复 task.end 等异常时说话
 */
export function createObserver({ now = () => Date.now(), warn = () => {} } = {}) {
  /** @type {Map<string, object>} key → row */
  const rows = new Map();
  const startedAt = now();
  const errors = [];

  function rowOf(key) {
    if (!rows.has(key)) {
      const p = parseTaskKey(key);
      rows.set(key, {
        key,
        unit: p.unit,
        kind: p.kind,
        cid: p.cid,
        state: 'running',     // 还没收到 task.end
        flow: '',
        startedAt: null,
        endedAt: null,
        ms: null,
        errors: []
      });
    }
    return rows.get(key);
  }

  /** 直接喂事件；返回 true 表示这事件被消费了 */
  function onEvent(e) {
    if (!e || typeof e !== 'object') return false;
    const type = e.type;
    if (type === 'task.start') {
      const row = rowOf(e.task);
      row.state = 'running';
      row.flow = e.flow || row.flow || '';
      if (e.unit != null) row.unit = Number(e.unit);
      if (e.kind) row.kind = e.kind;
      row.startedAt = now();
      return true;
    }
    if (type === 'task.end') {
      const row = rowOf(e.task);
      if (row.endedAt != null) {
        // 同一个 key 收两次 task.end：runner 每个任务只发一次，重复说明上游改了或有重跑
        warn(`task.end 重复：${e.task} 已经是 ${row.state}，又来 ${e.state}`);
      }
      row.state = e.state || 'failed';
      row.endedAt = now();
      if (row.startedAt != null) row.ms = row.endedAt - row.startedAt;
      return true;
    }
    if (type === 'step.error') {
      const row = rowOf(e.task);
      row.errors.push(String((e && e.message) || ''));
      errors.push({ task: e.task, step: e.step, message: String((e && e.message) || '') });
      return true;
    }
    return false;   // step.start / step.ok 不进矩阵
  }

  /** 结构化矩阵：行＝任务，列＝unit/kind/state */
  function matrix() {
    const list = [...rows.values()].sort((a, b) => {
      const ua = a.unit == null ? 1e9 : a.unit;
      const ub = b.unit == null ? 1e9 : b.unit;
      if (ua !== ub) return ua - ub;
      if (a.kind !== b.kind) return String(a.kind).localeCompare(String(b.kind));
      return String(a.cid || a.key).localeCompare(String(b.cid || b.key));
    });

    const byState = {};
    for (const s of STATES) byState[s] = 0;
    byState.running = 0;
    for (const r of list) {
      byState[r.state] = (byState[r.state] || 0) + 1;
    }

    // 按 (unit, kind) 汇总：这就是「完成矩阵」的主视图
    const grid = new Map();   // unit → Map(kind → {done,...})
    for (const r of list) {
      const u = r.unit == null ? '?' : r.unit;
      if (!grid.has(u)) grid.set(u, new Map());
      const gm = grid.get(u);
      if (!gm.has(r.kind)) gm.set(r.kind, { done: 0, 'awaiting-human': 0, paused: 0, failed: 0, running: 0, total: 0 });
      const cell = gm.get(r.kind);
      cell[r.state] = (cell[r.state] || 0) + 1;
      cell.total++;
    }

    const byKind = {};
    for (const r of list) {
      byKind[r.kind] = byKind[r.kind] || { done: 0, 'awaiting-human': 0, paused: 0, failed: 0, running: 0, total: 0 };
      byKind[r.kind][r.state] = (byKind[r.kind][r.state] || 0) + 1;
      byKind[r.kind].total++;
    }

    return {
      total: list.length,
      byState,
      byKind,
      grid: [...grid.entries()].map(([unit, gm]) => ({
        unit,
        kinds: [...gm.entries()].map(([kind, cell]) => ({ kind, ...cell }))
      })),
      rows: list,
      errors: errors.slice(),
      startedAt,
      at: now()
    };
  }

  /** 给人看的固定宽度表（HUD / 终端都够用） */
  function render({ includeRows = true } = {}) {
    const m = matrix();
    const lines = [];
    lines.push(`完成矩阵 · ${m.total} 个任务`);
    lines.push('');
    const header = ['单元', '类型', '完成', '等人工', '暂停', '失败', '进行中', '合计'];
    const widths = [4, 10, 4, 6, 4, 4, 6, 4];
    const pad = (s, w) => {
      const t = String(s);
      const len = [...t].reduce((n, ch) => n + (/[\u4e00-\u9fa5]/.test(ch) ? 2 : 1), 0);
      return t + ' '.repeat(Math.max(0, w - len));
    };
    const line = cols => cols.map((c, i) => pad(c, widths[i])).join(' ');
    lines.push(line(header));
    lines.push(widths.map(w => '-'.repeat(w)).join(' '));

    for (const u of m.grid) {
      for (const k of u.kinds) {
        lines.push(line([
          'U' + u.unit,
          KIND_LABEL[k.kind] || k.kind,
          k.done, k['awaiting-human'], k.paused, k.failed, k.running, k.total
        ]));
      }
    }
    lines.push(widths.map(w => '-'.repeat(w)).join(' '));
    lines.push(line([
      '合计', '',
      m.byState.done, m.byState['awaiting-human'], m.byState.paused, m.byState.failed, m.byState.running, m.total
    ]));

    if (m.errors.length) {
      lines.push('');
      lines.push(`步骤错误 ${m.errors.length} 条（前 5）：`);
      for (const e of m.errors.slice(0, 5)) lines.push(`  - ${e.task} @${e.step}: ${e.message.slice(0, 100)}`);
    }

    if (includeRows && m.rows.length) {
      lines.push('');
      lines.push('明细：');
      for (const r of m.rows) {
        const t = r.ms == null ? '' : ` ${(r.ms / 1000).toFixed(1)}s`;
        lines.push(`  ${r.key}  ${STATE_LABEL[r.state] || r.state}${t}`);
      }
    }
    return lines.join('\n');
  }

  return {
    onEvent,
    matrix,
    render,
    /** 只读快照（调试/HUD 用） */
    rows: () => [...rows.values()],
    /** 给状态机/HUD 用的判定：有没有失败 */
    ok: () => matrix().byState.failed === 0
  };
}
