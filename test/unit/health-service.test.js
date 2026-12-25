/** [N32] 健康探针/自愈领域服务单测：scripts/health-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const { createHealthService } = require('../../scripts/health-service.js');

function mk(overrides = {}) {
  const sent = [], logs = [], notes = [], evals = [], props = [], stops = [], launches = [];
  const svc = createHealthService(Object.assign({
    send: (ch, p) => sent.push({ ch, p }),
    getService: () => null,
    getPlugins: () => [],
    pluginCall: async () => false,
    isRunning: () => true,
    isQuitting: () => false,
    t: (k, params) => k + (params ? JSON.stringify(params) : ''),
    ensureClusters: () => {},
    pushLog: (...a) => logs.push(a),
    notifyEvent: (...a) => notes.push(a),
    evalEventAlerts: (...a) => evals.push(a),
    proposeAction: async (...a) => { props.push(a); return {}; },
    stopServiceById: id => stops.push(id),
    launchServiceById: id => { launches.push(id); return { ok: true }; },
  }, overrides));
  return { svc, sent, logs, notes, evals, props, stops, launches };
}

test('healthTransition: 去重与 500 上限；stopHealth 记录 off 并广播', () => {
  const { svc, sent } = mk();
  svc.healthTransition('a', 'probing');
  svc.healthTransition('a', 'probing');
  assert.equal(svc.healthHistory.get('a').length, 1);
  for (let i = 0; i < 600; i++) svc.healthTransition('a', i % 2 ? 'ready' : 'timeout');
  assert.equal(svc.healthHistory.get('a').length, 500);
  svc.healthState.set('a', 'ready');
  svc.stopHealth('a');
  assert.equal(svc.healthState.has('a'), false);
  assert.equal(svc.healthHistory.get('a').slice(-1)[0].state, 'off');
  assert.ok(sent.some(x => x.ch === 'service:health'));
});

test('probeOnce: http/tcp/plugin 与端口钳制', async () => {
  const srv = http.createServer((req, res) => res.end('ok'));
  await new Promise(r => srv.listen(0, r));
  const port = srv.address().port;
  const tcp = net.createServer(s => s.end());
  await new Promise(r => tcp.listen(0, r));
  const tport = tcp.address().port;
  try {
    const { svc } = mk({
      getPlugins: () => [{ name: 'p1', status: 'ok' }, { name: 'p2', status: 'ok', probeCmd: 'exit 0' }],
      pluginCall: async () => true,
    });
    assert.equal(await svc.probeOnce({ health: { type: 'http', port, path: '/' } }), true);
    assert.equal(await svc.probeOnce({ health: { type: 'tcp', port: tport } }), true);
    assert.equal(await svc.probeOnce({ health: { type: 'http', port: 1 } }), false);
    assert.equal(await svc.probeOnce({ health: { type: 'plugin', pluginName: 'p1', port: 1024 } }), true);
    assert.equal(await svc.probeOnce({ health: { type: 'plugin', pluginName: 'p2', port: 1024 } }), true);
    assert.equal(await svc.probeOnce({ health: { type: 'plugin', pluginName: 'missing', port: 1024 } }), false);
  } finally {
    srv.close();
    tcp.close();
  }
});

test('waitReady: ready 成功与运行态消失失败', async () => {
  const { svc } = mk();
  svc.healthState.set('a', 'ready');
  assert.equal(await svc.waitReady('a', 1000), true);
  const { svc: svc2 } = mk({ isRunning: () => false });
  svc2.healthState.set('b', 'probing');
  assert.equal(await svc2.waitReady('b', 5000), false);
});

test('maybeAutoRestart: 排程/取消/上限耗尽', () => {
  const svcObj = { id: 's1', autoRestart: { enabled: true, maxRetries: 2, backoffSec: 1 }, archived: false };
  const { svc, logs, notes } = mk({ getService: id => (id === 's1' ? svcObj : null) });
  svc.maybeAutoRestart('s1', 'exit 1');
  const st = svc.autoRestart.get('s1');
  assert.equal(st.retries, 1);
  assert.ok(st.timer);
  svc.cancelAutoRestart('s1');
  assert.equal(svc.autoRestart.has('s1'), false);
  svc.autoRestart.set('s1', { retries: 2, timer: null, stabilityTimer: null });
  svc.maybeAutoRestart('s1', 'exit 2');
  assert.ok(logs.some(l => String(l[2]).startsWith('log.arExhausted')));
  assert.ok(notes.some(n => n[0] === 'autoRestart'));
});
