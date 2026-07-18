/**
 * parser_heal.mjs — L2:治愈器(部署后独立步骤,DI 全量)
 *
 * 消费 monitor.mjs(L0/L1)写入的治愈队列,对 status='pending' 且到期的 type='heal'
 * 事件跑一遍「LLM 提议规则 → 验证集 → 发布」,type='observe' 事件永不自动处理(只在
 * --status 里可见,留给人工)。
 *
 * 治愈流程(单事件):
 *   1. 读事件的失败快照 HTML;
 *   2. LLM 提议规则(只产选择器/字段映射数据,不产代码);
 *   3. 组装候选规则(新 layoutId 由系统生成,旧变体保留在后位做降级);
 *   4. 验证集全过才发布:
 *      a) 候选规则在失败快照上 verdict='ok';
 *      b) recall:候选产出命中 baselineItems ≥80%;
 *      c) 同 fromLayoutId 的历史回归条目重放通过(首次新布局无历史 → 豁免);
 *      d) should-not-match:契约(seed)excludeHrefs 不得出现在产出;
 *   5. 发布:previous 规则存档、原子写、归档快照+验证产出进回归目录;
 *   6. 通知(notifyFn,缺省只打日志,永不抛)。
 *
 * 状态机:失败→ attempts+1 + 指数退避([1h,4h,16h]);attempts>=3 → 终态 failed + 通知;
 * 同站每日治愈尝试 ≤3(超出跳过本轮,事件原样不动);写回规则前做 CAS(baseRuleVersion
 * 必须等于当前 rules.version,不一致 → 事件 failed,不覆盖规则)。
 *
 * DI:{fetchFn, callLLMFn, nowFn, readStateFn, writeStateFn, notifyFn} 缺省真实实现
 *(notifyFn 缺省只 console.error,不绑定任何通知渠道——见 README 的 webhook 示例);
 * 测试注入内存版即可全流程零磁盘 I/O、零网络、零真实 LLM。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { applyRuleVariants } from './rule_parse.mjs';
import { validateParsedItems } from './item_contract.mjs';
import { safeParseJSON } from './json_utils.mjs';
import { resolveStatePaths, normalizeContracts, validateContract } from './config_util.mjs';

const RECALL_THRESHOLD = 0.8;
const BACKOFF_MS = [1, 4, 16].map(h => h * 3600_000); // [1h, 4h, 16h]
const MAX_ATTEMPTS = 3;
const DAILY_SITE_CAP = 3;
const ESCALATION_WINDOW_MS = 7 * 24 * 3600_000;
const ESCALATION_THRESHOLD = 2;
const REGRESSION_MAX_ENTRIES_PER_LAYOUT = 5;
const REGRESSION_MAX_LAYOUTS_PER_SITE = 2;
const LLM_MAX_TOKENS = 2000;
const HTML_TRUNCATE_BYTES = 30 * 1024;
const LOCK_STALE_MS = 10 * 60_000; // 10 分钟无更新的锁视为陈死进程(崩溃/被 kill),可安全抢占
const LOCK_FILE_NAME = '.heal.lock';

const HEAL_SYS_PROMPT = `你是网页结构选择器修复器。给定一个博客/新闻列表页的 HTML 快照、现行解析规则、以及规则失效原因,
提出修复后的规则。只产选择器/字段映射数据,严禁输出任何可执行代码(JS/正则以外的逻辑)。

要求:
- itemSelector 是 CSS 选择器,匹配页面上每一篇文章的卡片/条目节点
- excludeHrefs 是需要精确排除的完整 href(如裸导航链接),不是选择器
- fields.title/url/date 的 sel 是相对卡片节点的 CSS 选择器("." 表示卡片自身),attr 取值:
  title 用 "text",url 用 "href",date 用 "nearest-date"(在文本里找最近的 YYYY-MM-DD)
- 只从给定 HTML 里能验证到的真实结构提炼规则,不要编造

只输出 JSON,格式:
{"itemSelector":"...","excludeHrefs":["..."],"fields":{"title":{"sel":"...","attr":"text"},"url":{"sel":".","attr":"href"},"date":{"sel":"...","attr":"nearest-date"}}}`;

// ── 默认状态存取(真实磁盘,与 monitor.mjs 同款手法,独立小实现避免跨模块耦合) ──
function defaultReadState(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function defaultWriteState(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

// notifyFn 缺省不绑定任何通知渠道——只打日志。真实告警(webhook/IM 机器人等)由调用方注入,
// 见 README「通知」一节的 5 行 fetch 示例。
async function defaultNotify(message) {
  console.error(`[AUTOHEAL] ${message}`);
}

function resolveDeps(deps = {}) {
  return {
    fetchFn: deps.fetchFn ?? fetch,
    callLLMFn: deps.callLLMFn, // 无默认实现:本库不绑定任何 LLM 供应商,见 adapters/
    nowFn: deps.nowFn ?? Date.now,
    readStateFn: deps.readStateFn ?? defaultReadState,
    writeStateFn: deps.writeStateFn ?? defaultWriteState,
    notifyFn: deps.notifyFn ?? defaultNotify,
  };
}

// ── 单进程假设 + lockfile 兜底 ───────────────────────────────────
// healPendingEvents 假设单进程运行(cron 不重叠调度)。真出现多进程并发(部署失误/
// cron 卡住重叠触发)时,两个进程各自 load→mutate→save 规则/队列文件,后写覆盖先写,
// 与 monitor.mjs 的多站竞态是同一类问题,但这里发生在进程级,DI 抽象覆盖不到(见
// README「状态目录运维」)。用一个内容为 {pid,ts,token} 的 lockfile 兜底:
//   - 获取走 'wx' 独占创建(原子,无读-写 TOCTOU 窗口);
//   - 存在且未超时(LOCK_STALE_MS)→ 本轮直接跳过并告警,不动任何状态;
//   - 超时(持锁进程大概率已崩溃/被杀,没能走到 finally 清理;正常长任务靠事件间
//     心跳 refreshLock 续期,不会误判)→ 视为陈死锁,可抢占;
//   - 释放/续期前校验随机 owner token,防止迟到的旧持有者误删/偷回抢占者的锁。
//
// 只在「确实使用默认真实磁盘 readStateFn/writeStateFn」时才启用——测试注入内存版
// I/O 时天然跳过(与 monitor.mjs 的快照淘汰用同一判断手法),不会让单测意外去碰
// 真实文件系统上的锁文件。
function lockFilePath(stateDir) {
  return path.join(resolveStatePaths(stateDir).stateDir, LOCK_FILE_NAME);
}

export function acquireLock(stateDir, nowMs) {
  const lockPath = lockFilePath(stateDir);
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch { /* 目录已存在或创建失败,后续写锁会如实报错 */ }

  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, ts: nowMs, token });
  // 'wx' 独占创建:文件已存在直接 EEXIST,消除旧实现「读到无锁→普通覆盖写」之间
  // 两个进程都判定无锁、双双写成功的 TOCTOU 窗口。
  const tryExclusiveCreate = () => {
    try {
      fs.writeFileSync(lockPath, payload, { flag: 'wx' });
      return { acquired: true, lockPath, token };
    } catch (e) {
      return e;
    }
  };

  let result = tryExclusiveCreate();
  if (!(result instanceof Error)) return result;
  if (result.code !== 'EEXIST') {
    // 写锁本身失败(如状态目录不可写)不该阻塞治愈——fail-open,只告警
    console.error(`[AUTOHEAL] heal 锁写入失败(忽略,本轮不加锁保护): ${result.message}`);
    return { acquired: true, lockPath: null, token: null };
  }

  // 锁已存在:读内容判陈死(内容损坏视同陈死——无法证明持有者活着)
  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
  } catch { /* 不可读/损坏 → existing 保持 null */ }
  const age = nowMs - (existing?.ts ?? NaN);
  if (Number.isFinite(age) && age < LOCK_STALE_MS) {
    return { acquired: false, lockPath: null, token: null, holder: existing };
  }

  // 陈死抢占:unlink 后重试独占创建一次。unlink→create 之间仍有极小竞态窗口(两个
  // 抢占者同时到这:双双 unlink 后只有一个 wx 成功,另一个 EEXIST 退让;真正的坏序
  // 是 A 刚 create 就被 B unlink 掉——毫秒级窗口,且 releaseLock/refreshLock 的
  // token 校验保证即使发生也不会互删/互偷,最坏退化为无锁运行=旧实现的常态)。
  console.error(`[AUTOHEAL] 发现陈死 heal 锁(pid=${existing?.pid ?? '?'}, ${Number.isFinite(age) ? Math.round(age / 1000) + 's 前' : '内容损坏'}),抢占`);
  try {
    fs.unlinkSync(lockPath);
  } catch { /* 已被别的抢占者清理,继续尝试创建 */ }
  result = tryExclusiveCreate();
  if (!(result instanceof Error)) return result;
  if (result.code === 'EEXIST') {
    // 别的抢占者刚好先创建成功 → 本轮退让
    return { acquired: false, lockPath: null, token: null, holder: null };
  }
  console.error(`[AUTOHEAL] heal 锁写入失败(忽略,本轮不加锁保护): ${result.message}`);
  return { acquired: true, lockPath: null, token: null };
}

// 心跳续期:每处理完一个事件刷新 ts,合法长任务(单事件 LLM+验证可能累计超过
// LOCK_STALE_MS)不会被后来者误判陈死。token 不匹配说明锁已被合法抢占——绝不能
// 把锁改回自己(那等于偷回),静默放弃。
export function refreshLock(lockPath, token, nowMs) {
  if (!lockPath) return;
  try {
    const current = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    if (current?.token !== token) return;
    fs.writeFileSync(lockPath, JSON.stringify({ ...current, ts: nowMs }), 'utf-8');
  } catch { /* 读/写失败不致命:最坏情形=心跳缺失,超时后按陈死处理 */ }
}

export function releaseLock(lockPath, token) {
  if (!lockPath) return;
  try {
    const current = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    if (current?.token !== token) return; // 锁已被合法抢占,不得误删别人的锁
    fs.unlinkSync(lockPath);
  } catch { /* 已被清理或内容损坏,忽略 */ }
}

// ── 规则文件(全站 { [siteId]: {version, variants, prev?} }) ────────
async function loadRulesFile(deps, paths) {
  let raw;
  try {
    raw = await deps.readStateFn(paths.rulesPath);
  } catch {
    return {};
  }
  if (raw == null) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    console.error('[AUTOHEAL] 规则文件解析失败,视为空规则表');
    return {};
  }
}

async function saveRulesFile(rulesObj, deps, paths) {
  await deps.writeStateFn(paths.rulesPath, JSON.stringify(rulesObj, null, 2));
}

function siteContractById(contracts, siteId) {
  return normalizeContracts(contracts).find(s => s.id === siteId) || null;
}

function currentSiteRules(rulesObj, site) {
  const override = rulesObj?.[site.id];
  if (override && Array.isArray(override.variants) && override.variants.length) return override;
  return site.seedRules;
}

// ── 队列文件 ─────────────────────────────────────────────────────
async function loadQueueFile(deps, paths) {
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

async function saveQueueFile(queue, deps, paths) {
  await deps.writeStateFn(paths.queuePath, JSON.stringify(queue, null, 2));
}

// ── 回归归档存取(每站一份 index.json,html 内容单独存文件) ──
export function regressionIndexPath(stateDir, siteId) {
  return path.join(resolveStatePaths(stateDir).healRegressionDir, siteId, 'index.json');
}

export function regressionHtmlPath(stateDir, siteId, layoutId, htmlSha256) {
  const shortSha = String(htmlSha256 || 'unknown').slice(0, 12);
  return path.join(resolveStatePaths(stateDir).healRegressionDir, siteId, layoutId, `${shortSha}.html`);
}

async function loadRegressionIndex(stateDir, siteId, deps) {
  let raw;
  try {
    raw = await deps.readStateFn(regressionIndexPath(stateDir, siteId));
  } catch {
    return { layouts: [] };
  }
  if (raw == null) return { layouts: [] };
  try {
    const parsed = JSON.parse(raw);
    return parsed && Array.isArray(parsed.layouts) ? parsed : { layouts: [] };
  } catch {
    return { layouts: [] };
  }
}

async function saveRegressionIndex(stateDir, siteId, index, deps) {
  await deps.writeStateFn(regressionIndexPath(stateDir, siteId), JSON.stringify(index, null, 2));
}

async function loadRegressionEntries(stateDir, siteId, layoutId, deps) {
  if (!layoutId) return [];
  const index = await loadRegressionIndex(stateDir, siteId, deps);
  const layout = index.layouts.find(l => l.layoutId === layoutId);
  return layout ? layout.entries : [];
}

async function archiveRegression({ stateDir, site, newLayoutId, event, snapshotHtml, items, deps, now }) {
  const index = await loadRegressionIndex(stateDir, site.id, deps);
  const htmlPath = regressionHtmlPath(stateDir, site.id, newLayoutId, event.htmlSha256);
  await deps.writeStateFn(htmlPath, snapshotHtml);

  const entry = {
    layoutId: newLayoutId,
    capturedAt: new Date(now).toISOString(),
    htmlSha256: event.htmlSha256,
    expectedItems: items.map(i => i.url),
    htmlPath,
  };

  let layout = index.layouts.find(l => l.layoutId === newLayoutId);
  if (!layout) {
    layout = { layoutId: newLayoutId, entries: [] };
    index.layouts.push(layout);
  }
  layout.entries.push(entry);
  if (layout.entries.length > REGRESSION_MAX_ENTRIES_PER_LAYOUT) {
    layout.entries = layout.entries.slice(-REGRESSION_MAX_ENTRIES_PER_LAYOUT);
  }

  if (index.layouts.length > REGRESSION_MAX_LAYOUTS_PER_SITE) {
    index.layouts.sort((a, b) => {
      const aLast = a.entries[a.entries.length - 1]?.capturedAt || '';
      const bLast = b.entries[b.entries.length - 1]?.capturedAt || '';
      return aLast.localeCompare(bLast);
    });
    index.layouts = index.layouts.slice(-REGRESSION_MAX_LAYOUTS_PER_SITE);
  }

  await saveRegressionIndex(stateDir, site.id, index, deps);
}

// ── layoutId 生成(系统生成,不让 LLM 决定) ──────────────────────
export function generateLayoutId(siteId, nowMs, existingVariants) {
  const dateStr = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, '');
  const prefix = `${siteId}-${dateStr}-h`;
  let maxN = 0;
  for (const v of existingVariants || []) {
    if (typeof v?.layoutId === 'string' && v.layoutId.startsWith(prefix)) {
      const n = parseInt(v.layoutId.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > maxN) maxN = n;
    }
  }
  return `${prefix}${maxN + 1}`;
}

// ── 退避 ─────────────────────────────────────────────────────────
export function computeBackoffMs(attempts) {
  const idx = Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1;
  return BACKOFF_MS[idx];
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function siteAttemptsToday(queue, siteId, now) {
  const today = dayKey(now);
  let count = 0;
  for (const e of queue) {
    if (e.siteId !== siteId) continue;
    for (const ts of e.attemptedAt || []) {
      if (dayKey(Date.parse(ts)) === today) count++;
    }
  }
  return count;
}

function countRecentHealed(queue, siteId, now) {
  return queue.filter(
    e =>
      e.siteId === siteId &&
      (e.status === 'healed' || e.status === 'acked') &&
      e.healedAt &&
      now - Date.parse(e.healedAt) <= ESCALATION_WINDOW_MS
  ).length;
}

// ── LLM 提议规则 ─────────────────────────────────────────────────
function trimSnapshotHtml(html) {
  return (html || '').slice(0, HTML_TRUNCATE_BYTES);
}

function buildHealUserPrompt(html, currentRules, reason) {
  const compactRules = {
    version: currentRules?.version,
    variants: (currentRules?.variants || []).map(v => ({
      layoutId: v.layoutId,
      itemSelector: v.itemSelector,
      excludeHrefs: v.excludeHrefs,
      fields: v.fields,
    })),
  };
  return [
    `失败原因: ${reason}`,
    `现行规则(仅供参考,不代表本次改版后的真实结构): ${JSON.stringify(compactRules)}`,
    `快照 HTML(已截断 ${HTML_TRUNCATE_BYTES} 字节):`,
    trimSnapshotHtml(html),
  ].join('\n\n');
}

async function proposeRule(html, currentRules, reason, callLLMFn) {
  const user = buildHealUserPrompt(html, currentRules, reason);
  const raw = await callLLMFn(HEAL_SYS_PROMPT, user, LLM_MAX_TOKENS, { jsonMode: true });
  const parsed = safeParseJSON(raw);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.itemSelector !== 'string' || !parsed.itemSelector) {
    throw new Error('LLM 提议规则形状非法(缺 itemSelector)');
  }
  return {
    itemSelector: parsed.itemSelector,
    excludeHrefs: Array.isArray(parsed.excludeHrefs) ? parsed.excludeHrefs : [],
    fields: parsed.fields && typeof parsed.fields === 'object' ? parsed.fields : {},
  };
}

// ── 验证集 ───────────────────────────────────────────────────────
function runVariantOnHtml(html, site, variant, now) {
  // 快照没存最终 URL,用契约入口作相对 href 解析基准(同源站点等价)
  const out = applyRuleVariants(html, { version: 1, variants: [variant] }, { baseUrl: site.entryOrigin + (site.entryPath || '/') });
  const rawItems = out[0]?.rawItems || [];
  return validateParsedItems(rawItems, site, { now });
}

function collectSeedExcludeHrefs(site) {
  const variants = site.seedRules?.variants || [];
  const set = new Set();
  for (const v of variants) {
    for (const href of v.excludeHrefs || []) set.add(href);
  }
  return [...set];
}

async function validateCandidate({ stateDir, site, event, newVariant, snapshotHtml, seedExcludeHrefs, deps, now }) {
  // a) 失败快照上 verdict='ok'
  const validated = runVariantOnHtml(snapshotHtml, site, newVariant, now);
  if (validated.verdict !== 'ok') {
    return { ok: false, reason: 'snapshot_verdict_not_ok' };
  }
  const producedUrls = new Set(validated.items.map(i => i.url));

  // d) should-not-match:契约(seed)excludeHrefs 不得出现在产出
  const leaked = seedExcludeHrefs.filter(u => producedUrls.has(u));
  if (leaked.length > 0) {
    return { ok: false, reason: 'should_not_match_violation' };
  }

  // b) recall:以 baselineItems 为分母,候选命中 ≥80%
  const baseline = Array.isArray(event.baselineItems) ? event.baselineItems : [];
  if (baseline.length === 0) {
    return { ok: false, reason: 'empty_baseline' }; // 防御性:理论上不会走到这里(上游已拦)
  }
  const baselineUrls = baseline.map(i => i.url);
  const hit = baselineUrls.filter(u => producedUrls.has(u)).length;
  const recall = hit / baselineUrls.length;
  if (recall < RECALL_THRESHOLD) {
    return { ok: false, reason: 'recall_below_threshold', recall };
  }

  // b2) 标题对齐(方向性判别):URL 命中的条目,候选标题须 = 基线标题,或为其干净子集
  //(候选 ⊆ 基线,如短标题 vs LLM 带副标题)。候选 ⊋ 基线 = 粘连了额外内容 → 不对齐。
  // 已知翻车模式:LLM 提议的规则用锚点全文当 title,产出「日期+标题」粘连——它包含基线,
  // 双向包含会放行;URL recall 也全过。「规则能跑但产出变丑」必须在此拦下。
  const byUrl = new Map(validated.items.map(i => [i.url, i]));
  const norm = s => String(s || '').replace(/\s+/g, '');
  let aligned = 0, matched = 0;
  for (const b of baseline) {
    const cand = byUrl.get(b.url);
    if (!cand) continue;
    matched++;
    const ct = norm(cand.title), bt = norm(b.title);
    if (ct === bt || (bt.includes(ct) && ct.length >= 4)) aligned++; // 候选=基线,或候选是基线的干净子集
  }
  if (matched > 0 && aligned / matched < RECALL_THRESHOLD) {
    return { ok: false, reason: 'title_alignment_below_threshold', aligned, matched };
  }

  // c) 同 fromLayoutId 的历史回归条目重放通过;没有历史(首次新布局)→ 豁免
  const regressionEntries = await loadRegressionEntries(stateDir, site.id, event.fromLayoutId, deps);
  for (const entry of regressionEntries) {
    let entryHtml;
    try {
      entryHtml = await deps.readStateFn(entry.htmlPath);
    } catch {
      entryHtml = null;
    }
    if (entryHtml == null) continue; // 归档 html 缺失:防御性跳过,不因基础设施问题误杀治愈
    const entryValidated = runVariantOnHtml(entryHtml, site, newVariant, now);
    const entryUrls = new Set(entryValidated.items.map(i => i.url));
    const missing = (entry.expectedItems || []).filter(u => !entryUrls.has(u));
    if (missing.length > 0) {
      return { ok: false, reason: 'regression_replay_failed', layoutId: entry.layoutId };
    }
  }

  return { ok: true, items: validated.items };
}

// ── 通知 ─────────────────────────────────────────────────────────
// 通知永远是流程最后一步、且失败只记日志,绝不因为通知失败而回滚已经落盘的规则/
// 已经写下的事件终态——通知只是「告诉人类发生了什么」,不是发布事务的一部分。
// 不用 safeNotify 包裹的话,notifyFn 抛出的异常会被 processEvent 外层的 try/catch
// 当成「本次处理失败」重新走 failAttempt(消耗一次 attempts、状态退回 pending),
// 但此时规则其实已经成功发布——回滚不了、也不该回滚,只会让事件状态和真实世界不一致。
async function safeNotify(notifyFn, message) {
  try {
    await notifyFn(message);
  } catch (e) {
    console.error(`[AUTOHEAL] notifyFn 调用失败(忽略,不影响已发布的规则/事件状态): ${e?.message}`);
  }
}

async function sendFailureNotify(event, notifyFn) {
  const reason = event.lastFailReason || event.failReason || 'unknown';
  const msg = `⚠️ [${event.siteId}] 治愈失败(终态)\nsnapshotPath: ${event.snapshotPath}\nreason: ${reason}`;
  await safeNotify(notifyFn, msg);
}

async function sendSuccessNotify({ site, siteRulesNow, newVariant, newVersion }, notifyFn) {
  const oldSelector = siteRulesNow.variants?.[0]?.itemSelector ?? '(none)';
  const msg =
    `📐 [${site.id}] 治愈成功\n` +
    `旧 itemSelector: ${oldSelector}\n` +
    `新 itemSelector: ${newVariant.itemSelector}\n` +
    `新版本: v${newVersion}(layoutId=${newVariant.layoutId})`;
  await safeNotify(notifyFn, msg);
}

async function sendEscalationNotify(siteId, count, notifyFn) {
  const msg = `🔁 [${siteId}] 7 天内已治愈 ${count} 次,站点可能不稳定,建议人工介入`;
  await safeNotify(notifyFn, msg);
}

// ── 失败记录(退避/终态) ─────────────────────────────────────────
async function failAttempt(event, notifyFn, reasonNote, now) {
  event.attempts = (event.attempts || 0) + 1;
  event.lastFailReason = reasonNote;
  // 中间失败必须可见:低频事件,重试原因不进日志的话使用者只能等终态才知道出了什么
  console.error(`[AUTOHEAL] ${event.siteId} 第 ${event.attempts} 次尝试失败: ${reasonNote}`);
  if (event.attempts >= MAX_ATTEMPTS) {
    event.status = 'failed';
    event.failedAt = new Date(now).toISOString();
    await sendFailureNotify(event, notifyFn);
    return 'failed';
  }
  event.nextRetryAt = new Date(now + computeBackoffMs(event.attempts)).toISOString();
  event.status = 'pending';
  return 'retrying';
}

function markFailedTerminal(event, now, reason) {
  event.status = 'failed';
  event.failedAt = new Date(now).toISOString();
  event.failReason = reason;
}

// ── 单事件处理 ───────────────────────────────────────────────────
async function processEvent(event, ctx) {
  const { deps, notifyFn, rulesObj, queue, contracts, stateDir } = ctx;
  const now = deps.nowFn();

  const site = siteContractById(contracts, event.siteId);
  if (!site) {
    markFailedTerminal(event, now, 'unknown_site_contract');
    await sendFailureNotify(event, notifyFn);
    return 'failed';
  }

  const siteRulesNow = currentSiteRules(rulesObj, site);

  // CAS:写回前(此处提前判定,规则在处理单事件期间不会被本进程外部改动)校验 baseRuleVersion
  if (event.baseRuleVersion !== (siteRulesNow.version ?? null)) {
    // 崩溃窗口协调:规则(processEvent 内落盘)与队列(收尾统一落盘)是两个文件,进程
    // 若在两次写盘之间死掉,磁盘上会留下「规则已发布、事件仍 pending」的不一致。此时
    // 版本必然对不上,但若现行规则的 sourceEventId 正是本事件——冲突就是它自己上一轮
    // 发布造成的,补记 acked 而非误判 failed(旧规则文件无 sourceEventId,永不匹配,
    // 真正的外部冲突仍走 failed)。
    if (siteRulesNow.sourceEventId === event.eventId) {
      event.status = 'acked';
      event.candidateLayoutId = siteRulesNow.variants?.[0]?.layoutId ?? event.candidateLayoutId;
      event.healedAt = new Date(now).toISOString();
      event.publishedVersion = siteRulesNow.version;
      await safeNotify(
        notifyFn,
        `📐 [${site.id}] 治愈已发布(崩溃恢复补记,v${siteRulesNow.version};上一轮可能已发过成功通知)`
      );
      return 'healed';
    }
    markFailedTerminal(event, now, 'cas_conflict');
    await sendFailureNotify(event, notifyFn);
    return 'failed';
  }

  // 空 baseline 防御:理论上 monitor.mjs 只会给非空 baseline 入队 type=heal,这里兜底
  if (!Array.isArray(event.baselineItems) || event.baselineItems.length === 0) {
    markFailedTerminal(event, now, 'empty_baseline');
    await sendFailureNotify(event, notifyFn);
    return 'failed';
  }

  event.attemptedAt = Array.isArray(event.attemptedAt) ? event.attemptedAt : [];
  event.attemptedAt.push(new Date(now).toISOString());

  let snapshotHtml;
  try {
    snapshotHtml = await deps.readStateFn(event.snapshotPath);
  } catch {
    snapshotHtml = null;
  }
  if (snapshotHtml == null) {
    return failAttempt(event, notifyFn, 'snapshot_missing', now);
  }

  if (typeof deps.callLLMFn !== 'function') {
    return failAttempt(event, notifyFn, 'no_llm_configured', now);
  }

  let proposal;
  try {
    proposal = await proposeRule(snapshotHtml, siteRulesNow, event.reason, deps.callLLMFn);
  } catch (e) {
    return failAttempt(event, notifyFn, `llm_propose_failed:${e.message}`, now);
  }

  const newLayoutId = generateLayoutId(site.id, now, siteRulesNow.variants);
  const newVariant = {
    layoutId: newLayoutId,
    itemSelector: proposal.itemSelector,
    excludeHrefs: proposal.excludeHrefs,
    fields: proposal.fields,
  };
  const seedExcludeHrefs = collectSeedExcludeHrefs(site);

  const validation = await validateCandidate({
    stateDir, site, event, newVariant, snapshotHtml, seedExcludeHrefs, deps, now,
  });

  if (!validation.ok) {
    return failAttempt(event, notifyFn, `validation_failed:${validation.reason}`, now);
  }

  // ── 发布:严格排序,规则文件在整个过程中零改动直到最后一刻才提交 ──
  // 1) 回归归档写入优先于任何规则改动——失败就退避重试,rulesObj 连内存态都不碰
  //   (下面全程操作的是本地副本 publishedSiteRules,不是 rulesObj 本身)。
  try {
    await archiveRegression({ stateDir, site, newLayoutId, event, snapshotHtml, items: validation.items, deps, now });
  } catch (e) {
    return failAttempt(event, notifyFn, `archive_failed:${e.message}`, now);
  }

  // 2) 规则+事件状态"一次性提交":两个文件没法真原子(队列由 healPendingEvents 统一
  //   最后落盘,规则在这里立刻落盘),但顺序保证——规则先落盘成功,事件才允许转 healed;
  //   规则落盘失败 → 退避重试,rulesObj 不残留半成品(副本操作,成功才赋回)。
  const newVersion = siteRulesNow.version + 1;
  const publishedSiteRules = {
    version: newVersion,
    // 记录发布来源事件:队列若没来得及落盘(崩溃窗口),下一轮靠它把 CAS 冲突协调为
    // 补记 acked,而不是把自己发布的规则误判成外部冲突。prev 故意不携带——回滚出的
    // 旧版规则不是任何事件发布的。
    sourceEventId: event.eventId,
    variants: [newVariant, ...siteRulesNow.variants],
    prev: { version: siteRulesNow.version, variants: siteRulesNow.variants },
  };
  const candidateRulesObj = { ...rulesObj, [site.id]: publishedSiteRules };
  try {
    await saveRulesFile(candidateRulesObj, deps, resolveStatePaths(stateDir));
  } catch (e) {
    return failAttempt(event, notifyFn, `rules_persist_failed:${e.message}`, now);
  }
  rulesObj[site.id] = publishedSiteRules; // 落盘成功才赋回共享 rulesObj,供同批次其余事件读到最新版本

  event.status = 'healed';
  event.candidateLayoutId = newLayoutId;
  event.healedAt = new Date(now).toISOString();
  event.publishedVersion = newVersion;

  // 3) 通知最后发,失败只记日志(safeNotify 内部处理),绝不回滚已发布的规则/已写下的终态
  await sendSuccessNotify({ site, siteRulesNow, newVariant, newVersion }, notifyFn);
  event.status = 'acked';

  const recentHealed = countRecentHealed(queue, site.id, now);
  if (recentHealed >= ESCALATION_THRESHOLD) {
    await sendEscalationNotify(site.id, recentHealed, notifyFn);
  }

  return 'healed';
}

// ── 主入口 ───────────────────────────────────────────────────────
/**
 * 消费治愈队列里到期的 type='heal' 事件,跑完整治愈流程。永不抛出。
 *
 * 规则文件的写入不再在这里批量兜底保存——每个成功治愈的事件在 processEvent 内部
 * 落盘成功后才把状态转 healed(见「发布」一节),所以这里的收尾只需要保存队列
 * (attempts/backoff/终态这些记账,不管本轮各事件成败与否都要如实持久化)。
 *
 * @param {Array<object>|Record<string,object>} contracts  站点契约集合(数组或 id→契约映射),
 *   须与传给 runMonitor 的是同一份来源
 * @param {{stateDir?: string}} [cfg]
 * @param {{fetchFn?, callLLMFn?, nowFn?, readStateFn?, writeStateFn?, notifyFn?}} [deps]
 * @returns {Promise<{processed:number, healed:number, failed:number, retrying:number, skipped:number, lockSkipped?:boolean}>}
 */
export async function healPendingEvents(contracts, cfg = {}, deps = {}) {
  // 契约形状错误在入口直接抛,不 fail-open——发生在拿锁/碰状态文件之前,配置错了
  // 不该先污染真实磁盘上的 lockfile。normalizeContracts 顺带查 id 唯一性。
  for (const site of normalizeContracts(contracts)) validateContract(site);

  const resolvedDeps = resolveDeps(deps);
  const paths = resolveStatePaths(cfg.stateDir);
  const summary = { processed: 0, healed: 0, failed: 0, retrying: 0, skipped: 0 };

  // 单进程假设 + lockfile 兜底(见上方 acquireLock 注释):只在真用默认磁盘 I/O 时启用,
  // 测试注入的内存版 readStateFn/writeStateFn 天然跳过,不碰真实状态目录。
  const usingRealDisk = resolvedDeps.readStateFn === defaultReadState && resolvedDeps.writeStateFn === defaultWriteState;
  let lock = { acquired: true, lockPath: null, token: null };
  let exitHandler = null;
  if (usingRealDisk) {
    lock = acquireLock(cfg.stateDir, resolvedDeps.nowFn());
    if (!lock.acquired) {
      console.error(`[AUTOHEAL] heal 已有进程持锁(pid=${lock.holder?.pid ?? '?'}),本轮跳过,不动任何状态`);
      summary.lockSkipped = true;
      return summary;
    }
    if (lock.lockPath) {
      exitHandler = () => releaseLock(lock.lockPath, lock.token);
      process.once('exit', exitHandler);
    }
  }

  try {
    const queue = await loadQueueFile(resolvedDeps, paths);
    const rulesObj = await loadRulesFile(resolvedDeps, paths);
    const now = resolvedDeps.nowFn();

    const due = queue
      .filter(e => e.type === 'heal' && e.status === 'pending' && Date.parse(e.nextRetryAt) <= now)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    for (const event of due) {
      if (siteAttemptsToday(queue, event.siteId, now) >= DAILY_SITE_CAP) {
        summary.skipped++;
        continue;
      }
      let outcome;
      try {
        outcome = await processEvent(event, {
          deps: resolvedDeps, notifyFn: resolvedDeps.notifyFn, rulesObj, queue, contracts, stateDir: cfg.stateDir,
        });
      } catch (e) {
        console.error(`[AUTOHEAL] ${event.siteId} 事件处理未预期异常(fail-open): ${e?.message}`);
        outcome = await failAttempt(event, resolvedDeps.notifyFn, `unexpected_error:${e?.message}`, now);
      }
      summary.processed++;
      if (outcome === 'healed') summary.healed++;
      else if (outcome === 'failed') summary.failed++;
      else summary.retrying++;

      // 心跳:单事件(LLM 提议+验证)可能耗时数分钟,多事件累计轻易超过 LOCK_STALE_MS,
      // 不续期的话合法运行中的锁会被后来的进程判陈死抢占。
      refreshLock(lock.lockPath, lock.token, resolvedDeps.nowFn());
    }

    // 只保存队列——规则已经在每个成功事件里各自落盘,这里不再无条件重复保存
    //(旧 bug:外层无条件 saveRulesFile 会把某个事件处理中途失败前已被内存态修改的
    // rulesObj 一并落盘,发布出验证没通过的规则)。
    await saveQueueFile(queue, resolvedDeps, paths);
  } catch (e) {
    console.error(`[AUTOHEAL] healPendingEvents 顶层异常(fail-open): ${e?.message}`);
  } finally {
    if (usingRealDisk) {
      releaseLock(lock.lockPath, lock.token);
      if (exitHandler) process.removeListener('exit', exitHandler);
    }
  }

  return summary;
}

// ── rollback ─────────────────────────────────────────────────────
/**
 * @param {string} siteId
 * @param {{stateDir?: string}} [cfg]
 * @param {object} [deps]
 * @returns {Promise<{siteId:string, fromVersion:number, toVersion:number}>}
 */
export async function rollbackSite(siteId, cfg = {}, deps = {}) {
  const resolvedDeps = resolveDeps(deps);
  const paths = resolveStatePaths(cfg.stateDir);
  const rulesObj = await loadRulesFile(resolvedDeps, paths);
  const current = rulesObj[siteId];
  if (!current || !current.prev) {
    throw new Error(`${siteId} 无可回滚的 prev 规则`);
  }
  const fromVersion = current.version;
  const restored = { version: current.prev.version, variants: current.prev.variants, prev: null };
  rulesObj[siteId] = restored;
  await saveRulesFile(rulesObj, resolvedDeps, paths);
  return { siteId, fromVersion, toVersion: restored.version };
}

// ── status ───────────────────────────────────────────────────────
/**
 * @param {Array<object>|Record<string,object>} contracts
 * @param {{stateDir?: string}} [cfg]
 * @param {object} [deps]
 */
export async function getStatus(contracts, cfg = {}, deps = {}) {
  const resolvedDeps = resolveDeps(deps);
  const paths = resolveStatePaths(cfg.stateDir);
  const siteList = normalizeContracts(contracts);
  const rulesObj = await loadRulesFile(resolvedDeps, paths);
  const queue = await loadQueueFile(resolvedDeps, paths);

  const sites = siteList.map(site => {
    const rules = currentSiteRules(rulesObj, site);
    const healedEvents = queue
      .filter(e => e.siteId === site.id && (e.status === 'healed' || e.status === 'acked') && e.healedAt)
      .sort((a, b) => Date.parse(b.healedAt) - Date.parse(a.healedAt));
    return {
      siteId: site.id,
      version: rules.version,
      layoutId: rules.variants?.[0]?.layoutId ?? null,
      hasPrev: !!rulesObj?.[site.id]?.prev,
      lastHealedAt: healedEvents[0]?.healedAt ?? null,
    };
  });

  const queueCounts = { pending: 0, observe: 0, failed: 0, healed: 0, acked: 0 };
  for (const e of queue) {
    if (e.type === 'observe') queueCounts.observe++;
    else if (e.status === 'pending') queueCounts.pending++;
    else if (e.status === 'failed') queueCounts.failed++;
    else if (e.status === 'healed') queueCounts.healed++;
    else if (e.status === 'acked') queueCounts.acked++;
  }

  const regression = {};
  for (const site of siteList) {
    const index = await loadRegressionIndex(cfg.stateDir, site.id, resolvedDeps);
    regression[site.id] = index.layouts.map(l => ({ layoutId: l.layoutId, entries: l.entries.length }));
  }

  return { sites, queue: queueCounts, regression };
}
