/**
 * config_util.mjs — monitor.mjs 与 parser_heal.mjs 共用的两个小适配层
 *
 * 状态文件路径与契约来源都不写死:monitor(L0/L1)与 heal(L2)必须从同一份 cfg.stateDir /
 * 同一份契约集合读写,否则两者会各自演化出互不认账的规则版本。
 */
import path from 'node:path';

/** 从 cfg.stateDir 派生自愈解析器需要的全部状态文件/目录路径。默认 './state'(相对 cwd)。 */
export function resolveStatePaths(stateDir = './state') {
  return {
    stateDir,
    rulesPath: path.join(stateDir, 'parser-rules.json'),
    queuePath: path.join(stateDir, 'parser-heal-queue.json'),
    snapshotDir: path.join(stateDir, 'heal-snapshots'),
    healRegressionDir: path.join(stateDir, 'heal-regression'),
  };
}

/** 契约来源统一成数组:调用方可传数组或 id→契约映射,内部一律按数组遍历/查找。 */
export function normalizeContracts(contracts) {
  if (Array.isArray(contracts)) return contracts;
  if (contracts && typeof contracts === 'object') return Object.values(contracts);
  return [];
}
