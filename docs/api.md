# API 参考

## 导出

```js
import {
  applyRuleVariants,
  validateParsedItems,
  filterFreshItems,
  probeReadable,
  extractByLLM,
  runMonitor,
  healPendingEvents,
  rollbackSite,
  getStatus,
  generateLayoutId,
  computeBackoffMs,
  regressionIndexPath,
  regressionHtmlPath,
  safeParseJSON,
  resolveStatePaths,
  normalizeContracts,
  validateContract,
} from 'autoheal-parser';

import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';
```

## 失败语义

- L0、L1 和 `runMonitor` 采用 fail-open：单个网站或条目失败只记录日志，不影响其他网站。
- `validateContract`、`runMonitor` 与 `healPendingEvents` 的入口配置校验采用 fail-loud：配置错误会直接抛出异常，而且不会修改状态。
- `rollbackSite` 在缺少可回滚版本时直接抛出异常。

## 主要函数

### `runMonitor(contracts, cfg?, deps?)`

运行一次 L0 → L1 采集流程，并返回所有网站的新鲜条目。

```ts
Promise<Array<{
  title: string;
  url: string;
  publishedAt: string;
  summary: string;
  source: string;
}>>
```

`cfg` 支持：

- `lookbackHours`：新鲜度窗口，默认 `36`。
- `stateDir`：状态目录，默认 `./state`。
- `enrichSummaries`：是否回源补摘要，默认 `false`。

`deps` 可注入 `fetchFn`、`callLLMFn`、`nowFn`、`readStateFn` 和 `writeStateFn`。

契约不合法或 ID 重复时，函数在执行前抛出异常。单站网络、解析或 L1 故障时，该站返回空结果，不影响其他网站。

### `healPendingEvents(contracts, cfg?, deps?)`

消费治愈队列并尝试发布通过验证的候选规则。

```ts
Promise<{
  processed: number;
  healed: number;
  failed: number;
  retrying: number;
  skipped: number;
  lockSkipped?: boolean;
}>
```

参数与 `runMonitor` 相同，另外支持 `deps.notifyFn`。单个事件异常会计入 `retrying` 或 `failed`；检测到另一个有效治愈锁时，返回 `lockSkipped: true`。

### `validateParsedItems(rawItems, contract, opts?)`

校验原始条目的结构、URL、字段和数量。

```ts
{
  items: Array<Item>;
  verdict: 'ok' | 'empty' | 'invalid';
  reasons: Array<object>;
}
```

这是纯函数，不抛出异常。原始结果为空时返回 `empty`；全部条目不合法时返回 `invalid`。最多扫描 1000 条原始结果，按发布时间降序后最多产出 10 条。

### `extractByLLM(html, contract, opts?)`

在 deadline 内让 LLM 直接从 HTML 提取条目。`opts` 支持 `deadline`、`fetchFn`、`callLLMFn` 和 `nowFn`，deadline 默认 20 秒。

模型未配置、超时、调用失败或 JSON 解析失败时，函数返回 `empty` 或 `invalid`，并在 `reasons` 中记录原因，不抛出异常。

### `getStatus(contracts, cfg?, deps?)`

只读查询规则、队列和回归归档状态。内部状态读取失败时按空状态处理，不抛出异常。

### `rollbackSite(siteId, cfg?, deps?)`

将指定网站回滚到上一版规则，返回：

```ts
Promise<{
  siteId: string;
  fromVersion: number;
  toVersion: number;
}>
```

没有 `prev` 时抛出异常。每次只能回滚一版，回滚后 `prev` 被清空。

### `validateContract(contract)`

验证单个契约的完整性，成功时返回 `true`。字段缺失或类型错误时抛出异常，错误信息包含契约 ID、字段名、期望类型和实际值。

## 底层函数

以下导出主要用于高级集成、调试和测试：

| 函数 | 用途 |
|---|---|
| `applyRuleVariants` | 使用规则变体执行 L0 解析。 |
| `filterFreshItems` | 根据时间窗口筛选新鲜条目。 |
| `probeReadable` | 回测文章页是否真实可读。 |
| `generateLayoutId` | 为新规则生成系统控制的 `layoutId`。 |
| `computeBackoffMs` | 计算治愈失败后的退避时间。 |
| `regressionIndexPath` | 生成回归索引路径。 |
| `regressionHtmlPath` | 生成回归 HTML 快照路径。 |
| `safeParseJSON` | 容错解析常见形变的 LLM JSON 输出。 |
| `resolveStatePaths` | 将 `stateDir` 解析为各状态文件路径。 |
| `normalizeContracts` | 将契约数组或映射统一为数组，并检查 ID 唯一性。 |

底层状态结构和验证流程见[设计文档](design.md)。
