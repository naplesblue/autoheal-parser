/**
 * content_probe.mjs — L1 内容探针(自愈解析器) + 共用的安全 fetch 路径
 *
 * 「解析产物结构合法」不等于「下游真能读到正文」:contract 校验只查 URL 归属/路径
 * 形状,挡不住验证码页/挑战页/重定向到内网的钓鱼条目。本探针补上最后一道闸——
 * 真发一次请求、真跑一次 Readability,只有能被下游正文提取管线读出实质内容的 URL
 * 才算「可读」。判定标准:2xx + text/html + Readability textContent ≥200 字符。
 *
 * 安全边界(每个 URL、每一跳都查,防重定向逃逸到内网/换协议):
 *   - 仅 https:
 *   - hostname 非 IP 字面量(含 IPv6)、非 localhost、非 *.local
 * 跟随重定向自己手动循环(redirect:'manual'),最多 3 跳,每跳落地前重新校验。
 *
 * safeFetchFollowRedirects 是这道安全边界的独立可复用实现——除了本文件的 probeReadable
 * (L1 可读性探针),monitor.mjs 的可选摘要回源(enrichSummaries)也复用它,而不是自己
 * 平行造一份只做 res.ok 判断、完全没有 SSRF 校验的 fetch(那正是审计发现的口子:摘要
 * 回源直接拿列表页给的 URL 发请求,没有走这套「每跳都查」的安全边界)。
 *
 * 任何失败路径都返回 {ok:false, reason}，不抛——探针失败是「这条链接不算数」，
 * 不是管线故障。
 */
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';

const MAX_REDIRECTS = 3;
const MIN_TEXT_LEN = 200;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** hostname 是否为 IP 字面量(v4/v6)/ localhost / *.local —— 命中即视为不安全 */
function isUnsafeHost(hostname) {
  const h = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost') return true;
  if (h.endsWith('.local')) return true;
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true; // 任意 IPv4 字面量(含私网 10./172.16-31./192.168./127.)
  if (h.includes(':')) return true; // IPv6 字面量
  return false;
}

/** @returns {{ok:boolean, reason?:string}} */
export function checkUrlSafety(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'unparseable_url' };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: 'protocol_not_https' };
  if (isUnsafeHost(u.hostname)) return { ok: false, reason: 'unsafe_host' };
  return { ok: true };
}

/**
 * 手动跟随重定向、每一跳落地前都重新校验安全边界的 fetch。不读 body——调用方拿到
 * 落地后的 Response 自己决定怎么读(probeReadable 读全文喂 Readability;
 * enrichSummaries 只需要截断后的 HTML 提摘要),但两者共享同一段「防重定向逃逸」逻辑。
 *
 * 调用方负责管理整段操作(含后续 body 读取)的超时/取消:把同一个 controller.signal
 * 一路带到 body 读完再 clearTimeout,不要在拿到 headers 后就提前清timer——否则 body
 * 读取阶段(可能被恶意/缓慢服务端拖住)会失去超时保护。
 *
 * @param {string} url
 * @param {{fetchFn?:typeof fetch, signal?:AbortSignal, maxRedirects?:number, headers?:object}} [opts]
 * @returns {Promise<{ok:true, res:Response, finalUrl:string}|{ok:false, reason:string}>}
 */
export async function safeFetchFollowRedirects(url, opts = {}) {
  const { fetchFn = fetch, signal, maxRedirects = MAX_REDIRECTS, headers = {} } = opts;

  let currentUrl = url;
  let redirectCount = 0;

  for (;;) {
    const safety = checkUrlSafety(currentUrl);
    if (!safety.ok) return { ok: false, reason: safety.reason };

    let res;
    try {
      res = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual', // 自己跟,每跳落地前重新校验安全边界
        headers,
        signal,
      });
    } catch (e) {
      return { ok: false, reason: e?.name === 'AbortError' ? 'timeout' : 'fetch_error' };
    }

    if (res.status >= 300 && res.status < 400) {
      redirectCount++;
      if (redirectCount > maxRedirects) return { ok: false, reason: 'too_many_redirects' };
      const loc = res.headers.get('location');
      if (!loc) return { ok: false, reason: 'redirect_without_location' };
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return { ok: false, reason: 'invalid_redirect_location' };
      }
      continue; // 回到循环顶部,对新 URL 重新校验安全边界
    }

    return { ok: true, res, finalUrl: currentUrl };
  }
}

/**
 * @param {string} url
 * @param {{fetchFn?:typeof fetch, timeoutMs?:number, signal?:AbortSignal}} [opts]
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
export async function probeReadable(url, opts = {}) {
  const { fetchFn = fetch, timeoutMs = 5000, signal: externalSignal } = opts;

  // 自身 timeoutMs 与外部 signal 任一触发即止
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort);
  }

  try {
    const fetched = await safeFetchFollowRedirects(url, {
      fetchFn,
      signal: controller.signal,
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml' },
    });
    if (!fetched.ok) return fetched;
    const { res, finalUrl } = fetched;

    if (res.status === 204 || res.status < 200 || res.status >= 300) {
      return { ok: false, reason: `http_${res.status}` };
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
      return { ok: false, reason: 'not_html' };
    }

    // body 读取仍在 controller.signal / timer 的保护窗口内(timer 到 finally 才清)
    const html = await res.text();
    const dom = new JSDOM(html, { url: finalUrl });
    const reader = new Readability(dom.window.document);
    const article = reader.parse();
    const textLen = (article?.textContent || '').trim().length;

    // 2xx + HTML + 字节数挡不住验证码/挑战页,Readability 真能提取才算活
    if (textLen < MIN_TEXT_LEN) {
      return { ok: false, reason: 'readability_too_short' };
    }

    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e?.name === 'AbortError' ? 'timeout' : (e?.message || 'unexpected_error') };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}
