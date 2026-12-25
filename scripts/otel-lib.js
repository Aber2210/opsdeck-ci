/** [N117] 可观测性纯函数（R263/R244/R283/R262）：
 *  - normalizeOtlpConfig：主开关 + 三信号（logs/metrics/traces）归一；兼容旧版仅配 url 的日志导出；
 *  - OTLP/HTTP JSON 请求体构造：logs / metrics / traces；
 *  - createTracer：同步 + Promise 感知的 traceSpan（try/catch/finally 语义；嵌套只记根；环形上限）。
 *  不引入任何依赖，无副作用；定时与网络接线在 rest-service.js。 */
const crypto = require('crypto');

const DEFAULT_SERVICE = 'lsm';

function normalizeOtlpConfig(settings) {
  const o = ((settings || {}).observability || {}).otlp || {};
  const url = String(o.url || '').trim().replace(/\/+$/, '');
  const legacy = o.enabled === undefined && !!url;
  const enabled = o.enabled === undefined ? !!url : !!o.enabled;
  const on = !!(enabled && url);
  const flag = (v, dflt) => (v === undefined ? dflt : !!v);
  return {
    enabled: on,
    legacy,
    url,
    service: String(o.service || DEFAULT_SERVICE).slice(0, 80) || DEFAULT_SERVICE,
    logs: on && flag(o.logs, true),
    metrics: on && flag(o.metrics, legacy ? false : true),
    traces: on && flag(o.traces, legacy ? false : true),
  };
}

function otlpLogsBody(service, batch) {
  return {
    resourceLogs: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: String(service || DEFAULT_SERVICE) } }] },
      scopeLogs: [{
        logRecords: (batch || []).map(x => ({
          timeUnixNano: String(x.ts * 1e6),
          severityText: x.sev,
          body: { stringValue: x.text },
          attributes: [{ key: 'lsm.service', value: { stringValue: x.service } }],
        })),
      }],
    }],
  };
}

function otlpMetricsBody(service, metrics, nowMs) {
  const nano = String(Math.round((Number(nowMs) || Date.now()) * 1e6));
  return {
    resourceMetrics: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: String(service || DEFAULT_SERVICE) } }] },
      scopeMetrics: [{
        scope: { name: 'lsm' },
        metrics: (metrics || []).map(m => ({
          name: m.name,
          unit: m.unit || '1',
          gauge: {
            dataPoints: (m.points || []).map(p => ({
              asDouble: Number(p.value) || 0,
              timeUnixNano: nano,
              attributes: Object.entries(p.attrs || {}).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })),
            })),
          },
        })),
      }],
    }],
  };
}

function otlpTracesBody(service, spans) {
  return {
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: String(service || DEFAULT_SERVICE) } }] },
      scopeSpans: [{
        scope: { name: 'lsm' },
        spans: (spans || []).map(s => {
          const attrs = [{ key: 'lsm.duration_ms', value: { doubleValue: Number(s.durMs) || 0 } }];
          if (s.error) attrs.push({ key: 'lsm.error', value: { stringValue: String(s.error).slice(0, 200) } });
          for (const [k, v] of Object.entries(s.attrs || {})) {
            const key = 'lsm.' + String(k).slice(0, 40);
            if (typeof v === 'number') attrs.push({ key, value: { doubleValue: v } });
            else if (typeof v === 'boolean') attrs.push({ key, value: { boolValue: v } });
            else attrs.push({ key, value: { stringValue: String(v).slice(0, 200) } });
          }
          return {
            traceId: s.traceId,
            spanId: s.spanId,
            name: s.name,
            kind: 1,
            startTimeUnixNano: String(Math.round(s.ts * 1e6)),
            endTimeUnixNano: String(Math.round((s.ts + (Number(s.durMs) || 0)) * 1e6)),
            status: { code: s.status === 'error' ? 2 : 1 },
            attributes: attrs,
          };
        }),
      }],
    }],
  };
}

function createTracer(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Number(process.hrtime.bigint()) / 1e6;
  const max = Number.isFinite(opts.max) && opts.max > 0 ? Math.floor(opts.max) : 200;
  const idFn = typeof opts.idFn === 'function' ? opts.idFn : (bytes) => crypto.randomBytes(bytes).toString('hex');
  const buf = [];
  let active = 0;

  function record(rec) {
    if (buf.length >= max) buf.splice(0, buf.length - max + 1);
    buf.push(rec);
  }
  function traceSpan(name, fn, attrs) {
    if (active > 0) return fn();          /* 嵌套：只记根 span（容量约束如实标注） */
    const start = now();
    const ts = Date.now();
    const traceId = idFn(16), spanId = idFn(8);
    const make = (err) => {
      const rec = {
        name: String(name || 'span').slice(0, 120),
        ts, traceId, spanId,
        durMs: Math.max(0, Math.round((now() - start) * 1000) / 1000),
        status: err ? 'error' : 'ok',
      };
      if (err) rec.error = String((err && err.message) || err).slice(0, 200);
      if (attrs && typeof attrs === 'object') rec.attrs = attrs;
      return rec;
    };
    active++;
    let r;
    try { r = fn(); }
    catch (e) { active = Math.max(0, active - 1); record(make(e)); throw e; }
    active = Math.max(0, active - 1);
    if (r && typeof r.then === 'function') {
      return Promise.resolve(r).then(
        v => { record(make(null)); return v; },
        e => { record(make(e)); throw e; });
    }
    record(make(null));
    return r;
  }
  function drain() { return buf.splice(0, buf.length); }
  function requeue(items) {
    if (!Array.isArray(items) || !items.length) return;
    for (const it of items) record(it);
  }
  return { traceSpan, drain, requeue, get size() { return buf.length; }, max };
}

module.exports = { normalizeOtlpConfig, otlpLogsBody, otlpMetricsBody, otlpTracesBody, createTracer };
