/**
 * llm_extract.mjs — L1 限时兜底直抽
 *
 * 规则解析器（rule_parse.mjs）失效、治愈（L2）也没跑出可用规则时的最后一道生产闸：
 * 把页面 HTML 直接喂给 LLM 抽取候选文章列表，过 item_contract 的静态形状校验，
 * 再过 content_probe 的内容探针（真实可读性验证）。三道闸叠加，任何一道没过的
 * 条目都不进最终产物——宁可空，不可假。
 *
 * 全程受 deadline 绝对预算约束（覆盖 LLM 调用 + JSON 解析 + URL 回测全过程），
 * 超时即放弃、返回空结果，不抛。deadline 判定不是硬编码的一次性 setTimeout，而是
 * 用短周期（POLL_MS）反复调用注入的 nowFn 算「剩余预算 = deadline - (nowFn()-t0)」，
 * ≤0 即 abort——这样测试可以在任意时刻推进受控 nowFn 让预算提前耗尽（哪怕
 * callLLMFn 正挂起等待），不必真等待整段 deadline，轮询本身的真实开销只有 POLL_MS
 * 量级，不影响生产环境的实际超时精度。
 *
 * callLLMFn 没有内置默认实现（本库不绑定任何 LLM 供应商）：调用方必须注入一个
 * (system, user, maxTokens, opts) → Promise<string> 的函数（见 adapters/ 下的样例），
 * 未注入时直接判空返回，不抛、不悄悄发起网络请求。
 */
import { validateParsedItems } from './item_contract.mjs';
import { probeReadable } from './content_probe.mjs';
import { safeParseJSON } from './json_utils.mjs';

const MAX_OUTPUT_TOKENS = 2000;
const HTML_TRUNCATE_BYTES = 30 * 1024;
const PROBE_CONCURRENCY = 3;
const POLL_MS = 25; // deadline 轮询周期;远小于 deadline 量级(默认 20s),生产环境开销可忽略

const SYS_PROMPT = `你是网页结构分析器。给定一个博客/新闻列表页的 HTML,提取页面里的文章列表。

要求:
- 只要文章本身的链接,不要导航菜单、标签页、分页链接、"更多"之类的非文章条目
- url 必须是完整绝对地址(带 https:// 协议和完整域名),不能是相对路径
- publishedAt 用 ISO 8601 日期格式(如 2026-07-14),没有明确日期就留空字符串
- title 是文章标题,不要带日期/分类前缀

只输出 JSON,格式:
{"items":[{"title":"文章标题","url":"https://example.com/blog/slug","publishedAt":"2026-07-14"}]}`;

function trimHtml(html) {
  const stripped = (html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');
  return stripped.slice(0, HTML_TRUNCATE_BYTES);
}

function emptyResult(reason, extra = {}) {
  return { items: [], verdict: 'empty', reasons: [{ reason, ...extra }] };
}

/**
 * @param {string} html
 * @param {{articleOrigins:string[], articlePathRule:RegExp, source:string}} contract
 * @param {{deadline?:number, fetchFn?:typeof fetch, callLLMFn?:(system:string,user:string,maxTokens:number,opts:object)=>Promise<string>, nowFn?:()=>number}} [opts]
 * @returns {Promise<{items:Array<object>, verdict:'ok'|'empty'|'invalid', reasons:Array<object>}>}
 */
export async function extractByLLM(html, contract, opts = {}) {
  const {
    deadline = 20_000,
    fetchFn = fetch,
    callLLMFn,
    nowFn = Date.now,
  } = opts;

  if (typeof callLLMFn !== 'function') return emptyResult('no_llm_configured');

  const t0 = nowFn();
  const remaining = () => deadline - (nowFn() - t0);

  const controller = new AbortController();
  let pollTimer = null;

  try {
    // 立即查一次(覆盖「入口即已超支」),再挂周期轮询覆盖整个调用过程(含挂起中的
    // callLLMFn/probeReadable await)——两者都只依赖注入的 nowFn,不依赖真实 deadline 时长。
    const armDeadline = () => {
      if (remaining() <= 0) {
        controller.abort();
        return;
      }
      pollTimer = setInterval(() => {
        if (remaining() <= 0) {
          controller.abort();
          clearInterval(pollTimer);
        }
      }, POLL_MS);
    };
    armDeadline();
    if (controller.signal.aborted) return emptyResult('deadline');

    // ── 阶段 1:LLM 调用 ──
    const trimmedHtml = trimHtml(html);
    let raw;
    try {
      raw = await callLLMFn(SYS_PROMPT, trimmedHtml, MAX_OUTPUT_TOKENS, {
        jsonMode: true,
        signal: controller.signal,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
      });
    } catch (e) {
      if (e?.name === 'AbortError' || controller.signal.aborted) return emptyResult('deadline');
      return emptyResult('llm_call_failed', { detail: e?.message });
    }

    if (remaining() <= 0 || controller.signal.aborted) return emptyResult('deadline');

    // ── 阶段 2:JSON 解析 ──
    let parsed;
    try {
      parsed = safeParseJSON(raw);
    } catch (e) {
      return emptyResult('json_parse_failed', { detail: e?.message });
    }
    const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];

    if (remaining() <= 0 || controller.signal.aborted) return emptyResult('deadline');

    // ── 阶段 3:契约校验(静态形状) ──
    const validated = validateParsedItems(rawItems, contract);
    if (validated.items.length === 0) return validated;

    if (remaining() <= 0 || controller.signal.aborted) return emptyResult('deadline');

    // ── 阶段 4:内容探针(真实可读性回测),并发 ≤3,共享剩余预算与 signal ──
    const reasons = [...validated.reasons];
    const survivors = [];
    const queue = [...validated.items];

    async function worker() {
      for (;;) {
        if (remaining() <= 0 || controller.signal.aborted) {
          // 预算已尽:队列剩余条目一律记为 deadline 放弃,不再发起新请求
          let item;
          while ((item = queue.shift())) reasons.push({ url: item.url, reason: 'deadline' });
          return;
        }
        const item = queue.shift();
        if (!item) return;
        const budgetMs = Math.max(1, remaining());
        const probe = await probeReadable(item.url, {
          fetchFn,
          timeoutMs: budgetMs,
          signal: controller.signal,
        });
        if (probe.ok) survivors.push(item);
        else reasons.push({ url: item.url, reason: probe.reason || 'probe_failed' });
      }
    }

    const workerCount = Math.min(PROBE_CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const verdict = survivors.length > 0 ? 'ok' : 'invalid';
    return { items: survivors, verdict, reasons };
  } catch (e) {
    return emptyResult(controller.signal.aborted ? 'deadline' : 'unexpected_error', { detail: e?.message });
  } finally {
    if (pollTimer) clearInterval(pollTimer);
  }
}
