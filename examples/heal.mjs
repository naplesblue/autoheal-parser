#!/usr/bin/env node
/**
 * heal.mjs — L2 治愈消费示例(设计给 cron 独立于采集节奏调度)
 *
 * runMonitor(L0→L1)与 healPendingEvents(L2)是两个独立节奏的步骤,故意不耦合在同一次
 * 调用里:采集要高频跑(分钟级),治愈没必要——失效的站点排队等治愈,不影响其他站继续
 * 采集。生产用法通常是两条 cron(schedule 写法避开注释里的 星/斜杠 组合,实际配置时
 * 换成标准 cron 表达式即可):
 *
 *   每 5 分钟一次   node examples/quickstart.mjs(或你自己的采集脚本,循环调 runMonitor)
 *   每小时一次      node examples/heal.mjs(跑一次治愈消费,读同一份 cfg.stateDir)
 *
 * 跑一次:
 *   DEEPSEEK_API_KEY=sk-xxx node examples/heal.mjs
 *
 * 没有 DEEPSEEK_API_KEY 时 healPendingEvents 仍会跑,但每个到期的 pending 事件都会
 * 因为 no_llm_configured 走一次失败重试(见 README「无 LLM 降级档」)——这个脚本本身
 * 不会因此报错,只是治愈不会真正发生,如实体现在 summary.retrying 里。
 */
import { healPendingEvents, getStatus, rollbackSite } from '../src/index.mjs';
import { createDeepSeekLLM } from '../adapters/deepseek.mjs';
import { contract as anthropicNews } from './contracts/anthropic-news.mjs';

const STATE_DIR = './state'; // 必须与采集(runMonitor)用的是同一份 cfg.stateDir

async function main() {
  const contracts = [anthropicNews]; // 生产用法:这里放你监控的全部契约,须与采集侧一致
  const hasKey = !!process.env.DEEPSEEK_API_KEY;
  const deps = hasKey ? { callLLMFn: createDeepSeekLLM() } : {};

  // 接一个真实告警渠道只需要几行(见 README「通知」);这里只打印,方便本地跑着看
  deps.notifyFn = async (message) => {
    console.log(`[notify] ${message}`);
  };

  console.log(`[heal] 模式: ${hasKey ? 'L2 治愈已启用(已配置 DEEPSEEK_API_KEY)' : '无 LLM key,到期事件会如实重试失败'}`);

  const summary = await healPendingEvents(contracts, { stateDir: STATE_DIR }, deps);
  console.log('[heal] 本轮消费结果:', summary);

  const status = await getStatus(contracts, { stateDir: STATE_DIR }, deps);
  console.log('[heal] 各站现状(规则版本/队列计数/回归归档):');
  console.log(JSON.stringify(status, null, 2));

  // ── rollbackSite 示例(默认注释掉,不要在没有人工确认的情况下自动跑) ──
  // 治愈发布的新规则如果后续被发现有问题(比如产出了错误的文章列表),可以回滚到
  // 发布前的上一版规则(prev)——只能回滚一步,没有多级历史:
  //
  //   const result = await rollbackSite('anthropic-news', { stateDir: STATE_DIR }, deps);
  //   console.log(`[heal] 已回滚 ${result.siteId}: v${result.fromVersion} → v${result.toVersion}`);
  //
  // 什么时候手动跑:看到 getStatus() 里某站 hasPrev=true 且怀疑最近一次治愈把规则改坏了。
}

main().catch((e) => {
  console.error('[heal] 未预期异常:', e);
  process.exit(1);
});
