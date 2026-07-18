# 状态目录与运维

`cfg.stateDir` 默认为 `./state`。采集和治愈任务必须共享同一个状态目录。

## 目录内容

| 路径 | 内容 | 备份建议 |
|---|---|---|
| `parser-rules.json` | 各站当前规则及上一版 `prev` | 建议备份；丢失后将从 `seedRules` 重新开始。 |
| `parser-heal-queue.json` | 待处理和已完成的治愈、观测事件 | 建议备份；丢失后会失去待治愈事件和历史记录。 |
| `heal-snapshots/` | 触发事件时的原始 HTML，每站保留最近 5 份 | 可以不备份；主要用于事后复查。 |
| `heal-regression/` | 按站点和 `layoutId` 保存的历史条目快照 | 建议备份；发布前的回归重放依赖它。 |
| `.heal.lock` | 治愈进程锁，包含 PID、时间戳和随机 owner token | 不要备份，也不要手工创建。 |

## 单进程治愈假设

`healPendingEvents` 假设同一时间只有一个治愈进程运行。正常部署时，应让 cron 或其他调度器避免任务重叠。

默认文件系统实现使用 `.heal.lock` 防止意外并发：

- 通过 `wx` 独占创建原子获取锁。
- 发现未超时的现有锁时，本轮直接返回 `lockSkipped: true`，不修改状态。
- 持锁进程每处理完一个事件都会刷新心跳。
- 连续 10 分钟没有心跳的锁才会被视为陈旧锁。
- 心跳和释放操作都校验随机 owner token，旧进程无法删除新持有者的锁。

这套锁只在使用默认真实磁盘 I/O 时生效。如果注入 `readStateFn` 或 `writeStateFn`，例如把状态存入数据库，调用方需要自行实现并发控制。

`runMonitor` 没有跨进程锁。它支持同一进程内通过 `Promise.all` 并发采集多个网站；如果多个进程同时写入同一个状态目录，需要由调用方协调。

## 回滚

成功治愈后，上一版规则保存在 `prev` 中。可以回滚一次：

```js
import { rollbackSite } from 'autoheal-parser';

const result = await rollbackSite('example-news', {
  stateDir: './state',
});
```

回滚后 `prev` 会被清空。项目不保存多级规则历史。

## 状态查询

```js
import { getStatus } from 'autoheal-parser';

const status = await getStatus(contracts, {
  stateDir: './state',
});
```

返回结果包含各站规则版本、`layoutId`、上一版是否存在、最近治愈时间、队列状态计数和回归归档概况。

## 备份与恢复建议

- 至少备份 `parser-rules.json`、`parser-heal-queue.json` 和 `heal-regression/`。
- 不要复制运行中的 `.heal.lock`。
- 恢复时应整体恢复同一时间点的状态，避免规则版本与回归快照不一致。
- 如果只恢复 `seedRules`，系统仍可运行，但会失去历史治愈结果和回归记忆。
