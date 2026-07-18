# 运行模式与可选能力

## 采集与治愈分开调度

`runMonitor` 是高频采集入口，优先运行 L0；L0 失败且配置了 LLM 时，尝试 L1，并记录待治愈事件。

`healPendingEvents` 是独立的低频任务，消费待治愈事件，生成并验证候选规则。两者必须使用相同的契约集合和 `stateDir`。

```js
import { runMonitor, healPendingEvents } from 'autoheal-parser';
import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';

const cfg = { stateDir: './state' };
const deps = { callLLMFn: createDeepSeekLLM() };

const items = await runMonitor(contracts, cfg, deps);
const summary = await healPendingEvents(contracts, cfg, deps);
```

如果采集和治愈分别使用不同的状态目录，治愈任务将看不到采集积累的事件。

## 纯 L0 模式

`callLLMFn` 不是必填参数：

```js
const items = await runMonitor(contracts, { stateDir: './state' });
```

在这种模式下，规则有效时会正常产出结果；规则失效时只记录告警，不进入 L1，也不写入自愈队列。这是显式的降级语义，不会假装已经安排了无法执行的治愈任务。

## 接入 LLM

项目内置 DeepSeek 参考适配器：

```js
import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';

const deps = {
  callLLMFn: createDeepSeekLLM(),
};
```

默认读取 `DEEPSEEK_API_KEY`。`AUTOHEAL_LLM_BASE` 和 `AUTOHEAL_LLM_MODEL` 可覆盖接口地址和模型。

也可以接入其他供应商。`callLLMFn` 的签名为：

```ts
(system, user, maxTokens, opts) => Promise<string>
```

适配器只负责完成一次模型调用。重试、供应商降级和密钥管理应由调用方决定。

## 通知

L2 自愈成功、失败或需要人工介入时，会调用 `notifyFn(message)`。缺省行为是写日志。

```js
const notifyFn = async message => {
  await fetch('https://your-webhook.example.com/hook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: message }),
  });
};

await healPendingEvents(contracts, cfg, {
  callLLMFn: createDeepSeekLLM(),
  notifyFn,
});
```

通知不是发布事务的一部分。通知失败只会记入日志，不会回滚已经发布的规则或已经写入的事件终态。

## 摘要回源

列表卡片没有摘要时，条目的 `summary` 会降级为 `title`。如果下游确实需要正文摘要，可以启用回源：

```js
const items = await runMonitor(contracts, {
  stateDir: './state',
  enrichSummaries: true,
});
```

该选项默认关闭。启用后，每个需要补摘要的新条目都会增加一次文章页请求，并尝试从以下位置提取摘要：

1. `<meta name="description">`
2. `og:description`
3. 第一个正文段落

请求并发不超过 3，单条最多 8 秒，并计入站点整体 35 秒预算。回源失败时会保留 `title` 降级，不影响条目产出。

回源请求使用与 L1 内容探针相同的安全边界：只允许 HTTPS，拒绝私网、localhost 和 IP 字面量，并在每次重定向后重新校验目标地址。
