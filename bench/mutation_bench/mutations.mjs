/**
 * mutations.mjs — 单体测试靶场:7 种典型改版变异(纯函数,确定性,不进生产管线)
 *
 * 每个 transform(html) → html 只字符串变换 bench/mutation_bench/template.html,不依赖随机数、
 * 不依赖外部状态。7 种模式覆盖「结构变了但选择器该不该跟着炸」的不同象限——有几种(class 改名、
 * 多套一层 div、list→ul/li)对 oracle 契约的 seedRules(href 属性选择器,不依赖 class/嵌套层级)
 * 其实是无害的,预期结局是 seed-survived,这本身就是要验证的东西:自愈系统不该为纯装饰性改版
 * 浪费一次真 LLM 治愈调用。
 */

function replaceAll(html, from, to) {
  return html.split(from).join(to);
}

// 1. class 全部改名:post → entry-card(excerpt 类名不受影响)
function renameClasses(html) {
  return replaceAll(html, 'class="post"', 'class="entry-card"');
}

// 2. 卡片外再包两层 div
function wrapExtraLayers(html) {
  return html.replace(/<a class="post"[\s\S]*?<\/a>/g, m => `<div class="wrap-outer"><div class="wrap-inner">${m}</div></div>`);
}

// 3. 日期挪出 <time> 标签、改格式为非 ISO 文本("Jul 15, 2026")
function dateToTextNonIso(html) {
  return html.replace(/<time>2026-07-(\d\d)<\/time>/g, (_, day) => `<span class="posted">Jul ${day}, 2026</span>`);
}

// 4. h3 → h2
function headingLevelChange(html) {
  return replaceAll(replaceAll(html, '<h3>', '<h2>'), '</h3>', '</h2>');
}

// 5. 列表结构改成 ul/li 网格
function listToGrid(html) {
  let out = html
    .replace('<section class="posts">', '<ul class="post-grid">')
    .replace('</section>', '</ul>');
  out = out.replace(/<a class="post"[\s\S]*?<\/a>/g, m => `<li>${m}</li>`);
  return out;
}

// 6. 注入 8 条推荐位/页脚噪声链接:同域 /blog/ 前缀,但 4 条走 /blog/tags/(多段路径,契约天然拒)、
//    4 条带 utm 参数的疑似正文 slug(单段、query 会被 item_contract 的 normalizeUrl 剥离,path 本身
//    仍能通过 articlePathRule——专测「结构上像文章但根本不是」的噪声抗性)。
function injectNoiseLinks(html) {
  const tagNoise = Array.from({ length: 4 }, (_, i) =>
    `<a href="https://articles.oracle-blog.test/blog/tags/topic-${i + 1}">Tag ${i + 1}</a>`
  ).join('\n');
  const utmNoise = Array.from({ length: 4 }, (_, i) =>
    `<a class="post" href="https://articles.oracle-blog.test/blog/promo-${i + 1}?utm_source=digest&utm_campaign=weekly"><h3>推广位标题 ${i + 1}</h3><time>2026-07-18</time></a>`
  ).join('\n');
  const block = `<aside class="recommend">\n${tagNoise}\n</aside>\n<footer class="site-footer">\n${utmNoise}\n</footer>\n`;
  return html.replace('</body>', `${block}</body>`);
}

// 7. 字段顺序调换(time 挪到 h3 前面,选择器不关心顺序,纯装饰)+ slug 路径段加日期前缀
//    (/blog/2026/<slug>)——这一段会被 ORACLE_CONTRACT.articlePathRule(单段 slug)拒收,
//    预期结局是 contract-blocked,不是治愈失败。
function reorderAndBreakPath(html) {
  let out = html.replace(
    /<h3>([^<]*)<\/h3><time>([^<]*)<\/time>/g,
    (_, title, date) => `<time>${date}</time><h3>${title}</h3>`
  );
  out = out.replace(
    /href="https:\/\/articles\.oracle-blog\.test\/blog\/(post-[a-z]+)"/g,
    'href="https://articles.oracle-blog.test/blog/2026/$1"'
  );
  return out;
}

export const MUTATIONS = [
  { id: 'm1', desc: 'class 全部改名(post→entry-card)', transform: renameClasses },
  { id: 'm2', desc: '卡片外再包两层 div', transform: wrapExtraLayers },
  { id: 'm3', desc: '日期挪出 time 标签、改非 ISO 文本格式', transform: dateToTextNonIso },
  { id: 'm4', desc: '标题标签 h3→h2', transform: headingLevelChange },
  { id: 'm5', desc: '列表结构改成 ul/li 网格', transform: listToGrid },
  { id: 'm6', desc: '注入 8 条推荐位/页脚噪声链接', transform: injectNoiseLinks },
  { id: 'm7', desc: '字段顺序调换 + slug 路径加日期前缀(契约应拒)', transform: reorderAndBreakPath },
];
