/** [N121 R290] 性能历史基线纯函数：bench 各项与 render 对历史中位数按容差做回归检测。
 *  current: { ts, wallMs, rssMB, renderMs, bench: {name: ms} }；history: { entries: [same] }。
 *  wall/RSS 不稳定噪音大不入回归门禁（只随 entries 存档，供年报引用）。 */
function quantile(values, p) {
  const a = (values || []).map(Number).filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.min(a.length - 1, Math.max(0, Math.ceil(p * a.length) - 1))];
}
function compareHistory(current, history, opts = {}) {
  const tolPct = Number.isFinite(Number(opts.tolPct)) ? Number(opts.tolPct) : 20;
  const tol = tolPct / 100;
  const entries = Array.isArray(history && history.entries) ? history.entries : [];
  const regressions = [];
  const baseline = {};
  if (!entries.length) return { ok: true, baseline: null, regressions, tolPct, compared: 0 };
  const cur = current || {};
  const benchNames = new Set();
  for (const e of entries) for (const k of Object.keys((e && e.bench) || {})) if (Number.isFinite(Number(e.bench[k]))) benchNames.add(k);
  let compared = 0;
  for (const name of benchNames) {
    const c = Number((cur.bench || {})[name]);
    if (!Number.isFinite(c)) continue;
    const base = quantile(entries.map(e => Number(e && e.bench && e.bench[name])).filter(Number.isFinite), 0.5);
    if (base == null) continue;
    baseline[name] = base;
    compared++;
    if (base > 0 && c > base * (1 + tol))
      regressions.push({ metric: 'bench:' + name, base, cur: c, pct: Math.round((c / base - 1) * 1000) / 10 });
  }
  const rRaw = cur.renderMs;
  const r = rRaw == null || rRaw === '' ? NaN : Number(rRaw);
  if (Number.isFinite(r)) {
    const base = quantile(entries.map(e => Number(e && e.renderMs)).filter(Number.isFinite), 0.5);
    if (base != null) {
      baseline.renderMs = base;
      compared++;
      if (base > 0 && r > base * (1 + tol))
        regressions.push({ metric: 'render', base, cur: r, pct: Math.round((r / base - 1) * 1000) / 10 });
    }
  }
  return { ok: regressions.length === 0, baseline, regressions, tolPct, compared };
}
function appendHistory(history, entry, max = 50) {
  const n = Number.isFinite(Number(max)) && Number(max) > 1 ? Math.floor(Number(max)) : 50;
  const prev = Array.isArray(history && history.entries) ? history.entries.slice(-(n - 1)) : [];
  prev.push(entry);
  return { entries: prev };
}
module.exports = { quantile, compareHistory, appendHistory };
