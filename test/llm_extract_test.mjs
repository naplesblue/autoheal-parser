import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractByLLM } from '../src/llm_extract.mjs';

// ── 共用 ──
const CONTRACT = {
  articleOrigins: ['https://cdn.example-blog.test'],
  articlePathRule: /^\/posts\/[a-z0-9][a-z0-9-]*$/,
  source: 'example-blog',
};

const LONG_TEXT = '这是一段足够长的正文内容,用来通过 Readability 的 200 字符门槛。'.repeat(10);
const SSR_HTML = `<!doctype html><html><body><article><h1>标题</h1><p>${LONG_TEXT}</p></article></body></html>`;
const CHALLENGE_HTML = `<!doctype html><html><body><p>请完成验证码以继续访问本站点</p></body></html>`;

function htmlResponse(body, { status = 200, headers = {} } = {}) {
  const h = { 'content-type': 'text/html; charset=utf-8', ...headers };
  return {
    status,
    headers: { get: (k) => h[k.toLowerCase()] ?? null },
    text: async () => body,
  };
}

function redirectResponse(location, status = 301) {
  return {
    status,
    headers: { get: (k) => (k.toLowerCase() === 'location' ? location : null) },
    text: async () => '',
  };
}

function fixedCallLLM(rawJsonString) {
  return async () => rawJsonString;
}

// ── 1. 正常路径 ──
test('正常路径: 合法 JSON + SSR 长文 → items 非空,verdict ok', async () => {
  const llmOutput = JSON.stringify({
    items: [
      { title: 'Model X3 发布', url: 'https://cdn.example-blog.test/posts/model-x3', publishedAt: '2026-07-14' },
      { title: 'BenchmarkSuite 说明', url: 'https://cdn.example-blog.test/posts/benchmark-suite', publishedAt: '2026-07-16' },
    ],
  });
  const fetchFn = async () => htmlResponse(SSR_HTML);
  const result = await extractByLLM('<html>...</html>', CONTRACT, {
    callLLMFn: fixedCallLLM(llmOutput),
    fetchFn,
  });
  assert.equal(result.verdict, 'ok');
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items.map(i => i.url).sort(), [
    'https://cdn.example-blog.test/posts/benchmark-suite',
    'https://cdn.example-blog.test/posts/model-x3',
  ]);
});

// ── 2. deadline 放弃(测试本身应 <2s 完成) ──
test('deadline 放弃: callLLMFn 挂起 + nowFn 推进 → 返回 empty + reason deadline', async () => {
  let now = 0;
  const nowFn = () => now;
  // 在 extractByLLM 内部轮询开始运行后,真实推进受控时钟,模拟预算耗尽——
  // 独立于 deadline 的具体数值,只依赖 nowFn 被反复调用这一事实。
  setTimeout(() => { now = 999_999; }, 10);

  let callLLMInvoked = false;
  const callLLMFn = (sys, user, maxTokens, opts) => {
    callLLMInvoked = true;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort);
    });
  };

  const fetchFn = async () => { throw new Error('fetchFn 不应被调用:应在 LLM 阶段就因 deadline 放弃'); };

  const result = await extractByLLM('<html>...</html>', CONTRACT, {
    deadline: 20_000,
    nowFn,
    callLLMFn,
    fetchFn,
  });

  assert.ok(callLLMInvoked, 'callLLMFn 应被调用(用于验证挂起场景下仍能被 deadline 打断)');
  assert.equal(result.verdict, 'empty');
  assert.equal(result.items.length, 0);
  assert.equal(result.reasons[0].reason, 'deadline');
});

// ── 3. SSRF 拒收 ──
test('SSRF 拒收: 私网 IP / 非 https / localhost 全部被内容探针剔除', async () => {
  // 用宽松 contract 让这些恶意 URL 先过静态形状校验,专门验证 probeReadable 自身的
  // SSRF 安全边界(与 item_contract 的 origin 白名单是两道独立的闸)。
  const permissiveContract = {
    articleOrigins: ['https://10.0.0.1', 'http://insecure.example.com', 'https://localhost'],
    articlePathRule: /^\/posts\/.+$/,
    source: 'test:ssrf',
  };
  const llmOutput = JSON.stringify({
    items: [
      { title: '私网 IP 条目占位标题', url: 'https://10.0.0.1/posts/x', publishedAt: '2026-07-14' },
      { title: '非 https 条目占位标题', url: 'http://insecure.example.com/posts/y', publishedAt: '2026-07-14' },
      { title: 'localhost 条目占位标题', url: 'https://localhost/posts/z', publishedAt: '2026-07-14' },
    ],
  });
  const fetchFn = async () => { throw new Error('不应发起真实请求:应在安全边界检查阶段就被拒'); };

  const result = await extractByLLM('<html>...</html>', permissiveContract, {
    callLLMFn: fixedCallLLM(llmOutput),
    fetchFn,
  });

  assert.equal(result.items.length, 0);
  assert.equal(result.verdict, 'invalid');
  assert.equal(result.reasons.length, 3);
  assert.ok(result.reasons.every(r => ['protocol_not_https', 'unsafe_host'].includes(r.reason)));
});

// ── 4. 挑战页拒收 ──
test('挑战页拒收: 200+text/html 但正文 <200 字符 → 条目被剔,reason 留痕', async () => {
  const llmOutput = JSON.stringify({
    items: [
      { title: '挑战页占位标题', url: 'https://cdn.example-blog.test/posts/challenge-page', publishedAt: '2026-07-14' },
    ],
  });
  const fetchFn = async () => htmlResponse(CHALLENGE_HTML);

  const result = await extractByLLM('<html>...</html>', CONTRACT, {
    callLLMFn: fixedCallLLM(llmOutput),
    fetchFn,
  });

  assert.equal(result.items.length, 0);
  assert.equal(result.verdict, 'invalid');
  assert.equal(result.reasons.length, 1);
  assert.equal(result.reasons[0].url, 'https://cdn.example-blog.test/posts/challenge-page');
  assert.equal(result.reasons[0].reason, 'readability_too_short');
});

// ── 5. 重定向安全 ──
test('重定向安全: 首跳 301 指向私网 → 拒收', async () => {
  const llmOutput = JSON.stringify({
    items: [
      { title: '重定向陷阱占位标题', url: 'https://cdn.example-blog.test/posts/redirect-trap', publishedAt: '2026-07-14' },
    ],
  });
  let fetchCallCount = 0;
  const fetchFn = async (url) => {
    fetchCallCount++;
    if (url === 'https://cdn.example-blog.test/posts/redirect-trap') {
      return redirectResponse('https://10.0.0.1/evil');
    }
    throw new Error(`不应到达此分支: ${url}`);
  };

  const result = await extractByLLM('<html>...</html>', CONTRACT, {
    callLLMFn: fixedCallLLM(llmOutput),
    fetchFn,
  });

  assert.equal(result.items.length, 0);
  assert.equal(result.verdict, 'invalid');
  assert.equal(result.reasons[0].reason, 'unsafe_host');
  assert.equal(fetchCallCount, 1, '不应真的向私网 IP 发起第二次请求');
});

// ── 6. LLM 吐坏 JSON ──
test('LLM 吐坏 JSON → 空结果不抛', async () => {
  const fetchFn = async () => { throw new Error('不应被调用'); };
  const result = await extractByLLM('<html>...</html>', CONTRACT, {
    callLLMFn: fixedCallLLM('抱歉,我无法完成这个任务。'),
    fetchFn,
  });
  assert.equal(result.items.length, 0);
  assert.equal(result.verdict, 'empty');
  assert.equal(result.reasons[0].reason, 'json_parse_failed');
});
