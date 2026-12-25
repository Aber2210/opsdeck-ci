/** [N35] 资源采样/指标历史领域服务单测：scripts/metrics-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { createMetricsService } = require('../../scripts/metrics-service.js');

const MB = 1048576;

function mk(overrides = {}) {
  const db = { services: [] };
  const running = new Map();
  const sent = [];
  let evals = 0, snap = new Map(), clock = 100000;
  const svc = createMetricsService(Object.assign({
    getDb: () => db,
    running,
    hasWindow: () => true,
    SMOKE: false,
    send: (ch, payload) => sent.push([ch, payload]),
    evalThresholdAlerts: () => { evals++; },
    now: () => clock,
    snapshotProcesses: async () => snap,
  }, overrides));
  return { svc, db, running, sent, evals: () => evals, setSnap: m => { snap = m; }, setClock: v => { clock = v; } };
}

test('sampleMetrics: 进程树聚合/CPU 差值/远程跳过/历史 720 上限', async () => {
  const h = mk();
  h.db.services = [{ id: 's1', host: 'local' }, { id: 's2', host: 'remote' }];
  h.running.set('s1', { pid: 100 });
  h.running.set('s2', { pid: 200 });
  h.running.set('s3', { pid: 300 });
  h.running.set('s4', { pid: null });
  h.setSnap(new Map([
    [100, { ppid: 0, mem: 10 * MB, cpuSecs: 5 }],
    [101, { ppid: 100, mem: 5 * MB, cpuSecs: 1 }],
    [200, { ppid: 0, mem: MB, cpuSecs: 1 }],
    [300, { ppid: 0, mem: 2 * MB, cpuPct: 12.5 }],
  ]));
  await h.svc.sampleMetrics();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0][0], 'service:metrics');
  const out = h.sent[0][1];
  assert.deepEqual(out.s1, { cpu: null, mem: 15, procs: 2 });
  assert.deepEqual(out.s3, { cpu: 12.5, mem: 2, procs: 1 });
  assert.equal(out.s2, undefined);
  assert.equal(out.s4, undefined);
  assert.deepEqual(h.svc.lastMetrics.get('s1'), out.s1);
  assert.equal(h.svc.metrics.prev.get('s1'), 6);
  assert.equal(h.svc.metrics.lastTs, 100000);
  assert.equal(h.svc.metricsHistory.get('s1').length, 1);
  assert.equal(h.svc.metricsHistory.get('s1')[0].t, 100000);
  assert.equal(h.evals(), 1);
  /* 第二采样：2s 后 CPU 秒增量 3 → 150% */
  h.setClock(102000);
  h.setSnap(new Map([
    [100, { ppid: 0, mem: 10 * MB, cpuSecs: 8 }],
    [101, { ppid: 100, mem: 5 * MB, cpuSecs: 1 }],
    [300, { ppid: 0, mem: 2 * MB, cpuPct: 12.5 }],
  ]));
  await h.svc.sampleMetrics();
  const out2 = h.sent[1][1];
  assert.equal(out2.s1.cpu, 150);
  assert.equal(out2.s1.procs, 2);
  assert.equal(h.svc.metricsHistory.get('s1').length, 2);
  /* 历史超过 720：仅保留最近 720 条 */
  h.svc.metricsHistory.set('s3', Array.from({ length: 720 }, (_, i) => ({ t: i, cpu: null, mem: 0 })));
  h.setClock(103000);
  await h.svc.sampleMetrics();
  const hist = h.svc.metricsHistory.get('s3');
  assert.equal(hist.length, 720);
  assert.equal(hist[0].t, 1);
  assert.equal(hist[719].t, 103000);
  assert.equal(h.evals(), 3);
});

test('sampleMetrics: dt 下限 0.5s、负增量归零；前置守卫与异常吞掉', async () => {
  const h = mk();
  h.running.set('s1', { pid: 100 });
  /* 无运行服务不采样 */
  h.running.clear();
  await h.svc.sampleMetrics();
  assert.equal(h.sent.length, 0);
  /* 无窗口且非 SMOKE 不采样 */
  const h2 = mk({ hasWindow: () => false, SMOKE: false });
  h2.running.set('s1', { pid: 100 });
  h2.setSnap(new Map([[100, { ppid: 0, mem: MB, cpuPct: 5 }]]));
  await h2.svc.sampleMetrics();
  assert.equal(h2.sent.length, 0);
  /* SMOKE 模式允许采样 */
  const h3 = mk({ hasWindow: () => false, SMOKE: true });
  h3.running.set('s1', { pid: 100 });
  h3.setSnap(new Map([[100, { ppid: 0, mem: MB, cpuPct: 5 }]]));
  await h3.svc.sampleMetrics();
  assert.equal(h3.sent.length, 1);
  /* 快照为空或抛错不发送 */
  h.setSnap(new Map());
  await h.svc.sampleMetrics();
  assert.equal(h.sent.length, 0);
  const h4 = mk({ snapshotProcesses: async () => { throw new Error('boom'); } });
  h4.running.set('s1', { pid: 100 });
  await h4.svc.sampleMetrics();
  assert.equal(h4.sent.length, 0);
  /* dt 下限 0.5：0.1s 内增量 1s → 200% */
  h.setSnap(new Map([[100, { ppid: 0, mem: MB, cpuSecs: 0 }]]));
  h.setClock(1000);
  h.running.set('s1', { pid: 100 });
  await h.svc.sampleMetrics();
  assert.equal(h.svc.metricsHistory.get('s1').slice(-1)[0].cpu, null);
  h.setClock(1100);
  h.setSnap(new Map([[100, { ppid: 0, mem: MB, cpuSecs: 1 }]]));
  await h.svc.sampleMetrics();
  assert.equal(h.svc.metricsHistory.get('s1').slice(-1)[0].cpu, 200);
  /* 负增量归零 */
  h.setClock(2100);
  h.setSnap(new Map([[100, { ppid: 0, mem: MB, cpuSecs: 0.5 }]]));
  await h.svc.sampleMetrics();
  assert.equal(h.svc.metricsHistory.get('s1').slice(-1)[0].cpu, 0);
});

test('metricsInterval 规模阈值与 parsePsJson 容错', () => {
  const h = mk();
  const expectBy = (n, ms) => {
    h.running.clear();
    for (let i = 0; i < n; i++) h.running.set('s' + i, { pid: i + 1 });
    assert.equal(h.svc.metricsInterval(), ms);
  };
  expectBy(0, 5000);
  expectBy(4, 5000);
  expectBy(5, 10000);
  expectBy(19, 10000);
  expectBy(20, 15000);
  assert.deepEqual(h.svc.parsePsJson(''), []);
  assert.deepEqual(h.svc.parsePsJson('not json'), []);
  assert.deepEqual(h.svc.parsePsJson('{"a":1}'), [{ a: 1 }]);
  assert.deepEqual(h.svc.parsePsJson('[1,2]'), [1, 2]);
});

test('startMetrics/stopMetrics: 幂等启动、定时采样自续与 stop 后代次失效', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = mk();
  h.running.set('s1', { pid: 100 });
  h.setSnap(new Map([[100, { ppid: 0, mem: MB, cpuPct: 3 }]]));
  t.after(() => h.svc.stopMetrics());
  h.svc.startMetrics();
  const timer1 = h.svc.metrics.timer;
  const gen1 = h.svc.metrics.gen;
  assert.ok(timer1);
  h.svc.startMetrics();
  assert.equal(h.svc.metrics.timer, timer1);
  assert.equal(h.svc.metrics.gen, gen1);
  t.mock.timers.tick(5000);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.sent.length, 1);
  assert.ok(h.svc.metrics.timer);
  t.mock.timers.tick(5000);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.sent.length, 2);
  h.svc.stopMetrics();
  assert.equal(h.svc.metrics.timer, null);
  assert.equal(h.svc.metrics.lastTs, 0);
  assert.equal(h.svc.metrics.gen, gen1 + 1);
  t.mock.timers.tick(20000);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.sent.length, 2);
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('[N123] startMetricsServer: /metrics 指标文本/Bearer 鉴权/404/重启关闭', async () => {
  const port = await freePort();
  const healthState = new Map([['s1', 'ready'], ['s2', 'starting']]);
  const h = mk({ appVersion: () => '15.0.2', healthState });
  h.db.settings = { metrics: { enabled: true, port, bind: '127.0.0.1', token: 'secret-token' } };
  h.db.services = [{ id: 's1', name: 'A "svc"\\x' }, { id: 's2', name: 'S2' }];
  h.running.set('s1', { pid: 1 });
  h.running.set('s2', { pid: 2 });
  h.svc.lastMetrics.set('s1', { cpu: 12.5, mem: 256, procs: 3 });
  h.svc.lastMetrics.set('s2', { cpu: null, mem: 0, procs: 1 });
  await h.svc.startMetricsServer();
  try {
    /* 无 / 错 token → 403 */
    assert.equal((await get(port, '/metrics')).status, 403);
    assert.equal((await get(port, '/metrics', { authorization: 'Bearer nope' })).status, 403);
    const r = await get(port, '/metrics?x=1', { authorization: 'Bearer secret-token' });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /^text\/plain; version=0\.0\.4/);
    assert.ok(r.body.includes('# HELP lsm_info OpsDeck build info'));
    assert.ok(r.body.includes(`lsm_info{version="15.0.2",platform="${process.platform}"} 1`));
    assert.ok(r.body.includes('lsm_service_up{name="A \\"svc\\"\\\\x"} 1'));
    assert.ok(r.body.includes('lsm_service_health_ready{name="A \\"svc\\"\\\\x"} 1'));
    assert.ok(r.body.includes('lsm_service_health_state{name="A \\"svc\\"\\\\x",state="ready"} 1'));
    assert.ok(r.body.includes('lsm_service_cpu_percent{name="A \\"svc\\"\\\\x"} 12.5'));
    assert.ok(r.body.includes('lsm_service_mem_bytes{name="A \\"svc\\"\\\\x"} 256'));
    assert.ok(r.body.includes('lsm_service_processes{name="A \\"svc\\"\\\\x"} 3'));
    assert.ok(r.body.includes('lsm_service_health_ready{name="S2"} 0'));
    assert.ok(r.body.includes('lsm_service_health_state{name="S2",state="starting"} 1'));
    assert.ok(r.body.includes('lsm_service_cpu_percent{name="S2"} NaN'));
    assert.equal((await get(port, '/other', { authorization: 'Bearer secret-token' })).status, 404);
    /* 重启（去掉 token）→ 旧服务关闭、新配置生效 */
    h.db.settings.metrics = { enabled: true, port, bind: '127.0.0.1' };
    await h.svc.startMetricsServer();
    const r2 = await get(port, '/metrics');
    assert.equal(r2.status, 200);
    assert.ok(r2.body.includes('lsm_info{version="15.0.2"'));
    /* 关闭 metrics → 停止监听 */
    h.db.settings.metrics.enabled = false;
    await h.svc.startMetricsServer();
    await assert.rejects(() => get(port, '/metrics'), /ECONNREFUSED/);
  } finally {
    h.db.settings.metrics.enabled = false;
    await h.svc.startMetricsServer();
  }
});
