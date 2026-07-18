/**
 * item_contract.mjs — 定向抓取解析产物的输出契约(纯函数,无副作用)
 *
 * 「解析器健康」与「有没有新文章」是两个正交问题:低频官博本次抓取解析成功但
 * 全是旧文,必须是健康状态(合法返回空),不能被上游当成解析器故障告警。
 * validateParsedItems 只判定「解析产物是否符合契约形状」(URL 归属/路径规则/
 * 字段完整性),不判定新鲜度;filterFreshItems 只判定新鲜度,空数组是合法结果。
 */

const MAX_ITEMS = 10;
// 原始条目扫描上限:纯粹防病态页面(上千张卡片)撑爆一次校验的宽松兜底。rawItems 进来
// 前已全量物化,这里省不了 DOM/内存,只省每条微秒级校验——所以上限必须远大于真实页面
// 体量(实测 Manus 108 条),否则按 DOM 序截断会把位置靠后的最新文章直接丢掉。
const RAW_SCAN_LIMIT = 1000;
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

  // 先扫描上限截断(改版/混排页面可能一次吐几十上百张卡片),超出的记 reasons、
  // 完全不参与后续验证——这一步与「取最新 10 条」是两件事:这里只是防御性上限,
  // 不按时间挑选,只是不让极端页面撑爆一次校验。
  const scanned = rawItems.slice(0, RAW_SCAN_LIMIT);
  for (const overflow of rawItems.slice(RAW_SCAN_LIMIT)) {
    reasons.push({ url: overflow?.url, reason: 'raw_scan_limit_exceeded' });
  }

  // 全量校验(形状/去重),不在这一步做 MAX_ITEMS 截断——截断必须等排序之后再做,
  // 否则「先截 10 条再按时间挑」会把 DOM 顺序里靠后但发布时间更新的条目挤掉
  //(置顶旧文/混排页面常见:最新一篇不一定在卡片列表最前面)。
  const seen = new Set();
  const valid = [];

  for (const raw of scanned) {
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
    seen.add(normalized);

    const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : title;
    valid.push({
      title,
      url: rawUrl,
      publishedAt: raw.publishedAt,
      publishedAtMs,
      summary,
      source: contract.source,
    });
  }

  // 按发布时间降序排序(稳定排序,同时间戳保留原 DOM 相对顺序),再截断到 MAX_ITEMS——
  // 这样置顶旧文/混排页面里靠后的新文不会被 DOM 位置挤掉。
  valid.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
  const items = valid.slice(0, MAX_ITEMS).map(({ publishedAtMs, ...item }) => item);
  for (const overflow of valid.slice(MAX_ITEMS)) {
    reasons.push({ url: overflow.url, reason: 'max_items_exceeded' });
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
