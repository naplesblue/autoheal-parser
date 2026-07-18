import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateParsedItems, filterFreshItems } from '../src/item_contract.mjs';

const NOW = Date.parse('2026-07-17T12:00:00.000Z');
const H = 3600_000;

const contract = {
  articleOrigins: ['https://cdn.example-blog.test'],
  articlePathRule: /^\/posts\/[a-z0-9][a-z0-9-]*$/,
  source: 'example-blog',
};

function monthsAgoIso(months) {
  const d = new Date(NOW);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString();
}

function hoursAgoIso(h) {
  return new Date(NOW - h * H).toISOString();
}

test('灵魂用例:结构合法但全是几个月前的旧文 → 解析器健康(ok),新鲜过滤后合法为空', () => {
  const rawItems = [
    { url: 'https://cdn.example-blog.test/posts/product-launch', title: '新产品发布公告', publishedAt: monthsAgoIso(3), summary: 's1' },
    { url: 'https://cdn.example-blog.test/posts/product-update', title: '产品更新公告', publishedAt: monthsAgoIso(5), summary: 's2' },
    { url: 'https://cdn.example-blog.test/posts/team-note', title: '团队动态说明', publishedAt: monthsAgoIso(8), summary: 's3' },
  ];
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.verdict, 'ok');
  assert.equal(result.items.length, 3);
  assert.equal(result.reasons.length, 0);

  const fresh = filterFreshItems(result.items, 36, NOW);
  assert.deepEqual(fresh, []);
});

test('裸路径 /posts/ 不匹配 articlePathRule → 丢弃并留痕', () => {
  const rawItems = [
    { url: 'https://cdn.example-blog.test/posts/', title: '裸路径条目占位', publishedAt: hoursAgoIso(1) },
  ];
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.verdict, 'invalid');
  assert.equal(result.items.length, 0);
  assert.equal(result.reasons.length, 1);
  assert.equal(result.reasons[0].url, 'https://cdn.example-blog.test/posts/');
  assert.equal(result.reasons[0].reason, 'path_rule_mismatch');
});

test('混合:2 合法 + 1 缺 title + 1 坏日期 → 不连坐,合法条目照收', () => {
  const rawItems = [
    { url: 'https://cdn.example-blog.test/posts/post-one', title: '第一篇合法文章', publishedAt: hoursAgoIso(2) },
    { url: 'https://cdn.example-blog.test/posts/post-two', title: '第二篇合法文章', publishedAt: hoursAgoIso(3) },
    { url: 'https://cdn.example-blog.test/posts/post-three', title: '', publishedAt: hoursAgoIso(1) },
    { url: 'https://cdn.example-blog.test/posts/post-four', title: '日期损坏的文章', publishedAt: 'not-a-date' },
  ];
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.items.length, 2);
  assert.equal(result.verdict, 'ok');
  assert.equal(result.reasons.length, 2);
});

test('rawItems 非空但全部无效 → invalid;rawItems 为空数组 → empty', () => {
  const allInvalid = validateParsedItems(
    [{ url: 'not a url', title: 'x', publishedAt: hoursAgoIso(1) }],
    contract,
    { now: NOW },
  );
  assert.equal(allInvalid.verdict, 'invalid');
  assert.equal(allInvalid.items.length, 0);

  const empty = validateParsedItems([], contract, { now: NOW });
  assert.equal(empty.verdict, 'empty');
  assert.equal(empty.items.length, 0);
  assert.equal(empty.reasons.length, 0);
});

test('origin 精确比较,不是 startsWith:伪装子域名/完全不同域名一律拒收', () => {
  const rawItems = [
    { url: 'https://cdn.example-blog.test.evil.com/posts/x', title: '伪装子域名的钓鱼条目', publishedAt: hoursAgoIso(1) },
    { url: 'https://evil.com/posts/x', title: '完全不同域名的条目', publishedAt: hoursAgoIso(1) },
  ];
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.verdict, 'invalid');
  assert.equal(result.items.length, 0);
  assert.equal(result.reasons.length, 2);
  assert.ok(result.reasons.every(r => r.reason === 'origin_not_allowed'));
});

test('未来日期:超过 24h 容差拒收,容差内(2h)照收', () => {
  const rawItems = [
    { url: 'https://cdn.example-blog.test/posts/far-future-post', title: '远未来发布的文章', publishedAt: new Date(NOW + 48 * H).toISOString() },
    { url: 'https://cdn.example-blog.test/posts/near-future-post', title: '近未来发布的文章', publishedAt: new Date(NOW + 2 * H).toISOString() },
  ];
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].url, 'https://cdn.example-blog.test/posts/near-future-post');
  assert.equal(result.reasons.length, 1);
  assert.equal(result.reasons[0].reason, 'publishedAt_too_far_future');
});

test('summary 缺失/空 → 降级为 title', () => {
  const rawItems = [
    { url: 'https://cdn.example-blog.test/posts/no-summary-post', title: '没有摘要的文章', publishedAt: hoursAgoIso(1) },
    { url: 'https://cdn.example-blog.test/posts/blank-summary-post', title: '摘要是空白的文章', publishedAt: hoursAgoIso(1), summary: '   ' },
  ];
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].summary, result.items[0].title);
  assert.equal(result.items[1].summary, result.items[1].title);
});

test('同 URL 带不同 query/hash 归一化去重后剩 1 条', () => {
  const rawItems = [
    { url: 'https://cdn.example-blog.test/posts/dup-post?utm=abc', title: '重复文章第一条', publishedAt: hoursAgoIso(1) },
    { url: 'https://cdn.example-blog.test/posts/dup-post#section-2', title: '重复文章第二条', publishedAt: hoursAgoIso(2) },
    { url: 'https://CDN.EXAMPLE-BLOG.TEST/posts/dup-post?ref=xyz', title: '重复文章第三条', publishedAt: hoursAgoIso(3) },
  ];
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.items.length, 1);
  assert.equal(result.reasons.length, 2);
  assert.ok(result.reasons.every(r => r.reason === 'duplicate_url'));
});

test('产出上限 10 条:11 条合法输入 → items 截断为 10,超出的记入 reasons', () => {
  const rawItems = Array.from({ length: 11 }, (_, i) => ({
    url: `https://cdn.example-blog.test/posts/post-number-${i}`,
    title: `第 ${i} 篇合法文章标题`,
    publishedAt: hoursAgoIso(1),
  }));
  const result = validateParsedItems(rawItems, contract, { now: NOW });
  assert.equal(result.items.length, 10);
  assert.equal(result.verdict, 'ok');
  assert.equal(result.reasons.length, 1);
  assert.equal(result.reasons[0].reason, 'max_items_exceeded');
});

test('filterFreshItems:空结果是合法的,不代表故障', () => {
  const stale = [
    { publishedAt: monthsAgoIso(6) },
    { publishedAt: monthsAgoIso(2) },
  ];
  assert.deepEqual(filterFreshItems(stale, 36, NOW), []);
});

test('filterFreshItems:边界(<=)保留,略超丢弃,不改条目内容', () => {
  const items = [
    { id: 'a', publishedAt: hoursAgoIso(36) },
    { id: 'b', publishedAt: new Date(NOW - 36 * H - 1000).toISOString() },
  ];
  const fresh = filterFreshItems(items, 36, NOW);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].id, 'a');
  assert.deepEqual(fresh[0], items[0]);
});
