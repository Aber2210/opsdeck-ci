/** [N43] REST/OTLP/API 辅助领域服务单测：scripts/rest-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const http = require('http');
const { createRestService } = require('../../scripts/rest-service.js');

function closeServer(srv) {
  return new Promise(resolve => {
    if (!srv) return resolve();
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    try {
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
      srv.close(fin);
    } catch { fin(); }
    setTimeout(fin, 1000).unref?.();
  });
}
function listenServer(srv, port, host) {
  return new Promise(resolve => {
    const done = () => { srv.off('error', onErr); srv.off('listening', done); resolve(); };
    const onErr = () => done();
    srv.once('error', onErr);
    srv.once('listening', done);
    srv.listen(port, host);
  });
}
function mk(overrides = {}) {
  const db = { settings: { api: {}, federation: {}, notify: {}, observability: {} }, services: [], profiles: [] };
  let saves = 0;
  const calls = { audit: [], webhook: [], ntfy: [], apply: [], handled: [], fts: [], alerts: 0 };
  const running = new Map(), healthState = new Map(), lastMetrics = new Map(), fedLeases = new Map();
  let applyResult = { ok: true, started: [] };
  let handleResult = { code: 200, body: { ok: true } };
  const svc = createRestService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    resolveEnvValue: v => v,
    outboundOk: () => true,
    t: k => `t:${k}`,
    auditLog: (...a) => calls.audit.push(a),
    ftsSearch: async p => { calls.fts.push(p); return { ok: true, results: [] }; },
    running, healthState, lastMetrics,
    alertsApiPayload: () => { calls.alerts++; return { ts: 1, alerts: [] }; },
    svcUrlsMain: s => [`http://u/${s.id}`],
    handleOps: async b => { calls.handled.push(b); return handleResult; },
    fedList: () => [{ id: 'p1', name: 'N1', host: 'h1' }],
    fedLeases,
    applyProfileById: (id, stopOthers) => { calls.apply.push([id, stopOthers]); return applyResult; },
    appVersion: () => '15.0.2',
    closeHttpServer: closeServer,
    listenHttp: listenServer,
    sendWebhook: (...a) => calls.webhook.push(a),
    sendNtfy: (...a) => calls.ntfy.push(a),
    fetchFn: async () => ({ ok: true }),
  }, overrides));
  return {
    svc, db, calls, running, healthState, lastMetrics, fedLeases,
    saves: () => saves,
    setApplyResult: r => { applyResult = r; },
    setHandleResult: r => { handleResult = r; },
  };
}
function fakeReq(headers = {}, url = '/api/v1/status') {
  return { headers, url };
}
async function withEnv(name, value, fn) {
  const old = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return await fn(); } finally {
    if (old === undefined) delete process.env[name]; else process.env[name] = old;
  }
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function req(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, path: p, method,
      headers: Object.assign({ Connection: 'close' }, data != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}, headers) },
    res => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', d => { buf += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', reject);
    if (data != null) r.write(data);
    r.end();
  });
}

test('apiTokens/apiAuthOk/renderTpl: 令牌来源、Bearer 鉴权、?token= 默认拒绝与逃生口', async () => {
  const h = mk();
  assert.deepEqual(h.svc.apiTokens(), []);
  h.db.settings.api.token = 't1';
  h.db.settings.federation.secret = 'psk';
  assert.deepEqual(h.svc.apiTokens(), ['t1', 'psk']);
  h.db.settings.api.token = '';
  assert.deepEqual(h.svc.apiTokens(), ['psk']);
  h.db.settings.federation.secret = '';
  assert.deepEqual(h.svc.apiTokens(), []);

  h.db.settings.api.token = 't1';
  h.db.settings.federation.secret = 'psk';
  assert.equal(h.svc.apiAuthOk(fakeReq({ authorization: 'Bearer t1' })), true);
  assert.equal(h.svc.apiAuthOk(fakeReq({ authorization: 'Bearer psk' })), true);
  assert.equal(h.svc.apiAuthOk(fakeReq({ authorization: 'Bearer nope' })), false);
  assert.equal(h.svc.apiAuthOk(fakeReq({ authorization: 't1' })), false);
  assert.equal(h.svc.apiAuthOk(fakeReq({}, '/api/v1/status')), false);
  /* 默认拒绝 ?token= 并记录审计/告警 */
  const origWarn = console.warn;
  const warns = [];
  console.warn = m => { warns.push(String(m)); };
  try {
    await withEnv('LSM_ALLOW_QUERY_TOKEN', undefined, () => {
      assert.equal(h.svc.apiAuthOk(fakeReq({}, '/api/v1/status?token=t1')), false);
    });
    assert.ok(warns.some(x => x.includes('LSM-DEPRECATED')));
    assert.ok(h.calls.audit.some(x => x[0] === 'rest.query-token-rejected'));
    await withEnv('LSM_ALLOW_QUERY_TOKEN', '1', () => {
      assert.equal(h.svc.apiAuthOk(fakeReq({}, '/api/v1/status?token=t1')), true);
      assert.equal(h.svc.apiAuthOk(fakeReq({}, '/api/v1/status?token=bad')), false);
    });
  } finally { console.warn = origWarn; }

  assert.equal(h.svc.renderTpl('[{host}] {name} {cond}', { host: 'h1', name: 'n', cond: 'c' }), '[h1] n c');
  assert.equal(h.svc.renderTpl('{missing} {name}', { name: 'x' }), '{missing} x');
  assert.equal(h.svc.renderTpl('', {}), '');
  assert.equal(h.svc.renderTpl(null, {}), '');
});

test('otlpFeed/otlpFlush: 仅错误/系统事件、ANSI 剥离与脱敏、200 上限、失败回灌', async () => {
  const calls = [];
  let fail = false;
  const h = mk({ fetchFn: async (url, opts) => { calls.push({ url, opts }); if (fail) throw new Error('down'); return { ok: true }; } });
  try {
    h.db.settings.observability.otlp = { service: 'ops' };
    h.svc.otlpFeed('s1', { stream: 'stderr', ts: 1, text: 'x' });
    await h.svc.otlpFlush();
    assert.equal(calls.length, 0);

    h.db.settings.observability.otlp = { url: 'http://otlp.example///', service: 'ops' };
    h.svc.otlpFeed('s1', { stream: 'stdout', ts: 1, text: 'ignored' });
    h.svc.otlpFeed('s1', { stream: 'stderr', ts: 100, text: '\x1b[31mboom\x1b[0m password=topsecret' });
    h.svc.otlpFeed('s2', { stream: 'system', ts: 200, text: 'started' });
    await h.svc.otlpFlush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://otlp.example/v1/logs');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
    const body = JSON.parse(calls[0].opts.body);
    const logs = body.resourceLogs[0].scopeLogs[0].logRecords;
    assert.equal(logs.length, 2);
    assert.equal(logs[0].timeUnixNano, '100000000');
    assert.equal(logs[0].severityText, 'ERROR');
    assert.ok(logs[0].body.stringValue.includes('boom'));
    assert.ok(!logs[0].body.stringValue.includes('topsecret'));
    assert.equal(logs[0].attributes[0].value.stringValue, 's1');
    assert.equal(logs[1].severityText, 'INFO');
    assert.equal(logs[1].body.stringValue, 'started');

    /* 200 条上限 */
    calls.length = 0;
    for (let i = 0; i < 205; i++) h.svc.otlpFeed('s1', { stream: 'system', ts: i, text: `m${i}` });
    await h.svc.otlpFlush();
    const logs2 = JSON.parse(calls[0].opts.body).resourceLogs[0].scopeLogs[0].logRecords;
    assert.equal(logs2.length, 200);
    assert.equal(logs2[0].timeUnixNano, String(5 * 1e6));

    /* 出站拒绝不请求 */
    calls.length = 0;
    const h2 = mk({ outboundOk: () => false, fetchFn: async (...a) => { calls.push(a); } });
    h2.db.settings.observability.otlp = { url: 'http://blocked/v1/logs' };
    h2.svc.otlpFeed('s1', { stream: 'stderr', ts: 1, text: 'x' });
    await h2.svc.otlpFlush();
    assert.equal(calls.length, 0);

    /* 失败回灌（最多 100 条） */
    calls.length = 0;
    h.svc.otlpFeed('s1', { stream: 'stderr', ts: 1, text: 'a' });
    h.svc.otlpFeed('s1', { stream: 'stderr', ts: 2, text: 'b' });
    h.svc.otlpFeed('s1', { stream: 'stderr', ts: 3, text: 'c' });
    fail = true;
    await h.svc.otlpFlush();
    assert.equal(calls.length, 1);
    fail = false;
    await h.svc.otlpFlush();
    assert.equal(calls.length, 2);
    const logs3 = JSON.parse(calls[1].opts.body).resourceLogs[0].scopeLogs[0].logRecords;
    assert.deepEqual(logs3.map(x => x.body.stringValue), ['a', 'b', 'c']);
  } finally { /* noop */ }
});

test('notifyTest/apiRegen: 通知测试渠道分派与 API 令牌重生成', () => {
  const h = mk();
  assert.deepEqual(h.svc.notifyTest(), { ok: false, error: 't:nt.errUrl' });
  assert.equal(h.calls.webhook.length, 0);
  assert.equal(h.calls.ntfy.length, 0);
  h.db.settings.notify = { webhook: { url: 'http://hook' } };
  assert.deepEqual(h.svc.notifyTest(), { ok: true });
  assert.deepEqual(h.calls.webhook, [['test', null, 'notification test']]);
  assert.equal(h.calls.ntfy.length, 0);
  h.db.settings.notify = { ntfy: { topic: 'tp' } };
  assert.deepEqual(h.svc.notifyTest(), { ok: true });
  assert.equal(h.calls.webhook.length, 1);
  assert.deepEqual(h.calls.ntfy, [['test', 'notification test']]);
  h.db.settings.notify = { webhook: { url: 'http://hook' }, ntfy: { topic: 'tp' } };
  assert.deepEqual(h.svc.notifyTest(), { ok: true });
  assert.equal(h.calls.webhook.length, 2);
  assert.equal(h.calls.ntfy.length, 2);

  h.db.settings.api.token = 'old';
  const before = h.saves();
  assert.deepEqual(h.svc.apiRegen(), { ok: true });
  assert.match(h.db.settings.api.token, /^[0-9a-f]{32}$/);
  assert.notEqual(h.db.settings.api.token, 'old');
  assert.equal(h.saves(), before + 1);
});

test('startApiServer: 鉴权与 REST 路由（状态/服务/告警/检索/运维/联邦/方案/快照）', async () => {
  const port = await freePort();
  const h = mk({
    alertsApiPayload: () => ({ ts: 1, alerts: [{ name: 'A' }] }),
    svcUrlsMain: s => [`http://u/${s.id}`],
    handleOps: async b => { h.calls.handled.push(b); return h._handleResult; },
  });
  h._handleResult = { code: 200, body: { ok: true } };
  try {
    h.db.settings.api = { enabled: true, token: 'abc123', port };
    h.db.settings.federation.secret = 'psk';
    h.db.services = [
      { id: 's1', name: 'S1', type: 'bash', note: 'n', tags: ['a'] },
      { id: 's2', name: 'Archived', archived: true },
    ];
    h.db.profiles = [{ id: 'p1', name: 'P1', serviceIds: ['s1'] }];
    h.running.set('s1', { mode: 'embedded', startedAt: 111, pid: 222 });
    h.healthState.set('s1', 'ready');
    h.lastMetrics.set('s1', { cpu: 1, mem: 2 });
    h.fedLeases.set('dom|s9', { holder: 'h', expiresAt: 9, domain: 'dom' });
    await h.svc.startApiServer();
    const auth = { Authorization: 'Bearer abc123' };

    let res = await req(port, 'GET', '/api/v1/status');
    assert.equal(res.status, 403);
    assert.deepEqual(JSON.parse(res.body), { ok: false });

    res = await req(port, 'GET', '/api/v1/status', null, { Authorization: 'Bearer psk' });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).version, '15.0.2');

    res = await req(port, 'GET', '/api/v1/status', null, auth);
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    let j = JSON.parse(res.body);
    assert.equal(j.version, '15.0.2');
    assert.equal(j.platform, process.platform);
    assert.deepEqual(j.running, { s1: { mode: 'embedded', startedAt: 111, pid: 222 } });
    assert.deepEqual(j.health, { s1: 'ready' });
    assert.deepEqual(j.counts, { services: 1, running: 1 });

    res = await req(port, 'GET', '/api/v1/services', null, auth);
    assert.equal(res.status, 200);
    j = JSON.parse(res.body);
    assert.deepEqual(j.services, [{ id: 's1', name: 'S1', type: 'bash', running: true, health: 'ready', metrics: { cpu: 1, mem: 2 }, urls: ['http://u/s1'] }]);
    res = await req(port, 'GET', '/api/v1/services/', null, auth);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).services.length, 1);

    res = await req(port, 'GET', '/api/v1/services/s1', null, auth);
    assert.equal(res.status, 200);
    j = JSON.parse(res.body);
    assert.equal(j.id, 's1');
    assert.deepEqual(j.tags, ['a']);
    assert.equal(j.note, 'n');
    assert.deepEqual(j.urls, ['http://u/s1']);
    res = await req(port, 'GET', '/api/v1/services/S1', null, auth);
    assert.equal(JSON.parse(res.body).id, 's1');
    res = await req(port, 'GET', '/api/v1/services/s2', null, auth);
    assert.equal(res.status, 404);
    res = await req(port, 'GET', '/api/v1/services/missing', null, auth);
    assert.equal(res.status, 404);

    res = await req(port, 'GET', '/api/v1/alerts', null, auth);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { ts: 1, alerts: [{ name: 'A' }] });

    /* search 参数与 limit 上限 */
    res = await req(port, 'POST', '/api/v1/status', {}, auth);
    assert.equal(res.status, 405);
    res = await req(port, 'GET', '/api/v1/search?q=hello&stream=err&limit=500', null, auth);
    assert.equal(res.status, 200);
    assert.deepEqual(h.calls.fts.at(-1), { q: 'hello', serviceId: '', stream: 'err', from: null, to: null, limit: 100 });
    const hf = mk({ ftsSearch: async () => ({ ok: false, results: [] }) });
    try {
      hf.db.settings.api = { enabled: true, token: 'abc123', port: await freePort() };
      await hf.svc.startApiServer();
      const rf = await req(hf.db.settings.api.port, 'GET', '/api/v1/search?q=x', null, auth);
      assert.equal(rf.status, 503);
      await hf.svc.stopApiServer();
    } finally { await hf.svc.stopApiServer(); }

    /* ops */
    res = await req(port, 'POST', '/api/v1/ops', '{bad', auth);
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body), { ok: false });
    res = await req(port, 'POST', '/api/v1/ops', { serviceId: 's1', op: 'start', confirm: true }, auth);
    assert.equal(res.status, 200);
    assert.deepEqual(h.calls.handled.at(-1), { serviceId: 's1', op: 'start', confirm: true });
    h._handleResult = { code: 403, body: { ok: false, error: 'no' } };
    res = await req(port, 'POST', '/api/v1/ops', { serviceId: 's1', op: 'stop', confirm: true }, auth);
    assert.equal(res.status, 403);

    /* federation / profiles / snapshot */
    res = await req(port, 'GET', '/api/v1/federation', null, auth);
    assert.equal(res.status, 200);
    j = JSON.parse(res.body);
    assert.deepEqual(j.peers, [{ id: 'p1', name: 'N1', host: 'h1' }]);
    assert.deepEqual(j.leases, [{ serviceId: 's9', holder: 'h', expiresAt: 9, domain: 'dom' }]);

    res = await req(port, 'GET', '/api/v1/profiles', null, auth);
    assert.deepEqual(JSON.parse(res.body).profiles, [{ id: 'p1', name: 'P1', placement: ['s1'] }]);
    res = await req(port, 'POST', '/api/v1/profiles/apply', '{bad', auth);
    assert.equal(res.status, 400);
    res = await req(port, 'POST', '/api/v1/profiles/apply', { id: 'p1' }, auth);
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'confirm required' });
    res = await req(port, 'POST', '/api/v1/profiles/apply', { id: 'p1', confirm: true }, auth);
    assert.equal(res.status, 200);
    assert.deepEqual(h.calls.apply.at(-1), ['p1', false]);
    h.setApplyResult({ ok: false, error: 'x' });
    res = await req(port, 'POST', '/api/v1/profiles/apply', { id: 'p1', confirm: true }, auth);
    assert.equal(res.status, 404);

    res = await req(port, 'GET', '/api/v1/snapshot', null, auth);
    assert.equal(res.status, 200);
    j = JSON.parse(res.body);
    assert.deepEqual(j.services, [{ id: 's1', name: 'S1', type: 'bash', note: 'n' }]);
    assert.deepEqual(j.running, { s1: { mode: 'embedded' } });
    assert.deepEqual(j.health, { s1: 'ready' });
    assert.deepEqual(j.metrics, { s1: { cpu: 1, mem: 2 } });
    assert.deepEqual(j.urls, { s1: ['http://u/s1'] });

    res = await req(port, 'GET', '/api/v1/nope', null, auth);
    assert.equal(res.status, 404);
    await h.svc.stopApiServer();
  } finally {
    await h.svc.stopApiServer();
  }
});

test('[N130 R230] POST /api/v1/federation/gossip: 鉴权、delta 端点透传、错误映射与 federation 统计', async () => {
  const port = await freePort();
  const seen = [];
  const h = mk({
    fedGossipDelta: b => {
      seen.push(b);
      if (b.throw) throw new Error('boom');
      if (b.fail) return { ok: false, error: 'bad payload' };
      return { ok: true, v: 2, node: 'self', entries: [{ kind: 'services', id: 's1', origin: 'self', seq: 1, ts: 1, deleted: false, value: { id: 's1' } }], more: false };
    },
    fedGossipStats: () => ({ node: 'self', rounds: 1, dirty: 0 }),
  });
  try {
    h.db.settings.api = { enabled: true, token: 'abc123', port };
    await h.svc.startApiServer();
    const auth = { Authorization: 'Bearer abc123' };
    let res = await req(port, 'POST', '/api/v1/federation/gossip', { node: 'p1', since: {} });
    assert.equal(res.status, 403);
    res = await req(port, 'POST', '/api/v1/federation/gossip', '{bad', auth);
    assert.equal(res.status, 400);
    res = await req(port, 'POST', '/api/v1/federation/gossip', [1, 2], auth);
    assert.equal(res.status, 400);
    res = await req(port, 'POST', '/api/v1/federation/gossip', { node: 'p1', since: { p1: { services: 2 } }, full: true }, auth);
    assert.equal(res.status, 200);
    const j = JSON.parse(res.body);
    assert.equal(j.ok, true);
    assert.equal(j.v, 2);
    assert.equal(j.entries[0].id, 's1');
    assert.deepEqual(seen.at(-1), { node: 'p1', since: { p1: { services: 2 } }, full: true });
    res = await req(port, 'POST', '/api/v1/federation/gossip', { fail: true }, auth);
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'bad payload' });
    res = await req(port, 'POST', '/api/v1/federation/gossip', { throw: true }, auth);
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'boom' });
    res = await req(port, 'GET', '/api/v1/federation/gossip', null, auth);
    assert.equal(res.status, 404);
    res = await req(port, 'GET', '/api/v1/federation', null, auth);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body).gossip, { node: 'self', rounds: 1, dirty: 0 });
    await h.svc.stopApiServer();
  } finally {
    await h.svc.stopApiServer();
  }
});

test('startApiServer: 未启用不监听；启用且无 token 时自动生成并落盘', async () => {
  const h = mk();
  try {
    h.db.settings.api = { enabled: false };
    await h.svc.startApiServer();
    assert.equal(h.db.settings.api.token, undefined);
    const port = await freePort();
    h.db.settings.api = { enabled: true, port };
    const before = h.saves();
    await h.svc.startApiServer();
    assert.match(h.db.settings.api.token, /^[0-9a-f]{32}$/);
    assert.equal(h.saves(), before + 1);
    const res = await req(port, 'GET', '/api/v1/status', null, { Authorization: 'Bearer ' + h.db.settings.api.token });
    assert.equal(res.status, 200);
    /* 重启后仍用同一 token，旧服务已关闭 */
    await h.svc.startApiServer();
    const res2 = await req(port, 'GET', '/api/v1/status', null, { Authorization: 'Bearer ' + h.db.settings.api.token });
    assert.equal(res2.status, 200);
  } finally {
    await h.svc.stopApiServer();
  }
});

test('[N117 R263/R244/R283] OTLP 主开关重挂、metrics 30s 快照、traceSpan 批量与停止', async () => {
  const calls = [], timers = [];
  let cleared = 0;
  const h = mk({
    fetchFn: async (url, opts) => { calls.push({ url, opts }); return { ok: true }; },
    setIntervalFn: (fn, ms) => { const t = { fn, ms, unref() { return t; } }; timers.push(t); return t; },
    clearIntervalFn: () => { cleared++; },
  });
  h.db.services = [{ id: 's1', name: 'API', type: 'node' }, { id: 's2', name: 'Web', type: 'node' }];
  h.running.set('s1', { mode: 'embedded' });
  h.healthState.set('s1', 'ready');
  h.lastMetrics.set('s1', { cpu: 12.5, mem: 40, procs: 3 });
  h.db.settings.observability.otlp = { enabled: false, url: 'http://otel.example/', logs: true, metrics: true, traces: true };
  assert.deepEqual(h.svc.setupOpenTelemetry(), { ok: true, enabled: false, signals: [] });
  assert.equal(timers.length, 0);

  h.db.settings.observability.otlp.enabled = true;
  assert.deepEqual(h.svc.setupOpenTelemetry(), { ok: true, enabled: true, signals: ['logs', 'traces', 'metrics'] });
  assert.deepEqual(timers.map(t => t.ms), [15000, 30000]);

  await h.svc.otlpMetricsFlush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://otel.example/v1/metrics');
  const metrics = JSON.parse(calls[0].opts.body).resourceMetrics[0].scopeMetrics[0].metrics;
  assert.equal(metrics.length, 5);
  const up = metrics.find(m => m.name === 'lsm_service_up');
  assert.equal(up.gauge.dataPoints.length, 2);
  assert.equal(up.gauge.dataPoints[0].asDouble, 1);
  assert.equal(metrics.find(m => m.name === 'lsm_service_health_ready').gauge.dataPoints[0].asDouble, 1);
  assert.equal(metrics.find(m => m.name === 'lsm_service_mem_bytes').gauge.dataPoints[0].asDouble, 40 * 1048576);
  assert.equal(metrics.find(m => m.name === 'lsm_service_processes').gauge.dataPoints[0].asDouble, 3);

  const out = h.svc.traceSpan('ipc:demo', async () => { await Promise.resolve(); return 'v'; });
  assert.equal(await out, 'v');
  await h.svc.otlpTraceFlush();
  assert.equal(calls[1].url, 'http://otel.example/v1/traces');
  const span = JSON.parse(calls[1].opts.body).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.name, 'ipc:demo');
  assert.equal(span.status.code, 1);

  h.svc.otlpFeed('s1', { stream: 'stderr', ts: 50, text: 'err' });
  timers[0].fn();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls[2].url, 'http://otel.example/v1/logs');

  h.svc.stopOpenTelemetry();
  assert.equal(cleared, 2);
  h.db.settings.observability.otlp.enabled = false;
  await h.svc.otlpMetricsFlush();
  assert.equal(calls.length, 3);
  assert.equal(h.svc.traceSpan('off', () => 7), 7);
  await h.svc.otlpFlush();
  assert.equal(calls.length, 3);
});
