/** [N63] 市场镜像巡检纯函数（R268/R280 补实现）：对比主索引与镜像索引的漂移清单。
 *  索引形状为 market-server 的 `{ plugins: { name: { latest: { distSha256, ... }, versions: [...] } } }`。 */
function diffIndexes(base, other) {
  const drift = [];
  const bp = (base && base.plugins) || {};
  const op = (other && other.plugins) || {};
  for (const n of Object.keys(bp)) {
    const a = ((bp[n] || {}).latest || {}).distSha256 || null;
    const b = (((op[n] || {}).latest) || {}).distSha256 || null;
    if (a !== b) drift.push({ plugin: n, base: a, there: b });
  }
  for (const n of Object.keys(op)) if (!bp[n]) drift.push({ plugin: n, extra: true, base: null, there: ((op[n] || {}).latest || {}).distSha256 || null });
  return drift;
}

module.exports = { diffIndexes };
