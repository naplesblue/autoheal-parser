#!/usr/bin/env node
/**
 * quickstart.mjs — 最小可运行示例
 *
 * 跑一次 anthropic-news 契约:
 *   - 没有 DEEPSEEK_API_KEY → 纯 L0(确定性解析),解析失败只告警、不兜底
 *   - 有 DEEPSEEK_API_KEY   → L0 失败时自动走 L1 限时兜底
 *
 * 运行:
 *   node examples/quickstart.mjs
 *   DEEPSEEK_API_KEY=sk-xxx node examples/quickstart.mjs
 */
import { runMonitor } from '../src/index.mjs';
import { createDeepSeekLLM } from '../adapters/deepseek.mjs';
import { contract as anthropicNews } from './contracts/anthropic-news.mjs';

async function main() {
  const hasKey = !!process.env.DEEPSEEK_API_KEY;
  const deps = hasKey ? { callLLMFn: createDeepSeekLLM() } : {};

  console.log(`[quickstart] 契约: ${anthropicNews.id} (${anthropicNews.entryOrigin}${anthropicNews.entryPath})`);
  console.log(`[quickstart] 模式: ${hasKey ? 'L0 + L1(已配置 DEEPSEEK_API_KEY)' : '纯 L0(未配置 LLM key)'}`);

  const items = await runMonitor([anthropicNews], { lookbackHours: 24 * 30, stateDir: './state' }, deps);

  console.log(`[quickstart] 产出 ${items.length} 条:`);
  for (const item of items) {
    console.log(`  - [${item.publishedAt}] ${item.title}\n    ${item.url}`);
  }
  if (items.length === 0) {
    console.log('[quickstart] 0 条不代表出错:可能是全陈旧(超出 lookbackHours 窗口)或本轮解析失败(看上面的 [AUTOHEAL] 日志)。');
  }
}

main().catch(e => {
  console.error('[quickstart] 未预期异常:', e);
  process.exit(1);
});
