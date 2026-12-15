/**
 * packages/core/middleware.mjs —— 洋葱中间件（秒级横切）
 *
 * 对应《设计总纲》§5 第三层：限流 / 重试 / 事件 / 断点。
 * 纪律：中间件只包住"一步"，不决定"做哪道工序"（那是 Reconcile 的事）。
 */

/**
 * 洋葱组合：照 koa-compose 的写法，但允许"重试"重新走一遍下游
 * （koa 的 i<=index 守卫会误伤 retry，所以这里按"同一层是否正在跑"判重入）
 */
export function compose(mws = []) {
  return function run(ctx, terminal) {
    const running = new Set();
    function dispatch(i) {
      if (running.has(i)) return Promise.reject(new Error('next() 被调用了不止一次'));
      running.add(i);
      const fn = mws[i];
      let p;
      try {
        p = Promise.resolve(fn ? fn(ctx, () => dispatch(i + 1)) : (terminal ? terminal(ctx) : undefined));
      } catch (err) {
        p = Promise.reject(err);
      }
      return p.finally(() => running.delete(i));
    }
    return dispatch(0);
  };
}

/** 限流：两次动作之间至少隔 ms */
export function pace(ms, sleep = defaultSleep) {
  const wait = Math.max(0, Number(ms) || 0);
  return async function paceMw(ctx, next) {
    if (wait) await sleep(wait);
    return next();
  };
}

/** 重试：失败时重跑 next，最多 times 次（重试靠"抛错"触发，不是返回事件） */
export function retry(times = 1) {
  const n = Math.max(0, Number(times) || 0);
  return async function retryMw(ctx, next) {
    let last;
    for (let i = 0; i <= n; i++) {
      try {
        return await next();
      } catch (err) {
        last = err;
        if (ctx && typeof ctx.onRetry === 'function') ctx.onRetry(i + 1, err);
      }
    }
    throw last;
  };
}

/** 事件：把"这一步发生了什么"推给 HUD / 日志 / 报表 */
export function events(sink) {
  const emit = typeof sink === 'function' ? sink : () => {};
  const who = ctx => ctx.taskKey || (ctx.task && (ctx.task.cid || ctx.task.type)) || '';
  return async function eventMw(ctx, next) {
    const t0 = Date.now();
    emit({ type: 'step.start', step: ctx.step, task: who(ctx), at: t0 });
    try {
      const r = await next();
      emit({ type: 'step.ok', step: ctx.step, task: who(ctx), ms: Date.now() - t0 });
      return r;
    } catch (err) {
      emit({ type: 'step.error', step: ctx.step, task: who(ctx), ms: Date.now() - t0, message: String((err && err.message) || err) });
      throw err;
    }
  };
}

function defaultSleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}