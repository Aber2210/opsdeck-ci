/** [N33] 告警引擎领域服务单测：scripts/alert-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeAlert } = require('../../scripts/alert-lib.js');
const { createAlertService } = require('../../scripts/alert-service.js');

function mk(overrides = {}) {
  const logs = [], hooks = [], ntfy = [], audits = [], stops = [], launches = [], signs = [], fedSends = [];
  let saves = 0, runningSet = new Set(['s1']), quitting = false;
  const db = {
    services: [{ id: 's1', name: 'svc-one' }],
    settings: { alerts: [], federation: { name: 'me' } },
    alertHistory: [],
  };
  const errClusters = new Map();
  const metricsHistory = new Map();
  const lastMetrics = new Map();
  const fedSock = { setBroadcast: () => {}, send: (...a) => fedSends.push(a) };
  const svc = createAlertService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    auditLog: (...a) => audits.push(a),
    t: (k, params) => k + (params ? JSON.stringify(params) : ''),
    pushLog: (...a) => logs.push(a),
    errClusters,
    ensureClusters: () => new Map(),
    isRunning: id => runningSet.has(id),
    runningIds: () => [...runningSet],
    getMetricsHistory: () => metricsHistory,
    getLastMetrics: () => lastMetrics,
    sendWebhook: (...a) => hooks.push(a),
    sendNtfy: (...a) => ntfy.push(a),
    isQuitting: () => quitting,
    stopServiceById: id => stops.push(id),
    launchServiceById: id => { launches.push(id); return { ok: true }; },
    getFedSock: () => fedSock,
    fedSign: o => { signs.push(o); return Buffer.from(JSON.stringify(o)); },
    fedSelfName: () => 'me',
  }, overrides));
  return { svc, db, logs, hooks, ntfy, audits, stops, launches, signs, fedSends, metricsHistory, lastMetrics,
    errClusters, setRunning: arr => { runningSet = new Set(arr); }, setQuitting: v => { quitting = v; }, saves: () => saves };
}

test('evalThresholdAlerts: 触发/冷却/恢复；告警历史与通知联动', () => {
  const h = mk();
  h.db.settings.alerts = [normalizeAlert({ id: 'a1', name: '高CPU', expr: 'cpu > 80 for 30s', actions: { notify: true }, cooldownSec: 30 })];
  for (let i = 0; i < 6; i++) h.metricsHistory.set('s1', [...(h.metricsHistory.get('s1') || []), { cpu: 90, mem: 10 }]);
  h.svc.evalThresholdAlerts();
  assert.equal(h.svc.alertState.get('a1').active, true);
  assert.equal(h.db.alertHistory.length, 1);
  assert.equal(h.db.alertHistory[0].kind, 'fire');
  assert.equal(h.db.alertHistory[0].services, 'svc-one');
  assert.ok(h.audits.some(a => a[0] === 'alert.fire'));
  assert.ok(h.logs.some(l => l[2].includes('al.fired') && l[2].startsWith('🚨')));
  assert.equal(h.hooks.length, 1);
  assert.equal(h.hooks[0][0], 'alert');
  assert.equal(h.ntfy.length, 1);
  assert.equal(h.ntfy[0][0], 'alert');
  /* 持续越限且已激活：不重复触发 */
  h.svc.evalThresholdAlerts();
  assert.equal(h.db.alertHistory.length, 1);
  /* 回落到阈值以下：发恢复 */
  h.metricsHistory.set('s1', Array.from({ length: 6 }, () => ({ cpu: 10, mem: 10 })));
  h.svc.evalThresholdAlerts();
  assert.equal(h.svc.alertState.get('a1').active, false);
  assert.equal(h.db.alertHistory[0].kind, 'recover');
  assert.ok(h.audits.some(a => a[0] === 'alert.recover'));
  assert.equal(h.hooks.length, 2);
  assert.ok(String(h.hooks[1][2]).startsWith('al.recovered'));
  assert.ok(h.logs.some(l => l[2].includes('al.recovered')));
  /* 冷却期内再次越限不触发；越过冷却后触发 */
  h.metricsHistory.set('s1', Array.from({ length: 6 }, () => ({ cpu: 95, mem: 10 })));
  h.svc.evalThresholdAlerts();
  assert.equal(h.svc.alertState.get('a1').active, false);
  h.svc.alertState.get('a1').lastFire = 0;
  h.svc.evalThresholdAlerts();
  assert.equal(h.svc.alertState.get('a1').active, true);
  assert.equal(h.db.alertHistory.filter(x => x.kind === 'fire').length, 2);
  assert.ok(h.saves() >= 3);
});

test('静默（全局/单条）与空 Targets 恢复；alertTargets 语义；历史 500 上限与 hint', () => {
  const h = mk();
  const al = normalizeAlert({ id: 'a2', name: '高内存', expr: 'mem > 512 for 10s', actions: { notify: true } });
  assert.deepEqual(h.svc.alertTargets({ serviceId: '*' }), ['s1']);
  assert.deepEqual(h.svc.alertTargets({ serviceId: 's1' }), ['s1']);
  assert.deepEqual(h.svc.alertTargets({ serviceId: 's2' }), []);
  const now = Date.now();
  assert.equal(h.svc.isSilenced(al, now), false);
  assert.equal(h.svc.isSilenced(Object.assign({}, al, { silenceUntil: now + 5000 }), now), true);
  h.db.settings.alertsMutedUntil = now + 5000;
  assert.equal(h.svc.isSilenced(al, now), true);
  /* 静默时 fireAlert 只写抑制日志，不写历史/不发通知 */
  h.svc.fireAlert(al, ['s1'], 'svc-one', 'mem > 512');
  assert.equal(h.db.alertHistory.length, 0);
  assert.equal(h.svc.alertState.has('a2'), false);
  assert.ok(h.logs.some(l => l[2].includes('al.suppressed')));
  assert.equal(h.hooks.length, 0);
  /* 解除静默后空 Targets 退激活恢复：历史 services 记为 '-' 并补发恢复通知 */
  h.db.settings.alertsMutedUntil = 0;
  h.svc.alertState.set('a2', { active: true, lastFire: 0 });
  h.setRunning([]);
  h.db.services = [{ id: 's1', name: 'svc-one' }];
  h.db.settings.alerts = [Object.assign({}, al, { serviceId: 's1' })];
  h.svc.evalThresholdAlerts();
  assert.equal(h.svc.alertState.get('a2').active, false);
  assert.equal(h.db.alertHistory[0].kind, 'recover');
  assert.equal(h.db.alertHistory[0].services, '-');
  assert.equal(h.hooks.length, 1);
  assert.ok(String(h.hooks[0][1] || h.hooks[0][2]).includes('al.recovered'));
  /* hint 取聚类最高频样本；历史上限 500 */
  h.errClusters.set('s1', new Map([['h', { count: 3, sample: 'boom-stack-line' }], ['l', { count: 1, sample: 'low' }]]));
  h.setRunning(['s1']);
  h.svc.alertState.clear();
  h.db.alertHistory = Array.from({ length: 500 }, (_, i) => ({ ts: i, kind: 'fire', id: 'x' }));
  h.svc.alertHistoryPush('fire', al, 'svc-one', 'mem > 512');
  assert.equal(h.db.alertHistory.length, 500);
  assert.equal(h.db.alertHistory[0].hint, 'boom-stack-line');
  assert.equal(h.db.alertHistory[0].services, 'svc-one');
});

test('evalEventAlerts: 服务过滤/通配符/事件匹配/冷却', () => {
  const h = mk();
  h.db.settings.alerts = [
    normalizeAlert({ id: 'e1', serviceId: 's1', expr: 'event(crash)', actions: { notify: true } }),
    normalizeAlert({ id: 'e2', serviceId: 's2', expr: 'event(crash)' }),
    normalizeAlert({ id: 'e3', serviceId: '*', expr: 'event(healthTimeout)' }),
  ];
  h.svc.evalEventAlerts('crash', { id: 's1', name: 'svc-one' });
  assert.ok(h.svc.alertState.get('e1') && h.svc.alertState.get('e1').lastFire > 0);
  assert.equal(h.svc.alertState.has('e2'), false);
  /* 通配符告警在事件不匹配时仅建状态（lastFire=0），不触发 */
  assert.equal(h.svc.alertState.get('e3').lastFire, 0);
  assert.equal(h.db.alertHistory.length, 1);
  assert.equal(h.db.alertHistory[0].kind, 'fire');
  /* 冷却期内同事件不重复触发 */
  h.svc.evalEventAlerts('crash', { id: 's1', name: 'svc-one' });
  assert.equal(h.db.alertHistory.length, 1);
  /* 事件类型匹配后触发通配符告警 */
  h.svc.evalEventAlerts('healthTimeout', { id: 's1', name: 'svc-one' });
  assert.ok(h.svc.alertState.get('e3').lastFire > 0);
  assert.equal(h.db.alertHistory.length, 2);
  /* 冷却过后可再次触发 */
  h.svc.alertState.get('e1').lastFire = 0;
  h.svc.evalEventAlerts('crash', { id: 's1', name: 'svc-one' });
  assert.equal(h.db.alertHistory.length, 3);
  assert.equal(h.db.alertHistory[0].services, 'svc-one');
});

test('fireAlert: 重启动作与退出抑制；联邦广播 discoverable 门控', () => {
  const h = mk();
  const al = normalizeAlert({ id: 'r1', name: '重启告警', expr: 'cpu > 80 for 10s', actions: { restart: true } });
  h.svc.fireAlert(al, ['s1'], 'svc-one', 'cpu > 80');
  assert.deepEqual(h.stops, ['s1']);
  assert.deepEqual(h.launches, ['s1']);
  assert.ok(h.logs.some(l => l[2] === 'al.restartBy'));
  assert.equal(h.signs.length, 1);
  assert.equal(h.signs[0].app, 'lsm-alert');
  assert.equal(h.signs[0].origin, 'me');
  assert.equal(h.fedSends.length, 1);
  assert.equal(h.fedSends[0][3], 9930);
  /* isQuitting：不执行重启但仍广播 */
  h.setQuitting(true);
  h.svc.fireAlert(al, ['s1'], 'svc-one', 'cpu > 80');
  assert.deepEqual(h.stops, ['s1']);
  assert.equal(h.signs.length, 2);
  /* discoverable=false：停止广播 */
  h.setQuitting(false);
  h.db.settings.federation.discoverable = false;
  h.svc.fireAlert(al, ['s1'], 'svc-one', 'cpu > 80');
  assert.equal(h.signs.length, 2);
  /* fedSock 为空时安全跳过 */
  const h2 = mk({ getFedSock: () => null });
  h2.svc.fireAlert(al, ['s1'], 'svc-one', 'cpu > 80');
  assert.equal(h2.signs.length, 0);
});
