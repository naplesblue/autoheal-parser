/**
 * content_probe.mjs — L1 内容探针(自愈解析器)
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
function checkUrlSafety(rawUrl) {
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
    let currentUrl = url;
    let redirectCount = 0;
    let res;

    for (;;) {
      const safety = checkUrlSafety(currentUrl);
      if (!safety.ok) return { ok: false, reason: safety.reason };

      try {
        res = await fetchFn(currentUrl, {
          method: 'GET',
          redirect: 'manual', // 自己跟,每跳落地前重新校验安全边界
          headers: {
            'User-Agent': UA,
            'Accept': 'text/html,application/xhtml+xml',
          },
          signal: controller.signal,
        });
      } catch (e) {
        return { ok: false, reason: e?.name === 'AbortError' ? 'timeout' : 'fetch_error' };
      }

      if (res.status >= 300 && res.status < 400) {
        redirectCount++;
        if (redirectCount > MAX_REDIRECTS) return { ok: false, reason: 'too_many_redirects' };
        const loc = res.headers.get('location');
        if (!loc) return { ok: false, reason: 'redirect_without_location' };
        try {
          currentUrl = new URL(loc, currentUrl).toString();
        } catch {
          return { ok: false, reason: 'invalid_redirect_location' };
        }
        continue; // 回到循环顶部,对新 URL 重新校验安全边界
      }
      break;
    }

    if (res.status === 204 || res.status < 200 || res.status >= 300) {
      return { ok: false, reason: `http_${res.status}` };
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
      return { ok: false, reason: 'not_html' };
    }

    const html = await res.text();
    const dom = new JSDOM(html, { url: currentUrl });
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
