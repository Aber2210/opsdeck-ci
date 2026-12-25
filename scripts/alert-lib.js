/** [E-02] 告警 DSL 纯函数单源（自 main.js 抽出，Node --test 可直接测；语义与 src-tauri/src/core.rs 对齐）。
 *  含：clampNum / parseAlertExpr / alertToExpr / normalizeAlert / alertCondText。
 *  修改解析语义时须双向同步 core.rs 的 Rust 实现（其单测 script_seq/parse 用例为镜像）。 */
const crypto = require('crypto');
const clampNum = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def; };

function parseAlertExpr(src) {
  const s = String(src || '').trim();
  if (!s) return { ok: false, error: 'empty' };
  let i = 0;
  const skip = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const ident = () => { skip(); const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(s.slice(i)); if (!m) return null; i += m[0].length; return m[0]; };
  const num = () => { skip(); const m = /^\d+(\.\d+)?/.exec(s.slice(i)); if (!m) return null; i += m[0].length; return parseFloat(m[0]); };
  const atom = () => {
    skip();
    const name = ident(); if (!name) return null;
    if (name === 'event') {
      skip(); if (s[i] !== '(') return null; i++;
      const ev = ident(); if (!ev) return null;
      skip(); if (s[i] !== ')') return null; i++;
      if (!['healthTimeout', 'crash'].includes(ev)) return null;
      return { kind: 'event', event: ev };
    }
    skip();
    const opm = /^(>=|<=|>|<|=)/.exec(s.slice(i)); if (!opm) return null; i += opm[0].length;
    const v = num(); if (v == null) return null;
    if (!['cpu', 'mem', 'procs'].includes(name)) return null;
    return { kind: 'metric', metric: name, op: opm[0], value: v };
  };
  const andExpr = () => {
    let left = atom(); if (!left) return null;
    for (;;) { skip(); if (/^and\b/i.test(s.slice(i))) { i += 3; const r = atom(); if (!r) return null; left = { kind: 'and', l: left, r }; } else return left; }
  };
  const orExpr = () => {
    let left = andExpr(); if (!left) return null;
    for (;;) { skip(); if (/^or\b/i.test(s.slice(i))) { i += 2; const r = andExpr(); if (!r) return null; left = { kind: 'or', l: left, r }; } else return left; }
  };
  const root = orExpr(); if (!root) return { ok: false, error: 'parse' };
  skip();
  let sustain = 30;
  const fm = /^for\s+(\d+)\s*s\b/i.exec(s.slice(i));
  if (fm) { i += fm[0].length; sustain = clampNum(fm[1], 5, 3600, 30); }
  skip();
  if (i < s.length) return { ok: false, error: 'trailing' };
  const hasEvent = JSON.stringify(root).includes('"kind":"event"');
  return { ok: true, ast: root, sustain, hasEvent };
}
function alertToExpr(a) {
  if (a.expr) return String(a.expr);
  if (a.metric === 'healthTimeout' || a.metric === 'crash') return `event(${a.metric})`;
  return `${a.metric || 'cpu'} > ${a.threshold ?? 80} for ${a.sustainSec ?? 30}s`;
}
function normalizeAlert(a) {
  const expr = alertToExpr(a);
  const parsed = parseAlertExpr(expr);
  return {
    id: a.id || crypto.randomUUID(), name: String(a.name || '').slice(0, 60),
    serviceId: typeof a.serviceId === 'string' ? a.serviceId : '*',
    expr, ast: parsed.ok ? parsed.ast : null, sustain: parsed.ok ? parsed.sustain : 30,
    astHasEvent: parsed.ok ? !!parsed.hasEvent : false,
    cooldownSec: clampNum(a.cooldownSec, 30, 86400, 300),
    actions: { notify: !!(a.actions && a.actions.notify), restart: !!(a.actions && a.actions.restart) },
    enabled: a.enabled !== false && parsed.ok,
    parseError: parsed.ok ? null : parsed.error,
    silenceUntil: +a.silenceUntil || 0,
  };
}
function alertCondText(al) {
  if (!al) return '-';
  if (al.expr) return String(al.expr);
  if (al.metric === 'healthTimeout' || al.metric === 'crash') return `event(${al.metric})`;
  return `${al.metric || 'cpu'} > ${al.threshold ?? 80}`;
}
/* [N30] 告警求值纯函数（自 main.js 迁出；指标历史/最新值/健康历史由调用方注入，语义不变） */
function cmpOp(v, op, tv) {
  if (v == null || v < 0) return false;
  switch (op) { case '>': return v > tv; case '>=': return v >= tv; case '<': return v < tv; case '<=': return v <= tv; default: return v === tv; }
}
function evalNodeMetric(n, id, need, metricsHistory) {
  if (n.kind === 'and') return evalNodeMetric(n.l, id, need, metricsHistory) && evalNodeMetric(n.r, id, need, metricsHistory);
  if (n.kind === 'or') return evalNodeMetric(n.l, id, need, metricsHistory) || evalNodeMetric(n.r, id, need, metricsHistory);
  if (n.kind === 'event') return false;
  const arr = (metricsHistory && metricsHistory.get(id)) || [];
  const win = arr.slice(-need);
  if (win.length < need) return false;
  return win.every(p => cmpOp(p[n.metric], n.op, n.value));
}
function evalNodeEvent(n, id, metric, lastMetrics) {
  if (n.kind === 'and') return evalNodeEvent(n.l, id, metric, lastMetrics) && evalNodeEvent(n.r, id, metric, lastMetrics);
  if (n.kind === 'or') return evalNodeEvent(n.l, id, metric, lastMetrics) || evalNodeEvent(n.r, id, metric, lastMetrics);
  if (n.kind === 'event') return n.event === metric;
  const m = (lastMetrics && lastMetrics.get(id)) || {};
  const v = n.metric === 'cpu' ? (m.cpu ?? -1) : n.metric === 'mem' ? (m.mem ?? -1) : (m.procs ?? -1);
  return cmpOp(v, n.op, n.value);
}
function sloSnapshot(healthHistory, running, now) {
  const out = {};
  for (const [id, arr] of healthHistory) {
    const win = arr.filter(x => now - x.t < 3600000);
    if (win.length < 2) continue;
    let readyMs = 0, cursor = win[0].t, cur = win[0].state;
    for (let i = 1; i < win.length; i++) {
      if (cur === 'ready') readyMs += win[i].t - cursor;
      cursor = win[i].t; cur = win[i].state;
    }
    if (cur === 'ready') readyMs += now - cursor;
    out[id] = { windowMs: now - win[0].t, readyMs, pct: Math.round(readyMs / (now - win[0].t) * 1000) / 10 };
  }
  return out;
}
module.exports = { clampNum, parseAlertExpr, alertToExpr, normalizeAlert, alertCondText, cmpOp, evalNodeMetric, evalNodeEvent, sloSnapshot };
