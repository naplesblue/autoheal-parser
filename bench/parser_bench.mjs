#!/usr/bin/env node
/**
 * parser_bench.mjs — 自愈解析器单体测试靶场(CLI,独立于生产代码,不进任何管线)
 *
 * 建两个独立的观测面,全部复用生产代码路径(DI 注入),不写平行实现:
 *
 *   --smoke [siteId|all]
 *                采集面冒烟:对 examples/contracts/ 的 5 条真实样例契约逐站真实抓取,
 *                跑 applyRuleVariants→validateParsedItems→filterFreshItems,验证「规则
 *                解析引擎 + 契约校验」这条 L0 链路在真实站点上的实际行为(结论可能是
 *                verdict≠ok——这是靶场应该抓出来的真实信号,不是靶场本身的 bug)。
 *                不给 siteId 或给 'all' = 跑注册表里所有站;每站独立 try,一站失败
 *(网络/异常)不影响其余站继续跑。通过条件 = verdict=ok 且合法条数 ≥4(或契约显式
 *                标注的 minValid);fresh 阈值不作为通过条件,低频站 fresh=0 正常。
 *
 *   --mutations  治愈面演练:对本地 template.html 施加 7 种典型改版变异,逐个跑「L0 用旧规则
 *                验证确实需要治愈 → L1(需要 LLM key)取 baseline → L2 healPendingEvents
 *                治愈 → 用新规则重跑 L0 判卷」,每变异只跑一轮(成功率@1)。全程内存态 Map
 *                模拟状态文件,不碰真实磁盘。**需要 DEEPSEEK_API_KEY(或其他兼容 LLM adapter)
 *                才能跑,未配置时整段直接跳过并如实说明**。
 *
 * 无参数 = 两个都跑。日志前缀统一 [BENCH]。**永远 exit 0**——本脚本是观测工具,不是 CI 门禁;
 * 断言失败打 [BENCH] ❌,但不影响进程退出码,汇总里给出可读的结论行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { applyRuleVariants } from '../src/rule_parse.mjs';
import { validateParsedItems, filterFreshItems } from '../src/item_contract.mjs';
import { extractByLLM } from '../src/llm_extract.mjs';
import { healPendingEvents } from '../src/parser_heal.mjs';
import { createDeepSeekLLM } from '../adapters/deepseek.mjs';

import { BENCH_CONTRACTS, ORACLE_CONTRACT, ORACLE_SITE_ID, ORACLE_SEED_RULES, ORACLE_ITEMS } from './mutation_bench/contracts.mjs';
import { MUTATIONS } from './mutation_bench/mutations.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_PATH = path.join(ROOT, 'bench', 'mutation_bench', 'template.html');
const BENCH_STATE_DIR = path.join(ROOT, 'state'); // 只用来做「跑前后零改动」复核,靶场本身走内存态

function log(msg) {
  console.error(`[BENCH] ${msg}`);
}

// ── 生产状态目录复核:运行前后必须零改动(靶场全程走内存态 store,不该碰真实磁盘) ──
function snapshotState() {
  try {
    const st = fs.statSync(BENCH_STATE_DIR);
    return { exists: true, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, mtimeMs: null };
  }
}

function assertStateUnchanged(before) {
  const after = snapshotState();
  const ok = before.exists === after.exists && before.mtimeMs === after.mtimeMs;
  if (ok) log(`状态目录复核通过(零改动): ${path.relative(ROOT, BENCH_STATE_DIR)}`);
  else log(`❌ 状态目录疑似被改动: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
  return ok;
}

// ── 内存态存取(与 test/parser_heal_test.mjs 同款手法,绝不碰真文件) ──
function makeMemoryStore() {
  const files = new Map();
  return {
    files,
    readStateFn: async p => (files.has(p) ? files.get(p) : null),
    writeStateFn: async (p, content) => { files.set(p, content); },
  };
}

// ── 内容探针用的靶场专属 fetchFn:合成可读文章页,不打真实网络 ──────
// extractByLLM 内部会用它去 probeReadable(item.url)(真实可读性回测)。oracle 用的是
// bench/mutation_bench/contracts.mjs 里的合成域名,post-one 这些 slug 并非真实存在的文章,
// 不注入这个 fetchFn 的话真实网络请求会 404,内容探针必挂。
function makeBenchFetchFn(articleOrigin) {
  return async url => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return new Response('', { status: 400 });
    }
    if (u.origin !== articleOrigin) {
      return new Response('not found', { status: 404 });
    }
    const slug = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'article');
    const body =
      `<!doctype html><html><head><title>${slug}</title></head><body><article><h1>${slug}</h1>` +
      `<p>${'这是靶场合成的文章正文,专供内容探针(Readability)判定为可读,不代表真实内容。'.repeat(6)}</p>` +
      `</article></body></html>`;
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
}

function urlPassesContractPath(rawUrl, contract) {
  try {
    const u = new URL(rawUrl);
    return contract.articleOrigins.includes(u.origin) && contract.articlePathRule.test(u.pathname);
  } catch {
    return false;
  }
}

// ── --smoke:采集面冒烟(逐站独立 try) ─────────────────────────────
async function runSiteSmoke(siteId, contract) {
  log(`══════ 采集面冒烟: ${siteId} (${contract.entryOrigin}${contract.entryPath}) ══════`);
  const minValid = typeof contract.minValid === 'number' ? contract.minValid : 4;
  const url = `${contract.entryOrigin}${contract.entryPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), contract.entryTimeoutMs);

  let html, finalUrl;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': contract.uaContract },
      signal: controller.signal,
    });
    if (!res.ok) {
      log(`❌ 入口 HTTP ${res.status}`);
      return { siteId, ok: false };
    }
    html = await res.text();
    finalUrl = res.url || url;
  } catch (e) {
    log(`❌ 入口 fetch 失败: ${e?.message}`);
    return { siteId, ok: false };
  } finally {
    clearTimeout(timer);
  }

  let finalOrigin = null;
  try { finalOrigin = new URL(finalUrl).origin; } catch { /* ignore */ }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || '');
  const pageTitle = titleMatch ? titleMatch[1] : '';
  const identityOk =
    finalOrigin === contract.entryOrigin && pageTitle.includes(contract.identityMarker.value);
  log(`身份校验: finalOrigin=${finalOrigin} title="${pageTitle}" → ${identityOk ? 'ok' : 'FAIL(继续跑,仅供参考)'}`);

  const variantsOut = applyRuleVariants(html, contract.seedRules, { baseUrl: url });
  const rawItems = variantsOut[0]?.rawItems || [];
  const validated = validateParsedItems(rawItems, contract, { now: Date.now() });
  const fresh = filterFreshItems(validated.items, 72, Date.now());

  log(`L0 verdict=${validated.verdict} rawItems=${rawItems.length} 合法=${validated.items.length} fresh=${fresh.length}`);
  const samples = validated.items.slice(0, 3);
  if (samples.length) {
    for (const it of samples) log(`样例: ${it.title} | ${it.publishedAt} | ${it.url}`);
  } else {
    log('样例: (无合法条目)');
  }
  if (validated.reasons.length) {
    const counts = {};
    for (const r of validated.reasons) counts[r.reason] = (counts[r.reason] || 0) + 1;
    log(`拒绝原因分布: ${JSON.stringify(counts)}`);
  }

  const ok = validated.verdict === 'ok' && validated.items.length >= minValid;
  if (ok) log(`✅ 采集面冒烟通过(verdict=ok 且合法条数≥${minValid})`);
  else log(`❌ 采集面冒烟未通过(verdict=${validated.verdict}, 合法条数=${validated.items.length}, 期望 verdict=ok 且≥${minValid})`);
  return { siteId, ok, verdict: validated.verdict, validCount: validated.items.length, freshCount: fresh.length };
}

// ── --smoke [siteId|all]:逐站独立 try,一站失败不影响其余 ─────────
async function runSmokeSuite(targetSiteId) {
  const targets = !targetSiteId || targetSiteId === 'all'
    ? BENCH_CONTRACTS
    : BENCH_CONTRACTS.filter(c => c.siteId === targetSiteId);

  if (!targets.length) {
    log(`❌ --smoke: 未知 siteId "${targetSiteId}"(注册表: ${BENCH_CONTRACTS.map(c => c.siteId).join(', ')})`);
    return [];
  }

  const results = [];
  for (const { siteId, contract } of targets) {
    let outcome;
    try {
      outcome = await runSiteSmoke(siteId, contract);
    } catch (e) {
      log(`❌ [${siteId}] 未预期异常: ${e?.stack || e?.message}`);
      outcome = { siteId, ok: false };
    }
    results.push(outcome);
  }

  log('==== 采集面冒烟汇总表 ====');
  for (const r of results) {
    log(`${r.siteId.padEnd(24)} | ${r.ok ? '✅' : '❌'} | verdict=${r.verdict ?? 'n/a'} 合法=${r.validCount ?? 0} fresh=${r.freshCount ?? 0}`);
  }
  return results;
}

// ── --mutations:治愈面演练(单个变异) ───────────────────────────
async function runOneMutation(mutation, templateHtml, callLLMFn) {
  const { id, desc } = mutation;
  const now = Date.now();
  const mutatedHtml = mutation.transform(templateHtml);

  // 结构性判定:这个变异下,真实文章 URL 是否天然不可能通过 ORACLE_CONTRACT 的 articlePathRule
  // (与 LLM 具体提议什么选择器无关)。用来把「契约本身就该拒」和「治愈没治好」区分开。
  const seedOutForCheck = applyRuleVariants(mutatedHtml, ORACLE_SEED_RULES);
  const seedRawUrls = (seedOutForCheck[0]?.rawItems || []).map(i => i.url).filter(Boolean);
  const structurallyBlocked = seedRawUrls.length > 0 && !seedRawUrls.some(u => urlPassesContractPath(u, ORACLE_CONTRACT));

  const relabel = (bucket, detail) =>
    bucket === 'rejected' || bucket === 'no-baseline'
      ? (structurallyBlocked ? { id, desc, bucket: 'contract-blocked', detail } : { id, desc, bucket, detail })
      : { id, desc, bucket, detail };

  // ── 2) L0:旧(oracle seed)规则在变异后的 HTML 上应该失败,才需要治愈 ──
  const seedValidated = validateParsedItems(seedOutForCheck[0]?.rawItems || [], ORACLE_CONTRACT, { now });
  if (seedValidated.verdict === 'ok') {
    return { id, desc, bucket: 'seed-survived', detail: `旧规则仍产出 ${seedValidated.items.length} 条合法条目,未触发治愈` };
  }

  // ── 3) L1:LLM 直抽取 baseline ──
  const fetchFn = makeBenchFetchFn(ORACLE_CONTRACT.articleOrigins[0]);
  let baseline;
  try {
    baseline = await extractByLLM(mutatedHtml, ORACLE_CONTRACT, { deadline: 20_000, fetchFn, callLLMFn });
  } catch (e) {
    return relabel('no-baseline', `extractByLLM 异常: ${e?.message}`);
  }
  if (baseline.verdict !== 'ok' || baseline.items.length === 0) {
    const reason = baseline.reasons?.[0]?.reason || baseline.verdict;
    return relabel('no-baseline', `L1 baseline 为空(verdict=${baseline.verdict}, reason=${reason})`);
  }

  // ── 4) L2:真实 healPendingEvents(同一个 callLLMFn),内存态,只跑一轮 ──
  const store = makeMemoryStore();
  const snapshotPath = `/bench/mutation-${id}.html`;
  store.files.set(snapshotPath, mutatedHtml);
  const htmlSha = createHash('sha256').update(mutatedHtml, 'utf-8').digest('hex');

  const event = {
    eventId: `bench-${id}`,
    type: 'heal',
    siteId: ORACLE_SITE_ID,
    htmlSha256: htmlSha,
    snapshotPath,
    baseRuleVersion: ORACLE_SEED_RULES.version,
    fromLayoutId: ORACLE_SEED_RULES.variants[0].layoutId,
    candidateLayoutId: null,
    baselineItems: baseline.items,
    reason: 'l1_extracted',
    attempts: 0,
    nextRetryAt: new Date(now).toISOString(),
    status: 'pending',
    createdAt: new Date(now).toISOString(),
  };
  const contracts = [{ id: ORACLE_SITE_ID, ...ORACLE_CONTRACT, seedRules: ORACLE_SEED_RULES, entryOrigin: 'https://oracle-blog.test', entryPath: '/' }];
  const paths = { queuePath: '/bench/state/parser-heal-queue.json', rulesPath: '/bench/state/parser-rules.json' };
  store.files.set(paths.queuePath, JSON.stringify([event]));

  await healPendingEvents(contracts, { stateDir: '/bench/state' }, {
    nowFn: () => now,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    notifyFn: async () => {},
    callLLMFn,
  });

  const queueAfter = JSON.parse(store.files.get(paths.queuePath));
  const eventAfter = queueAfter.find(e => e.eventId === event.eventId);

  if (eventAfter.status !== 'acked' && eventAfter.status !== 'healed') {
    const reason = eventAfter.failReason || eventAfter.lastFailReason || 'unknown';
    return relabel('rejected', reason);
  }

  // ── 5) 用新规则重跑 L0,判卷:URL 集合 == oracle ──
  const rulesAfter = JSON.parse(store.files.get(paths.rulesPath) || '{}');
  const siteRules = rulesAfter[ORACLE_SITE_ID];
  const rerun = applyRuleVariants(mutatedHtml, siteRules);
  const winnerVariant = rerun.find(v => v.layoutId === eventAfter.candidateLayoutId);
  const rewinValidated = validateParsedItems(winnerVariant?.rawItems || [], ORACLE_CONTRACT, { now });
  const producedUrls = new Set(rewinValidated.items.map(i => i.url));
  const oracleUrls = new Set(ORACLE_ITEMS.map(i => i.url));
  const equal = producedUrls.size === oracleUrls.size && [...oracleUrls].every(u => producedUrls.has(u));

  if (equal) {
    return { id, desc, bucket: 'healed-correct', detail: `新 layoutId=${eventAfter.candidateLayoutId}` };
  }
  const missing = [...oracleUrls].filter(u => !producedUrls.has(u));
  const extra = [...producedUrls].filter(u => !oracleUrls.has(u));
  return { id, desc, bucket: 'healed-wrong', detail: `新 layoutId=${eventAfter.candidateLayoutId}, missing=${missing.length}, extra=${extra.length}` };
}

async function runMutationBench() {
  log('══════ 治愈面演练: 7 种变异 × LLM(L1 取基线 + L2 治愈) ══════');
  if (!process.env.DEEPSEEK_API_KEY) {
    log('⏭️  未配置 DEEPSEEK_API_KEY,跳过治愈面演练(--mutations 需要真实 LLM 才能验证 L1/L2)');
    return null;
  }
  const callLLMFn = createDeepSeekLLM();
  const templateHtml = fs.readFileSync(TEMPLATE_PATH, 'utf-8');
  const results = [];
  for (const mutation of MUTATIONS) {
    let outcome;
    try {
      outcome = await runOneMutation(mutation, templateHtml, callLLMFn);
    } catch (e) {
      outcome = { id: mutation.id, desc: mutation.desc, bucket: 'rejected', detail: `未预期异常: ${e?.message}` };
    }
    results.push(outcome);
    log(`[${outcome.id}] ${outcome.desc} → ${outcome.bucket}${outcome.detail ? ` (${outcome.detail})` : ''}`);
  }

  log('==== 变异结局表 ====');
  log('id   | 结局              | 描述 | 详情');
  for (const r of results) {
    log(`${r.id.padEnd(4)} | ${r.bucket.padEnd(17)} | ${r.desc} | ${r.detail || '-'}`);
  }
  return results;
}

// ── 主入口 ───────────────────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);
  const hfIdx = args.indexOf('--hf');
  const smokeIdx = args.indexOf('--smoke');
  const wantMutations = args.includes('--mutations');

  // --hf 是 `--smoke huggingface` 的别名;--smoke 不带 siteId 或带 'all' = 跑注册表全部站。
  let smokeSiteId = null;
  let wantSmoke = false;
  if (hfIdx !== -1) {
    wantSmoke = true;
    smokeSiteId = 'huggingface';
  } else if (smokeIdx !== -1) {
    wantSmoke = true;
    const next = args[smokeIdx + 1];
    smokeSiteId = next && !next.startsWith('--') ? next : 'all';
  }
  const runAll = !wantSmoke && !wantMutations;

  const before = snapshotState();

  let smokeResults = null;
  let mutResults = null;

  if (wantSmoke || runAll) smokeResults = await runSmokeSuite(runAll ? 'all' : smokeSiteId);
  if (wantMutations || runAll) mutResults = await runMutationBench();

  const stateOk = assertStateUnchanged(before);

  log('══════ 结论 ══════');
  if (smokeResults !== null) {
    const passCount = smokeResults.filter(r => r.ok).length;
    log(`采集面冒烟: ${passCount}/${smokeResults.length} 站通过(见上方逐站 verdict/拒绝原因分布)`);
  }
  if (mutResults !== null) {
    const counts = {};
    for (const r of mutResults) counts[r.bucket] = (counts[r.bucket] || 0) + 1;
    log(`治愈面演练: ${JSON.stringify(counts)}`);
  } else if (wantMutations || runAll) {
    log('治愈面演练: 跳过(未配置 DEEPSEEK_API_KEY)');
  }
  log(`状态目录: ${stateOk ? '✅ 零改动' : '❌ 检测到改动,见上方日志'}`);

  process.exit(0);
}

main().catch(e => {
  log(`❌ 顶层未预期异常(仍 exit 0): ${e?.stack || e?.message}`);
  process.exit(0);
});
