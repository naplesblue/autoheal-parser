# autoheal-parser

面向少数重要网站的契约锚定、自愈 HTML 解析器，适用于博客、新闻室和 changelog 等带日期的条目流。

它用三层机制避免选择器失效后静默丢数据：

- **L0 确定性解析**：CSS 选择器与 jsdom，速度快、零调用成本，不依赖 LLM。
- **L1 限时 LLM 兜底**：L0 失败时，在绝对 deadline 内直接从 HTML 提取当轮内容。
- **L2 异步自愈**：离线生成候选规则，只有通过验证闸才发布，使下一轮恢复 L0。

没有 LLM key 也能运行纯 L0 模式；需要兜底和自愈时再接入 LLM。

## 一分钟看到真实产出

需要 Node.js 22.13 或更高版本。

```bash
git clone https://github.com/naplesblue/autoheal-parser.git
cd autoheal-parser
npm install
npm run quickstart
```

无需 API key，默认会抓取内置的 Anthropic News 示例：

```text
[quickstart] 模式: 纯 L0(未配置 LLM key)
[anthropic-news] 纯 L0 → 找到 10 条文章
  - [2026-07-14] Introducing Claude for Teachers
    https://www.anthropic.com/news/claude-for-teachers
  - [2026-07-14] Anthropic commits $10 million to Canadian AI research
    ...
```

查看或运行其他内置网站：

```bash
npm run quickstart -- --list
npm run quickstart -- --site huggingface
npm run quickstart -- --all
```

目前包含 5 条实测契约：

- `anthropic-news`
- `anthropic-engineering`
- `huggingface-blog`
- `manus-blog`
- `groq-news`

这些契约是开箱演示，不是稳定的公共 API。目标网站改版后，它们可能暂时失效；复制到自己的项目后，应由你持续维护。

## 它适合什么

**先确认目标网站是否已有 RSS 或 Atom feed。如果有，直接使用订阅源，不需要这个库。**

autoheal-parser 适合这些场景：

- 页面是服务端渲染的 HTML，不需要执行 JavaScript 就能看到条目。
- 条目包含可提取的日期，文章 URL 具有稳定的路径模式。
- 你只关心少数网站，并计划长期监控它们。
- 你愿意用一份显式契约定义“什么才是正确结果”。

它不是“输入任意 URL 就能抓取”的通用爬虫。契约负责声明入口、文章域名、URL 规则和字段位置；库负责确定性解析、限时兜底和规则自愈。

## 作为依赖使用

```bash
npm install autoheal-parser
```

先为目标网站编写契约，再分别调度采集和治愈：

```js
import { runMonitor, healPendingEvents } from 'autoheal-parser';
import { createDeepSeekLLM } from 'autoheal-parser/adapters/deepseek';
import { contract } from './contracts/example-news.mjs';

const contracts = [contract];
const cfg = { stateDir: './state' };
const deps = { callLLMFn: createDeepSeekLLM() };

// 高频运行，例如每 5 分钟一次。
const items = await runMonitor(contracts, cfg, deps);

// 独立低频运行，例如每小时一次。
const summary = await healPendingEvents(contracts, cfg, deps);
```

两次调用必须使用相同的 `contracts` 和 `cfg.stateDir`。采集会把失效事件写入状态目录，治愈任务再消费这些事件。

不传 `callLLMFn` 时，L0 仍能正常工作；规则失效后只告警，不进入 L1 或 L2：

```js
const items = await runMonitor(contracts, { stateDir: './state' });
```

完整示例见：

- [`examples/quickstart.mjs`](examples/quickstart.mjs)：采集和内置网站演示。
- [`examples/heal.mjs`](examples/heal.mjs)：治愈、状态查询和规则回滚。
- [`examples/contracts/`](examples/contracts/)：5 条完整网站契约。

## 工作流程

```text
contract
   │
   ▼
L0 规则解析 ──成功──▶ items
   │失败
   ▼
L1 限时提取 ────────▶ 当轮 items
   │记录失效事件
   ▼
L2 异步自愈 ──验证通过──▶ 发布新规则，下一轮恢复 L0
```

L2 不会直接信任 LLM 给出的选择器。候选规则需要经过召回率、标题对齐、URL 契约和历史回归重放等验证，全部通过后才会写入状态。

## 文档

- [契约编写与适配判断](docs/contracts.md)
- [运行模式与可选能力](docs/usage.md)
- [状态目录与运维](docs/operations.md)
- [测试与变异靶场](docs/testing.md)
- [API 参考](docs/api.md)
- [设计原理与状态机](docs/design.md)

## 重要边界

- **不执行 JavaScript**：纯客户端渲染的页面不适用。
- **不处理反爬机制**：验证码、登录态和 IP 限流不在项目范围内。
- **不做增量翻页**：每轮只解析入口页当前返回的 HTML。
- **日期格式有限**：支持 ISO 日期和英文月份写法，不支持相对日期或中文月份。
- **契约仍需维护**：域名迁移、品牌变更等源级变化不会自动修复。

更完整的限制和安全边界见[设计文档](docs/design.md)。

## 来源声明

autoheal-parser 是从一条生产管线中抽取的组件。生产管线仍在持续演化，本仓库维护的是相对稳定的独立版本，并非逐提交同步的镜像。

## License

MIT © 2026 Naples
