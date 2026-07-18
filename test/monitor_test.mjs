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
