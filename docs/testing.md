# 测试与变异靶场

## 单元与集成测试

```bash
npm test
```

测试覆盖配置校验、L0 解析、L1 提取、L2 治愈、状态读写、锁、回滚和安全边界。

## 真实网站冒烟测试

```bash
node bench/parser_bench.mjs --smoke all
```

该命令会对 5 条内置契约进行真实网络请求，验证当前页面仍能通过 L0 解析。由于它依赖第三方网站，网络故障或目标站改版都可能导致失败。

也可以通过 quickstart 快速检查：

```bash
npm run quickstart -- --all
```

## 变异靶场

`bench/mutation_bench/` 用于验证自愈能力，不等同于固定断言的单元测试。

```bash
node bench/parser_bench.mjs --mutations
node bench/parser_bench.mjs
```

第一条命令只运行改版变异；第二条同时运行真实网站冒烟测试和变异靶场。变异测试需要配置 `DEEPSEEK_API_KEY`，未配置时会明确跳过。

靶场会对合成页面施加 7 类变化，包括 class 改名、增加容器、日期格式变化、标题标签变化、列表结构变化、推荐链接噪声以及字段和路径结构变化。每种变化依次执行：

1. 确认旧规则是否失效。
2. 使用 L1 生成当轮基线。
3. 运行 L2 治愈。
4. 使用新规则重跑并与预期结果比较。

## 结果含义

| 结果 | 含义 |
|---|---|
| `seed-survived` | 旧规则仍然有效，不需要治愈。 |
| `healed-correct` | 治愈成功，新规则的 URL 集合与预期完全一致。 |
| `healed-wrong` | 新规则被发布，但产出与预期不一致，表示验证闸存在漏洞。 |
| `contract-blocked` | 页面变化不再满足原契约，需要人工修改契约。 |
| `rejected` | 候选规则未通过召回率、标题对齐或回归重放验证。 |
| `no-baseline` | L1 未能生成有效基线，无法计算召回率或进入治愈。 |

`healed-wrong` 理论上不应出现。一旦出现，应视为验证机制回归，而不是普通的站点抓取失败。
