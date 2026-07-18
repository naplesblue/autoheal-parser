/**
 * anthropic-news.mjs — 契约样例:Anthropic Newsroom(anthropic.com/news)
 *
 * 实测:SSR,真实 DOM 有两套并存的列表——首屏 FeaturedGrid(3~4 条,class 形如
 * `FeaturedGrid-module-scss-module__W1FydW__gridItem`)与下方 PublicationList
 * 全量列表(10 条,含 FeaturedGrid 里同一批文章的重复出现,class 形如
 * `PublicationList-module-scss-module__KxYrHG__listItem`)。选 PublicationList 作为
 * itemSelector 目标,覆盖面更全;CSS module 类名带随机 hash 后缀,用 [class*="__listItem"]
 * 之类的子串匹配锚定「语义后缀」而不是完整类名,避免每次构建 hash 变化就碎。
 * 日期为英文月份文本("Jul 14, 2026"),走引擎的英文日期归一路径(见 src/rule_parse.mjs)。
 */
export const contract = {
  id: 'anthropic-news',
  // 入口页(列表页)去哪抓;fetch 结果的最终 origin 必须仍在 entryOrigin(源身份校验的一部分)
  entryOrigin: 'https://www.anthropic.com',
  entryPath: '/news',
  // 文章 URL 允许的 origin 白名单(可与入口跨域;本例同域,见 groq-news.mjs 的跨域场景说明)
  articleOrigins: ['https://www.anthropic.com'],
  // 文章 path 必须满足的正则:裸目录页 /news、/news/ 不匹配,防止导航链接混进产出
  articlePathRule: /^\/news\/[A-Za-z0-9][\w-]*$/,
  fetchMethod: 'plain-fetch',
  uaContract:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  // 独立于解析规则的身份判定(用 <title>,不用文章选择器)——用来分辨「源本身错了」
  // (重定向/改版到完全不同的站点)与「规则坏了」(还是这个站,只是选择器过期)
  identityMarker: { type: 'title-contains', value: 'Newsroom' },
  entryTimeoutMs: 12000,
  source: 'anthropic-news',
  seedRules: {
    version: 1,
    variants: [
      {
        layoutId: 'anthropic-news-2026-07',
        itemSelector: 'a[href^="/news/"][class*="__listItem"]',
        excludeHrefs: ['/news', '/news/'],
        fields: {
          title: { sel: 'span[class*="__title"]', attr: 'text' },
          url: { sel: '.', attr: 'href' },
          date: { sel: 'time[class*="__date"]', attr: 'nearest-date' },
        },
      },
    ],
  },
};
