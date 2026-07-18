/**
 * anthropic-engineering.mjs — 契约样例:Anthropic Engineering 博客(anthropic.com/engineering)
 *
 * 实测:SSR,单一 ArticleList 卡片流(25 条),`<article><a class="...__cardLink"
 * href="/engineering/<slug>">...<h3>标题</h3><div class="...__date">日期文本</div></a></article>`。
 * 首条是「Featured」变体,标题落在 <h2 class="headline-1"> 而不是 <h3>,且不带日期——
 * title 选择器用 'h2, h3' 兼容两种变体,该条会在 item_contract 因 publishedAt_unparseable
 * 被拒(如实保留,不强凑日期),不影响 verdict=ok(其余条目足够撑满合法数)。
 * 路径里出现真实混大小写 slug(如 /engineering/AI-resistant-technical-evaluations),
 * pathRule 字符集含大写。
 */
export const contract = {
  id: 'anthropic-engineering',
  entryOrigin: 'https://www.anthropic.com',
  entryPath: '/engineering',
  articleOrigins: ['https://www.anthropic.com'],
  articlePathRule: /^\/engineering\/[A-Za-z0-9][\w-]*$/,
  fetchMethod: 'plain-fetch',
  uaContract:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  identityMarker: { type: 'title-contains', value: 'Engineering' },
  entryTimeoutMs: 12000,
  source: 'anthropic-engineering',
  seedRules: {
    version: 1,
    variants: [
      {
        layoutId: 'anthropic-engineering-2026-07',
        itemSelector: 'a[class*="__cardLink"][href^="/engineering/"]',
        excludeHrefs: ['/engineering', '/engineering/'],
        fields: {
          title: { sel: 'h2, h3', attr: 'text' },
          url: { sel: '.', attr: 'href' },
          date: { sel: '.', attr: 'nearest-date' },
        },
      },
    ],
  },
};
