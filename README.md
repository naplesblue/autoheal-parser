# autoheal-parser

Contract-anchored, self-healing HTML parser for a small set of sites you actually care about
(dated item feeds: blogs, newsrooms, changelogs). Three layers — deterministic parsing, timed
LLM fallback, async self-healing — so a selector break never means silent data loss.

## 定位

**契约锚定的自愈 HTML 解析器,盯你在乎的少数网站——带日期的条目流:博客、新闻室、changelog。**

三层保证:

- **L0 确定性解析**——CSS 选择器 + jsdom,零成本、毫秒级,不依赖 LLM;
- **L1 限时 LLM 兜底**——L0 解析失败时,当轮内容不断供,绝对 deadline 内直接从 HTML 抽;
- **L2 异步自愈**——L0 规则失效后,离线跑一次「LLM 提议规则 → 验证闸全过才发布」,修复
  L0,下一轮恢复免费路径。

**不填 LLM key 也能跑纯 L0 监控**——先白嫖确定性解析,想要自愈能力再填 key。

### 拒绝任意网站

这不是一个通用爬虫框架,也不打算成为一个。它明确**拒绝**「给个 URL 就能抓任意网站」这种
承诺——因为那个承诺从设计上就是假的:没有人规定网页结构长什么样,通用抓取要么退化成
「整页扔给 LLM」(贵、慢、脆),要么退化成一堆网站专属 hack 的集合(那还不如老老实实写
一个契约)。

autoheal-parser 反过来做:**你先声明契约**——这个站的文章链接长什么样、URL 归哪个域、
标题字段在哪——库负责在这份契约之上做确定性解析、兜底、和失效后的自愈。契约是「人对
『什么算正确』负责」这件事的显式承诺,库不替你猜。这是设计,不是局限:少数你真正在乎、
需要长期稳定盯着的站点,值得你花 10 分钟写一条契约;你不在乎的站点,本来也不该进你的监控列表。

## Quickstart

```bash
npm install
node examples/quickstart.mjs                              # 纯 L0,零依赖零 key
cp .env.example .env && vi .env                            # 填入 DEEPSEEK_API_KEY
npm run quickstart                                          # L0 + L1 兜底 + 可自愈
# 或不建 .env 直接行内: DEEPSEEK_API_KEY=sk-xxx npm run quickstart
```

## 三层架构

```
                        ┌─────────────────────────┐
   contract ──────────▶ │  L0  规则解析(jsdom)     │──▶ verdict=ok ──▶ items
                        │  applyRuleVariants        │
                        │  validateParsedItems      │
                        └───────────┬───────────────┘
                                    │ verdict=invalid/empty
                                    ▼
                        ┌─────────────────────────┐
                 有 LLM │  L1  限时直抽兜底         │──▶ 当轮 items(不断供)
                 key ──▶│  extractByLLM             │
                        │  deadline 20s + 内容探针  │
                        └───────────┬───────────────┘
                                    │ 记为治愈/观测事件,入队
                                    ▼
                        ┌─────────────────────────┐
              独立进程   │  L2  异步自愈             │──▶ 验证闸全过 → 发布新规则
              定期跑 ──▶│  healPendingEvents        │    (下一轮 L0 恢复免费路径)
                        │  提议→recall→标题对齐→   │
                        │  回归重放→CAS 写回        │
                        └───────────────────────────┘

无 LLM key:L0 照常跑;L0 失败只告警,不进 L1/L2(见「无 LLM 降级档」)。
```

## 契约怎么写

契约是这个库唯一需要你输入的东西。一份完整契约大概 30 行:

```js
export const contract = {
  id: 'example-news',                          // 站点标识,状态文件按这个 id 分区存
  entryOrigin: 'https://www.example.com',       // 列表页去哪抓;fetch 最终 origin 必须仍在这里
  entryPath: '/news',                           // 与 entryOrigin 拼成完整入口 URL
  articleOrigins: ['https://www.example.com'],  // 文章 URL 允许的 origin 白名单(可与入口跨域)
  articlePathRule: /^\/news\/[a-z0-9-]+$/,      // 文章 path 必须满足的正则;裸目录页应该不匹配
  fetchMethod: 'plain-fetch',                   // 当前只支持 plain-fetch(直接 fetch 拿到手即可解)
  uaContract: 'Mozilla/5.0 ...',                // 固定 UA,避免被识别成爬虫走了不同渲染路径
  identityMarker: {                             // 独立于解析规则的身份判定(标题包含关键词)——
    type: 'title-contains',                     // 用来分辨「源本身错了」(改版/重定向到别的站)
    value: 'Newsroom',                          // 和「规则坏了」(还是这个站,选择器过期了)
  },
  entryTimeoutMs: 12000,                        // 入口 fetch 独立超时
  source: 'example-news',                       // 落进产出条目的 source 字段
  seedRules: {
    version: 1,
    variants: [{
      layoutId: 'example-news-v1',              // 布局标识,自愈发布新规则时系统自动生成新的
      itemSelector: 'a.card[href^="/news/"]',   // CSS 选择器,匹配每一篇文章的卡片/条目节点
      excludeHrefs: ['/news', '/news/'],         // 精确排除的完整 href(裸导航链接),不是选择器
      fields: {
        title: { sel: 'h3', attr: 'text' },      // sel 相对卡片节点,"." 表示卡片自身
        url: { sel: '.', attr: 'href' },         // attr: text | href | nearest-date
        date: { sel: 'time', attr: 'nearest-date' }, // 在文本里找最近的 ISO 日期或英文月份写法
      },
    }],
  },
};
```

`examples/contracts/` 下有 5 条实测可用的完整契约(Anthropic News/Engineering、Manus Blog、
Groq Newsroom、Hugging Face Blog),照着抄字段形状即可。

## 适配判断清单

**先问:这个站有 RSS/Atom feed 吗?有就直接用 RSS,不需要这个库。** autoheal-parser 存在的
唯一理由是「这个站没有结构化订阅源,但你需要长期稳定地盯着它」。

适合写契约的站:

- 页面是服务端渲染(SSR)的静态 HTML,查看源代码能看到文章列表(不需要等 JS 执行);
- 条目有可提取的日期(ISO 格式,或英文月份写法如 "Jul 15, 2026" / "July 17, 2026");
- 文章 URL 有稳定的路径模式(哪怕大小写混用、带点号,只要能写出一条正则);
- 你打算长期(数月以上)盯着,值得为它维护一条契约、承受结构变化时的偶发失效。

不适合:

- 纯客户端渲染(CSR),查看源代码看不到内容,需要无头浏览器——这个库不做浏览器渲染;
- 一次性抓取,不需要长期监控——写个一次性脚本更快;
- 站点有反爬机制(验证码/IP 限流)——见下方「边界诚实清单」,库不处理这个。

## 无 LLM 降级档

`callLLMFn` 不是必填参数。不传时:

```js
import { runMonitor } from 'autoheal-parser';
import { contract } from './contracts/example-news.mjs';

const items = await runMonitor([contract]); // 没有第三个参数 deps.callLLMFn
```

L0 照常跑,规则有效就正常出结果。**规则失效时只告警(`[AUTOHEAL] L1/heal 未启用`),不升级
到 L1、不入自愈队列**——这是刻意设计:没有 LLM key 就没有自愈能力,与其假装排队等修复,不如
如实告诉你「这一轮这个站没有产出」。想要限时兜底 + 自愈,填一个 `callLLMFn`(见下方适配器):

```js
import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';

const items = await runMonitor([contract], {}, { callLLMFn: createDeepSeekLLM() });
```

`callLLMFn` 的签名是 `(system, user, maxTokens, opts) => Promise<string>`,任何 LLM 供应商
只要能包成这个形状就能接入——`adapters/deepseek.mjs` 是唯一内置的参考实现(裸 fetch,
OpenAI 兼容接口,不做重试/降级,那是调用方策略)。`baseUrl`/`model` 可用环境变量
`AUTOHEAL_LLM_BASE`/`AUTOHEAL_LLM_MODEL` 覆盖。

### 通知

L2 自愈成功/失败/需要人工升级时会调用 `notifyFn(message)`,缺省只打日志。接一个真实的
告警渠道只需要几行:

```js
const notifyFn = async message => {
  await fetch('https://your-webhook.example.com/hook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: message }),
  });
};
```

## 变异靶场

`bench/mutation_bench/` 是验证「自愈真的有效」的靶场,不是单元测试(单元测试用固定断言,
靶场用真实/半真实场景衡量成功率):

```bash
node bench/parser_bench.mjs --smoke all        # 采集面:对 5 条真实契约实抓,验证 L0 链路
node bench/parser_bench.mjs --mutations         # 治愈面:7 种改版变异 × L1 取基线 + L2 治愈
node bench/parser_bench.mjs                      # 两个都跑(默认)
```

`--mutations` 对一份合成的 `template.html` 施加 7 种典型改版(class 改名、多套一层
div、日期格式改成非 ISO 文本、标题标签升级、列表结构改成 `ul/li`、注入推荐位噪声链接、
字段顺序调换+路径结构改变),每种变异跑一轮「L0 该炸的地方真的炸了 → L1 兜底取基线 →
L2 治愈 → 用新规则重跑判卷」,产出下面这张结局表(需要配置 `DEEPSEEK_API_KEY` 才能跑,
未配置时这部分会如实跳过并说明原因):

| 结局 | 含义 |
|---|---|
| `seed-survived` | 旧规则在变异后的 HTML 上仍然有效,不需要治愈(纯装饰性改版不该浪费一次 LLM 调用) |
| `healed-correct` | 治愈成功,新规则产出的 URL 集合与预期完全一致 |
| `healed-wrong` | 治愈"发布"了,但产出与预期不一致(验证闸有漏洞——理论上不该出现,出现即回归) |
| `contract-blocked` | 这个变异让文章 URL 结构性地不再满足契约(如路径加了日期前缀),属于契约本身该拒收,不是治愈失败 |
| `rejected` | 候选规则没能通过验证集(recall/标题对齐/回归重放任一项未过),按预期退回重试 |
| `no-baseline` | L1 没能取到有效基线,没有分母做 recall 计算,无法进入治愈流程 |

## 边界诚实清单

- **JS 渲染的站点不行**:L0/L1 都基于 `fetch()` 拿到的原始 HTML,不执行 JavaScript;纯
  客户端渲染(内容在 JS 执行后才出现在 DOM 里)的站点,查看源代码看不到列表就代表这个库
  也看不到;
- **反爬机制不处理**:验证码、IP 限流、需要登录态的页面——库只会如实报告「探针判定不可读」
  或「入口 HTTP 4xx/5xx」,不做规避;
- **不做增量抓取**:每轮都是全量解析入口页,不会记住"上次抓到哪"再断点续抓——如果站点的
  列表页本身不展示历史全量条目(比如分页很深、只有首页几条),更早的条目会随着新文章挤出
  首屏而永久错过;这个库解决的是"解析器别坏",不解决"翻页爬取历史";
- **日期格式支持范围有限**:引擎认 ISO(`YYYY-MM-DD`)和英文月份写法(`Jul 15, 2026` /
  `July 17, 2026`);相对日期("1 day ago"、"3 小时前")不支持,会被判定为
  `publishedAt_unparseable`(不影响其他条目,只是这一条被拒收,如实体现在 `reasons` 里);
  非英文月份写法(中文"7月15日"之类)当前也不支持;
- **契约维护是持续成本**:站点结构变化触发自愈后,新规则会覆盖旧规则,但契约本身的
  `entryOrigin`/`articleOrigins`/`identityMarker` 这些「源身份」字段不会自动更新——品牌
  迁移、域名变更这类源级别的变化,自愈解决不了,需要人工更新契约。

## 来源声明

autoheal-parser 是从一条生产管线里抽取出来的组件(extracted from a production pipeline)。
生产管线仍在持续演化,本仓库跟踪的是相对稳定的快照,不是逐提交同步的镜像。

## API

```js
import {
  applyRuleVariants,      // L0:规则解析引擎(纯函数)
  validateParsedItems,    // 输出契约:结构/URL/字段校验
  filterFreshItems,       // 输出契约:时间窗筛选
  probeReadable,          // L1:内容探针(真实可读性回测)
  extractByLLM,           // L1:限时 LLM 直抽
  runMonitor,             // L0→L1 单次编排入口
  healPendingEvents,      // L2:消费治愈队列
  rollbackSite,           // L2:回滚到上一版规则
  getStatus,              // L2:查询各站规则版本/队列/回归归档现状
  generateLayoutId,       // L2:系统生成新 layoutId(不让 LLM 决定)
  computeBackoffMs,        // L2:治愈失败退避序列
  regressionIndexPath,    // L2:回归归档路径(供状态检查/测试用)
  regressionHtmlPath,
  safeParseJSON,          // 容错 JSON 解析(LLM 输出常见形变的修复)
  resolveStatePaths,      // cfg.stateDir → 各状态文件路径
  normalizeContracts,     // 契约数组/映射 → 统一数组
} from 'autoheal-parser';

import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';
```

## License

MIT © 2026 Naples
