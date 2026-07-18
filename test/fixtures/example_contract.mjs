/**
 * example_contract.mjs — 测试专用契约夹具(不是生产契约,仅供 test/ 下的单测复用)
 *
 * 域名用 *.test TLD(RFC 2606 保留给测试用途,不会被真实解析),故意让 entryOrigin 与
 * articleOrigins 分处不同子域,覆盖「入口与文章跨 origin」这条真实存在的契约形态。
 */
export const EXAMPLE_CONTRACT = {
  id: 'example-blog',
  entryOrigin: 'https://www.example-blog.test',
  entryPath: '/',
  articleOrigins: ['https://cdn.example-blog.test'],
  articlePathRule: /^\/posts\/[a-z0-9][a-z0-9-]*$/,
  fetchMethod: 'plain-fetch',
  uaContract:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  identityMarker: { type: 'title-contains', value: 'Example Blog' },
  entryTimeoutMs: 12000,
  source: 'example-blog',
  seedRules: {
    version: 1,
    variants: [
      {
        layoutId: 'example-blog-2026-07',
        itemSelector: 'a[href^="https://cdn.example-blog.test/posts/"]',
        // 语义精确排除裸导航(两种真实观测到的写法都排),不用 endsWith('/posts') 之类的
        // 后缀判断——免误伤理论上 slug 恰好叫 "posts" 的文章。
        excludeHrefs: ['https://cdn.example-blog.test/posts', 'https://cdn.example-blog.test/posts/'],
        fields: {
          title: { sel: 'h3', attr: 'text' },
          url: { sel: '.', attr: 'href' },
          date: { sel: '.', attr: 'nearest-date' },
        },
      },
    ],
  },
};
