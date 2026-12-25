/** [N43] REST 只读 API / OTLP 日志导出 / API 辅助领域服务（自 main.js 迁出）：
 *  API 令牌鉴权（Bearer 与默认移除的 ?token= 逃生口）、REST 只读端与服务启停、
 *  OTLP 错误/系统日志批量推送、通知测试与 API 令牌重生成。
 *  主进程状态/依赖经 deps 注入：getDb()、saveDb()、resolveEnvValue()、outboundOk()、
 *  t()、auditLog()、ftsSearch()、running/healthState/lastMetrics、alertsApiPayload()、
 *  svcUrlsMain()、handleOps()、fedList()、fedLeases、applyProfileById()、appVersion()、
 *  closeHttpServer()、listenHttp()、sendWebhook()、sendNtfy()；可选 fetchFn 供单测。
 *  IPC 注册（notify:test / api:regen）仍留 main.js（P3 迁移）。 */
const http = require('http');
const crypto = require('crypto');
const { eqToken, redactText, coercePort } = require('./util-lib.js');
const stripAnsi = require('./stripansi-lib.js').stripAnsi;
const { normalizeOtlpConfig, otlpLogsBody, otlpMetricsBody, otlpTracesBody, createTracer } = require('./otel-lib.js');

function createRestService(deps) {
  const {
    getDb, saveDb, resolveEnvValue, outboundOk, t, auditLog, ftsSearch,
    running, healthState, lastMetrics,
    alertsApiPayload, svcUrlsMain, handleOps, fedList, fedLeases, applyProfileById,
    fedGossipDelta = () => ({ ok: false, error: 'disabled' }), fedGossipStats = null,
    appVersion, closeHttpServer, listenHttp, sendWebhook, sendNtfy,
    fetchFn = (...a) => fetch(...a),
    setIntervalFn = (fn, ms) => setInterval(fn, ms), clearIntervalFn = h => clearInterval(h),
  } = deps;

  let apiSrv = null;
  function apiTokens() {
    const db = getDb();
    const list = [resolveEnvValue((db.settings.api || {}).token || '')];   /* [S-11 深化] */
    const fedSecret = resolveEnvValue((db.settings.federation || {}).secret || '');
    if (fedSecret) list.push(fedSecret);       /* [v13 D2] PSK 即联邦内等价令牌（发现节点可读） */
    return list.filter(Boolean);
  }
  function apiAuthOk(req) {
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    /* [S-10] 兑现 deprecations.json：?token= 查询传令牌默认移除（反代/访问日志泄漏面）。
       兼容逃生口：LSM_ALLOW_QUERY_TOKEN=1 显式开启并持续告警 */
    const q = process.env.LSM_ALLOW_QUERY_TOKEN === '1'
      ? (new URL(req.url, 'http://x').searchParams.get('token') || '')
      : (new URL(req.url, 'http://x').searchParams.get('token')
        ? (console.warn('[LSM-DEPRECATED] ?token= 已按 deprecations.json 移除，本次请求拒绝——改用 Authorization: Bearer 头（紧急兼容：LSM_ALLOW_QUERY_TOKEN=1）'), auditLog('rest.query-token-rejected', ''), '')
        : '');
    for (const tk of apiTokens()) {
      if (eqToken(bearer, tk) || eqToken(q, tk)) return true;   /* [O-6] 摘要化常时比较 */
    }
    return false;
  }
  const otlpBuf = [];
  const tracer = createTracer({ max: 200 });
  function otlpFeed(id, entry) {
    const cfg = normalizeOtlpConfig(getDb().settings);
    if (!cfg.logs) return;
    if (entry.stream !== 'stderr' && entry.stream !== 'system') return;   /* 容量约束：仅错误与系统事件 */
    otlpBuf.push({ ts: entry.ts, service: id, sev: entry.stream === 'stderr' ? 'ERROR' : 'INFO',
      text: redactText(stripAnsi(entry.text)).slice(0, 500) });
    if (otlpBuf.length > 200) otlpBuf.splice(0, otlpBuf.length - 200);
  }
  async function otlpFlush() {
    const cfg = normalizeOtlpConfig(getDb().settings);
    if (!cfg.logs || !otlpBuf.length) return;
    const batch = otlpBuf.splice(0, otlpBuf.length);
    const body = JSON.stringify(otlpLogsBody(cfg.service, batch));
    const url = cfg.url + '/v1/logs';
    if (outboundOk(url)) {   /* [R309] */
      try { await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(8000) }); }
      catch { otlpBuf.unshift(...batch.slice(0, 100)); }   /* 失败回灌（截断防膨胀） */
    }
  }
  /* [N117 R244/R263] OTLP metrics 最小导出：仪表快照 + 30s 批量 + 主开关（与 logs/traces 统一编排） */
  function otlpMetricSnapshot() {
    const db = getDb();
    const list = (db.services || []).filter(s => !s.archived);
    if (!list.length) return [];
    const mk = (name, unit, fn) => ({ name, unit, points: list.map(s => ({ attrs: { service: String(s.name || s.id), id: String(s.id) }, value: fn(s) })) });
    const m = s => (lastMetrics && typeof lastMetrics.get === 'function' ? lastMetrics.get(s.id) : null) || {};
    return [
      mk('lsm_service_up', '1', s => (running.has(s.id) ? 1 : 0)),
      mk('lsm_service_health_ready', '1', s => (healthState && healthState.get(s.id) === 'ready' ? 1 : 0)),
      mk('lsm_service_cpu_percent', '%', s => (m(s).cpu == null ? 0 : m(s).cpu)),
      mk('lsm_service_mem_bytes', 'By', s => (m(s).mem || 0) * 1048576),
      mk('lsm_service_processes', '1', s => m(s).procs || 0),
    ];
  }
  async function otlpMetricsFlush() {
    const cfg = normalizeOtlpConfig(getDb().settings);
    if (!cfg.metrics) return;
    const metrics = otlpMetricSnapshot();
    if (!metrics.length) return;
    const url = cfg.url + '/v1/metrics';
    if (!outboundOk(url)) return;
    try {
      await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(otlpMetricsBody(cfg.service, metrics, Date.now())), signal: AbortSignal.timeout(8000) });
    } catch { /* gauge 快照：下周期重新采样，不回灌 */ }
  }
  /* [N117 R283/R262] traceSpan：主开关 traces 子开关门控；trace flush 并入 logs 15s 定时器 */
  function traceSpan(name, fn, attrs) {
    const cfg = normalizeOtlpConfig(getDb().settings);
    if (!cfg.traces) return fn();
    return tracer.traceSpan(name, fn, attrs);
  }
  async function otlpTraceFlush() {
    const cfg = normalizeOtlpConfig(getDb().settings);
    if (!cfg.traces) return;
    const spans = tracer.drain();
    if (!spans.length) return;
    const url = cfg.url + '/v1/traces';
    if (!outboundOk(url)) { tracer.requeue(spans.slice(0, 100)); return; }
    try {
      await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(otlpTracesBody(cfg.service, spans)), signal: AbortSignal.timeout(8000) });
    } catch { tracer.requeue(spans.slice(0, 100)); }
  }
  /* [N117 R263] OTLP 主开关真实接线：setupOpenTelemetry 按当前 settings 重挂定时器（启动/设置变更时调用） */
  const otelTimers = { main: null, metrics: null };
  function stopOpenTelemetry() {
    if (otelTimers.main) { clearIntervalFn(otelTimers.main); otelTimers.main = null; }
    if (otelTimers.metrics) { clearIntervalFn(otelTimers.metrics); otelTimers.metrics = null; }
    return { ok: true, enabled: false, signals: [] };
  }
  function setupOpenTelemetry() {
    stopOpenTelemetry();
    const cfg = normalizeOtlpConfig(getDb().settings);
    if (!cfg.enabled) return { ok: true, enabled: false, signals: [] };
    const signals = [];
    if (cfg.logs || cfg.traces) {
      const t = setIntervalFn(() => { if (cfg.logs) otlpFlush(); if (cfg.traces) otlpTraceFlush(); }, 15000);
      if (t && typeof t.unref === 'function') t.unref();
      otelTimers.main = t;
      if (cfg.logs) signals.push('logs');
      if (cfg.traces) signals.push('traces');
    }
    if (cfg.metrics) {
      const t = setIntervalFn(() => { otlpMetricsFlush(); }, 30000);
      if (t && typeof t.unref === 'function') t.unref();
      otelTimers.metrics = t;
      signals.push('metrics');
    }
    return { ok: true, enabled: true, signals };
  }
  function renderTpl(tpl, ctx) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (k in ctx ? String(ctx[k]) : m));
  }
  function notifyTest() {
    const db = getDb();
    const n = db.settings.notify;
    if (n && n.webhook && n.webhook.url) sendWebhook('test', null, 'notification test');
    if (n && n.ntfy && n.ntfy.topic) sendNtfy('test', 'notification test');
    if (!(n && ((n.webhook && n.webhook.url) || (n.ntfy && n.ntfy.topic)))) return { ok: false, error: t('nt.errUrl') };
    return { ok: true };
  }
  function apiRegen() {
    const db = getDb();
    db.settings.api.token = crypto.randomBytes(16).toString('hex'); saveDb(); return { ok: true };
  }
  let apiSrvChain = Promise.resolve();
  function startApiServer() {
    apiSrvChain = apiSrvChain.then(startApiServerNow, startApiServerNow)
      .catch(e => console.warn('[LSM] api 重启失败:', e.message));
    return apiSrvChain;
  }
  async function startApiServerNow() {
    const db = getDb();
    if (apiSrv) { const old = apiSrv; apiSrv = null; await closeHttpServer(old); }
    const cfg = db.settings.api || {};
    if (!cfg.enabled) return;
    if (!cfg.token) { db.settings.api.token = crypto.randomBytes(16).toString('hex'); saveDb(); }
    const port = coercePort(cfg.port, 9929);
    const host = cfg.bind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    const srv = http.createServer((req, res) => {
      const j = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
      if (!apiAuthOk(req)) return j(403, { ok: false });   /* [v14.2] 统一鉴权：Bearer 头或 ?token= 均可，timingSafeEqual 防时序侧信道 */
      const u = req.url.split('?')[0];
      if (u === '/api/v1/alerts') return j(200, alertsApiPayload());
      if (u === '/api/v1/search') {
        const q = new URL(req.url, 'http://x').searchParams;
        ftsSearch({ q: q.get('q') || '', serviceId: q.get('serviceId') || '', stream: q.get('stream') || 'all',
          from: q.get('from') || null, to: q.get('to') || null, limit: Math.min(100, Number(q.get('limit')) || 50) })
          .then(r => j(r.ok ? 200 : 503, r)).catch(() => j(500, { ok: false }));
        return;
      }
      if (u === '/api/v1/ops' && req.method === 'POST') {
        let body = '';
        req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
        req.on('end', async () => {
          let b; try { b = JSON.parse(body || '{}'); } catch { return j(400, { ok: false }); }
          const r = await handleOps(b);
          return j(r.code, r.body);
        });
        return;
      }
      /* [X-11] lsmctl（docs/24-25）依赖的端点：federation / profiles(+apply) / snapshot */
      if (u === '/api/v1/federation') {
        const out = {
          ts: Date.now(), peers: fedList(),
          leases: [...fedLeases].map(([k, v]) => ({ serviceId: String(k).split('|').pop(), holder: v.holder, expiresAt: v.expiresAt, domain: v.domain })),
        };
        if (typeof fedGossipStats === 'function') out.gossip = fedGossipStats();   /* [N130 R230] gossip v2 概况 */
        return j(200, out);
      }
      if (u === '/api/v1/federation/gossip' && req.method === 'POST') {   /* [N130 R230] delta 拉取端点 */
        let body = '';
        req.on('data', d => { body += d; if (body.length > 65536) req.destroy(); });
        req.on('end', () => {
          let b; try { b = JSON.parse(body || '{}'); } catch { return j(400, { ok: false }); }
          if (!b || typeof b !== 'object' || Array.isArray(b)) return j(400, { ok: false });
          try {
            const r = fedGossipDelta(b);
            return j(r && r.ok === false ? 400 : 200, r);
          } catch (e) {
            return j(400, { ok: false, error: String((e && e.message) || e).slice(0, 120) });
          }
        });
        return;
      }
      if (u === '/api/v1/profiles') return j(200, { ts: Date.now(), profiles: db.profiles.map(p => ({ id: p.id, name: p.name, placement: p.serviceIds })) });
      if (u === '/api/v1/profiles/apply' && req.method === 'POST') {
        let body = '';
        req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
        req.on('end', () => {
          let b; try { b = JSON.parse(body || '{}'); } catch { return j(400, { ok: false }); }
          if (b.confirm !== true) return j(400, { ok: false, error: 'confirm required' });
          const r = applyProfileById(String(b.id || ''), false);   /* CLI 默认不停其他服务（保守语义） */
          return j(r.ok ? 200 : 404, r);
        });
        return;
      }
      if (u === '/api/v1/snapshot') return j(200, {
        ts: Date.now(),
        services: db.services.filter(s => !s.archived).map(s => ({ id: s.id, name: s.name, type: s.type, note: s.note })),
        running: Object.fromEntries([...running].map(([id, r]) => [id, { mode: r.mode }])),
        health: Object.fromEntries(healthState),
        metrics: Object.fromEntries(lastMetrics),
        urls: Object.fromEntries(db.services.filter(s => !s.archived).map(s => [s.id, svcUrlsMain(s)])),
      });
      if (req.method !== 'GET') return j(405, { ok: false });
      if (u === '/api/v1/status') return j(200, {
        ts: Date.now(), version: appVersion(), platform: process.platform,
        running: Object.fromEntries([...running].map(([id, r]) => [id, { mode: r.mode, startedAt: r.startedAt, pid: r.pid }])),
        health: Object.fromEntries(healthState),
        counts: { services: db.services.filter(s => !s.archived).length, running: running.size },
      });
      const ms = /^\/api\/v1\/services\/([^\/]+)$/.exec(u);
      if (ms) {
        const key = decodeURIComponent(ms[1]);
        const svc = db.services.find(s => s.id === key || s.name === key);
        if (!svc || svc.archived) return j(404, { ok: false, error: 'not found' });
        return j(200, { id: svc.id, name: svc.name, type: svc.type, running: running.has(svc.id),
          health: healthState.get(svc.id) || null, metrics: lastMetrics.get(svc.id) || null,
          urls: svcUrlsMain(svc), tags: svc.tags, note: svc.note });
      }
      if (u === '/api/v1/services' || u === '/api/v1/services/') {
        return j(200, { ts: Date.now(), services: db.services.filter(s => !s.archived).map(s => ({
          id: s.id, name: s.name, type: s.type, running: running.has(s.id),
          health: healthState.get(s.id) || null, metrics: lastMetrics.get(s.id) || null, urls: svcUrlsMain(s) })) });
      }
      j(404, { ok: false });
    });
    srv.on('error', e => console.warn('[LSM] api:', e.message));
    apiSrv = srv;
    await listenHttp(srv, port, host);
  }
  async function stopApiServer() {
    if (!apiSrv) return;
    const old = apiSrv; apiSrv = null;
    await closeHttpServer(old);
  }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('notify:test', () => notifyTest());
    ipcHandle('api:regen', () => apiRegen());
  }

  return { apiTokens, apiAuthOk, renderTpl, otlpFeed, otlpFlush, otlpMetricsFlush, otlpTraceFlush, traceSpan, setupOpenTelemetry, stopOpenTelemetry, otlpMetricSnapshot, notifyTest, apiRegen, startApiServer, stopApiServer, registerIpc };
}

module.exports = { createRestService };
