/**
 * adapters/deepseek.mjs — DeepSeek callLLMFn 适配器
 *
 * 裸 fetch,OpenAI 兼容 chat/completions。不做重试、不做兜底降级——那是调用方(L1/L2
 * 已经各自管理 deadline/退避)的策略,适配器只负责「把一次 (system,user) 变成一次 HTTP
 * 请求」,失败就抛,调用方决定怎么处理。
 *
 * base/model 也可用环境变量覆盖:AUTOHEAL_LLM_BASE / AUTOHEAL_LLM_MODEL。
 */

/**
 * @param {{apiKey?: string, baseUrl?: string, model?: string}} [config]
 * @returns {(system: string, user: string, maxTokens: number, opts?: {jsonMode?: boolean, signal?: AbortSignal, maxOutputTokens?: number}) => Promise<string>}
 */
export function createDeepSeekLLM({
  apiKey = process.env.DEEPSEEK_API_KEY,
  baseUrl = process.env.AUTOHEAL_LLM_BASE || 'https://api.deepseek.com',
  model = process.env.AUTOHEAL_LLM_MODEL || 'deepseek-chat',
} = {}) {
  if (!apiKey) {
    throw new Error('createDeepSeekLLM: apiKey missing (set DEEPSEEK_API_KEY env or pass { apiKey })');
  }

  return async function callLLMFn(system, user, maxTokens, opts = {}) {
    const payload = {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: opts.maxOutputTokens ?? maxTokens,
    };
    if (opts.jsonMode) {
      payload.response_format = { type: 'json_object' };
    }

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: opts.signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`DeepSeek API ${res.status}: ${errBody.slice(0, 200)}`);
    }

    const json = await res.json();
    return json.choices?.[0]?.message?.content || '';
  };
}
