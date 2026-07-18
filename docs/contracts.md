# 契约编写与适配判断

契约是 autoheal-parser 唯一要求调用方提供的站点知识。它定义入口页、文章 URL 边界、站点身份和字段选择器，也明确规定“什么才是正确结果”。

## 先判断是否适合

如果目标网站已有 RSS 或 Atom feed，应优先使用订阅源。

适合编写契约的网站通常具备这些特征：

- 页面是服务端渲染的静态 HTML，查看源代码就能找到文章列表。
- 条目带有 ISO 日期，或 `Jul 15, 2026`、`July 17, 2026` 这类英文月份日期。
- 文章 URL 有稳定的路径模式，能够用正则表达式描述。
- 需要持续监控数月以上，值得维护一条站点契约。

以下场景通常不适合：

- 页面依赖客户端 JavaScript 渲染，原始 HTML 中没有条目。
- 只是一次性抓取，不需要长期监控。
- 页面需要登录，或存在验证码、严格的 IP 限流等反爬机制。
- 需要深度翻页和历史全量抓取。

## 完整契约示例

```js
export const contract = {
  // 站点标识。状态文件按 id 分区。
  id: 'example-news',

  // 列表页入口。entryOrigin 必须是纯 origin；entryPath 必须以单个 / 开头。
  entryOrigin: 'https://www.example.com',
  entryPath: '/news',

  // 文章 URL 允许的 origin 和 pathname。文章可以与入口跨域。
  articleOrigins: ['https://www.example.com'],
  articlePathRule: /^\/news\/[a-z0-9-]+$/,

  // 当前只支持 plain-fetch，即直接获取原始 HTML。
  fetchMethod: 'plain-fetch',
  uaContract: 'Mozilla/5.0 ...',

  // 独立于解析规则的站点身份检查，用于区分源错误和选择器失效。
  identityMarker: {
    type: 'title-contains',
    value: 'Newsroom',
  },

  // 可选；必须是有限的正数，单位为毫秒。
  entryTimeoutMs: 12000,

  // 写入输出条目的 source 字段。
  source: 'example-news',

  seedRules: {
    version: 1,
    variants: [{
      layoutId: 'example-news-v1',
      itemSelector: 'a.card[href^="/news/"]',
      excludeHrefs: ['/news', '/news/'],
      fields: {
        title: { sel: 'h3', attr: 'text' },
        url: { sel: '.', attr: 'href' },
        date: { sel: 'time', attr: 'nearest-date' },
      },
    }],
  },
};
```

## 字段约束

### 入口与文章边界

- `entryOrigin` 必须是纯 origin，不能包含路径、查询参数、片段或尾斜杠。
- `entryPath` 必须是以单个 `/` 开头的站内绝对路径；根路径写作 `/`。
- `entryPath` 解析后的 origin 必须仍等于 `entryOrigin`，不能使用协议相对路径或反斜杠绕过同源限制。
- `articleOrigins` 是文章 URL 的 origin 白名单，可以与入口域名不同。
- `articlePathRule` 匹配 URL 的 pathname，不应接受裸目录页，也不能带 `g` 或 `y` 标志。

### 站点身份

`identityMarker` 独立于条目选择器。目前使用页面标题包含指定文本的方式确认抓到的仍是目标网站。它用于区分两类故障：

- 页面已经重定向到其他来源，或入口本身发生变化。
- 页面仍属于目标网站，但条目选择器已经失效。

前者属于契约变化，需要人工处理；后者才适合进入自动治愈。

### 解析规则

- `itemSelector` 选中一篇文章对应的卡片或条目节点。
- `excludeHrefs` 精确排除完整 `href`，不是 CSS 选择器。
- 字段中的 `sel` 相对于条目节点；`.` 表示条目节点本身。
- `attr` 支持 `text`、`href` 和 `nearest-date`。
- `nearest-date` 会从相关文本中寻找最近的 ISO 日期或英文月份日期。

## 编写建议

1. 先在浏览器中确认原始 HTML 确实包含文章列表。
2. 用尽量稳定的结构属性定位条目，避免依赖随机 class 名。
3. 让 `articlePathRule` 足够严格，明确排除栏目首页和推荐链接。
4. 让 `identityMarker` 与条目选择器相互独立。
5. 使用真实页面运行 quickstart 或采集测试，再将契约投入长期监控。

可直接参考 [`examples/contracts/`](../examples/contracts/) 下的 5 条实测契约。
