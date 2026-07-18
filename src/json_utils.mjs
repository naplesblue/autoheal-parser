/**
 * json_utils.mjs — 容错 JSON 解析
 *
 * LLM 吐出的 JSON 经常带 markdown 围栏、<think> 块、尾逗号、未闭合括号/引号，或字符串值
 * 内部未转义的杂散双引号。safeParseJSON 把这些常见形变逐层修复后再解析，全部失败才抛出
 * 一个带原始输出前 200 字的 SyntaxError，方便调用方定位。
 */

// 转义字符串值内部「未转义的杂散半角双引号」。
// 状态机逐字符走:在字符串内遇到 " 时向后看第一个非空字符——是 , : } ] 或结尾
// 则判为合法闭引号;否则判为杂散内部引号(如中文写作里出现的 被标为"已劫持"),转义成 \"。
// 仅作为 safeParseJSON 的后段兜底,合法 JSON 走不到这里,零回归。
function escapeStrayInnerQuotes(s) {
  let out = '', inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inStr) { out += c; if (c === '"') inStr = true; continue; }
    if (c === '\\') { out += c + (s[i + 1] ?? ''); i++; continue; } // 保留转义对
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      const nxt = s[j];
      if (nxt === undefined || nxt === ',' || nxt === ':' || nxt === '}' || nxt === ']') {
        out += c; inStr = false;   // 合法闭引号
      } else {
        out += '\\"';              // 杂散内部引号 → 转义
      }
      continue;
    }
    out += c;
  }
  return out;
}

/** @param {string} raw  LLM 原始输出 @returns {any} 解析后的值;全部修复策略失败时抛 SyntaxError */
export function safeParseJSON(raw) {
  let s = raw;
  // 剥离 markdown fence
  s = s.replace(/^```json\s*/i, '').replace(/```\s*$/i, '');
  // 剥离 <think> 块
  s = s.replace(/<think>[\s\S]*?<\/think>/g, '');
  s = s.trim();
  // 截断修复:找最后一个完整的 brace
  const last = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (last > 0 && !s.endsWith('}') && !s.endsWith(']')) s = s.slice(0, last + 1);
  // 第一次尝试
  try { return JSON.parse(s); } catch {}
  // 修复尾部逗号
  let fixed = s.replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(fixed); } catch {}
  // 修复值内的换行
  let s2 = fixed.replace(/(?<=: *"(?:[^"\\]|\\.)*)\n(?=[^"]*")/g, '\\n');
  try { return JSON.parse(s2); } catch {}
  // 修复未闭合引号和括号
  let s3 = fixed;
  const quoteCount = (s3.match(/(?<!\\)"/g) || []).length;
  if (quoteCount % 2 !== 0) s3 += '"';
  const opens = (s3.match(/[{[]/g) || []).length;
  const closes = (s3.match(/[}\]]/g) || []).length;
  for (let i = 0; i < opens - closes; i++) s3 += s3.includes('[') && !s3.endsWith('}') ? ']' : '}';
  try { return JSON.parse(s3); } catch {}
  // 转义字符串值内部杂散的未转义双引号
  try { return JSON.parse(escapeStrayInnerQuotes(fixed)); } catch {}
  try { return JSON.parse(escapeStrayInnerQuotes(s3)); } catch {}
  // 移除 JS 风格注释
  let s4 = s.replace(/\/\/[^\n]*/g, '');
  try { return JSON.parse(s4); } catch (e) {
    throw new SyntaxError(`JSON 解析失败: ${e.message}\n原始输出前200字: ${raw.slice(0, 200)}`);
  }
}
