/**
 * huggingface-blog.mjs — 契约样例:Hugging Face 博客(huggingface.co/blog)
 *
 * 靶场首跑曾在这个页面发现两个引擎级盲区——相对 href 不解析、日期只认 ISO,当时
 * 该页面下任何选择器都无法 verdict=ok。两者已在 src/rule_parse.mjs 修复
 *(applyRuleVariants 支持 baseUrl 解析相对路径;nearest-date 识别英文月份并归一 ISO)。
 * 仅存已知限制:最新帖的 "1 day ago" 相对日期仍不可解析(单条 publishedAt_unparseable,
 * 不影响 verdict——其余条目足够撑满合法数;见 README「边界诚实清单」)。
 *
 * 主列表用 <a class="shadow-xs ..." href="/blog/<slug>"><h2>标题</h2>...</a>,卡片内无
 * <time> 标签,只有形如 "July 17, 2026" 的纯文本日期(非 ISO)。url 字段用 sel:'.'
 *(锚点自身 href,相对路径),production 不做特殊补全,如实交给引擎的 baseUrl 解析。
 * 单段个人帖 + 双段机构帖(/blog/nvidia/...)都存在,排除语言前缀 zh/ja/fr 与社区聚合页
 * community(精确整段匹配才排除,不用 startsWith,防误伤恰好以这些词开头的真实 slug)。
 */
export const contract = {
  id: 'huggingface-blog',
  entryOrigin: 'https://huggingface.co',
  entryPath: '/blog',
  articleOrigins: ['https://huggingface.co'],
  articlePathRule: /^\/blog\/(?!zh$|ja$|fr$|community$)[A-Za-z0-9][\w-]*(?:\/[A-Za-z0-9][\w.-]*)?$/,
  fetchMethod: 'plain-fetch',
  uaContract:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  identityMarker: { type: 'title-contains', value: 'Hugging Face' },
  entryTimeoutMs: 12000,
  source: 'huggingface-blog',
  seedRules: {
    version: 1,
    variants: [
      {
        layoutId: 'hf-blog-2026-07-h1',
        itemSelector: 'a.shadow-xs[href^="/blog/"]',
        excludeHrefs: ['/blog', '/blog/'],
        fields: {
          title: { sel: 'h2', attr: 'text' },
          url: { sel: '.', attr: 'href' },
          date: { sel: '.', attr: 'nearest-date' },
        },
      },
    ],
  },
};
