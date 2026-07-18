# autoheal-parser 设计文档

> 契约锚定、三层保证的自愈 HTML 解析器。本文档描述架构决策与工程理由，不是 API 参考。
> 使用方式见根目录 README，完整接口见 [`docs/api.md`](api.md)。

## 0. 一句话架构

**契约先行，站点=数据，解析=jsdom 选择器引擎，解析健康≠有新文章，规则=seed+override 两层状态，治愈=部署后独立步骤。**
LLM 只产「选择器+字段映射」数据，永不产可执行代码；一切 LLM 产物过硬验证闸才生效。

---

## 1. 契约（Phase 0，阻断项）

契约描述「入口去哪抓、文章跨不跨域、身份怎么认、初始规则长什么样」：

```json
{
  "id": "example-blog",
  "entryOrigin": "https://www.example.com",
  "entryPath": "/news",
  "articleOrigins": ["https://www.example.com"],
  "articlePathRule": "/news/<slug>",
  "fetchMethod": "plain-fetch",
  "uaContract": "Mozilla/5.0 (Macintosh; ...)",
  "identityMarker": { "type": "title-contains", "value": "Newsroom" },
  "entryTimeoutMs": 12000
}
```

`entryPath` 必须是以单个 `/` 开头的站内绝对路径（根路径写 `/`），禁止协议相对路径
（`//other.example/...`）或其他可能把入口请求导向 `entryOrigin` 之外的写法；发请求前还会
再次校验最终 URL 的 origin。

- **identityMarker 独立于解析规则**（用 `<title>`/固定 meta，不用文章选择器）——这是「源错了」
  与「规则坏了」的分界线（见 §3 故障分类树）。
- **summary 可选**：列表源无摘要时降级 `summary = title`。
- entryOrigin 与 articleOrigins 允许不同 origin（常见于品牌迁移/CDN 分离场景）——身份校验
  只锚定 entryOrigin，文章 URL 校验走独立的 articleOrigins 白名单，两者是两道独立的闸。

## 2. 分层与保证

| 层 | 时机 | 保证 | 用什么 |
|---|---|---|---|
| L0 确定性解析 | 每轮，关键路径 | 免费、毫秒级 | jsdom 选择器引擎 + 当前规则 |
| L1 限时兜底直抽 | L0 **解析级硬失败**时，当轮 | 内容不断供；绝对 deadline（默认 20s） | 调用方注入的 callLLMFn |
| L2 规则自愈 | 部署后独立步骤 | 修复 L0，下轮恢复免费路径 | 调用方注入的 callLLMFn |

两层保证拆分是本设计的核心：L0 与 L1 保证「当轮不断供」，L2 保证「长期免费路径能自我修复」。
两者解耦——L1 失败不影响 L0 已产出的部分，L2 失败也不影响当轮已经拿到的 L1 兜底结果。

## 3. 故障分类树

```
入口 fetch(独立超时,AbortSignal)
  ├─ HTTP 失败 / 最终 origin ∉ entryOrigin / identityMarker 消失
  │    → [SOURCE-DISCOVERY-FAIL]:源身份异常,绝不进 L1/L2(防治愈错误页面),只告警+观察
  └─ 身份正常 ↓
     validateParsedItems(L0 产物)       ← 解析器健康判定
       ├─ invalid/empty → 解析级硬失败 → 当轮 L1 + 入 heal 队列
       └─ ok ↓
          filterFreshItems(lookbackHours) ← 本轮候选筛选
            ├─ 有新文章 → 正常产出
            └─ 空 → **健康状态,合法返回 []**(低频站点常态,不触发任何治愈)
```

- **「解析健康」与「有没有新文章」是两个正交判定**：`validateParsedItems()` 只验结构/URL/
  标题/**日期可解析**；`filterFreshItems()` 才做时间窗筛选。全陈旧 ≠ 故障。
- **无 LLM 降级档**：未注入 `callLLMFn` 时，L0 全变体失败会直接判定失败并告警，**不**升级到
  L1、**不**入队——这是刻意设计，不是缺陷：没有 LLM key 就没有能力做自愈，与其假装排队等修复，
  不如如实告诉调用方「这一轮这个站没有产出，原因是解析失败」。
- SOURCE-DISCOVERY-FAIL 与「身份正常但选择器失效」的边界，是本设计相对早期版本的核心修正：
  前者是源本身出了问题（站点改版/重定向到完全不同的内容），把它误判为「规则坏了」并尝试自愈，
  会让 LLM 在错误的页面（如验证码页、404 页）上提议规则，产出的候选规则要么验证不通过（浪费一次
  LLM 调用），要么更危险地通过了验证但学到了错误的结构。用独立于解析规则的 identityMarker 做
  身份判定，把这两类故障从源头切开。

## 4. 输出契约（两函数，三层共用）

```js
validateParsedItems(rawItems, contract) → { items, verdict: ok|empty|invalid, reasons[] }
// 字段形状(title/url/publishedAt;summary 可选降级=title)
// URL:new URL() 规范化、去重、url.origin ∈ articleOrigins(精确等值)、path 满足 articlePathRule
// 标题非空 4-200;日期【可解析、不超未来 24h】——不做相对 now 的新鲜判定
// 数量上限(单站单轮 ≤10)

filterFreshItems(items, lookbackHours) → items
// 时间窗筛选;空 = 合法。日期正确性已在 validate 层拦死,不下放给这一层
```

这两个函数是三层（L0/L1/L2 验证集）共用的唯一裁判——L0 的规则解析、L1 的 LLM 直抽、
L2 的候选规则验证，产出的 rawItems 形状完全一致，都过同一套契约校验。这保证了「解析器健康」
的定义在全系统内只有一处实现，不会出现 L0 和 L1 对「什么算合法条目」有不同理解的情况。

## 5. 解析引擎（L0）

- 规则 = CSS 选择器 + 字段映射（纯数据），jsdom 执行；
- 输入截 200KB，jsdom try 包裹，坏 HTML 不抛，返回空 rawItems；
- 相对 href 按 baseUrl（入口最终 URL）解析为绝对；无 baseUrl 保持旧行为；
- 日期识别 ISO 优先，兼容英文月份写法并手工归一为 ISO（不经 `Date.parse`→`toISOString`
  往返，那条路径按本地时区解析再转 UTC，东八区一类时区会整体回退一天）。

## 6. LLM 调用契约（L1/L2 都走同一形状）

```js
callLLMFn(system, user, maxTokens, opts) → Promise<string>
// opts: { jsonMode?: boolean, signal?: AbortSignal, maxOutputTokens?: number }
```

核心流程不绑定任何 LLM 供应商，`callLLMFn` 完全由调用方注入；项目只提供
`adapters/deepseek.mjs` 作为参考实现。这个接口刻意做得很薄——不含重试、不含 fallback、不含 provider 路由——
因为重试策略属于调用方（L1 有 deadline 语义，L2 有指数退避语义，两者的「失败了怎么办」
完全不同，不该被适配器层的通用重试逻辑掩盖）。

- L1：使用 jsonMode，maxOutputTokens 为 2000；deadline 覆盖「调用+JSON 解析+URL 回测」全程；
- L2：非关键路径，允许调用方注入的 callLLMFn 自带重试（那是调用方策略，库不关心）。

## 7. L2 治愈流程与验证集

队列事件：

```json
{ "eventId": "...", "type": "heal|observe", "siteId": "...", "htmlSha256": "...",
  "snapshotPath": "...", "baseRuleVersion": 3, "baselineItems": [...],
  "reason": "...", "attempts": 0, "nextRetryAt": "...", "status": "pending|healed|failed|acked" }
```

- **type=observe**（软异常/L1 超时无基线）：只记录+告警，**不自动治愈**；
- **type=heal**（有非空 L1 baselineItems）：允许自动验证发布；

**验证集（冻结语义，不阻碍真改版自愈）**：
1. 失败快照上新规则解析 → `validateParsedItems` verdict=ok；
2. 对齐指标：以 baselineItems 为分母 **recall ≥80%**，零出契约 excludeHrefs；
3. **标题对齐（方向性判别）**：候选标题必须等于基线标题，或是基线的干净子集——候选
   ⊋ 基线（如把日期和标题粘连在一起当 title）判定为不对齐，即使 URL recall 全过也拒绝
   发布。这条规则是从一次真实翻车里补上的：LLM 提议的规则技术上「能跑」（选择器命中、
   URL 全部正确），但产出的标题被污染了，双向包含判断会误放行，必须做方向性判断；
4. **只有同 layoutId 世代的历史快照参与回归重放，防过拟合**：每次治愈成功后，新的
   （快照， 期望 URL 集合）会归档进这个 layoutId 世代的回归集；真改版触发的新一轮治愈，
   新规则**不会**被旧 layoutId 世代的快照否决——旧世代随着新 layoutId 的产生而在后续
   治愈中逐步让位（每站最多保留 2 个 layoutId 世代、每世代最多 5 份快照），这样冻结验证
   既能防止规则退化成只认某几个具体 slug 的过拟合硬编码，又不会在网站真的改版时把自己
   锁死在旧结构上；
5. should-NOT-match 用例（导航/标签/分页 URL，契约里 seedRules 的 excludeHrefs 列举）
   不得出现在候选产出中。

写回：临时文件+rename 原子落盘；写前 CAS 校验 baseRuleVersion，不一致拒绝覆盖、事件作废；
成功后发通知（ack）；同 htmlSha256 去重；同站 ≤3 次治愈尝试/天，attempts 指数退避
（`[1h, 4h, 16h]`）；一周内 >2 次治愈成功 → 升级告警（站点可能进入不稳定改版周期，建议人工介入）。

## 8. URL 回测安全边界（L1 内容探针）

`new URL()` 解析；仅 `https:`；禁 IP 字面量（含 IPv6）/localhost/`*.local`；受控跟随重定向
（自己手动循环，最多 3 跳，每跳落地前重新校验安全边界，不用 fetch 的隐式 `redirect: 'follow'`）；
判定标准 = 「受控重定向后最终 2xx + text/html + Readability textContent ≥200 字符」；
单请求超时、并入总 deadline 预算、并发 ≤3。

## 9. 状态分层

- 契约（含 seedRules）由调用方提供；`examples/contracts/` 中的内置契约仅用于开箱演示，不是稳定的公共 API；
- 运行时 override 存在 `cfg.stateDir` 派生的 `parser-rules.json`，缺失/损坏/版本不兼容 →
  自动回退契约的 seedRules + 告警；
- 快照按 htmlSha256 命名，保留最近 5 份/站；回归归档（冻结期望）独立于快照，按
  layoutId 世代分组。

## 10. 状态机（单个治愈事件）

```
pending ──(验证全过)──▶ healed ──(通知成功)──▶ acked
   │
   ├─(验证失败,attempts<3)──▶ pending(nextRetryAt = now + backoff[attempts])
   │
   └─(验证失败,attempts>=3 / CAS 冲突 / 未知契约 / 空 baseline)──▶ failed(终态,通知)
```

`type=observe` 事件永远停留在初始状态，不参与这个状态机——它存在的意义是让「L0 坏了但
L1 也没能拿到基线」这类情况可见（通过 `getStatus()` 查询），而不是被自动处理。

## 11. 技术债清单（如实）

- 契约由调用方全权负责维护；库本身不做任何「猜契约」的启发式（比如自动发现 RSS/自动推断
  选择器）——这是设计边界，不是待办；
- 状态文件读写是「按路径读写整个文件内容」的粗粒度抽象，契约或事件数量达到需要增量更新/
  索引的规模（数百个站点级别）时需要换存储层，当前设计只面向「你在乎的少数站点」这个规模；
- 回归归档的世代淘汰策略（每站 2 世代、每世代 5 份）是经验值，没有做成可配置项；
- 内容探针的 SSRF 边界基于 hostname 字符串判断（IP 字面量/私网段/localhost），不做 DNS
  解析后二次校验——理论上存在「域名解析到内网」的 DNS rebinding 类风险，当前版本未覆盖。
