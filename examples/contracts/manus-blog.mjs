/**
 * manus-blog.mjs — 契约样例:Manus 博客(manus.im/blog)
 *
 * 实测:SSR,无 RSS。卡片锚点无 CSS module hash 类名,是纯 Tailwind 工具类
 * (`class="group flex flex-col items-start clickable cursor-pointer"` 网格卡 / 首屏
 * hero 卡多一组 `lg:flex-row` 等响应式类),用 `.clickable.cursor-pointer`(类选择器,
 * 不要求顺序或完整匹配)同时兼容两种变体。唯一文章 URL 单段 slug,大小写混用
 * (如 /blog/Ascendea-James-Customer-Story)、含点号(/blog/manus-1.5-release),
 * pathRule 字符集含大写和点号。日期英文月份文本("July 17, 2026"),走引擎的英文日期归一路径。
 *
 * 「无 RSS」是本条契约存在的理由:适配判断清单第一条永远是「有 RSS 先用 RSS」——
 * 只有像这样确认没有的站才值得为它维护一条 DOM 契约。
 */
export const contract = {
  id: 'manus-blog',
  entryOrigin: 'https://manus.im',
  entryPath: '/blog',
  articleOrigins: ['https://manus.im'],
  articlePathRule: /^\/blog\/[A-Za-z0-9][\w.-]*$/,
  fetchMethod: 'plain-fetch',
  uaContract:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  identityMarker: { type: 'title-contains', value: 'Blog - Manus' },
  entryTimeoutMs: 12000,
  source: 'manus-blog',
  seedRules: {
    version: 1,
    variants: [
      {
        layoutId: 'manus-blog-2026-07',
        itemSelector: 'a.clickable.cursor-pointer[href^="/blog/"]',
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
