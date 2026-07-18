#!/usr/bin/env node
/**
 * quickstart.mjs — 内置示例契约的小 CLI(一分钟看到真实产出)
 *
 *   npm run quickstart                         # 默认跑 anthropic-news
 *   npm run quickstart -- --site huggingface   # 跑单个站(id 或唯一子串)
 *   npm run quickstart -- --all                # 跑全部内置示例
 *   npm run quickstart -- --list               # 查看可用网站
 *
 *   - 没有 DEEPSEEK_API_KEY → 纯 L0(确定性解析),解析失败只告警、不兜底
 *   - 有 DEEPSEEK_API_KEY   → L0 失败时自动走 L1 限时兜底
 *
 * 这 5 条契约是 best-effort 的开箱示例,不是稳定公共 API——会随目标网站改版而失效;
 * 复制到自己的项目后自行维护(见 README「Bundled demos」)。
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runMonitor } from '../src/index.mjs';
import { createDeepSeekLLM } from '../adapters/deepseek.mjs';
import { contract as anthropicNews } from './contracts/anthropic-news.mjs';
import { contract as anthropicEngineering } from './contracts/anthropic-engineering.mjs';
import { contract as huggingfaceBlog } from './contracts/huggingface-blog.mjs';
import { contract as manusBlog } from './contracts/manus-blog.mjs';
import { contract as groqNews } from './contracts/groq-news.mjs';

// 首位是无参数时的默认站
export const DEMO_SITES = [anthropicNews, anthropicEngineering, huggingfaceBlog, manusBlog, groqNews];

/** 把 { site?, all? } 解析成要跑的契约列表;site 支持精确 id 或唯一子串,不认识/有歧义时抛错。 */
export function resolveTargets({ site, all } = {}) {
  if (all) return DEMO_SITES;
  if (!site) return [DEMO_SITES[0]];

  const exact = DEMO_SITES.find(c => c.id === site);
  if (exact) return [exact];

  const fuzzy = DEMO_SITES.filter(c => c.id.includes(site));
  if (fuzzy.length === 1) return fuzzy;
  if (fuzzy.length > 1) {
    throw new Error(`--site ${site} 有歧义,匹配到: ${fuzzy.map(c => c.id).join(', ')}`);
  }
  throw new Error(`不认识 --site ${site},可用: ${DEMO_SITES.map(c => c.id).join(', ')}`);
}

function printList() {
  console.log('内置示例契约(best-effort,会随目标网站改版而失效;复制到自己项目后自行维护):');
  for (const c of DEMO_SITES) {
    console.log(`  ${c.id.padEnd(24)} ${c.entryOrigin}${c.entryPath}`);
  }
}

async function runSite(site, deps, hasKey) {
  // 各站各自兜底:--all 时一个站抛错(理论上只有契约损坏会抛)不拖垮其余站
  try {
    const items = await runMonitor([site], { lookbackHours: 24 * 30, stateDir: './state' }, deps);
    const mode = hasKey ? 'L0+L1' : '纯 L0';
    if (items.length === 0) {
      console.log(`\n[${site.id}] ${mode} → 0 条(不一定是错:可能全陈旧,或本轮解析失败——看上方 [AUTOHEAL] 日志)`);
      return { id: site.id, count: 0 };
    }
    console.log(`\n[${site.id}] ${mode} → 找到 ${items.length} 条文章`);
    for (const item of items) {
      console.log(`  - [${item.publishedAt}] ${item.title}\n    ${item.url}`);
    }
    return { id: site.id, count: items.length };
  } catch (e) {
    console.error(`\n[${site.id}] 未预期异常: ${e?.message}`);
    return { id: site.id, count: 0, error: true };
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      site: { type: 'string' },
      all: { type: 'boolean' },
      list: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });

  if (values.help) {
    console.log('用法: npm run quickstart -- [--site <id|子串>] [--all] [--list]');
    printList();
    return;
  }
  if (values.list) {
    printList();
    return;
  }

  let targets;
  try {
    targets = resolveTargets(values);
  } catch (e) {
    console.error(`[quickstart] ${e.message}`);
    process.exitCode = 1;
    return;
  }

  const hasKey = !!process.env.DEEPSEEK_API_KEY;
  const deps = hasKey ? { callLLMFn: createDeepSeekLLM() } : {};
  console.log(`[quickstart] 模式: ${hasKey ? 'L0 + L1(已配置 DEEPSEEK_API_KEY)' : '纯 L0(未配置 LLM key)'}`);

  const results = [];
  for (const site of targets) {
    results.push(await runSite(site, deps, hasKey));
  }
  if (targets.length > 1) {
    const nonEmpty = results.filter(r => r.count > 0).length;
    console.log(`\n[quickstart] ${targets.length} 站跑完,${nonEmpty} 站有产出`);
  }
}

// import 本文件(如单测)不触发运行;只有直接执行时才跑 main
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => {
    console.error('[quickstart] 未预期异常:', e);
    process.exit(1);
  });
}
