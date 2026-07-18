/**
 * item_contract.mjs — 定向抓取解析产物的输出契约(纯函数,无副作用)
 *
 * 「解析器健康」与「有没有新文章」是两个正交问题:低频官博本次抓取解析成功但
 * 全是旧文,必须是健康状态(合法返回空),不能被上游当成解析器故障告警。
 * validateParsedItems 只判定「解析产物是否符合契约形状」(URL 归属/路径规则/
 * 字段完整性),不判定新鲜度;filterFreshItems 只判定新鲜度,空数组是合法结果。
 */

const MAX_ITEMS = 10;
const TITLE_MIN = 4;
const TITLE_MAX = 200;
const FUTURE_TOLERANCE_MS = 24 * 3600_000;

function normalizeUrl(rawUrl) {
  const u = new URL(rawUrl);
  u.hash = '';
  u.search = '';
  u.hostname = u.hostname.toLowerCase();
  let pathname = u.pathname;
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  u.pathname = pathname;
  return u.toString();
}

/**
 * @param {Array<object>} rawItems  解析器产出的原始条目
 * @param {{articleOrigins:string[], articlePathRule:RegExp, source:string}} contract
 * @param {{now?:number}} [opts]
 * @returns {{items:Array<object>, verdict:'ok'|'empty'|'invalid', reasons:Array<{url:*, reason:string}>}}
 */
export function validateParsedItems(rawItems, contract, opts = {}) {
  const now = opts.now ?? Date.now();
  const reasons = [];

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { items: [], verdict: 'empty', reasons };
  }

  const seen = new Set();
  const items = [];

  for (const raw of rawItems) {
    const rawUrl = raw && raw.url;
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      reasons.push({ url: rawUrl, reason: 'unparseable_url' });
      continue;
    }

    if (!contract.articleOrigins.includes(url.origin)) {
      reasons.push({ url: rawUrl, reason: 'origin_not_allowed' });
      continue;
    }

    if (!contract.articlePathRule.test(url.pathname)) {
      reasons.push({ url: rawUrl, reason: 'path_rule_mismatch' });
      continue;
    }

    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (title.length < TITLE_MIN || title.length > TITLE_MAX) {
      reasons.push({ url: rawUrl, reason: 'title_invalid' });
      continue;
    }

    const publishedAtMs = Date.parse(raw.publishedAt);
    if (Number.isNaN(publishedAtMs)) {
      reasons.push({ url: rawUrl, reason: 'publishedAt_unparseable' });
      continue;
    }
    if (publishedAtMs > now + FUTURE_TOLERANCE_MS) {
      reasons.push({ url: rawUrl, reason: 'publishedAt_too_far_future' });
      continue;
    }

    const normalized = normalizeUrl(rawUrl);
    if (seen.has(normalized)) {
      reasons.push({ url: rawUrl, reason: 'duplicate_url' });
      continue;
    }

    if (items.length >= MAX_ITEMS) {
      reasons.push({ url: rawUrl, reason: 'max_items_exceeded' });
      continue;
    }

    seen.add(normalized);
    const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : title;
    items.push({
      title,
      url: rawUrl,
      publishedAt: raw.publishedAt,
      summary,
      source: contract.source,
    });
  }

  const verdict = items.length > 0 ? 'ok' : 'invalid';
  return { items, verdict, reasons };
}

/**
 * @param {Array<{publishedAt:*}>} items
 * @param {number} lookbackHours
 * @param {number} [nowMs]
 * @returns {Array<object>}  时间窗内的条目;空数组是合法结果,调用方不得视为故障
 */
export function filterFreshItems(items, lookbackHours, nowMs = Date.now()) {
  const lookbackMs = lookbackHours * 3600_000;
  return items.filter(item => {
    const t = Date.parse(item.publishedAt);
    if (Number.isNaN(t)) return false;
    return nowMs - t <= lookbackMs;
  });
}
