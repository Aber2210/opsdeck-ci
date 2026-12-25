/** [N112][R119] 仪表盘降采样纯函数：点数超过 maxPoints 时按桶保留每桶 min/max 峰值点，
 *  输出保持原始时间顺序且长度不超过 maxPoints（默认 600）。 */
export const MAX_POINTS = 600;

export function downsampleSeries(pts, maxPoints = MAX_POINTS, getValue = p => (p && typeof p.v === 'number' ? p.v : 0)) {
  const list = Array.isArray(pts) ? pts : [];
  const limit = Math.max(1, Math.floor(Number(maxPoints) || MAX_POINTS));
  if (list.length <= limit) return list;
  if (limit === 1) return [list[0]];
  const buckets = Math.floor(limit / 2);
  const n = list.length;
  const out = [];
  let lastIdx = -1;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * n / buckets);
    const end = Math.floor((b + 1) * n / buckets);
    if (end <= start) continue;
    let minI = start, maxI = start, minV = getValue(list[start]), maxV = minV;
    for (let i = start + 1; i < end; i++) {
      const v = getValue(list[i]);
      if (v < minV) { minV = v; minI = i; }
      if (v > maxV) { maxV = v; maxI = i; }
    }
    const picked = minI === maxI ? [minI] : [Math.min(minI, maxI), Math.max(minI, maxI)];
    for (const i of picked) {
      if (i <= lastIdx) continue;
      out.push(list[i]);
      lastIdx = i;
    }
  }
  return out;
}
