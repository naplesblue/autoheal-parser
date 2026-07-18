/**
 * groq-news.mjs — 契约样例:Groq Newsroom(groq.com/newsroom)
 *
 * 实测:SSR,/news 是 308 重定向到 /newsroom(entryPath 直接落在重定向后的路径上,
 * 免得靠 fetch 的隐式跟随重定向去猜 baseUrl)。页面较大,但新闻列表在前段,200KB
 * 截断点(见 src/rule_parse.mjs 的 MAX_HTML_CHARS)前完整。
 * 卡片结构 `<article class="card" data-style="logo-legacy"><time datetime=".." class="card__eyebrow">
 * 日期文本</time>...<h2 class="card__title"><a href="...">标题</a></h2></article>`,itemSelector
 * 定在 article.card,url/title 都从卡内唯一的 <a> 取。真实站点存在迁移期残留:少量卡片
 * 锚点仍是旧域内绝对路径 `https://groq.com/news/<slug>`(未跟着改成 /newsroom/<slug>),
 * pathRule 用 `(?:room)?` 同时接受两种真实并存的路径形态;另有外链(第三方报道),
 * 会被 origin 白名单正常拒收,不是 bug——这正是「结构上像文章但根本不是」的噪声抗性场景。
 */
export const contract = {
  id: 'groq-news',
  entryOrigin: 'https://groq.com',
  entryPath: '/newsroom',
  articleOrigins: ['https://groq.com'],
  articlePathRule: /^\/news(?:room)?\/[A-Za-z0-9][\w-]*$/,
  fetchMethod: 'plain-fetch',
  uaContract:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  identityMarker: { type: 'title-contains', value: 'Newsroom' },
  entryTimeoutMs: 12000,
  source: 'groq-news',
  seedRules: {
    version: 1,
    variants: [
      {
        layoutId: 'groq-news-2026-07',
        itemSelector: 'article.card',
        excludeHrefs: [],
        fields: {
          title: { sel: 'a', attr: 'text' },
          url: { sel: 'a', attr: 'href' },
          date: { sel: 'time', attr: 'nearest-date' },
        },
      },
    ],
  },
};
