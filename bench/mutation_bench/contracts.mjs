/**
 * contracts.mjs — 靶场契约常量(不进生产管线)
 *
 * 两类独立用途:
 *  - BENCH_CONTRACTS:采集面冒烟用(见 --smoke [siteId|all]),复用 examples/contracts/ 下
 *    的 5 条真实样例契约,逐站真实抓取,验证「规则解析引擎 + 契约校验」这条 L0 链路在
 *    陌生真实站点上的实际行为。
 *
 *  - ORACLE_CONTRACT / ORACLE_SEED_RULES / ORACLE_ITEMS:治愈面演练用(见 --mutations),
 *    对应 template.html + mutations.mjs。数据直接内联在本文件(不依赖 examples/contracts/,
 *    因为治愈验证集需要一个专门为变异靶场设计的、字段可控的契约,而不是真实站点契约)。
 */
import { contract as huggingfaceBlog } from '../../examples/contracts/huggingface-blog.mjs';
import { contract as anthropicNews } from '../../examples/contracts/anthropic-news.mjs';
import { contract as anthropicEngineering } from '../../examples/contracts/anthropic-engineering.mjs';
import { contract as manusBlog } from '../../examples/contracts/manus-blog.mjs';
import { contract as groqNews } from '../../examples/contracts/groq-news.mjs';

// ── 冒烟注册表:--smoke [siteId|all] 用,siteId → 契约(见 bench/parser_bench.mjs) ──
export const BENCH_CONTRACTS = [
  { siteId: 'huggingface', contract: huggingfaceBlog },
  { siteId: 'anthropic-news', contract: anthropicNews },
  { siteId: 'anthropic-engineering', contract: anthropicEngineering },
  { siteId: 'manus-blog', contract: manusBlog },
  { siteId: 'groq-news', contract: groqNews },
];

// ── 治愈面:mutation bench 的 oracle 契约(专用测试夹具,对应 template.html) ──
export const ORACLE_SITE_ID = 'oracle-blog';

export const ORACLE_CONTRACT = {
  articleOrigins: ['https://articles.oracle-blog.test'],
  articlePathRule: /^\/blog\/[a-z0-9][a-z0-9-]*$/, // /blog/<slug>,裸 /blog/ 不匹配
  source: 'oracle-blog',
  // 治愈面演练直接调 healPendingEvents(见 parser_bench.mjs runOneMutation),入口现在会跑
  // validateContract——下面几个字段治愈流程本身用不到(不发起入口 fetch),但补全只是为了
  // 通过契约形状校验,不影响靶场行为。
  fetchMethod: 'plain-fetch',
  uaContract: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  identityMarker: { type: 'title-contains', value: 'Oracle Blog' },
};

// 治愈面的「旧规则」= oracle 站点的当前 seedRules,template.html 就是按这份规则的
// 匹配形状构造的(a.post 卡片、href 前缀选择器、子选择器取 title/date)。
export const ORACLE_SEED_RULES = {
  version: 1,
  variants: [
    {
      layoutId: 'oracle-blog-2026-07',
      itemSelector: 'a[href^="https://articles.oracle-blog.test/blog/"]',
      // 语义精确排除裸导航(两种真实观测到的写法都排),不用 endsWith('/blog') 之类的后缀判断——
      // 免误伤理论上 slug 恰好叫 "blog" 的文章。
      excludeHrefs: ['https://articles.oracle-blog.test/blog', 'https://articles.oracle-blog.test/blog/'],
      fields: {
        title: { sel: 'h3', attr: 'text' },
        url: { sel: '.', attr: 'href' },
        date: { sel: '.', attr: 'nearest-date' },
      },
    },
  ],
};

// template.html 里 6 篇干净文章卡片的期望产出(URL 是唯一裁决依据,title/publishedAt 供比对参考)。
// 域名/路径必须落在 ORACLE_CONTRACT.articleOrigins + articlePathRule 内,否则契约本身就拒收。
export const ORACLE_ITEMS = [
  { title: '深度解析多智能体编排的落地实践', url: 'https://articles.oracle-blog.test/blog/post-one', publishedAt: '2026-07-15' },
  { title: '视觉推理模型长上下文优化笔记', url: 'https://articles.oracle-blog.test/blog/post-two', publishedAt: '2026-07-16' },
  { title: '从零构建检索增强生成系统', url: 'https://articles.oracle-blog.test/blog/post-three', publishedAt: '2026-07-16' },
  { title: '端侧小模型推理加速方案对比', url: 'https://articles.oracle-blog.test/blog/post-four', publishedAt: '2026-07-17' },
  { title: '多模态对齐训练工程经验总结', url: 'https://articles.oracle-blog.test/blog/post-five', publishedAt: '2026-07-17' },
  { title: '自愈解析器验证靶场设计记录', url: 'https://articles.oracle-blog.test/blog/post-six', publishedAt: '2026-07-18' },
];
