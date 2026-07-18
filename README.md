# autoheal-parser

Contract-anchored, self-healing HTML parser for a small set of sites you actually care about
(dated item feeds: blogs, newsrooms, changelogs). Three layers — deterministic parsing, timed
LLM fallback, async self-healing — so a selector break never means silent data loss.

**一分钟看到真实产出**(不需要任何 API key):

```bash
git clone https://github.com/naplesblue/autoheal-parser.git
cd autoheal-parser
npm install
npm run quickstart
```

```
[quickstart] 模式: 纯 L0(未配置 LLM key)
[anthropic-news] 纯 L0 → 找到 10 条文章
  - [2026-07-14] Introducing Claude for Teachers
    https://www.anthropic.com/news/claude-for-teachers
  - [2026-07-14] Anthropic commits $10 million to Canadian AI research
    ...
```

Bundled demos(`npm run quickstart -- --list`):

- `anthropic-news`
- `anthropic-engineering`
- `huggingface-blog`
- `manus-blog`
- `groq-news`

这些契约是 best-effort 的开箱示例,**不是稳定公共 API**——会随目标网站改版而失效;
请复制到自己的项目后自行维护。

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
npm run quickstart                         # 默认跑 anthropic-news,纯 L0,零 key
npm run quickstart -- --site huggingface   # 跑单个内置示例(id 或唯一子串)
npm run quickstart -- --all                # 跑全部 5 个内置示例
npm run quickstart -- --list               # 查看可用网站

cp .env.example .env && vi .env            # 填入 DEEPSEEK_API_KEY
npm run quickstart                         # L0 + L1 兜底 + 可自愈
# 或不建 .env 直接行内: DEEPSEEK_API_KEY=sk-xxx npm run quickstart
```

## 作为依赖安装

上面的 Quickstart 是在这个仓库自身里跑;把它当依赖装进你自己的项目是这样:

```bash
npm install autoheal-parser
```

```js
import { runMonitor, healPendingEvents, getStatus } from 'autoheal-parser';
import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';

const contract = {
  id: 'example-news',
  entryOrigin: 'https://www.example.com',
  entryPath: '/news',
  articleOrigins: ['https://www.example.com'],
  articlePathRule: /^\/news\/[a-z0-9-]+$/,
  fetchMethod: 'plain-fetch',
  uaContract: 'Mozilla/5.0 ...',
  identityMarker: { type: 'title-contains', value: 'Newsroom' },
  entryTimeoutMs: 12000,
  source: 'example-news',
  seedRules: { version: 1, variants: [/* 见「契约怎么写」 */] },
};

// 采集(高频调,如每 5 分钟):L0 优先,L0 失败时限时兜底 L1,同时把失效记成治愈事件
const items = await runMonitor([contract], { stateDir: './state' }, {
  callLLMFn: createDeepSeekLLM(), // 不传则纯 L0 降级档,见「无 LLM 降级档」
});

// 治愈(独立低频调,如每小时):消费上面攒下的治愈事件,验证闸全过才发布新规则
const summary = await healPendingEvents([contract], { stateDir: './state' }, {
  callLLMFn: createDeepSeekLLM(),
});
```

两次调用必须传同一份 `contracts`(数组或 id→契约映射均可)和同一份 `cfg.stateDir`——
状态文件按 `stateDir` + 契约 `id` 分区存,采集和治愈各用各的 stateDir 会导致治愈永远
看不到采集攒下的事件。完整可运行示例见 `examples/quickstart.mjs`(采集)和
`examples/heal.mjs`(治愈,含 `getStatus`/`rollbackSite` 用法)。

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
  entryOrigin: 'https://www.example.com',       // 列表页去哪抓;必须是纯 origin(无路径/尾斜杠),fetch 最终 origin 必须仍在这里
  entryPath: '/news',                           // 与 entryOrigin 拼成完整入口 URL
  articleOrigins: ['https://www.example.com'],  // 文章 URL 允许的 origin 白名单(纯 origin;可与入口跨域)
  articlePathRule: /^\/news\/[a-z0-9-]+$/,      // 文章 path 必须满足的正则;裸目录页应该不匹配;不允许 g/y 标志
  fetchMethod: 'plain-fetch',                   // 当前只支持 plain-fetch(直接 fetch 拿到手即可解)
  uaContract: 'Mozilla/5.0 ...',                // 固定 UA,避免被识别成爬虫走了不同渲染路径
  identityMarker: {                             // 独立于解析规则的身份判定(标题包含关键词)——
    type: 'title-contains',                     // 用来分辨「源本身错了」(改版/重定向到别的站)
    value: 'Newsroom',                          // 和「规则坏了」(还是这个站,选择器过期了)
  },
  entryTimeoutMs: 12000,                        // 入口 fetch 独立超时(可选;传了必须是有限正数毫秒)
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

通知失败(比如 webhook 一时不可达)只会被记日志,**不会**回滚已经发布的规则或已经写下
的事件终态——通知是"告诉人类发生了什么",不是发布事务的一部分,失败重试的是下一次
自愈尝试,不是这一次已经成功的发布。

## 摘要回源(隐藏成本,默认关闭)

列表卡片经常没有摘要,这种条目的 `summary` 字段会降级成 `title`。如果你的下游需要读到
真摘要(相关性判断/排序/展示),可以打开摘要回源——对 `summary === title` 的 fresh 条目
逐条回源抓文章页,尝试从 `<meta name="description">` / `og:description` / 首个正文段落
里提摘要:

```js
const items = await runMonitor([contract], { stateDir: './state', enrichSummaries: true });
```

**默认是 `false`**。这是刻意的:一旦开启,L0 命中的那一轮不再只有"一次入口请求"这么
便宜——每个待补摘要的 fresh 条目都会多一次真实网络往返(并发 ≤3、单条最多 8s、总预算
并入站点整体 35s 预算,不会让某一站拖慢整体节奏太多,但延迟是真实存在的)。这条回源
请求走的是与 L1 内容探针相同的安全边界(`content_probe.mjs` 的 `safeFetchFollowRedirects`——
仅 `https:`、拒绝私网/localhost/IP 字面量、重定向逐跳重新校验),不会因为开了这个开关
就绕过 SSRF 防护,但**会**给 L0 命中路径引入之前没有的失败面(目标站点慢、挂、被墙)——
拿不到摘要时 fail-open,保持 title 降级,不影响条目本身产出。

## 状态目录运维

`cfg.stateDir`(默认 `./state`)下的内容:

| 路径 | 内容 | 需要备份吗 |
|---|---|---|
| `parser-rules.json` | 各站当前生效规则 + 上一版(`prev`,供 `rollbackSite` 用) | 建议备份——丢了就得从 seedRules 重新走一轮治愈 |
| `parser-heal-queue.json` | 治愈/观测事件队列(pending/healed/acked/failed) | 建议备份,丢了会丢失待治愈事件和历史治愈记录 |
| `heal-snapshots/` | 触发治愈/观测事件时的原始 HTML 快照(每站最近 5 份,按 mtime 淘汰) | 可不备份,是治愈过程的输入留痕,丢了只影响"事后能不能复查这次失效长什么样" |
| `heal-regression/` | 每站每 layoutId 最近几份历史条目快照,治愈发布前的回归重放用 | 建议备份——丢了新规则会失去"不能引入历史回归"这道验证闸的记忆 |
| `.heal.lock` | 治愈进程锁(pid + 时间戳 + 随机 owner token) | 不要备份/不要手工创建;正常运行时是短生命周期文件 |

**单进程假设**:`healPendingEvents` 假设同一时间只有一个进程在跑(cron 调度不重叠)。
真出现多进程并发(部署失误、cron 卡住导致重叠触发)时,`.heal.lock` 兜底:锁用独占
创建(`wx`)原子获取;一个进程持锁运行期间,另一个进程发现锁存在且未超时(10 分钟)
会直接跳过本轮、不动任何状态,只打一条告警日志。持锁进程每处理完一个事件会刷新锁的
时间戳(心跳),所以合法的长时间运行不会被误判;超过 10 分钟**无心跳**的锁才视为
陈死进程(崩溃/被 kill 未走到清理),新进程会抢占。释放和心跳都校验锁内的随机
owner token——迟到的旧持有者不会误删或偷回抢占者的锁。这套 lockfile 只在
**默认真实磁盘 I/O** 下生效——测试或你自己注入
`readStateFn`/`writeStateFn`(比如指向数据库而不是文件系统)时天然跳过,你需要自己
处理并发语义。`runMonitor` 没有等价的进程级锁——它假设多站是同一进程内的并发
(`Promise.all`),不是跨进程并发;如果你把采集也拆成多进程跑,需要自己加锁。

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
  normalizeContracts,     // 契约数组/映射 → 统一数组(顺带查 id 唯一性)
  validateContract,       // 契约形状校验(runMonitor/healPendingEvents 入口自动调用)
} from 'autoheal-parser';

import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';
```

### API 参考表

失败语义统一约定:**L0/L1/采集编排(runMonitor)是 fail-open**——单站/单条目失败只记
日志、不影响其他站,函数本身不抛;**契约校验(validateContract,及 runMonitor/
healPendingEvents 入口处的校验)、rollbackSite 是 fail-loud**——配置错误或前置条件
不满足直接 `throw`,不静默吞掉。

| 函数 | 参数 | 返回 | 失败语义 |
|---|---|---|---|
| `runMonitor(contracts, cfg?, deps?)` | `contracts`: 数组或 id→契约映射。`cfg`: `{lookbackHours=36, stateDir='./state', enrichSummaries=false}`。`deps`: `{fetchFn, callLLMFn, nowFn, readStateFn, writeStateFn}`,均可选 | `Promise<Array<{title,url,publishedAt,summary,source}>>`(所有站 fresh 条目拼接) | 契约形状不合法(如 `articlePathRule` 不是 `RegExp`)、`id` 重复 → 入口直接 `throw`,不碰任何状态文件。单站运行时故障(网络/解析/L1)→ fail-open,该站返回空数组,不影响其他站,不抛 |
| `healPendingEvents(contracts, cfg?, deps?)` | 同上,外加 `deps.notifyFn` | `Promise<{processed,healed,failed,retrying,skipped,lockSkipped?}>` | 契约形状不合法 → 入口直接 `throw`(先于拿锁/碰状态文件)。运行时:单事件处理异常按失败重试计入 `retrying`/`failed`,函数本身不抛;若检测到另一进程持有未超时的 `.heal.lock`,直接跳过本轮(`lockSkipped:true`),不动任何状态 |
| `validateParsedItems(rawItems, contract, opts?)` | `rawItems`: 解析器原始产出。`contract`: `{articleOrigins,articlePathRule,source}`。`opts.now` 可选 | `{items, verdict:'ok'\|'empty'\|'invalid', reasons}` | 纯函数,不抛。`rawItems` 空 → `verdict:'empty'`(合法状态,非故障);全部条目都不合法 → `verdict:'invalid'`;超出扫描上限(1000 条,防病态页面的宽松兜底)或产出上限(10 条,按 `publishedAt` 降序排序后再截断)的条目记入 `reasons`,不影响其余条目 |
| `extractByLLM(html, contract, opts?)` | `opts`: `{deadline=20000, fetchFn, callLLMFn, nowFn}` | `Promise<{items, verdict, reasons}>` | 不抛。`callLLMFn` 未传/deadline 耗尽/LLM 调用失败/JSON 解析失败 → 均返回 `verdict:'empty'` 或 `'invalid'` 并在 `reasons[0].reason` 说明原因,绝不抛出 |
| `getStatus(contracts, cfg?, deps?)` | 同 `runMonitor` | `Promise<{sites, queue, regression}>`——各站规则版本/layoutId/是否有 prev/最近治愈时间;队列各状态计数;各站回归归档 layout 数 | 只读,不抛(内部读文件失败按空状态处理) |
| `rollbackSite(siteId, cfg?, deps?)` | `siteId`: string | `Promise<{siteId, fromVersion, toVersion}>` | 该站没有 `prev`(从未成功治愈过,或已经回滚过一次)→ `throw`。回滚后 `prev` 被清空,只能回滚一步,没有多级历史 |
| `validateContract(contract)` | `contract`: 单个契约 object | `true` | 任一必填字段缺失/类型不对 → `throw new Error`,错误信息带 contract id + 字段名 + 期望类型 + 实际值 |

## License

MIT © 2026 Naples
