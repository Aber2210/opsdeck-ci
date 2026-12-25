/** [C-04] 签名 canonical 化单源：递归键排序紧凑 JSON，剔除 signature 键。
 *  背景：plugin-sign.js（签）与 main.js stableStringify（验）曾是两套实现——签名方只排顶层键，
 *  嵌套 dist 保持插入序，验签方递归排序，导致已签名插件一律验签失败。四方必须共用本实现：
 *    - scripts/plugin-sign.js   签名
 *    - main.js                  验签（plugins:install）
 *    - src-tauri/src/market.rs  验签（Rust 侧 canonical() 语义与本文件一致，修改须双向同步）
 *    - 冒烟套件                 sign→verify 往返断言
 */
function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).filter(k => k !== 'signature').sort().map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
  }
  return JSON.stringify(v ?? null);
}
module.exports = { stableStringify };
