/**
 * monitor.mjs — 采集编排(L0 规则解析 → L1 LLM 兜底 → L2 治愈队列)
 *
 * 逐站独立跑一遍「入口 fetch → 源身份校验 → 规则解析(L0) → LLM 直抽兜底(L1) →
 * 治愈事件入队」,单站互不拖累(各自 try 包裹),单站总预算 35s。
 *
 * 「解析器健康」与「有没有新文章」是两个正交问题(见 item_contract.mjs):L0 命中
 * 但全是旧文 = 合法返回空,零 LLM 调用、零入队;只有 L0 全部变体都判定失败,才会
 * 升级到 L1 兜底,并把这次失败(连同 L1 的产出/失败)记成一个治愈/观测事件,供
 * 后续离线的治愈流程(L2,parser_heal.mjs)消费。
 *
 * 无 LLM 降级档:deps.callLLMFn 未提供时,L0 照常跑;L0 失败只告警,不调 L1、不入队——
 * 这是「先只跑监控,想要自愈再填 LLM key」的采用坡道。
 *
 * 单写者:多站是用 Promise.all 并发跑的(见 runMonitor),但治愈队列/快照是所有站共享的
 * 单一状态文件——若每站各自「读队列→改→写队列」,并发下后写的会用它自己读到的旧队列
 * 覆盖别站刚写入的事件,丢事件且没有任何报错(经验复现:两站并发入队,队列最终只剩 1 个
 * 事件而不是 2 个)。因此 processSite 不接触队列/快照读写,只返回本站候选
 *({freshItems, candidate});runMonitor 在 Promise.all 收齐全部站点结果后,统一读一次队列、
 * 逐候选去重合并、写一次(见 commitCandidates)。快照写入同理集中在这里顺序执行。
 *
 * DI 设计:readStateFn/writeStateFn 是通用的「按绝对路径读写文件内容」抽象(而非
 * 只服务某一个状态文件),默认实现落到真实磁盘(cfg.stateDir 派生的路径,见
 * config_util.mjs),写入原子(临时文件 + rename)。测试注入内存版即可让全流程
 * 零磁盘 I/O、零网络、零真实 LLM。
 *
 * 快照保留(每站最近 5 份、按 mtime 淘汰)只在「确实使用默认真实磁盘 writeStateFn」
 * 时才触发真实目录扫描/删除——测试注入自定义 writeStateFn 时天然跳过,不会误碰
 * 仓库里的真实状态目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { applyRuleVariants } from './rule_parse.mjs';
import { validateParsedItems, filterFreshItems } from './item_contract.mjs';
import { extractByLLM } from './llm_extract.mjs';
import { safeFetchFollowRedirects } from './content_probe.mjs';
import { resolveStatePaths, normalizeContracts, validateContract } from './config_util.mjs';

const SITE_BUDGET_MS = 35_000;
const DEFAULT_LOOKBACK_HOURS = 36;
const SNAPSHOT_RETENTION = 5;
const ENTRY_POLL_MS = 25; // 入口 fetch 的 deadline 轮询周期,与 llm_extract.mjs 同款手法
const ENRICH_PER_ITEM_BUDGET_MS = 8000;
const ENRICH_CONCURRENCY = 3;
const ENRICH_HTML_TRUNCATE_CHARS = 200_000;

// 本模块永远只写 status:'pending';这里列出治愈流程(L2,parser_heal.mjs)实际会
// 写回的终态,用于「未终态事件才算重复」的去重判定——L2 的真实状态机是
// pending(可重试)→ healed(短暂中间态,同步内紧接着转 acked)→ acked(成功终态)
// / failed(失败终态)。旧版本这里写的是 resolved/rejected/expired,L2 从未产出过
// 这三个值,导致这条去重判定形同虚设:同一份坏 HTML 只要还在 pending 之外的任何
// L2 终态(acked/failed),旧代码仍会判定为"未终态"而拒绝重新入队,新一轮改版/
// 再次失效时该事件永远不会被重新排队。
const TERMINAL_STATUSES = new Set(['failed', 'healed', 'acked']);

// ── 默认状态存取(真实磁盘) ──────────────────────────────────────
function defaultReadState(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null; // 不存在/不可读 → 视为「没有」,调用方决定如何降级,不抛
  }
}

function defaultWriteState(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath); // 原子写:同文件系统内 rename 是原子操作
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

// ── 源身份校验 ───────────────────────────────────────────────────
function extractTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || '');
  return m ? m[1] : '';
}

function checkIdentity(site, finalUrl, html) {
  let finalOrigin;
  try {
    finalOrigin = new URL(finalUrl).origin;
  } catch {
    return false;
  }
  if (finalOrigin !== site.entryOrigin) return false;

  const marker = site.identityMarker;
  if (marker?.type === 'title-contains') {
    return extractTitle(html).includes(marker.value);
  }
  return false; // 未知 marker 类型:保守判失败,不放行契约之外的身份判定方式
}

// ── 入口 fetch(deadline 用注入 nowFn 驱动,测试可不真等) ─────────
async function fetchEntry(site, deps, budgetMs) {
  const { fetchFn, nowFn } = deps;
  const t0 = nowFn();
  const remaining = () => budgetMs - (nowFn() - t0);
  const controller = new AbortController();
  let pollTimer = null;

  try {
    if (remaining() <= 0) {
      controller.abort();
    } else {
      pollTimer = setInterval(() => {
        if (remaining() <= 0) {
          controller.abort();
          if (pollTimer) clearInterval(pollTimer);
        }
      }, ENTRY_POLL_MS);
    }
    if (controller.signal.aborted) return { ok: false, reason: 'timeout' };

    // validateContract 已要求 entryPath 是以单个 / 开头的站内绝对路径；这里仍在
    // 发请求前复核最终 origin，防止未来新增调用路径绕过入口校验时访问契约外域名。
    let url;
    try {
      const entryUrl = new URL(site.entryPath, site.entryOrigin);
      if (entryUrl.origin !== site.entryOrigin) {
        return { ok: false, reason: 'entry_origin_mismatch' };
      }
      url = entryUrl.href;
    } catch {
      return { ok: false, reason: 'entry_url_invalid' };
    }
    let res;
    try {
      res = await fetchFn(url, {
        headers: { 'User-Agent': site.uaContract },
        signal: controller.signal,
      });
    } catch (e) {
      if (e?.name === 'AbortError' || controller.signal.aborted) return { ok: false, reason: 'timeout' };
      return { ok: false, reason: 'network_error', detail: e?.message };
    }
    if (controller.signal.aborted) return { ok: false, reason: 'timeout' };
    if (!res || res.status < 200 || res.status >= 300) {
      return { ok: false, reason: `http_${res?.status ?? 'none'}` };
    }
    const html = await res.text();
    const finalUrl = res.url || url;
    return { ok: true, html, finalUrl };
  } finally {
    if (pollTimer) clearInterval(pollTimer);
  }
}

// ── 规则加载:override 优先,损坏/缺失回退 seed ──────────────────
async function loadRules(site, deps, paths) {
  let raw;
  try {
    raw = await deps.readStateFn(paths.rulesPath);
  } catch (e) {
    console.error(`[AUTOHEAL] ${site.id} override 规则读取异常,回退 seed: ${e.message}`);
    return site.seedRules;
  }
  if (raw == null) return site.seedRules; // 文件不存在:正常状态,静默回退

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    console.error(`[AUTOHEAL] ${site.id} override 规则损坏(JSON 解析失败),回退 seed: ${e.message}`);
    return site.seedRules;
  }

  const siteRules = parsed?.[site.id];
  if (siteRules && Array.isArray(siteRules.variants) && siteRules.variants.length) {
    return siteRules;
  }
  return site.seedRules; // 该站没有 override 条目:正常状态,静默回退
}

// ── L0:逐变体校验,第一个 verdict=ok 的赢 ────────────────────────
function runL0(html, rules, site, nowFn, baseUrl) {
  // baseUrl=入口最终 URL:相对 href 站点解析为绝对,item_contract 才能过
  const variantsOut = applyRuleVariants(html, rules, { baseUrl });
  const evaluated = variantsOut.map(v => ({
    layoutId: v.layoutId,
    validated: validateParsedItems(v.rawItems, site, { now: nowFn() }),
  }));
  const winner = evaluated.find(e => e.validated.verdict === 'ok') || null;
  return { evaluated, winner };
}

// ── 治愈队列读写 ─────────────────────────────────────────────────
async function loadQueue(deps, paths) {
  let raw;
  try {
    raw = await deps.readStateFn(paths.queuePath);
  } catch {
    return [];
  }
  if (raw == null) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    console.error('[AUTOHEAL] 治愈队列文件解析失败,视为空队列');
    return [];
  }
}

async function saveQueue(queue, deps, paths) {
  await deps.writeStateFn(paths.queuePath, JSON.stringify(queue, null, 2));
}

// ── 快照:同名幂等写,仅真实磁盘场景做 mtime 保留(最近 5 份/站) ──
function pruneOldSnapshots(siteId, snapshotDir) {
  try {
    const files = fs.readdirSync(snapshotDir)
      .filter(f => f.startsWith(`${siteId}-`) && f.endsWith('.html'))
      .map(f => {
        const full = path.join(snapshotDir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(SNAPSHOT_RETENTION)) {
      fs.unlinkSync(stale.full);
    }
  } catch (e) {
    console.error(`[AUTOHEAL] ${siteId} 快照清理失败(忽略): ${e.message}`);
  }
}

async function writeSnapshot(siteId, htmlSha, html, deps, paths) {
  const shortSha = htmlSha.slice(0, 12);
  const snapshotPath = path.join(paths.snapshotDir, `${siteId}-${shortSha}.html`);
  let existing = null;
  try {
    existing = await deps.readStateFn(snapshotPath);
  } catch {
    existing = null;
  }
  if (existing == null) {
    await deps.writeStateFn(snapshotPath, html);
  }
  // 只有真用默认(真实磁盘)writeStateFn 才做真实目录扫描/淘汰;
  // 注入内存版 writeStateFn(测试)时,引用不相等,天然跳过,不碰真实状态目录。
  if (deps.writeStateFn === defaultWriteState) {
    pruneOldSnapshots(siteId, paths.snapshotDir);
  }
  return snapshotPath;
}

// ── 入队候选 → 队列条目(不读写队列文件;写入由 runMonitor 单写者集中处理) ──
function buildQueueEntry({ site, htmlSha, snapshotPath, rules, type, baselineItems, reason, nowIso }) {
  return {
    eventId: randomUUID(),
    type,
    siteId: site.id,
    htmlSha256: htmlSha,
    snapshotPath,
    baseRuleVersion: rules?.version ?? null,
    fromLayoutId: rules?.variants?.[0]?.layoutId ?? null,
    candidateLayoutId: null,
    baselineItems,
    reason,
    attempts: 0,
    nextRetryAt: nowIso,
    status: 'pending',
    createdAt: nowIso,
  };
}

// ── fresh 条目摘要回源补全(默认关闭,cfg.enrichSummaries=true 才启用) ──────
// 列表卡片常无摘要,summary 降级=标题——下游任何要读摘要做判断的环节(相关性/排序/
// 摘要展示)只能看到裸标题,信息量不足。只对 summary===title 的 fresh 条目回源
//(数量通常很少,成本可忽略);单条 8s 预算、并发 ≤3、总预算并入站点 35s(用同一个
// siteDeadline,不额外加时间),fail-open,拿不到就保持 title 降级。
//
// 复用 content_probe.mjs 的 safeFetchFollowRedirects——这条路径直接拿列表页给的 URL
// 发请求,必须过同一套「每跳都查 SSRF」的安全边界,不能自己平行造一份只查 res.ok
// 的裸 fetch(那是审计发现的口子:恶意/被劫持的列表页可以把摘要回源导向内网)。
//
// timer 覆盖窗口:AbortController 的 signal 从 fetch 一路带到 res.text() 读完才
// clearTimeout——不能在拿到 headers 后就提前清 timer,否则 body 读取阶段(可能被
// 缓慢/挂起的服务端拖住)会失去超时保护,读到 8s 预算耗尽后还继续挂着。
async function enrichOneSummary(item, site, deps, siteDeadline) {
  const { fetchFn, nowFn } = deps;
  const budget = Math.min(ENRICH_PER_ITEM_BUDGET_MS, siteDeadline - nowFn());
  if (budget <= 0) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    const fetched = await safeFetchFollowRedirects(item.url, {
      fetchFn,
      signal: controller.signal,
      headers: { 'User-Agent': site.uaContract },
    });
    if (!fetched.ok) return; // SSRF 拒收 / 网络失败 / 太多跳转 → fail-open,保持 title 降级
    const { res } = fetched;
    if (res.status < 200 || res.status >= 300) return;

    const html = (await res.text()).slice(0, ENRICH_HTML_TRUNCATE_CHARS); // 仍在 timer 保护窗口内
    // meta description 优先,退而求 og:description;都无则首个 ≥40 字符的 <p>
    const meta = html.match(/<meta\s+name="description"\s+content="([^"]{20,500})"/i)
      || html.match(/<meta\s+property="og:description"\s+content="([^"]{20,500})"/i);
    let summary = meta?.[1];
    if (!summary) {
      const paras = [...html.matchAll(/<p[^>]*>([\s\S]{40,600}?)<\/p>/gi)]
        .map(m => m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
        .filter(t => t.length >= 40);
      summary = paras[0];
    }
    if (summary) item.summary = summary.slice(0, 500);
  } catch { /* fail-open:保持 title 摘要 */ } finally {
    clearTimeout(timer);
  }
}

async function enrichSummaries(fresh, site, deps, siteDeadline) {
  const targets = fresh.filter(item => !item.summary || item.summary === item.title);
  if (!targets.length) return;
  const queue = [...targets];

  async function worker() {
    for (;;) {
      if (deps.nowFn() >= siteDeadline) return; // 预算已尽,不再发起新的回源请求
      const item = queue.shift();
      if (!item) return;
      await enrichOneSummary(item, site, deps, siteDeadline);
    }
  }

  const workerCount = Math.min(ENRICH_CONCURRENCY, queue.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

// ── 单站编排 ─────────────────────────────────────────────────────
// 不再自己读写治愈队列/写快照——多站在 runMonitor 里用 Promise.all 并发跑这个函数,
// 若各自读-改-写同一份队列文件,后写的会覆盖先写的、丢事件(见文件头「单写者」说明)。
// 这里只计算并返回本站结果:freshItems(当轮产出)+ candidate(至多一个待入队的治愈/观测
// 事件候选,或 null)。真正的入队(去重、生成 eventId、写快照、写队列文件)全部收拢到
// runMonitor 在 Promise.all 之后做,读一次、合并、写一次。
async function processSite(site, cfg, deps, paths) {
  const { nowFn } = deps;
  const t0 = nowFn();
  const siteDeadline = t0 + SITE_BUDGET_MS;
  const lookbackHours = cfg.lookbackHours ?? DEFAULT_LOOKBACK_HOURS;
  const llmEnabled = typeof deps.callLLMFn === 'function';

  try {
    const rules = await loadRules(site, deps, paths);

    const entryBudget = Math.max(0, Math.min(site.entryTimeoutMs ?? 12000, siteDeadline - nowFn()));
    const entry = await fetchEntry(site, deps, entryBudget);
    if (!entry.ok) {
      console.error(`[AUTOHEAL] ${site.id} 入口失败: ${entry.reason}${entry.detail ? ` (${entry.detail})` : ''}`);
      console.error(`[AUTOHEAL] ${site.id} L0=skip L1=no fresh=0 queued=no`);
      return { freshItems: [], candidate: null };
    }

    if (!checkIdentity(site, entry.finalUrl, entry.html)) {
      console.error(`[SOURCE-DISCOVERY-FAIL] ${site.id} finalUrl=${entry.finalUrl}`);
      console.error(`[AUTOHEAL] ${site.id} L0=skip L1=no fresh=0 queued=no`);
      return { freshItems: [], candidate: null };
    }

    const { evaluated, winner } = runL0(entry.html, rules, site, nowFn, entry.finalUrl);

    if (winner) {
      const fresh = filterFreshItems(winner.validated.items, lookbackHours, nowFn());
      console.error(`[AUTOHEAL] ${site.id} L0=ok L1=no fresh=${fresh.length} queued=no`);
      if (cfg.enrichSummaries) {
        await enrichSummaries(fresh, site, deps, siteDeadline);
      }
      return { freshItems: fresh, candidate: null };
    }

    const l0Verdict = evaluated[0]?.validated.verdict ?? 'empty';

    // ── L0 全变体失败,但未配置 LLM → 只告警,不调 L1、不入队 ──
    if (!llmEnabled) {
      console.error(`[AUTOHEAL] ${site.id} L0=${l0Verdict} L1/heal 未启用(未配置 LLM)`);
      return { freshItems: [], candidate: null };
    }

    // ── L0 全变体失败 → L1 剩余预算内直抽兜底 ──
    const htmlSha = sha256Hex(entry.html);
    const remainingBudget = Math.max(0, siteDeadline - nowFn());
    const l1 = await extractByLLM(entry.html, site, {
      deadline: remainingBudget,
      fetchFn: deps.fetchFn,
      callLLMFn: deps.callLLMFn,
      nowFn: deps.nowFn,
    });

    const l1Ok = l1.verdict === 'ok' && l1.items.length > 0;
    const type = l1Ok ? 'heal' : 'observe';
    const baselineItems = l1Ok ? l1.items : [];
    const reason = l1Ok ? 'l1_extracted' : (l1.reasons?.[0]?.reason || 'l1_empty');
    const fresh = l1Ok ? filterFreshItems(baselineItems, lookbackHours, nowFn()) : [];

    return {
      freshItems: fresh,
      candidate: { site, htmlSha, html: entry.html, rules, type, baselineItems, reason, l0Verdict, l1Ok, freshCount: fresh.length },
    };
  } catch (e) {
    console.error(`[AUTOHEAL] ${site.id} 未预期异常(fail-open): ${e?.message}`);
    return { freshItems: [], candidate: null };
  }
}

// ── 单写者:Promise.all 收齐所有站点结果后,读一次队列、逐候选去重合并、写一次 ──
async function commitCandidates(candidates, deps, paths) {
  if (!candidates.length) return;
  const queue = await loadQueue(deps, paths);

  for (const c of candidates) {
    const dup = queue.find(e => e.siteId === c.site.id && e.htmlSha256 === c.htmlSha && !TERMINAL_STATUSES.has(e.status));
    let queued = false;
    if (!dup) {
      // 快照写入同理集中在这里,单写者顺序执行(非并发),避免多站并发写同一快照目录
      // 触发的目录扫描/淘汰竞态(见 writeSnapshot 里的 pruneOldSnapshots)。
      const snapshotPath = await writeSnapshot(c.site.id, c.htmlSha, c.html, deps, paths);
      const nowIso = new Date(deps.nowFn()).toISOString();
      queue.push(buildQueueEntry({
        site: c.site, htmlSha: c.htmlSha, snapshotPath, rules: c.rules,
        type: c.type, baselineItems: c.baselineItems, reason: c.reason, nowIso,
      }));
      queued = true;
    }
    console.error(
      `[AUTOHEAL] ${c.site.id} L0=${c.l0Verdict} L1=${c.l1Ok ? 'used' : 'no'} fresh=${c.freshCount} queued=${queued ? c.type : 'no'}`
    );
  }

  await saveQueue(queue, deps, paths);
}

/**
 * 逐站跑一遍自愈解析器管线(L0→L1→入队)。绝不抛出,单站故障不影响其他站。
 *
 * @param {Array<object>|Record<string,object>} contracts  站点契约集合(数组或 id→契约映射)
 * @param {{lookbackHours?: number, stateDir?: string, enrichSummaries?: boolean}} [cfg]
 *   enrichSummaries 默认 false(隐藏成本关闭):L0 命中但摘要降级为标题的 fresh 条目
 *   不会触发任何额外回源请求,采集只有入口这一次网络往返。显式传 true 才对这些条目
 *   逐条回源补摘要(并发 ≤3、单条 8s、总预算并入站点 35s、安全边界同 L1 内容探针),
 *   见文件头「摘要回源」一节与 README「隐藏成本」。
 * @param {{fetchFn?, callLLMFn?, nowFn?, readStateFn?, writeStateFn?}} [deps]
 *   callLLMFn 未传 → 纯 L0 模式:解析失败只告警,不兜底、不入队(见文件头「无 LLM 降级档」)。
 * @returns {Promise<Array<{title,url,publishedAt,summary,source}>>}
 */
export async function runMonitor(contracts, cfg = {}, deps = {}) {
  const sites = normalizeContracts(contracts); // 顺带查 id 唯一性,见 config_util.mjs
  for (const site of sites) validateContract(site); // 契约形状错误在入口直接抛,不 fail-open
  const paths = resolveStatePaths(cfg.stateDir);
  const resolvedDeps = {
    fetchFn: deps.fetchFn ?? fetch,
    callLLMFn: deps.callLLMFn, // 未传 → 纯 L0 降级档,见 processSite
    nowFn: deps.nowFn ?? Date.now,
    readStateFn: deps.readStateFn ?? defaultReadState,
    writeStateFn: deps.writeStateFn ?? defaultWriteState,
  };

  const results = await Promise.all(
    sites.map(site =>
      processSite(site, cfg, resolvedDeps, paths).catch(e => {
        console.error(`[AUTOHEAL] ${site.id} 未预期异常(顶层兜底,fail-open): ${e?.message}`);
        return { freshItems: [], candidate: null };
      })
    )
  );

  const candidates = results.map(r => r.candidate).filter(Boolean);
  try {
    await commitCandidates(candidates, resolvedDeps, paths);
  } catch (e) {
    // 状态层(快照/队列)写盘失败绝不允许连坐内容:此时 fresh items 已经取回,
    // 「当轮不断供」优先于治愈事件入队——丢的只是本轮 heal/observe 候选,大声告警后放行。
    console.error(
      `[AUTOHEAL] 治愈候选入队/快照写盘失败(fail-open,丢弃本轮 ${candidates.length} 个候选,内容照常返回): ${e?.message}`
    );
  }

  return results.flatMap(r => r.freshItems);
}
