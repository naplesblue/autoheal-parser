import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateContract, normalizeContracts, resolveStatePaths } from '../src/config_util.mjs';
import { runMonitor } from '../src/monitor.mjs';
import { healPendingEvents } from '../src/parser_heal.mjs';
import { EXAMPLE_CONTRACT } from './fixtures/example_contract.mjs';

// ── 共用:一份完整合法契约的深拷贝,单测逐个字段捅坏 ─────────────
function validContract() {
  return JSON.parse(JSON.stringify({
    ...EXAMPLE_CONTRACT,
    articlePathRule: EXAMPLE_CONTRACT.articlePathRule, // JSON 往返会丢 RegExp,单独补回
  }));
}
function freshValidContract() {
  const c = validContract();
  c.articlePathRule = EXAMPLE_CONTRACT.articlePathRule;
  return c;
}

// ── 正向:合法契约通过校验 ───────────────────────────────────────
test('validateContract: 合法契约(EXAMPLE_CONTRACT)通过校验,返回 true', () => {
  assert.equal(validateContract(EXAMPLE_CONTRACT), true);
});

// ── 反向:逐字段捅坏,错误信息指名道姓 ─────────────────────────────
test('validateContract: articlePathRule 传 string 而非 RegExp → 报错且指名道姓', () => {
  const c = freshValidContract();
  c.articlePathRule = '^/posts/';
  assert.throws(() => validateContract(c), (err) => {
    assert.match(err.message, new RegExp(`'${c.id}'`));
    assert.match(err.message, /articlePathRule/);
    assert.match(err.message, /RegExp/);
    return true;
  });
});

test('validateContract: entryOrigin 不是合法 URL → 报错', () => {
  const c = freshValidContract();
  c.entryOrigin = 'not a url';
  assert.throws(() => validateContract(c), /entryOrigin/);
});

test('validateContract: articleOrigins 里混了一个非法 URL → 报错', () => {
  const c = freshValidContract();
  c.articleOrigins = ['https://cdn.example-blog.test', 'not-a-url'];
  assert.throws(() => validateContract(c), /articleOrigins/);
});

test('validateContract: fetchMethod 不在允许集合内 → 报错', () => {
  const c = freshValidContract();
  c.fetchMethod = 'headless-browser';
  assert.throws(() => validateContract(c), /fetchMethod/);
});

test('validateContract: identityMarker.type 不在允许集合内 → 报错', () => {
  const c = freshValidContract();
  c.identityMarker = { type: 'meta-tag-contains', value: 'x' };
  assert.throws(() => validateContract(c), /identityMarker\.type/);
});

test('validateContract: 缺少 id → 报错(缺少 id)', () => {
  const c = freshValidContract();
  delete c.id;
  assert.throws(() => validateContract(c), /缺少 id/);
});

test('validateContract: seedRules.variants 为空数组 → 报错', () => {
  const c = freshValidContract();
  c.seedRules = { version: 1, variants: [] };
  assert.throws(() => validateContract(c), /seedRules\.variants/);
});

test('validateContract: seedRules.variants[0] 缺 itemSelector → 报错并带下标', () => {
  const c = freshValidContract();
  c.seedRules = { version: 1, variants: [{ layoutId: 'x', fields: {} }] };
  assert.throws(() => validateContract(c), /variants\[0\].*itemSelector/);
});

// ── normalizeContracts:id 唯一性 ────────────────────────────────
test('normalizeContracts: 重复 id → 报错(状态文件按 id 分区存)', () => {
  const a = freshValidContract();
  const b = freshValidContract(); // 同一个 id
  assert.throws(() => normalizeContracts([a, b]), /重复/);
});

test('normalizeContracts: 不同 id 正常通过', () => {
  const a = freshValidContract();
  const b = { ...freshValidContract(), id: 'example-blog-two' };
  assert.deepEqual(normalizeContracts([a, b]).map(c => c.id), [a.id, b.id]);
});

// ── 入口先验:runMonitor / healPendingEvents 遇到坏契约直接抛,不 fail-open 吞掉 ──
test('runMonitor: 契约 articlePathRule 不是 RegExp → 直接抛出,不静默吞掉', async () => {
  const badContract = freshValidContract();
  badContract.articlePathRule = '^/posts/';
  await assert.rejects(
    () => runMonitor([badContract], {}, { fetchFn: async () => { throw new Error('不该发起任何请求'); } }),
    /articlePathRule/
  );
});

test('healPendingEvents: 契约缺 fetchMethod → 直接抛出,不静默吞掉、不触碰状态目录', async () => {
  const badContract = freshValidContract();
  delete badContract.fetchMethod;
  const STATE_DIR = '/fake-state-validate';
  const files = new Map();
  const readStateFn = async p => (files.has(p) ? files.get(p) : null);
  const writeStateFn = async (p, content) => { files.set(p, content); };

  await assert.rejects(
    () => healPendingEvents([badContract], { stateDir: STATE_DIR }, { readStateFn, writeStateFn }),
    /fetchMethod/
  );
  assert.equal(files.size, 0, '校验失败应在碰任何状态文件之前抛出');
});
