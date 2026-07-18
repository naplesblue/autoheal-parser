import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock, releaseLock, refreshLock } from '../src/parser_heal.mjs';
import { resolveStatePaths } from '../src/config_util.mjs';

// ── heal 锁的真实磁盘单测(仓库唯一碰真实文件系统的测试)─────────
// 锁逻辑刻意不走 DI(usingRealDisk 门控下只在默认磁盘 I/O 时启用),内存 store 测不到,
// 全部用例限定在 os.tmpdir() 下的 mkdtemp 目录,finally 强制清理。

const T0 = Date.parse('2026-07-17T08:00:00.000Z');
const STALE_MS = 10 * 60_000; // 与 src 的 LOCK_STALE_MS 保持一致(陈死阈值)

function withTmpDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoheal-lock-test-'));
  try {
    return fn(dir, path.join(resolveStatePaths(dir).stateDir, '.heal.lock'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('基本互斥: 第一次获取成功且带 owner token,新鲜锁存在时第二次获取失败', () => {
  withTmpDir((dir) => {
    const first = acquireLock(dir, T0);
    assert.equal(first.acquired, true);
    assert.ok(first.lockPath, '真实获取应返回 lockPath');
    assert.ok(typeof first.token === 'string' && first.token.length > 0, '锁必须带随机 owner token(旧实现无 token,误删/偷回无从校验)');

    const second = acquireLock(dir, T0 + 1000);
    assert.equal(second.acquired, false, '新鲜锁在,第二个进程必须退让');
    assert.equal(second.holder?.pid, process.pid);
  });
});

test('陈死抢占: 锁超过陈死阈值 → 可抢占,且新锁 token 不同', () => {
  withTmpDir((dir, lockPath) => {
    const first = acquireLock(dir, T0);
    const stolen = acquireLock(dir, T0 + STALE_MS + 1000);
    assert.equal(stolen.acquired, true, '陈死锁应可抢占');
    assert.ok(stolen.token && stolen.token !== first.token);
    const onDisk = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    assert.equal(onDisk.token, stolen.token, '磁盘上的锁应归新抢占者所有');
  });
});

test('token 校验释放: 锁已被抢占后,旧持有者 release 不得删掉抢占者的锁', () => {
  withTmpDir((dir, lockPath) => {
    const first = acquireLock(dir, T0);
    // 模拟:first 假死超时,别的进程合法抢占了锁
    const stolen = acquireLock(dir, T0 + STALE_MS + 1000);
    assert.equal(stolen.acquired, true);

    // first 的 finally/exit handler 姗姗来迟地释放——不能删掉别人的锁
    releaseLock(first.lockPath, first.token);
    assert.ok(fs.existsSync(lockPath), '旧持有者 token 不匹配,不得误删抢占者的锁(旧实现无条件 unlink)');

    // 抢占者自己释放则应删除
    releaseLock(stolen.lockPath, stolen.token);
    assert.ok(!fs.existsSync(lockPath), '持有者本人释放应删除锁文件');
  });
});

test('心跳续期: refreshLock 刷新 ts 后,原本会陈死的锁仍被视为新鲜(合法长任务不被误判)', () => {
  withTmpDir((dir, lockPath) => {
    const first = acquireLock(dir, T0);
    // 长任务:每处理完一个事件心跳一次;到 T0+9min 时续期
    refreshLock(first.lockPath, first.token, T0 + 9 * 60_000);

    // 到 T0+15min:距初次获取已超 10min 陈死阈值,但距心跳只有 6min → 不得被抢占
    const contender = acquireLock(dir, T0 + 15 * 60_000);
    assert.equal(contender.acquired, false, '心跳续期后的锁不该被判陈死抢占(旧实现无心跳,>10min 合法任务必被误判)');

    const onDisk = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    assert.equal(onDisk.token, first.token, '锁仍归原持有者');
  });
});

test('心跳不偷锁: 锁已被合法抢占后,旧持有者 refreshLock 不得把锁改回自己', () => {
  withTmpDir((dir, lockPath) => {
    const first = acquireLock(dir, T0);
    const stolen = acquireLock(dir, T0 + STALE_MS + 1000);
    assert.equal(stolen.acquired, true);

    refreshLock(first.lockPath, first.token, T0 + STALE_MS + 2000);
    const onDisk = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    assert.equal(onDisk.token, stolen.token, '旧持有者的迟到心跳不得覆盖抢占者的锁');
  });
});
