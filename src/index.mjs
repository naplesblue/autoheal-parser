/**
 * index.mjs — autoheal-parser 公共 API
 *
 * 三层:
 *   L0  applyRuleVariants + validateParsedItems + filterFreshItems  确定性解析,零成本
 *   L1  extractByLLM                                                限时 LLM 兜底,当轮不断供
 *   L2  healPendingEvents / rollbackSite / getStatus                异步自愈,验证闸全过才发布
 *
 * runMonitor 是 L0→L1 的单次编排入口;healPendingEvents 是独立于采集节奏的 L2 步骤,
 * 两者共用同一份 contracts 与 cfg.stateDir(见 config_util.mjs)。
 */
export { applyRuleVariants } from './rule_parse.mjs';
export { validateParsedItems, filterFreshItems } from './item_contract.mjs';
export { probeReadable } from './content_probe.mjs';
export { extractByLLM } from './llm_extract.mjs';
export { runMonitor } from './monitor.mjs';
export {
  healPendingEvents,
  rollbackSite,
  getStatus,
  generateLayoutId,
  computeBackoffMs,
  regressionIndexPath,
  regressionHtmlPath,
} from './parser_heal.mjs';
export { safeParseJSON } from './json_utils.mjs';
export { resolveStatePaths, normalizeContracts, validateContract } from './config_util.mjs';
