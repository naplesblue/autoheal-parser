import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRuleVariants } from '../src/rule_parse.mjs';
import { EXAMPLE_CONTRACT } from './fixtures/example_contract.mjs';

const exampleRules = EXAMPLE_CONTRACT.seedRules;
const exampleVariant = exampleRules.variants[0];

// 冻结夹具:代表「真实世界的一点混乱」——嵌套 wrapper、nav 噪声、多余空白——但产出应该
// 与下方 EXPECTED 完全一致。这不是真实抓取的快照,是为这个仓库合成的最小可复现样例。
const FIXTURE_HTML = `<!doctype html>
<html>
<head><title>Example Blog</title></head>
<body>
  <nav class="site-nav">
    <a href="https://cdn.example-blog.test/posts/">Posts</a>
  </nav>
  <main>
    <section class="post-list">
      <a class="post-card" href="https://cdn.example-blog.test/posts/first-post">
        <h3>  第一篇文章的完整标题  </h3>
        <time>2026-07-15</time>
      </a>
      <a class="post-card" href="https://cdn.example-blog.test/posts/second-post">
        <h3>第二篇文章的完整标题</h3>
        <time>2026-07-16</time>
      </a>
      <a class="post-card" href="https://cdn.example-blog.test/posts/third-post">
        <h3>第三篇文章的完整标题</h3>
        <time>2026-07-17</time>
      </a>
    </section>
  </main>
</body>
</html>`;

const EXPECTED = {
  layoutId: 'example-blog-2026-07',
  expectedItems: [
    { url: 'https://cdn.example-blog.test/posts/first-post', title: '第一篇文章的完整标题', publishedAt: '2026-07-15' },
    { url: 'https://cdn.example-blog.test/posts/second-post', title: '第二篇文章的完整标题', publishedAt: '2026-07-16' },
    { url: 'https://cdn.example-blog.test/posts/third-post', title: '第三篇文章的完整标题', publishedAt: '2026-07-17' },
  ],
};

test('冻结断言:fixture HTML + seed 规则 → 与 EXPECTED 完全一致(恰 3 条)', () => {
  const out = applyRuleVariants(FIXTURE_HTML, exampleRules);
  assert.equal(out.length, 1);
  assert.equal(out[0].layoutId, EXPECTED.layoutId);

  const { rawItems } = out[0];
  assert.equal(rawItems.length, 3);
  assert.equal(rawItems.length, EXPECTED.expectedItems.length);

  const gotUrls = new Set(rawItems.map(i => i.url));
  const wantUrls = new Set(EXPECTED.expectedItems.map(i => i.url));
  assert.deepEqual(gotUrls, wantUrls);

  for (const want of EXPECTED.expectedItems) {
    const got = rawItems.find(i => i.url === want.url);
    assert.ok(got, `缺少 URL: ${want.url}`);
    assert.equal(got.title, want.title);
    assert.equal(got.publishedAt, want.publishedAt);
  }
});

test('导航排除:产出不含裸 /posts 或 /posts/ 导航链接', () => {
  const out = applyRuleVariants(FIXTURE_HTML, exampleRules);
  const urls = out[0].rawItems.map(i => i.url);
  assert.ok(!urls.includes('https://cdn.example-blog.test/posts'));
  assert.ok(!urls.includes('https://cdn.example-blog.test/posts/'));
});

test('变体独立:两个 variant 各自独立返回,一组空不影响另一组', () => {
  const rules = {
    version: 1,
    variants: [
      {
        layoutId: 'empty-variant',
        itemSelector: 'a[href^="https://does-not-exist.example/"]',
        excludeHrefs: [],
        fields: exampleVariant.fields,
      },
      exampleVariant,
    ],
  };
  const out = applyRuleVariants(FIXTURE_HTML, rules);
  assert.equal(out.length, 2);
  assert.equal(out[0].layoutId, 'empty-variant');
  assert.deepEqual(out[0].rawItems, []);
  assert.equal(out[1].layoutId, exampleVariant.layoutId);
  assert.equal(out[1].rawItems.length, 3);
});

test('坏 HTML 不抛:截断标记 / 空串 / 2MB 大输入 → rawItems 为空数组', () => {
  const rules = { version: 1, variants: [exampleVariant] };

  const truncated = applyRuleVariants('<div', rules);
  assert.equal(truncated.length, 1);
  assert.deepEqual(truncated[0].rawItems, []);

  const empty = applyRuleVariants('', rules);
  assert.equal(empty.length, 1);
  assert.deepEqual(empty[0].rawItems, []);

  const huge = '<div>' + 'x'.repeat(2 * 1024 * 1024) + '</div>';
  assert.doesNotThrow(() => applyRuleVariants(huge, rules));
  const hugeOut = applyRuleVariants(huge, rules);
  assert.equal(hugeOut.length, 1);
  assert.deepEqual(hugeOut[0].rawItems, []);
});

test('引擎不判定:去掉 excludeHrefs 后,选择器匹配到的导航条目也会出现在 rawItems 里', () => {
  const rulesNoExclude = {
    version: 1,
    variants: [
      {
        layoutId: exampleVariant.layoutId,
        itemSelector: exampleVariant.itemSelector,
        excludeHrefs: [], // 故意不排除导航
        fields: exampleVariant.fields,
      },
    ],
  };
  const out = applyRuleVariants(FIXTURE_HTML, rulesNoExclude);
  const urls = out[0].rawItems.map(i => i.url);
  assert.ok(
    urls.includes('https://cdn.example-blog.test/posts/') || urls.includes('https://cdn.example-blog.test/posts'),
    '未排除时应含导航条目,证明引擎本身不做有效性过滤'
  );
});

// ── 引擎缺口修复回归 ──
test('相对 href 按 baseUrl 解析为绝对;无 baseUrl 保持旧行为', async () => {
  const html = '<a class="p" href="/blog/x-post"><h3>标题四字</h3><time>2026-07-15</time></a>';
  const rules = { version: 1, variants: [{ layoutId: 'l', itemSelector: 'a.p', fields: { title: { sel: 'h3', attr: 'text' }, url: { sel: '.', attr: 'href' }, date: { sel: '.', attr: 'nearest-date' } } }] };
  const withBase = applyRuleVariants(html, rules, { baseUrl: 'https://ex.com/blog' });
  assert.ok(withBase[0].rawItems[0].url.startsWith('https://ex.com/'));
  assert.equal(withBase[0].rawItems[0].url, 'https://ex.com/blog/x-post');
  const noBase = applyRuleVariants(html, rules);
  assert.equal(noBase[0].rawItems[0].url, '/blog/x-post');
});

test('英文日期("Jul 15, 2026")识别并归一为 ISO', async () => {
  const html = '<a class="p" href="https://ex.com/blog/y"><h3>标题四字</h3><span>Jul 15, 2026</span></a>';
  const rules = { version: 1, variants: [{ layoutId: 'l', itemSelector: 'a.p', fields: { title: { sel: 'h3', attr: 'text' }, url: { sel: '.', attr: 'href' }, date: { sel: '.', attr: 'nearest-date' } } }] };
  const out = applyRuleVariants(html, rules);
  assert.equal(out[0].rawItems[0].publishedAt, '2026-07-15');
});
