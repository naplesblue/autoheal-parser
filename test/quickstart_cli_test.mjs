import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SITES, resolveTargets } from '../examples/quickstart.mjs';

// ── quickstart 小 CLI 的站点解析逻辑(离线,不发任何请求)──────────
// quickstart.mjs 的 main() 由 import.meta 守卫,import 本身不触发网络。

const ALL_IDS = ['anthropic-news', 'anthropic-engineering', 'huggingface-blog', 'manus-blog', 'groq-news'];

test('quickstart CLI: 内置 5 个示例契约,id 与 README 宣传一致', () => {
  assert.deepEqual(DEMO_SITES.map(c => c.id), ALL_IDS);
});

test('quickstart CLI: 无参数默认跑 anthropic-news', () => {
  assert.deepEqual(resolveTargets({}).map(c => c.id), ['anthropic-news']);
});

test('quickstart CLI: --all 跑全部内置示例', () => {
  assert.deepEqual(resolveTargets({ all: true }).map(c => c.id), ALL_IDS);
});

test('quickstart CLI: --site 精确 id 命中', () => {
  assert.deepEqual(resolveTargets({ site: 'manus-blog' }).map(c => c.id), ['manus-blog']);
});

test('quickstart CLI: --site 唯一子串命中(--site huggingface → huggingface-blog)', () => {
  assert.deepEqual(resolveTargets({ site: 'huggingface' }).map(c => c.id), ['huggingface-blog']);
  assert.deepEqual(resolveTargets({ site: 'manus' }).map(c => c.id), ['manus-blog']);
});

test('quickstart CLI: --site 有歧义(anthropic 匹配两个)→ 报错并列出候选', () => {
  assert.throws(() => resolveTargets({ site: 'anthropic' }), (err) => {
    assert.match(err.message, /anthropic-news/);
    assert.match(err.message, /anthropic-engineering/);
    return true;
  });
});

test('quickstart CLI: --site 不认识 → 报错并列出全部可用 id', () => {
  assert.throws(() => resolveTargets({ site: 'no-such-site' }), (err) => {
    for (const id of ALL_IDS) assert.match(err.message, new RegExp(id));
    return true;
  });
});
