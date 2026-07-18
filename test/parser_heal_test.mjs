import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  healPendingEvents,
  rollbackSite,
  regressionIndexPath,
  regressionHtmlPath,
} from '../src/parser_heal.mjs';
import { resolveStatePaths } from '../src/config_util.mjs';
import { EXAMPLE_CONTRACT } from './fixtures/example_contract.mjs';

// ── 共用夹具 ─────────────────────────────────────────────────────
// 全套测试只针对 EXAMPLE_CONTRACT 这一条测试夹具契约。全 DI stub:内存态
// readStateFn/writeStateFn(不碰真实磁盘),callLLMFn 永不真调用外部 LLM,
// notifyFn 只记录不真发通知。

const SITE_ID = EXAMPLE_CONTRACT.id;
const CONTRACTS = [EXAMPLE_CONTRACT];
const STATE_DIR = '/fake-state';
const PATHS = resolveStatePaths(STATE_DIR);
const SEED_VERSION = EXAMPLE_CONTRACT.seedRules.version;
const SEED_LAYOUT_ID = EXAMPLE_CONTRACT.seedRules.variants[0].layoutId;
const FIXED_NOW = Date.parse('2026-07-17T08:00:00.000Z');

function makeMemoryStore(seed = {}) {
  const files = new Map(Object.entries(seed));
  return {
    files,
    readStateFn: async p => (files.has(p) ? files.get(p) : null),
    writeStateFn: async (p, content) => { files.set(p, content); },
  };
}

function makeNotifyRecorder() {
  const calls = [];
  return { calls, notifyFn: async msg => { calls.push(msg); } };
}

function cardHtml({ url, title, date }) {
  return `<div class="post-card"><a class="post-link" href="${url}"><h4>${title}</h4><time>${date}</time></a></div>`;
}

function pageHtml(items) {
  return `<!doctype html><html><head><title>Example Blog - Posts</title></head><body>${items.map(cardHtml).join('\n')}</body></html>`;
}

const NEW_LAYOUT_SELECTOR = 'a.post-link[href^="https://cdn.example-blog.test/posts/"]';
const NEW_LAYOUT_FIELDS = {
  title: { sel: 'h4', attr: 'text' },
  url: { sel: '.', attr: 'href' },
  date: { sel: 'time', attr: 'nearest-date' },
};

function makeHealEvent(overrides = {}) {
  return {
    eventId: overrides.eventId ?? 'evt-1',
    type: 'heal',
    siteId: SITE_ID,
    htmlSha256: overrides.htmlSha256 ?? 'sha-1',
    snapshotPath: overrides.snapshotPath ?? '/fake/snapshot-1.html',
    baseRuleVersion: SEED_VERSION,
    fromLayoutId: SEED_LAYOUT_ID,
    candidateLayoutId: null,
    baselineItems: overrides.baselineItems ?? [
      { title: '文章A完整标题', url: 'https://cdn.example-blog.test/posts/post-a', publishedAt: '2026-07-15', summary: '文章A完整标题', source: 'example-blog' },
      { title: '文章B完整标题', url: 'https://cdn.example-blog.test/posts/post-b', publishedAt: '2026-07-16', summary: '文章B完整标题', source: 'example-blog' },
    ],
    reason: 'l1_extracted',
    attempts: 0,
    nextRetryAt: new Date(FIXED_NOW).toISOString(),
    status: 'pending',
    createdAt: new Date(FIXED_NOW).toISOString(),
    ...overrides,
  };
}

function stubCallLLM(proposal, { onCall } = {}) {
  return async (sys, user, maxTokens, opts) => {
    onCall?.({ sys, user, maxTokens, opts });
    assert.equal(opts.jsonMode, true);
    return JSON.stringify(proposal);
  };
}

// ── ② 首次新布局(无同布局历史)→ 靠 baselineItems recall 通过,发布成功 ──
test('首次新布局: 无同 fromLayoutId 历史 → 豁免回归重放,recall 达标即发布,新 layoutId 系统生成', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  const snapshotHtml = pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' },
    { url: 'https://cdn.example-blog.test/posts/post-b', title: '文章B完整标题', date: '2026-07-16' },
    { url: 'https://cdn.example-blog.test/posts', title: '导航', date: '' },
  ]);
  store.files.set('/fake/snapshot-1.html', snapshotHtml);

  const event = makeHealEvent();
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  let llmCalls = 0;
  const callLLMFn = stubCallLLM(
    { itemSelector: NEW_LAYOUT_SELECTOR, excludeHrefs: ['https://cdn.example-blog.test/posts'], fields: NEW_LAYOUT_FIELDS },
    { onCall: () => { llmCalls++; } }
  );

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(llmCalls, 1);
  assert.equal(summary.healed, 1);
  assert.equal(summary.processed, 1);

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'acked');
  assert.match(queue[0].candidateLayoutId, new RegExp(`^${SITE_ID}-\\d{8}-h\\d+$`));

  const rules = JSON.parse(store.files.get(PATHS.rulesPath));
  const siteRules = rules[SITE_ID];
  assert.equal(siteRules.version, SEED_VERSION + 1);
  assert.equal(siteRules.variants[0].layoutId, queue[0].candidateLayoutId);
  assert.equal(siteRules.variants[0].itemSelector, NEW_LAYOUT_SELECTOR);
  assert.equal(siteRules.prev.version, SEED_VERSION);
  assert.equal(siteRules.prev.variants[0].layoutId, SEED_LAYOUT_ID);

  const regIndex = JSON.parse(store.files.get(regressionIndexPath(STATE_DIR, SITE_ID)));
  assert.equal(regIndex.layouts.length, 1);
  assert.equal(regIndex.layouts[0].layoutId, queue[0].candidateLayoutId);
  assert.deepEqual(
    regIndex.layouts[0].entries[0].expectedItems.sort(),
    ['https://cdn.example-blog.test/posts/post-a', 'https://cdn.example-blog.test/posts/post-b']
  );

  assert.equal(notify.calls.length, 1);
  assert.match(notify.calls[0], /📐/);
});

// ── ① 过拟合规则(只含具体 slug)→ 被同布局 regression 条目拦下 ──
test('过拟合规则: 单 slug 硬编码选择器 → 同 fromLayoutId 历史重放失败,拒绝发布', async () => {
  const priorLayoutId = `${SITE_ID}-20260710-h1`;
  const regressionHtml = pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-x', title: '其他文章X标题', date: '2026-06-01' },
    { url: 'https://cdn.example-blog.test/posts/post-y', title: '其他文章Y标题', date: '2026-06-02' },
  ]);
  const histHtmlPath = regressionHtmlPath(STATE_DIR, SITE_ID, priorLayoutId, 'deadbeef');

  const store = makeMemoryStore({
    [regressionIndexPath(STATE_DIR, SITE_ID)]: JSON.stringify({
      layouts: [{
        layoutId: priorLayoutId,
        entries: [{
          layoutId: priorLayoutId,
          capturedAt: '2026-07-10T00:00:00.000Z',
          htmlSha256: 'deadbeef',
          expectedItems: ['https://cdn.example-blog.test/posts/post-x', 'https://cdn.example-blog.test/posts/post-y'],
          htmlPath: histHtmlPath,
        }],
      }],
    }),
    [histHtmlPath]: regressionHtml,
  });
  const notify = makeNotifyRecorder();

  const failingSnapshot = pageHtml([{ url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' }]);
  store.files.set('/fake/snapshot-1.html', failingSnapshot);

  const event = makeHealEvent({
    fromLayoutId: priorLayoutId,
    baselineItems: [
      { title: '文章A完整标题', url: 'https://cdn.example-blog.test/posts/post-a', publishedAt: '2026-07-15', summary: '文章A完整标题', source: 'example-blog' },
    ],
  });
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  const callLLMFn = stubCallLLM({
    itemSelector: 'a[href="https://cdn.example-blog.test/posts/post-a"]', // 只认这一个 slug,过拟合
    excludeHrefs: [],
    fields: NEW_LAYOUT_FIELDS,
  });

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(summary.healed, 0);
  assert.equal(summary.retrying, 1);

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'pending');
  assert.equal(queue[0].attempts, 1);
  assert.equal(queue[0].lastFailReason, 'validation_failed:regression_replay_failed');

  const rulesRaw = store.files.get(PATHS.rulesPath);
  const rules = rulesRaw ? JSON.parse(rulesRaw) : {};
  assert.ok(!rules[SITE_ID], '过拟合规则不该被发布');
});

// ── ③ CAS 冲突(rules.version 已变)→ 拒写、事件 failed ──
test('CAS 冲突: 队列事件 baseRuleVersion 与当前 rules.version 不一致 → 直接 failed,不调 LLM,不覆盖规则', async () => {
  const store = makeMemoryStore({
    [PATHS.rulesPath]: JSON.stringify({
      [SITE_ID]: { version: SEED_VERSION + 1, variants: EXAMPLE_CONTRACT.seedRules.variants },
    }),
  });
  const notify = makeNotifyRecorder();
  store.files.set('/fake/snapshot-1.html', pageHtml([{ url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' }]));

  const event = makeHealEvent({ baseRuleVersion: SEED_VERSION }); // 陈旧版本号
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  const callLLMFn = async () => { throw new Error('不该调用 LLM'); };

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(summary.failed, 1);
  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'failed');
  assert.equal(queue[0].failReason, 'cas_conflict');

  const rules = JSON.parse(store.files.get(PATHS.rulesPath));
  assert.equal(rules[SITE_ID].version, SEED_VERSION + 1, '规则不该被覆盖');
  assert.equal(notify.calls.length, 1);
  assert.match(notify.calls[0], /⚠️/);
});

// ── ④ observe 事件永不自动治愈 ──
test('observe 事件: type=observe 即使到期也不处理,不调 LLM,状态不变', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  const event = makeHealEvent({ type: 'observe', baselineItems: [] });
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  const callLLMFn = async () => { throw new Error('不该调用 LLM'); };

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(summary.processed, 0);
  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'pending');
  assert.equal(queue[0].attempts, 0);
  assert.equal(notify.calls.length, 0);
});

// ── ⑤ 空 baselineItems 的 heal 事件(防御)→ 不自动发布转 failed ──
test('空 baseline 防御: heal 事件 baselineItems=[] → 直接 failed,不调 LLM', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  const event = makeHealEvent({ baselineItems: [] });
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  const callLLMFn = async () => { throw new Error('不该调用 LLM'); };

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(summary.failed, 1);
  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'failed');
  assert.equal(queue[0].failReason, 'empty_baseline');
  assert.equal(notify.calls.length, 1);
  assert.match(notify.calls[0], /⚠️/);
});

// ── ⑥ rollback 回环 ──
test('rollback: 无 prev 报错;发布成功后 rollback 恢复为 prev(prev 置空)', async () => {
  const store = makeMemoryStore();
  await assert.rejects(() => rollbackSite(SITE_ID, { stateDir: STATE_DIR }, {
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  }), /无可回滚/);

  const notify = makeNotifyRecorder();
  store.files.set('/fake/snapshot-1.html', pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' },
    { url: 'https://cdn.example-blog.test/posts/post-b', title: '文章B完整标题', date: '2026-07-16' },
  ]));
  store.files.set(PATHS.queuePath, JSON.stringify([makeHealEvent()]));
  const callLLMFn = stubCallLLM({ itemSelector: NEW_LAYOUT_SELECTOR, excludeHrefs: [], fields: NEW_LAYOUT_FIELDS });

  await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  const publishedRules = JSON.parse(store.files.get(PATHS.rulesPath));
  assert.equal(publishedRules[SITE_ID].version, SEED_VERSION + 1);

  const result = await rollbackSite(SITE_ID, { stateDir: STATE_DIR }, { readStateFn: store.readStateFn, writeStateFn: store.writeStateFn });
  assert.equal(result.fromVersion, SEED_VERSION + 1);
  assert.equal(result.toVersion, SEED_VERSION);

  const restoredRules = JSON.parse(store.files.get(PATHS.rulesPath));
  assert.equal(restoredRules[SITE_ID].version, SEED_VERSION);
  assert.deepEqual(restoredRules[SITE_ID].variants, EXAMPLE_CONTRACT.seedRules.variants);
  assert.ok(!restoredRules[SITE_ID].prev, 'rollback 后 prev 应置空');
});

// ── ⑦+⑨ 退避序列([1h,4h,16h])与 attempts>=3 终态 + ⚠️ 通知 ──
test('退避+终态: 连续验证失败 → nextRetryAt 按 1h/4h/16h 递增,第 3 次 attempts=3 → failed + notify', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  // 选择器匹配不到任何节点 → verdict 恒为 empty,验证恒失败
  store.files.set('/fake/snapshot-1.html', pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' },
  ]));
  store.files.set(PATHS.queuePath, JSON.stringify([makeHealEvent()]));
  const callLLMFn = stubCallLLM({ itemSelector: '.this-matches-nothing', excludeHrefs: [], fields: NEW_LAYOUT_FIELDS });

  const deps = {
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  };

  const T0 = FIXED_NOW;
  await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, { ...deps, nowFn: () => T0 });
  let queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].attempts, 1);
  assert.equal(queue[0].status, 'pending');
  assert.equal(Date.parse(queue[0].nextRetryAt), T0 + 3600_000); // +1h
  assert.equal(notify.calls.length, 0);

  const T1 = T0 + 3600_000;
  await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, { ...deps, nowFn: () => T1 });
  queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].attempts, 2);
  assert.equal(queue[0].status, 'pending');
  assert.equal(Date.parse(queue[0].nextRetryAt), T1 + 4 * 3600_000); // +4h
  assert.equal(notify.calls.length, 0);

  const T2 = T1 + 4 * 3600_000;
  await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, { ...deps, nowFn: () => T2 });
  queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].attempts, 3);
  assert.equal(queue[0].status, 'failed', 'attempts>=3 应终态 failed');
  assert.equal(notify.calls.length, 1, '终态应且仅应发一次 ⚠️ 通知');
  assert.match(notify.calls[0], /⚠️/);
  assert.match(notify.calls[0], /\/fake\/snapshot-1\.html/, '失败通知应带 snapshotPath');
});

// ── ⑧ 同站每日治愈尝试 ≤3 ──
test('每日上限: 同站第 4 个到期事件在当天超过 3 次尝试后被跳过,不调 LLM', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  const badHtml = pageHtml([{ url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' }]);

  const events = [1, 2, 3, 4].map(n => {
    store.files.set(`/fake/snapshot-${n}.html`, badHtml);
    return makeHealEvent({
      eventId: `evt-${n}`,
      htmlSha256: `sha-${n}`,
      snapshotPath: `/fake/snapshot-${n}.html`,
      createdAt: new Date(FIXED_NOW + n * 1000).toISOString(),
      nextRetryAt: new Date(FIXED_NOW).toISOString(),
    });
  });
  store.files.set(PATHS.queuePath, JSON.stringify(events));

  let llmCalls = 0;
  const callLLMFn = stubCallLLM(
    { itemSelector: '.this-matches-nothing', excludeHrefs: [], fields: NEW_LAYOUT_FIELDS },
    { onCall: () => { llmCalls++; } }
  );

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(llmCalls, 3, '每日上限 3 次,第 4 个事件不该触发 LLM');
  assert.equal(summary.processed, 3);
  assert.equal(summary.skipped, 1);

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  const fourth = queue.find(e => e.eventId === 'evt-4');
  assert.equal(fourth.attempts, 0, '被跳过的事件不消耗 attempts');
  assert.equal(fourth.status, 'pending');
});

// ── ⑨ 无 LLM 配置 → 治愈事件直接失败重试,不抛 ──
test('无 LLM 配置: 未传 callLLMFn → 事件按失败处理(no_llm_configured),不抛异常', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  store.files.set('/fake/snapshot-1.html', pageHtml([{ url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' }]));
  store.files.set(PATHS.queuePath, JSON.stringify([makeHealEvent()]));

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    notifyFn: notify.notifyFn,
    // 故意不传 callLLMFn
  });

  assert.equal(summary.retrying, 1);
  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].lastFailReason, 'no_llm_configured');
});

// ── ⑩ 标题对齐(回归):URL recall 全过但标题被污染 → 拒发布 ──
// LLM 提议的规则用锚点全文当 title,锚内 date+标题粘连(如「2026-07-15文章A完整标题」)。
// 污染标题包含基线标题,双向包含会放行——判别必须是方向性的(候选 ⊋ 基线 = 污染)。
test('标题对齐: 候选标题粘连日期(⊋基线) → title_alignment 拒发布,规则不变', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  const snapshotHtml = pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' },
    { url: 'https://cdn.example-blog.test/posts/post-b', title: '文章B完整标题', date: '2026-07-16' },
  ]);
  store.files.set('/fake/snapshot-1.html', snapshotHtml);
  const event = makeHealEvent();
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  // 提议:selector 正确命中卡片,但 title 取锚点全文(sel:'.')→ date+title 粘连
  const callLLMFn = stubCallLLM({
    itemSelector: NEW_LAYOUT_SELECTOR,
    excludeHrefs: [],
    fields: { title: { sel: '.', attr: 'text' }, url: { sel: '.', attr: 'href' }, date: { sel: 'time', attr: 'nearest-date' } },
  });

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(summary.healed, 0, '污染标题的规则绝不能发布');
  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'pending', '应进入重试而非发布');
  assert.match(queue[0].lastFailReason || '', /title_alignment/);
  // 失败路径可能落盘空规则表 {}(无害);要断言的是「该站规则未被发布/未变版」
  const rulesAfter = store.files.has(PATHS.rulesPath) ? JSON.parse(store.files.get(PATHS.rulesPath)) : {};
  assert.equal(rulesAfter[SITE_ID]?.version ?? SEED_VERSION, SEED_VERSION, '规则版本不得变化');
});

// ── ⑪ 归档写入失败(评审复现):严格排序下,规则必须零改动、事件按普通失败退避重试 ──
// 旧实现是「先改内存 rulesObj → 再写回归归档 → 外层无条件保存 rulesObj」:归档写入
// 失败时,已经被修改的 rulesObj 依然会被外层 catch 之外的无条件 saveRulesFile 落盘,
// 发布出一条从未真正通过完整发布流程的规则。新实现把归档写入挪到规则改动之前,失败
// 直接退避重试,rulesObj 全程不碰。
test('归档写入失败: archiveRegression 写入抛错 → 规则版本不变(仍=seed),事件 pending+attempts=1', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  const snapshotHtml = pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' },
    { url: 'https://cdn.example-blog.test/posts/post-b', title: '文章B完整标题', date: '2026-07-16' },
  ]);
  store.files.set('/fake/snapshot-1.html', snapshotHtml);
  const event = makeHealEvent();
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  const callLLMFn = stubCallLLM({ itemSelector: NEW_LAYOUT_SELECTOR, excludeHrefs: ['https://cdn.example-blog.test/posts'], fields: NEW_LAYOUT_FIELDS });

  // 归档目录(heal-regression/)下的写入一律抛错,模拟磁盘故障/权限问题;队列/规则路径的写入照常放行。
  const failingWriteStateFn = async (p, content) => {
    if (p.includes('heal-regression')) throw new Error('disk full (simulated)');
    store.files.set(p, content);
  };

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: failingWriteStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(summary.healed, 0);
  assert.equal(summary.retrying, 1);

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'pending');
  assert.equal(queue[0].attempts, 1);
  assert.match(queue[0].lastFailReason, /^archive_failed:/);

  const rulesRaw = store.files.get(PATHS.rulesPath);
  const rules = rulesRaw ? JSON.parse(rulesRaw) : {};
  assert.equal(rules[SITE_ID]?.version ?? SEED_VERSION, SEED_VERSION, 'persistedRuleVersion 仍应=seed,归档失败时规则零改动');
  assert.equal(notify.calls.length, 0, '中途重试不该发终态通知');
});

// ── ⑬ 崩溃窗口(评审复现):规则已落盘、队列落盘失败 → 下一轮不得误判 cas_conflict ──
// 规则(processEvent 内落盘)与队列(healPendingEvents 收尾统一落盘)是两个文件,没法
// 真原子。若进程在两次写盘之间崩溃/队列写盘失败:磁盘上规则已是 version+1,事件却还是
// pending(baseRuleVersion=旧)。旧实现下一轮 CAS 直接判 cas_conflict → failed——但当前
// 现行规则恰恰就是这个事件自己发布的。修法:发布时在规则里记 sourceEventId,CAS 冲突时
// 若现行规则正是本事件发布的,协调为 acked(补记)而非 failed。
test('崩溃窗口: 规则写成功+队列写失败 → 下一轮同事件协调为 acked(不误判 cas_conflict)', async () => {
  const store = makeMemoryStore();
  const notify = makeNotifyRecorder();
  const snapshotHtml = pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' },
    { url: 'https://cdn.example-blog.test/posts/post-b', title: '文章B完整标题', date: '2026-07-16' },
  ]);
  store.files.set('/fake/snapshot-1.html', snapshotHtml);
  store.files.set(PATHS.queuePath, JSON.stringify([makeHealEvent()]));

  let llmCalls = 0;
  const callLLMFn = stubCallLLM(
    { itemSelector: NEW_LAYOUT_SELECTOR, excludeHrefs: ['https://cdn.example-blog.test/posts'], fields: NEW_LAYOUT_FIELDS },
    { onCall: () => { llmCalls++; } }
  );

  // 第 1 轮:队列写盘抛错(规则/归档照常),模拟「规则已落盘、队列没落盘」的崩溃窗口
  const queueFailingWriteStateFn = async (p, content) => {
    if (p === PATHS.queuePath) throw new Error('crash between rules and queue persist (simulated)');
    store.files.set(p, content);
  };
  await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: queueFailingWriteStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  const rulesAfterCrash = JSON.parse(store.files.get(PATHS.rulesPath));
  assert.equal(rulesAfterCrash[SITE_ID].version, SEED_VERSION + 1, '前提:规则确已发布');
  assert.equal(JSON.parse(store.files.get(PATHS.queuePath))[0].status, 'pending', '前提:队列没写成,事件仍 pending');

  // 第 2 轮:磁盘恢复正常,同一个事件再次到期
  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: notify.notifyFn,
  });

  assert.equal(summary.failed, 0, '现行规则就是本事件发布的,不得误判 cas_conflict');
  assert.equal(summary.healed, 1, '协调补记应计入 healed');
  assert.equal(llmCalls, 1, '第 2 轮是补记账,不该再调 LLM');

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'acked');
  assert.equal(queue[0].publishedVersion, SEED_VERSION + 1);

  const rules = JSON.parse(store.files.get(PATHS.rulesPath));
  assert.equal(rules[SITE_ID].version, SEED_VERSION + 1, '规则不该被重复发布再 +1');
});

// ── ⑫ 通知失败(评审复现):规则已发布、事件已 healed,不因通知失败被回滚 ──
test('通知失败: notifyFn 抛错 → 规则已发布(version+1)且事件仍是 healed/acked,不回滚', async () => {
  const store = makeMemoryStore();
  const snapshotHtml = pageHtml([
    { url: 'https://cdn.example-blog.test/posts/post-a', title: '文章A完整标题', date: '2026-07-15' },
    { url: 'https://cdn.example-blog.test/posts/post-b', title: '文章B完整标题', date: '2026-07-16' },
  ]);
  store.files.set('/fake/snapshot-1.html', snapshotHtml);
  const event = makeHealEvent();
  store.files.set(PATHS.queuePath, JSON.stringify([event]));

  const callLLMFn = stubCallLLM({ itemSelector: NEW_LAYOUT_SELECTOR, excludeHrefs: ['https://cdn.example-blog.test/posts'], fields: NEW_LAYOUT_FIELDS });
  const throwingNotifyFn = async () => { throw new Error('webhook unreachable (simulated)'); };

  const summary = await healPendingEvents(CONTRACTS, { stateDir: STATE_DIR }, {
    nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn,
    writeStateFn: store.writeStateFn,
    callLLMFn,
    notifyFn: throwingNotifyFn,
  });

  assert.equal(summary.healed, 1, '通知失败不该把本次处理算成失败');
  assert.equal(summary.failed, 0);
  assert.equal(summary.retrying, 0);

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue[0].status, 'acked', '事件应停留在已发布的终态,不因通知失败被打回 pending');
  assert.equal(queue[0].attempts, 0, '通知失败不消耗 attempts(不是一次治愈失败)');

  const rules = JSON.parse(store.files.get(PATHS.rulesPath));
  assert.equal(rules[SITE_ID].version, SEED_VERSION + 1, '规则已发布,不因通知失败回滚');
});
