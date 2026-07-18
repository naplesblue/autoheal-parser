/**
 * rule_parse.mjs — L0：jsdom 选择器引擎（纯函数，只提取不判定）
 *
 * 规则（契约的 seedRules，或运行时 override）= 若干「变体」，每个变体是一条
 * 完整规则（layoutId + itemSelector + excludeHrefs + fields）。引擎对每个变体独立跑一遍
 * itemSelector，逐条抽字段，返回原始字符串——**不做**有效性判定（URL 合法性、标题长度、
 * 日期是否可解析等交给上游的 item_contract.mjs）。这样「非空但无效」的变体不会在这一层
 * 就被静默丢弃，上游可以逐变体验证、挑出真正 verdict=ok 的那个当赢家。
 *
 * 安全边界：输入截 200KB（防超大页面拖垮 jsdom）；整体 try 包裹，坏 HTML/坏规则 → 该变体
 * 返回空 rawItems，不抛出——调用方总能拿到一个数组，不用额外防御。
 */
import { JSDOM } from 'jsdom';

const MAX_HTML_CHARS = 200 * 1024;
// 日期识别：ISO 优先，兼容英文月份写法（"Jul 15, 2026" / "July 17, 2026"）并归一为 ISO——
// 实测暴露：只认 ISO 时，英文日期站点永远产不出合法 publishedAt，且这是引擎级约束，
// 治愈（换选择器）救不了，必须在引擎扩。
const DATE_RE = /\d{4}-\d{2}-\d{2}/;
const DATE_EN_RE = /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/;
const EN_MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
function findDate(text) {
  const iso = DATE_RE.exec(text || '');
  if (iso) return iso[0];
  const en = DATE_EN_RE.exec(text || '');
  if (!en) return '';
  // 手工组装 ISO，不经 Date.parse/toISOString 往返——那条路按本地时区解析再转 UTC，
  // 东八区一类时区会整体回退一天（"Jul 15" → "07-14"）
  const mm = String(EN_MONTHS[en[1]]).padStart(2, '0');
  const dd = String(parseInt(en[2], 10)).padStart(2, '0');
  return `${en[3]}-${mm}-${dd}`;
}

/** 按字段规格 { sel, attr } 从 itemEl 上取一个字符串；取不到一律返回 ''。 */
function extractField(itemEl, spec, baseUrl) {
  if (!spec || !spec.sel || !spec.attr) return '';
  const target = spec.sel === '.' ? itemEl : itemEl.querySelector(spec.sel);
  if (!target) return '';
  switch (spec.attr) {
    case 'text':
      return (target.textContent || '').trim();
    case 'href': {
      const raw = target.getAttribute('href') || '';
      // 相对路径解析为绝对（实测：href="/blog/x" 时任何规则都过不了 item_contract 的
      // 绝对 URL 要求——引擎级缺口，在此按 baseUrl 解析；无 baseUrl 保持原样）。
      if (raw && baseUrl && !/^https?:\/\//i.test(raw)) {
        try { return new URL(raw, baseUrl).href; } catch { return raw; }
      }
      return raw;
    }
    case 'nearest-date':
      return findDate(target.textContent || '');
    default:
      return '';
  }
}

/** 单个变体在一份已解析的 document 上跑一遍，返回 rawItems（不判定、不抛）。 */
function runVariant(doc, variant, baseUrl) {
  const rawItems = [];
  const itemSelector = variant?.itemSelector;
  if (!itemSelector) return rawItems;
  let nodes;
  try {
    nodes = [...doc.querySelectorAll(itemSelector)];
  } catch {
    return rawItems; // 选择器语法本身坏了（如规则被腐蚀）也不抛
  }
  const exclude = new Set(variant.excludeHrefs || []);
  const fields = variant.fields || {};
  for (const node of nodes) {
    const url = extractField(node, fields.url, baseUrl);
    if (url && exclude.has(url)) continue; // 精确等值排除，不做前后缀/包含判断
    rawItems.push({
      title: extractField(node, fields.title, baseUrl),
      url,
      publishedAt: extractField(node, fields.date, baseUrl),
      summary: extractField(node, fields.summary, baseUrl), // 取不到留空串，下游降级=title
    });
  }
  return rawItems;
}

/**
 * 对 html 跑规则里的每个变体，各自独立提取一组 rawItems。
 * @param {string} html
 * @param {{ version?: number, variants: Array<{layoutId, itemSelector, excludeHrefs?, fields}> }} rules
 * @returns {Array<{ layoutId: string, rawItems: Array<{title,url,publishedAt,summary}> }>}
 */
export function applyRuleVariants(html, rules, opts = {}) {
  const variants = Array.isArray(rules?.variants) ? rules.variants : [];
  if (!variants.length) return [];
  const safeHtml = typeof html === 'string' ? html.slice(0, MAX_HTML_CHARS) : '';

  let doc = null;
  try {
    doc = new JSDOM(safeHtml).window.document;
  } catch {
    doc = null; // 坏 HTML（截断/非法标记等）：jsdom 通常仍能宽松解析，这里兜底极端情况
  }

  // opts.baseUrl：相对 href 的解析基准（通常=入口最终 URL）；不传保持旧行为
  return variants.map(variant => ({
    layoutId: variant?.layoutId,
    rawItems: doc ? runVariant(doc, variant, opts.baseUrl) : [],
  }));
}
