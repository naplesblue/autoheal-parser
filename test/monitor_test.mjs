import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runMonitor } from '../src/monitor.mjs';
import { resolveStatePaths } from '../src/config_util.mjs';
import { EXAMPLE_CONTRACT } from './fixtures/example_contract.mjs';

// ── 共用夹具 ─────────────────────────────────────────────────────
// 内联仿 EXAMPLE_CONTRACT 的真实形状(entryOrigin/entryPath/identityMarker/seedRules)
// 造合成 HTML,不碰网络、不碰真实磁盘(readStateFn/writeStateFn 全部注入内存版)。

const FIXED_NOW = Date.parse('2026-07-17T08:00:00.000Z');
const LONG_TEXT = '这是一段足够长的正文内容,用来通过 Readability 的 200 字符门槛。'.repeat(10);
const ARTICLE_HTML = `<!doctype html><html><body><article><h1>标题</h1><p>${LONG_TEXT}</p></article></body></html>`;
const STATE_DIR = '/fake-state';
const PATHS = resolveStatePaths(STATE_DIR);

function makeMemoryStore(seed = {}) {
  const files = new Map(Object.entries(seed));
  return {
    files,
    readStateFn: async (p) => (files.has(p) ? files.get(p) : null),
    writeStateFn: async (p, content) => { files.set(p, content); },
  };
}

function htmlResponse(body, { status = 200, url } = {}) {
  return {
    status,
    url,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
    text: async () => body,
  };
}

// 仿 EXAMPLE_CONTRACT 的入口页:title + 若干符合 seed 选择器的卡片
function exampleHtml({ title = 'Example Blog', items = [] }) {
  const cards = items
    .map(it => `<a href="https://cdn.example-blog.test/posts/${it.slug}"><h3>${it.title}</h3><span>${it.date}</span></a>`)
    .join('\n');
  return `<!doctype html><html><head><title>${title}</title></head><body>${cards}</body></html>`;
}

// selector 失效场景:结构改版,seed 选择器一个都匹配不到,但身份 title 仍在
const BROKEN_SELECTOR_HTML =
  `<!doctype html><html><head><title>Example Blog - Posts</title></head><body><div class="card">改版后卡片,旧选择器不再匹配</div></body></html>`;

// ── 1. 全陈旧健康路径 ────────────────────────────────────────────
test('全陈旧健康路径: L0 ok 但全旧 → 返回空、零 LLM、零入队', async () => {
  const store = makeMemoryStore();
  let llmCalls = 0;
  const html = exampleHtml({ items: [{ slug: 'old-post-one', title: '旧文章标题一', date: '2020-01-01' }] });

  const fetchFn = async (url) => {
    assert.equal(url, 'https://www.example-blog.test/');
    return htmlResponse(html);
  };
  const callLLMFn = async () => { llmCalls++; return '{"items":[]}'; };

  const result = await runMonitor([EXAMPLE_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.deepEqual(result, []);
  assert.equal(llmCalls, 0, 'L0 命中就该零 LLM 调用');
  assert.equal(store.files.has(PATHS.queuePath), false, '健康路径不该写队列文件');
});

// ── 2. identityMarker 消失 ───────────────────────────────────────
test('identityMarker 消失 → 返空、零 LLM、零入队(source-discovery-fail)', async () => {
  const store = makeMemoryStore();
  let llmCalls = 0;
  const html = exampleHtml({ title: 'Totally Different Site', items: [{ slug: 'whatever', title: '任意标题内容', date: '2026-07-17' }] });

  const fetchFn = async () => htmlResponse(html);
  const callLLMFn = async () => { llmCalls++; return '{"items":[]}'; };

  const result = await runMonitor([EXAMPLE_CONTRACT], { stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.deepEqual(result, []);
  assert.equal(llmCalls, 0);
  assert.equal(store.files.size, 0, '不该写任何状态文件');
});

// ── 3. 入口 fetch 挂起 ───────────────────────────────────────────
test('入口 fetch 挂起(fetchFn 挂到 signal abort) → 12s 预算内 fail-open 返空(测试快速完成)', async () => {
  const store = makeMemoryStore();
  let now = 0;
  const nowFn = () => now;
  // 真实只等一个短 tick(POLL_MS 量级),而不是真等 12s——与 llm_extract_test.mjs 同款手法。
  setTimeout(() => { now = 999_999; }, 10);

  let llmCalls = 0;
  const fetchFn = (url, opts) => new Promise((resolve, reject) => {
    const onAbort = () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort);
  });
  const callLLMFn = async () => { llmCalls++; return '{"items":[]}'; };

  const result = await runMonitor([EXAMPLE_CONTRACT], { stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.deepEqual(result, []);
  assert.equal(llmCalls, 0, '入口都没拿到,不该进 L1');
  assert.equal(store.files.size, 0);
});

// ── 4. selector 失效 → L1 成功 → 入队 heal ──────────────────────
test('selector 失效(L0 invalid) → L1 兜底成功 → 返回 fresh items + 入队 type=heal 带 baselineItems', async () => {
  const store = makeMemoryStore();
  const freshIso = '2026-07-17T07:30:00.000Z'; // FIXED_NOW 前 30 分钟,在 36h 窗口内

  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(BROKEN_SELECTOR_HTML);
    if (url === 'https://cdn.example-blog.test/posts/new-layout-post') return htmlResponse(ARTICLE_HTML);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const callLLMFn = async () => JSON.stringify({
    items: [{ title: '新版博客文章标题', url: 'https://cdn.example-blog.test/posts/new-layout-post', publishedAt: freshIso }],
  });

  const result = await runMonitor([EXAMPLE_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].url, 'https://cdn.example-blog.test/posts/new-layout-post');

  const queueRaw = store.files.get(PATHS.queuePath);
  assert.ok(queueRaw, '应写入队列文件');
  const queue = JSON.parse(queueRaw);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].type, 'heal');
  assert.equal(queue[0].siteId, 'example-blog');
  assert.equal(queue[0].status, 'pending');
  assert.equal(queue[0].baselineItems.length, 1);
  assert.equal(queue[0].baselineItems[0].url, 'https://cdn.example-blog.test/posts/new-layout-post');
});

// ── 5. L1 空 → 入队 observe ──────────────────────────────────────
test('L1 空 → 入队 type=observe、baselineItems 空、当轮返空', async () => {
  const store = makeMemoryStore();
  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(BROKEN_SELECTOR_HTML);
    throw new Error(`unexpected fetch: ${url}(L1 应判空,不该发起探针请求)`);
  };
  const callLLMFn = async () => JSON.stringify({ items: [] });

  const result = await runMonitor([EXAMPLE_CONTRACT], { stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.deepEqual(result, []);
  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue.length, 1);
  assert.equal(queue[0].type, 'observe');
  assert.deepEqual(queue[0].baselineItems, []);
});

// ── 6. 入队去重 ──────────────────────────────────────────────────
test('入队去重: 同 siteId+htmlSha256 二次运行 → 队列不长', async () => {
  const store = makeMemoryStore();
  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(BROKEN_SELECTOR_HTML);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const callLLMFn = async () => JSON.stringify({ items: [] });
  const deps = {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  };

  await runMonitor([EXAMPLE_CONTRACT], { stateDir: STATE_DIR }, deps);
  await runMonitor([EXAMPLE_CONTRACT], { stateDir: STATE_DIR }, deps);

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue.length, 1, '同一份入口 HTML 二次运行不该重复入队');
});

// ── 7. override 规则损坏 → 回退 seed ─────────────────────────────
test('override 规则损坏(readStateFn 返坏 JSON) → 回退 seed 正常解析', async () => {
  const html = exampleHtml({ items: [{ slug: 'fresh-post', title: '最新文章标题', date: '2026-07-17' }] });
  const store = makeMemoryStore({ [PATHS.rulesPath]: '{not valid json' });
  let llmCalls = 0;

  const fetchFn = async () => htmlResponse(html);
  const callLLMFn = async () => { llmCalls++; return '{"items":[]}'; };

  const result = await runMonitor([EXAMPLE_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].url, 'https://cdn.example-blog.test/posts/fresh-post');
  assert.equal(llmCalls, 0, 'seed 规则解析成功,不该走到 L1');
});

// ── 8. 无 LLM 降级档:未传 callLLMFn → L0 失败只告警,不入队 ───────
test('无 LLM 降级档: 未配置 callLLMFn 时 selector 失效 → 不调 L1、不入队、返回空', async () => {
  const store = makeMemoryStore();
  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(BROKEN_SELECTOR_HTML);
    throw new Error(`unexpected fetch: ${url}(未配置 LLM 时不该发起任何兜底请求)`);
  };

  const result = await runMonitor([EXAMPLE_CONTRACT], { stateDir: STATE_DIR }, {
    fetchFn, nowFn: () => FIXED_NOW, // 故意不传 callLLMFn
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.deepEqual(result, []);
  assert.equal(store.files.has(PATHS.queuePath), false, '无 LLM 降级档不该写队列文件');
});

// ── 9. 多站并行入队(评审复现:两站并发触发 heal,读-改-写竞态会丢事件)────
// 旧实现里 processSite 各自「读队列→改→写队列」,Promise.all 并发跑多站时,两站几乎
// 同时读到同一份(旧)队列快照、各自在自己那份副本上追加一个事件再写回——后写的覆盖
// 先写的,最终队列只剩 1 个事件而不是 2 个(评审原话:expectedEvents:2, actualEvents:1)。
// 现在 processSite 只返回候选,不接触队列;runMonitor 在 Promise.all 之后单写者合并、写一次。
const SECOND_CONTRACT = {
  ...EXAMPLE_CONTRACT,
  id: 'example-blog-two',
  entryOrigin: 'https://www.example-blog-two.test',
  articleOrigins: ['https://cdn.example-blog-two.test'],
  identityMarker: { type: 'title-contains', value: 'Example Blog Two' },
  source: 'example-blog-two',
};

const BROKEN_SELECTOR_HTML_2 =
  `<!doctype html><html><head><title>Example Blog Two - Posts</title></head><body><div class="card">改版后卡片,旧选择器不再匹配</div></body></html>`;

test('多站并行入队: 两站同时进 L1 触发 heal → 队列必须恰好 2 个事件(评审复现场景)', async () => {
  const store = makeMemoryStore();
  const freshIso = '2026-07-17T07:30:00.000Z';

  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(BROKEN_SELECTOR_HTML);
    if (url === 'https://www.example-blog-two.test/') return htmlResponse(BROKEN_SELECTOR_HTML_2);
    if (url === 'https://cdn.example-blog.test/posts/new-layout-post') return htmlResponse(ARTICLE_HTML);
    if (url === 'https://cdn.example-blog-two.test/posts/new-layout-post-2') return htmlResponse(ARTICLE_HTML);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const callLLMFn = async (sys, user) => {
    if (user.includes('Example Blog Two')) {
      return JSON.stringify({
        items: [{ title: '新版博客二文章标题', url: 'https://cdn.example-blog-two.test/posts/new-layout-post-2', publishedAt: freshIso }],
      });
    }
    return JSON.stringify({
      items: [{ title: '新版博客文章标题', url: 'https://cdn.example-blog.test/posts/new-layout-post', publishedAt: freshIso }],
    });
  };

  const result = await runMonitor([EXAMPLE_CONTRACT, SECOND_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.equal(result.length, 2, '两站各自 fresh items 都不该丢');

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue.length, 2, '两站并发入队,队列必须恰好 2 个事件(不能因竞态互相覆盖丢成 1 个)');
  const siteIds = queue.map(e => e.siteId).sort();
  assert.deepEqual(siteIds, ['example-blog', 'example-blog-two']);
  assert.ok(queue.every(e => e.type === 'heal' && e.status === 'pending'));
});

// ── 9b. 状态写入失败不破坏 fail-open(评审复现:入队/快照写盘失败丢 freshItems)──
// commitCandidates 若未兜底,快照/队列写盘抛错会让整个 runMonitor reject——
// 此时 L1 已经成功取回内容,「当轮不断供」的核心承诺被状态层 I/O 故障破坏。
test('状态写入失败: L1 已取回 1 条但快照/队列写盘抛错 → runMonitor 仍返回 freshItems(fail-open)', async () => {
  const freshIso = '2026-07-17T07:30:00.000Z';
  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(BROKEN_SELECTOR_HTML);
    if (url === 'https://cdn.example-blog.test/posts/new-layout-post') return htmlResponse(ARTICLE_HTML);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const callLLMFn = async () => JSON.stringify({
    items: [{ title: '新版博客文章标题', url: 'https://cdn.example-blog.test/posts/new-layout-post', publishedAt: freshIso }],
  });

  const result = await runMonitor([EXAMPLE_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: async () => null,
    writeStateFn: async (p) => { throw new Error(`state write failed: ${p}`); },
  });

  assert.equal(result.length, 1, '状态层写盘失败只该丢本轮治愈事件,不该丢已取回的内容');
  assert.equal(result[0].url, 'https://cdn.example-blog.test/posts/new-layout-post');
});

// ── 10. 摘要回源默认关闭 ─────────────────────────────────────────
test('enrichSummaries 缺省关闭: L0 命中且 fresh 场景零回源请求,summary 保持 title 降级', async () => {
  const store = makeMemoryStore();
  let fetchCalls = 0;
  const html = exampleHtml({ items: [{ slug: 'fresh-post', title: '最新一篇文章标题', date: '2026-07-17' }] });

  const fetchFn = async (url) => {
    fetchCalls++;
    if (url === 'https://www.example-blog.test/') return htmlResponse(html);
    throw new Error(`unexpected fetch(enrichSummaries 缺省应关闭,不该发起任何回源请求): ${url}`);
  };

  const result = await runMonitor([EXAMPLE_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR }, {
    // 故意不传 cfg.enrichSummaries
    fetchFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].summary, result[0].title, '未开启回源,summary 应保持标题降级');
  assert.equal(fetchCalls, 1, 'DI fetchFn 计数应=入口 1 次,零回源请求');
});

// ── 11. 摘要回源开启:并发上限 + 重定向到私网被拒(SSRF) ──────────
test('enrichSummaries 开启: 并发 ≤3,且重定向到私网地址的条目被安全边界拒收', async () => {
  const store = makeMemoryStore();
  const items = [1, 2, 3, 4, 5].map(n => ({ slug: `post-${n}`, title: `第${n}篇文章完整标题占位`, date: '2026-07-17' }));
  const html = exampleHtml({ items });

  let concurrent = 0;
  let maxConcurrent = 0;
  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(html);
    // 剩下的都是逐条摘要回源请求
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise(resolve => setTimeout(resolve, 5)); // 制造真实重叠窗口
    concurrent--;
    if (url.includes('post-5')) {
      // 模拟服务端把这一条重定向到私网地址(SSRF 陷阱)
      return {
        status: 302,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://127.0.0.1/internal' : null) },
        text: async () => '',
      };
    }
    return {
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
      text: async () => `<html><head><meta name="description" content="这是 ${url} 对应文章的摘要内容,长度需超过二十个字符的门槛。"></head><body></body></html>`,
    };
  };

  const result = await runMonitor([EXAMPLE_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR, enrichSummaries: true }, {
    fetchFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  assert.equal(result.length, 5);
  assert.ok(maxConcurrent <= 3, `并发上限应 ≤3,实测峰值 ${maxConcurrent}`);

  const post5 = result.find(i => i.url.includes('post-5'));
  assert.equal(post5.summary, post5.title, '重定向到私网的条目应被安全边界拒收,摘要保持标题降级');

  const others = result.filter(i => !i.url.includes('post-5'));
  assert.ok(others.length === 4 && others.every(i => i.summary !== i.title), '其余条目应成功回源拿到摘要');
});

// ── 12+13. 终态名称对齐:去重只对「非终态」事件生效 ─────────────
// L2(parser_heal.mjs)的真实状态机是 pending → healed(瞬时)→ acked / failed。
// 旧代码的 TERMINAL_STATUSES 写的是 resolved/rejected/expired(L2 从未产出的值),
// 导致「未终态事件才算重复」的判定形同虚设:acked/failed(L2 真正的终态)会被
// 误判成「非终态」,同一份坏 HTML 再次触发时永远拒绝重新入队。
test('去重对齐 L2 真实终态: 同 htmlSha256 的事件已是 acked → 允许重新入队(不被误判为未终态)', async () => {
  const store = makeMemoryStore();
  const freshIso = '2026-07-17T07:30:00.000Z';
  const html = BROKEN_SELECTOR_HTML;
  const { createHash } = await import('node:crypto');
  const htmlSha = createHash('sha256').update(html, 'utf-8').digest('hex');

  store.files.set(PATHS.queuePath, JSON.stringify([{
    eventId: 'evt-old', type: 'heal', siteId: 'example-blog', htmlSha256: htmlSha,
    snapshotPath: '/fake/old.html', baseRuleVersion: 1, fromLayoutId: 'example-blog-2026-07',
    candidateLayoutId: 'example-blog-20260710-h1', baselineItems: [], reason: 'l1_extracted',
    attempts: 0, nextRetryAt: FIXED_NOW, status: 'acked', createdAt: FIXED_NOW, healedAt: FIXED_NOW,
  }]));

  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(html);
    if (url === 'https://cdn.example-blog.test/posts/new-layout-post') return htmlResponse(ARTICLE_HTML);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const callLLMFn = async () => JSON.stringify({
    items: [{ title: '新版博客文章标题', url: 'https://cdn.example-blog.test/posts/new-layout-post', publishedAt: freshIso }],
  });

  await runMonitor([EXAMPLE_CONTRACT], { lookbackHours: 36, stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue.length, 2, 'acked 是 L2 真实终态,不该拦下同一份 HTML 的重新入队');
  const pendingEvents = queue.filter(e => e.status === 'pending');
  assert.equal(pendingEvents.length, 1);
});

test('去重对齐 L2 真实终态: 同 htmlSha256 已有 pending 事件 → 不重复入队', async () => {
  const store = makeMemoryStore();
  const html = BROKEN_SELECTOR_HTML;
  const { createHash } = await import('node:crypto');
  const htmlSha = createHash('sha256').update(html, 'utf-8').digest('hex');

  store.files.set(PATHS.queuePath, JSON.stringify([{
    eventId: 'evt-pending', type: 'observe', siteId: 'example-blog', htmlSha256: htmlSha,
    snapshotPath: '/fake/old.html', baseRuleVersion: 1, fromLayoutId: 'example-blog-2026-07',
    candidateLayoutId: null, baselineItems: [], reason: 'l1_empty',
    attempts: 0, nextRetryAt: FIXED_NOW, status: 'pending', createdAt: FIXED_NOW,
  }]));

  const fetchFn = async (url) => {
    if (url === 'https://www.example-blog.test/') return htmlResponse(html);
    throw new Error(`unexpected fetch: ${url}`);
  };
  const callLLMFn = async () => JSON.stringify({ items: [] });

  await runMonitor([EXAMPLE_CONTRACT], { stateDir: STATE_DIR }, {
    fetchFn, callLLMFn, nowFn: () => FIXED_NOW,
    readStateFn: store.readStateFn, writeStateFn: store.writeStateFn,
  });

  const queue = JSON.parse(store.files.get(PATHS.queuePath));
  assert.equal(queue.length, 1, 'pending 是未终态,同一份 HTML 不该重复入队');
});
