/**
 * packages/like-exchange/comment-generator.mjs — 服务端/Worker 的评论正文适配器
 *
 * Worker 只认识 generateComment({prompt, accountId, job}) → Promise<string> 这一个接口。
 * - direct：把请求里的 prompt 当最终正文（离线、可预测，默认）；
 * - deepseek：从环境变量读 key 调模型，key 不进 SQLite、不进日志、不进请求。
 */

export async function directCommentGenerator({ prompt }) {
  return String(prompt == null ? '' : prompt).trim();
}

function stripModelWrapping(text) {
  let out = String(text == null ? '' : text).trim();
  if ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith('“') && out.endsWith('”'))) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

/**
 * @param {{apiKey?:string, endpoint?:string, model?:string, fetchImpl?:Function, timeoutMs?:number, now?:()=>number}} [options]
 */
export function createDeepSeekCommentGenerator({
  apiKey = process.env.DEEPSEEK_API_KEY,
  endpoint = process.env.MOOC_LIKE_MODEL_ENDPOINT || 'https://api.deepseek.com/chat/completions',
  model = process.env.MOOC_LIKE_MODEL || 'deepseek-chat',
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('DeepSeek 评论适配器需要 fetch');
  return async function generateComment({ prompt, accountId }) {
    const key = String(apiKey || '').trim();
    if (!key) throw new Error('model-api-key-missing: 设置 DEEPSEEK_API_KEY 后再启动 Worker');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + key
        },
        body: JSON.stringify({
          model,
          temperature: 0.9,
          max_tokens: 300,
          messages: [
            {
              role: 'system',
              content: '你在为大学英语口语课程的旧版 SPOC 讨论区写一条自然、简短、与主题相关的英文评论。只输出评论正文，不要标题、不要引号、不要解释，也不要重复别人的句子。'
            },
            {
              role: 'user',
              content: `讨论主题/写作要求：${String(prompt || '').trim()}\n当前发布账号：${accountId || 'unknown'}。请写一条与其他账号不同的评论。`
            }
          ]
        }),
        signal: controller.signal
      });
      if (!res.ok) throw new Error('model-http-' + res.status);
      const body = await res.json();
      const content = body && body.choices && body.choices[0] && body.choices[0].message
        ? body.choices[0].message.content : '';
      const out = stripModelWrapping(content);
      if (!out) throw new Error('model-returned-empty-comment');
      return out;
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('model-timeout');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createCommentGenerator(provider = 'direct', options = {}) {
  if (provider === 'direct' || provider == null || provider === '') return directCommentGenerator;
  if (provider === 'deepseek') return createDeepSeekCommentGenerator(options);
  throw new Error('unknown-comment-generator: ' + provider);
}
