/**
 * config_util.mjs — monitor.mjs 与 parser_heal.mjs 共用的三个小适配层
 *
 * 状态文件路径与契约来源都不写死:monitor(L0/L1)与 heal(L2)必须从同一份 cfg.stateDir /
 * 同一份契约集合读写,否则两者会各自演化出互不认账的规则版本。
 *
 * validateContract 是入口处的契约形状校验(见 runMonitor/healPendingEvents):契约写错
 * (如 articlePathRule 传了字符串而不是 RegExp)不该在几层调用之后变成一个语焉不详的
 * TypeError、甚至被某处 fail-open 的 try/catch 悄悄吞掉——那样使用者只会看到"这个站
 * 一直空跑",却永远不知道是契约本身写错了。指名道姓地在入口报错,比运行时静默失败更诚实。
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

/**
 * 契约来源统一成数组:调用方可传数组或 id→契约映射,内部一律按数组遍历/查找。
 * 顺带查 id 唯一性——状态文件(规则/队列/快照/回归归档)全部按 id 分区存,重复 id
 * 会让两个站悄悄共享同一份状态,是比字段类型错误更隐蔽的配置事故,值得在这里直接拒绝。
 */
export function normalizeContracts(contracts) {
  const list = Array.isArray(contracts)
    ? contracts
    : (contracts && typeof contracts === 'object')
      ? Object.values(contracts)
      : [];

  const seen = new Set();
  for (const c of list) {
    const id = c?.id;
    if (typeof id !== 'string' || !id) continue; // id 缺失/类型错由 validateContract 报,这里只查重复
    if (seen.has(id)) {
      throw new Error(`契约 id 重复: '${id}'(状态文件按 id 分区存,重复 id 会让两个站共享同一份状态)`);
    }
    seen.add(id);
  }
  return list;
}

const VALID_FETCH_METHODS = ['plain-fetch'];
const VALID_IDENTITY_MARKER_TYPES = ['title-contains'];

/**
 * 校验一份契约的必填字段/类型是否满足 runMonitor/healPendingEvents 全流程的假设。
 * 校验失败直接抛错(不 fail-open)——契约是配置,配置错误应该在启动/入口处就炸出来,
 * 而不是被某个下游 try/catch 悄悄吞成"这个站一直空跑"。错误信息指名道姓(带 contract id
 * + 字段名 + 期望类型 + 实际值),方便照着改。
 *
 * @param {object} contract
 * @returns {true}
 */
export function validateContract(contract) {
  const id = contract?.id;
  const label = typeof id === 'string' && id ? `'${id}'` : '(缺少 id)';
  const fail = (msg) => { throw new Error(`contract ${label} ${msg}`); };

  // 纯 origin 校验:下游全是与 `new URL(x).origin` 的等值比较(checkIdentity/文章归属),
  // 带路径/尾斜杠的"origin"永远比不中,表现为整站条目静默丢弃——必须在入口拦下。
  const requirePureOrigin = (value, fieldDesc) => {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      fail(`的 ${fieldDesc} 不是合法 URL,得到 ${JSON.stringify(value)}`);
    }
    if (parsed.origin !== value) {
      fail(`的 ${fieldDesc} 应为纯 origin(如 ${JSON.stringify(parsed.origin)},无路径/尾斜杠),得到 ${JSON.stringify(value)}`);
    }
  };

  if (typeof contract?.id !== 'string' || !contract.id) fail('缺少必填字段 id,应为非空 string');
  if (typeof contract.entryOrigin !== 'string' || !contract.entryOrigin) fail('缺少必填字段 entryOrigin,应为非空 string');
  requirePureOrigin(contract.entryOrigin, 'entryOrigin');
  if (typeof contract.entryPath !== 'string') fail('缺少必填字段 entryPath,应为 string');
  // 入口 URL 由 entryOrigin + entryPath 组成。entryPath 若允许 "@other.example/"
  // 或 "//other.example/path"，URL 解析会把 other.example 当成真正主机，导致身份
  // 校验虽然最终拒绝页面，却已经先向契约外域名发出了请求。只接受站内绝对路径：
  // 必须以单个 / 开头；根路径明确写成 "/"，不接受空串或协议相对 URL。
  if (!contract.entryPath.startsWith('/') || contract.entryPath.startsWith('//')) {
    fail(`的 entryPath 应为以单个 / 开头的站内绝对路径(根路径写 "/"),得到 ${JSON.stringify(contract.entryPath)}`);
  }
  // WHATWG URL 会把反斜杠当作路径分隔符；例如 "/\\other.example/" 仍可能被
  // 解析到 other.example。不要只依赖字符串前缀，按真实 URL 语义再核对一次 origin。
  const resolvedEntryUrl = new URL(contract.entryPath, contract.entryOrigin);
  if (resolvedEntryUrl.origin !== contract.entryOrigin) {
    fail(`的 entryPath 解析后必须仍属于 entryOrigin ${JSON.stringify(contract.entryOrigin)},得到 ${JSON.stringify(resolvedEntryUrl.href)}`);
  }

  if (!Array.isArray(contract.articleOrigins) || contract.articleOrigins.length === 0) {
    fail('的 articleOrigins 应为非空数组');
  }
  for (const origin of contract.articleOrigins) {
    requirePureOrigin(origin, `articleOrigins 里 ${JSON.stringify(origin)}`);
  }

  if (!(contract.articlePathRule instanceof RegExp)) {
    fail(`的 articlePathRule 应为 RegExp,得到 ${typeof contract.articlePathRule}`);
  }
  if (contract.articlePathRule.global || contract.articlePathRule.sticky) {
    // g/y 标志让 .test() 携带 lastIndex 状态,同一 RegExp 实例逐条目复用时合法条目会交替失败
    fail(`的 articlePathRule 不允许带 g/y 标志(lastIndex 状态会让逐条目 .test() 交替失败),得到 /${contract.articlePathRule.source}/${contract.articlePathRule.flags}`);
  }

  if (contract.entryTimeoutMs !== undefined) {
    // 可选字段;非有限正数(如字符串)会让 monitor 的预算算出 NaN,超时轮询永不触发
    if (typeof contract.entryTimeoutMs !== 'number' || !Number.isFinite(contract.entryTimeoutMs) || contract.entryTimeoutMs <= 0) {
      fail(`的 entryTimeoutMs 应为有限正数(毫秒)或缺省,得到 ${JSON.stringify(contract.entryTimeoutMs)}`);
    }
  }

  if (!VALID_FETCH_METHODS.includes(contract.fetchMethod)) {
    fail(`的 fetchMethod 应 ∈ [${VALID_FETCH_METHODS.join(', ')}],得到 ${JSON.stringify(contract.fetchMethod)}`);
  }

  if (typeof contract.uaContract !== 'string' || !contract.uaContract) {
    fail('缺少必填字段 uaContract,应为非空 string');
  }

  if (!contract.identityMarker || typeof contract.identityMarker !== 'object') {
    fail('缺少必填字段 identityMarker,应为 object');
  }
  if (!VALID_IDENTITY_MARKER_TYPES.includes(contract.identityMarker.type)) {
    fail(`的 identityMarker.type 应 ∈ [${VALID_IDENTITY_MARKER_TYPES.join(', ')}],得到 ${JSON.stringify(contract.identityMarker.type)}`);
  }
  if (typeof contract.identityMarker.value !== 'string' || !contract.identityMarker.value) {
    fail('的 identityMarker.value 应为非空 string');
  }

  if (typeof contract.source !== 'string' || !contract.source) fail('缺少必填字段 source,应为非空 string');

  if (!contract.seedRules || typeof contract.seedRules !== 'object') fail('缺少必填字段 seedRules,应为 object');
  if (typeof contract.seedRules.version !== 'number') fail('的 seedRules.version 应为 number');
  if (!Array.isArray(contract.seedRules.variants) || contract.seedRules.variants.length === 0) {
    fail('的 seedRules.variants 应为非空数组');
  }
  const VALID_FIELD_ATTRS = ['text', 'href', 'nearest-date'];
  contract.seedRules.variants.forEach((variant, i) => {
    if (typeof variant?.layoutId !== 'string' || !variant.layoutId) {
      fail(`的 seedRules.variants[${i}] 缺少 layoutId,应为非空 string`);
    }
    if (typeof variant?.itemSelector !== 'string' || !variant.itemSelector) {
      fail(`的 seedRules.variants[${i}] 缺少 itemSelector,应为非空 string`);
    }
    // fields 形状:坏 sel/attr 不在这拦的话,会在 rule_parse 深处抛错或静默取空串,
    // 被 fail-open 吞成"这个站一直空跑"——正是本模块头注释声明要避免的失败形态。
    if (!variant?.fields || typeof variant.fields !== 'object') {
      fail(`的 seedRules.variants[${i}] 缺少 fields,应为 { title, url, date } 形状的 object`);
    }
    for (const key of ['title', 'url', 'date', 'summary']) {
      const spec = variant.fields[key];
      if (spec === undefined) {
        if (key === 'summary') continue; // summary 可选,缺省降级为 title
        fail(`的 seedRules.variants[${i}] 缺少 fields.${key},应为 { sel, attr }`);
      }
      if (typeof spec?.sel !== 'string' || !spec.sel) {
        fail(`的 seedRules.variants[${i}] 的 fields.${key}.sel 应为非空 string(CSS 选择器或 '.'),得到 ${JSON.stringify(spec?.sel)}`);
      }
      if (!VALID_FIELD_ATTRS.includes(spec?.attr)) {
        fail(`的 seedRules.variants[${i}] 的 fields.${key}.attr 应 ∈ [${VALID_FIELD_ATTRS.join(', ')}],得到 ${JSON.stringify(spec?.attr)}`);
      }
    }
  });

  return true;
}
