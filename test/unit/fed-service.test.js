/** [N42] 配置同步/联邦领域服务单测：scripts/fed-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createFedService } = require('../../scripts/fed-service.js');

function mk(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-fedsvc-'));
  const db = { settings: { federation: {} }, services: [], fedProfiles: [] };
  let saves = 0, seq = 0;
  const calls = { sent: [], audit: [], webhook: [], launch: [], stop: [] };
  const running = new Map(), lastMetrics = new Map();
  const svc = createFedService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    uuid: () => `uid-${++seq}`,
    resolveEnvValue: v => v,
    outboundOk: u => !String(u).includes('blocked'),
    t: k => `t:${k}`,
    send: (...a) => calls.sent.push(a),
    auditLog: (...a) => calls.audit.push(a),
    sendWebhook: (...a) => calls.webhook.push(a),
    lanIp: () => '192.168.1.10',
    appVersion: () => '15.0.2',
    getUserData: () => tmp,
    running, lastMetrics,
    launchServiceById: id => { calls.launch.push(id); return { ok: true }; },
    stopServiceById: id => { calls.stop.push(id); },
    ftsSearch: async () => ({ ok: true, results: [] }),
    fetchFn: async () => ({ ok: false, status: 500 }),
    sleepFn: async () => {},
    writeJsonAtomicFn: (file, data) => { fs.writeFileSync(file, data); return Promise.resolve(); },
  }, overrides));
  return {
    svc, db, tmp, calls, running, lastMetrics, saves: () => saves,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

test('fedSign/fedVerify/fedMac: 无 secret 仅放行 lsm gossip；PSK 签名/验签/篡改拒绝', () => {
  const h = mk();
  try {
    const raw = h.svc.fedSign({ app: 'lsm', id: 'n1' });
    assert.equal(raw, JSON.stringify({ app: 'lsm', id: 'n1' }));
    assert.equal(h.svc.fedVerify({ app: 'lsm' }), true);
    assert.equal(h.svc.fedVerify({ app: 'lsm-claim', serviceId: 's1' }), false);
    assert.equal(h.svc.fedVerify(null), false);

    h.db.settings.federation = { secret: 's3' };
    assert.equal(h.svc.fedMac('abc'), crypto.createHmac('sha256', 's3').update('abc').digest('hex'));
    const signed = JSON.parse(h.svc.fedSign({ app: 'lsm', id: 'n1', v: 1 }));
    assert.equal(typeof signed.mac, 'string');
    assert.equal(signed.mac.length, 64);
    assert.equal(h.svc.fedVerify(signed), true);
    assert.equal(h.svc.fedVerify({ ...signed, v: 2 }), false);
    assert.equal(h.svc.fedVerify({ app: 'lsm', id: 'n1' }), false);
    h.db.settings.federation.secret = 'other';
    assert.equal(h.svc.fedVerify(signed), false);
  } finally { h.cleanup(); }
});

test('fedSettings/fedDomain/leaseKey/fedMergePeers/fedList: 初始化、域隔离、seq 合并与手动节点过滤', () => {
  const h = mk();
  try {
    const f = h.svc.fedSettings();
    assert.equal(f.id, 'uid-1');
    assert.equal(f.name, os.hostname());
    assert.equal(h.saves(), 1);
    h.svc.fedSettings();
    assert.equal(h.saves(), 1);
    h.db.settings.federation.domain = ' dom ';
    assert.equal(h.svc.fedDomain(), 'dom');
    assert.equal(h.svc.leaseKey('s1'), 'dom|s1');
    assert.equal(h.svc.leaseKey('s1', 'd2'), 'd2|s1');

    h.db.settings.federation = { id: 'self', name: 'me', domain: 'd', manual: [{ url: 'http://10.0.0.1:9929', name: 'M1', token: 'tk' }] };
    let changed = h.svc.fedMergePeers({
      self: { seq: 9, name: 'evil', domain: 'd' },
      p1: { seq: 1, name: 'P1', host: '10.0.0.2', version: '1', apiPort: 9929, domain: 'd' },
      p2: { seq: 1, name: 'P2', host: '10.0.0.1', version: '1', domain: 'd' },
      p3: { seq: 1, name: 'P3', host: 'x', domain: 'other' },
      p4: { seq: 1, name: 'P4', host: 'y' },
    }, 'd');
    assert.equal(changed, true);
    assert.deepEqual([...h.svc.fedPeers.keys()].sort(), ['p1', 'p2']);
    assert.equal(h.calls.sent[0][0], 'fed:peers');
    let list = h.svc.fedList();
    assert.deepEqual(list.map(x => x.name).sort(), ['M1', 'P1']);
    const p1 = list.find(x => x.id === 'p1');
    assert.equal(p1.discovered, true);
    assert.equal(p1.trust, 'gossip');
    assert.equal(p1.host, '10.0.0.2');
    assert.equal(p1.apiPort, 9929);

    /* 低 seq 不覆盖、不广播 */
    const sentBefore = h.calls.sent.length;
    assert.equal(h.svc.fedMergePeers({ p1: { seq: 1, name: 'old', host: 'h', domain: 'd' } }, 'd'), false);
    assert.equal(h.calls.sent.length, sentBefore);
    assert.equal(h.svc.fedPeers.get('p1').info.name, 'P1');
    /* 高 seq 覆盖并广播 */
    assert.equal(h.svc.fedMergePeers({ p1: { seq: 2, name: 'P1b', host: '10.0.0.3', version: '2', domain: 'd' } }, 'd'), true);
    assert.equal(h.calls.sent.length, sentBefore + 1);
    assert.equal(h.svc.fedPeers.get('p1').info.name, 'P1b');
    assert.equal(h.svc.fedPeers.get('p1').seq, 2);
    list = h.svc.fedList();
    assert.equal(list.find(x => x.id === 'p1').name, 'P1b');
  } finally { h.cleanup(); }
});

test('fedAdd/fedRemove/fedLease*: 手动节点增删、认领租约落盘/加载与冲突守卫统计', () => {
  const h = mk();
  try {
    h.db.settings.federation = { id: 'self', name: 'me', manual: [], domain: '' };
    assert.deepEqual(h.svc.fedAdd({ url: 'ftp://x' }), { ok: false, error: 't:fed.errUrl' });
    assert.deepEqual(h.svc.fedAdd({ url: 'http://10.0.0.2:9929///', token: 'tok', name: 'Node2' }), { ok: true });
    assert.deepEqual(h.svc.fedAdd({ url: 'http://10.0.0.2:9929', token: 'tok2', name: 'Node2b' }), { ok: true });
    assert.equal(h.db.settings.federation.manual.length, 1);
    assert.equal(h.db.settings.federation.manual[0].token, 'tok');
    assert.deepEqual(h.svc.fedRemove('http://10.0.0.2:9929'), { ok: true });
    assert.equal(h.db.settings.federation.manual.length, 0);

    /* 认领租约写盘 */
    assert.equal(h.svc.fedClaimLocal('s1'), true);
    const k1 = h.svc.leaseKey('s1');
    assert.equal(h.svc.fedLeases.get(k1).holder, 'me');
    assert.ok(h.svc.fedLeases.get(k1).expiresAt > Date.now());
    const saved = JSON.parse(fs.readFileSync(path.join(h.tmp, 'fed-leases.json'), 'utf8'));
    assert.ok(saved[k1]);
    assert.equal(saved[k1].holder, 'me');
    /* 他人未过期租约阻止本机认领 */
    h.svc.fedLeases.set(h.svc.leaseKey('s2'), { holder: 'other', expiresAt: Date.now() + 5000, domain: '' });
    assert.equal(h.svc.fedClaimLocal('s2'), false);
    /* 过期他人租约可抢占 */
    h.svc.fedLeases.set(h.svc.leaseKey('s3'), { holder: 'other', expiresAt: Date.now() - 1, domain: '' });
    assert.equal(h.svc.fedClaimLocal('s3'), true);

    /* 冲突守卫：租约冲突 + 统计（跨域跳过） */
    h.svc.fedLeases.clear();
    h.db.settings.federation.guard = true;
    h.db.settings.federation.domain = 'd1';
    h.svc.fedLeases.set(h.svc.leaseKey('x', 'd1'), { holder: 'o1', expiresAt: Date.now() + 5000, domain: 'd1' });
    h.svc.fedLeases.set(h.svc.leaseKey('y', 'd2'), { holder: 'o2', expiresAt: Date.now() + 5000, domain: 'd2' });
    const gc = h.svc.fedGuardCheck({ name: 'Anything' });
    assert.deepEqual(gc, { ok: true, conflicts: [{ node: 'o1', lease: true }] });
    assert.equal(h.db.fedLeaseStats.conflicts, 1);
    assert.equal(h.db.fedLeaseStats.byDomain.d1, 1);
    h.db.settings.federation.guard = false;
    assert.deepEqual(h.svc.fedGuardCheck({ name: 'Anything' }), { ok: true, conflicts: [] });

    /* 加载：仅保留未过期条目 */
    const h2 = mk();
    try {
      const now = Date.now();
      fs.writeFileSync(path.join(h2.tmp, 'fed-leases.json'), JSON.stringify({
        a: { holder: 'a', expiresAt: now + 5000, domain: '' },
        b: { holder: 'b', expiresAt: now - 5000, domain: '' },
      }));
      h2.db.settings.federation.domain = '';
      h2.svc.fedLeaseLoad();
      assert.deepEqual([...h2.svc.fedLeases.keys()], ['a']);
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

test('fedRefresh/fedOverview/fedProfileSnapshot/fedApplyProfile: 出站刷新、总览、快照与本地/远程应用', async () => {
  const h = mk();
  try {
    {
      const db = h.db;
      db.settings.federation = { id: 'self', name: 'me', manual: [{ url: 'http://10.0.0.2:9929', token: 'tok', name: 'Node2' }] };
      const seen = [];
      h.db.services = [{ id: 's1', name: 'Local' }, { id: 'arch', name: 'Arch', archived: true }];
      h.running.set('s1', { mode: 'embedded' });
      h.lastMetrics.set('s1', { cpu: 1, mem: 2 });
      const fetchFn = async (url, opts) => {
        seen.push({ url, opts });
        if (url === 'http://10.0.0.2:9929/api/v1/status') return { ok: true, json: async () => ({ counts: { services: 2, running: 1 } }) };
        if (url === 'http://10.0.0.2:9929/api/v1/services') return { ok: true, json: async () => ({ services: [{ id: 'r1', name: 'Svc1', running: true, metrics: { cpu: 3, mem: 4 } }] }) };
        return { ok: false, status: 404 };
      };
      const hh = mk({ fetchFn });
      try {
        hh.db.settings = db.settings;
        hh.db.services = db.services;
        hh.running.set('s1', { mode: 'embedded' });
        hh.lastMetrics.set('s1', { cpu: 1, mem: 2 });
        /* 添加一个被出站策略拒绝的节点 */
        hh.db.settings.federation.manual.push({ url: 'http://blocked.example:9929', token: 'x', name: 'Blocked' });
        const rr = await hh.svc.fedRefresh();
        assert.equal(rr.ok, true);
        const okRes = rr.results.find(x => x.peer.name === 'Node2');
        assert.equal(okRes.ok, true);
        assert.equal(okRes.status.counts.services, 2);
        assert.equal(okRes.services.length, 1);
        assert.equal(okRes.services[0].name, 'Svc1');
        const badRes = rr.results.find(x => x.peer.name === 'Blocked');
        assert.deepEqual(badRes, { peer: badRes.peer, ok: false, error: 't:fed.noApi' });
        assert.equal(hh.calls.sent.find(x => x[0] === 'fed:result').length, 2);
        const req = seen.find(x => x.url === 'http://10.0.0.2:9929/api/v1/status');
        assert.equal(req.opts.headers.Authorization, 'Bearer tok');

        /* guardCheck 合并远端运行服务冲突 */
        hh.db.settings.federation.guard = true;
        const gc = hh.svc.fedGuardCheck({ name: 'Svc1' });
        assert.deepEqual(gc.conflicts, [{ node: 'Node2' }]);

        /* overview 汇总本机与远端 */
        const ov = hh.svc.fedOverview();
        assert.equal(ov.ok, true);
        assert.equal(ov.nodes.length, 2);
        assert.equal(ov.nodes[0].self, true);
        assert.equal(ov.nodes[0].name, 'me');
        assert.deepEqual(ov.nodes[0].counts, { services: 1, running: 1 });
        assert.deepEqual(ov.nodes[0].services, [{ name: 'Local', cpu: 1, mem: 2 }]);
        assert.equal(ov.nodes[1].name, 'Node2');
        assert.deepEqual(ov.nodes[1].counts, { services: 2, running: 1 });
        assert.deepEqual(ov.nodes[1].services, [{ name: 'Svc1', cpu: 3, mem: 4 }]);

        /* 快照：空 → 失败；本机运行 → 生成并入列 */
        const he = mk();
        try {
          he.db.settings.federation = { id: 'self', name: 'me', manual: [] };
          assert.deepEqual(he.svc.fedProfileSnapshot(), { ok: false, error: 't:pr.errEmpty' });
          he.running.set('s1', { mode: 'x' });
          he.db.services = [{ id: 's1', name: 'S1' }];
          const snap = he.svc.fedProfileSnapshot();
          assert.equal(snap.ok, true);
          assert.deepEqual(snap.profile.placement, [{ serviceId: 's1', node: '' }]);
          assert.ok(snap.profile.name.startsWith('me · '));
          assert.equal(he.db.fedProfiles.length, 1);
          assert.deepEqual(he.calls.audit.find(x => x[0] === 'fed.profileSnapshot'), ['fed.profileSnapshot', '1']);
          for (let i = 0; i < 12; i++) he.svc.fedProfileSnapshot();
          assert.equal(he.db.fedProfiles.length, 10);
          assert.deepEqual(he.svc.fedDeleteProfile('nope'), { ok: true });
          assert.equal(he.db.fedProfiles.length, 10);
          assert.deepEqual(await he.svc.fedApplyProfile({ id: 'nope' }), { ok: false, error: 't:err.profileNotFound' });

          /* 本地 start/stop */
          const p = he.db.fedProfiles[0];
          he.running.delete('s1');
          let r = await he.svc.fedApplyProfile({ id: p.id });
          assert.equal(r.ok, true);
          assert.deepEqual(r.results, [{ node: 'local', serviceId: 's1', ok: true, error: null }]);
          assert.deepEqual(he.calls.launch, ['s1']);
          assert.deepEqual(he.calls.audit.at(-1), ['fed.applyProfile', `${p.name} start`]);
          /* 已运行 → skipped */
          he.running.set('s1', { mode: 'x' });
          r = await he.svc.fedApplyProfile({ id: p.id });
          assert.deepEqual(r.results[0], { node: 'local', serviceId: 's1', ok: true, skipped: 'running' });
          /* stop */
          r = await he.svc.fedApplyProfile({ id: p.id, op: 'stop' });
          assert.deepEqual(r.results[0], { node: 'local', serviceId: 's1', ok: true });
          assert.deepEqual(he.calls.stop, ['s1']);
          he.running.delete('s1');
          r = await he.svc.fedApplyProfile({ id: p.id, op: 'stop' });
          assert.deepEqual(r.results[0], { node: 'local', serviceId: 's1', ok: true, skipped: 'not running' });
          /* 删除方案 */
          he.svc.fedDeleteProfile(p.id);
          assert.equal(he.db.fedProfiles.length, 9);
        } finally { he.cleanup(); }
      } finally { hh.cleanup(); }
    }
  } finally { h.cleanup(); }
});

test('fedApplyProfile 远程节点：启动/健康等待、停止预检、手动节点校验与出站拒绝', async () => {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/api/v1/ops')) return { ok: true };
    if (url.endsWith('/api/v1/services/r1')) return { ok: true, json: async () => ({ running: true, health: 'ready' }) };
    if (url.endsWith('/api/v1/services/r2')) return { status: 404, ok: false };
    if (url.endsWith('/api/v1/services/r3')) return { ok: true, json: async () => ({ running: false, health: 'x' }) };
    return { ok: false, status: 404 };
  };
  const h = mk({ fetchFn });
  try {
    h.db.settings.federation = {
      id: 'self', name: 'me', manual: [
        { url: 'http://10.0.0.9:9929', token: 'tok', name: 'Remote' },
        { url: 'http://blocked:9929', token: 'tok', name: 'Blocked' },
      ],
    };
    h.db.fedProfiles = [
      { id: 'p1', name: 'P1', placement: [
        { serviceId: 'r1', node: 'Remote' },
        { serviceId: 'x', node: 'Ghost' },
        { serviceId: 'y', node: 'Blocked' },
      ] },
      { id: 'p2', name: 'P2', placement: [
        { serviceId: 'r2', node: 'Remote' },
        { serviceId: 'r3', node: 'Remote' },
      ] },
    ];
    let r = await h.svc.fedApplyProfile({ id: 'p1' });
    assert.equal(r.ok, true);
    const bySvc = Object.fromEntries(r.results.map(x => [x.serviceId, x]));
    assert.deepEqual(bySvc.r1, { node: 'Remote', serviceId: 'r1', ok: true, ready: true });
    assert.deepEqual(bySvc.x, { node: 'Ghost', serviceId: 'x', ok: false, error: 't:fed.noManual' });
    assert.deepEqual(bySvc.y, { node: 'Blocked', serviceId: 'y', ok: false, error: 't:err.urlDenied' });
    /* stop 预检语义 */
    r = await h.svc.fedApplyProfile({ id: 'p2', op: 'stop' });
    const bySvcStop = Object.fromEntries(r.results.map(x => [x.serviceId, x]));
    assert.deepEqual(bySvcStop.r2, { node: 'Remote', serviceId: 'r2', ok: true, skipped: 'not found' });
    assert.deepEqual(bySvcStop.r3, { node: 'Remote', serviceId: 'r3', ok: true, skipped: 'not running' });
    const opsStart = calls.find(c => c.url === 'http://10.0.0.9:9929/api/v1/ops' && c.opts.method === 'POST');
    assert.equal(opsStart.opts.headers.Authorization, 'Bearer tok');
    assert.deepEqual(JSON.parse(opsStart.opts.body), { serviceId: 'r1', op: 'start', confirm: true });
    /* 远程 ops 失败 */
    const h2 = mk({ fetchFn: async url => (url.endsWith('/api/v1/ops') ? { ok: false, status: 503 } : { ok: true }) });
    try {
      h2.db.settings.federation = { id: 'self', name: 'me', manual: [{ url: 'http://10.0.0.9:9929', token: 'tok', name: 'Remote' }] };
      h2.db.fedProfiles = [{ id: 'p1', name: 'P1', placement: [{ serviceId: 'r1', node: 'Remote' }] }];
      const rr = await h2.svc.fedApplyProfile({ id: 'p1' });
      assert.deepEqual(rr.results[0], { node: 'Remote', serviceId: 'r1', ok: false, error: 'HTTP 503' });
    } finally { h2.cleanup(); }
  } finally { h.cleanup(); }
});

test('ftsFedSearch/fedHubLoop: 本地+远端检索合并排序、错误节点标记与联邦告警转发去重', async () => {
  const seen = [];
  const alertTs = Date.now();
  const fetchFn = async (url, opts) => {
    seen.push({ url, opts });
    if (url.includes('/api/v1/search')) return { ok: true, json: async () => ({ results: [{ ts: 20, text: 'remote' }, { ts: 5, text: 'r2' }] }) };
    if (url.includes('/api/v1/alerts')) return { ok: true, json: async () => ({ origin: 'N2', alerts: [
      { ts: alertTs, kind: 'fire', name: 'A1', services: 'S', cond: 'c' },
      { ts: alertTs - 400000, kind: 'fire', name: 'Old', services: 'S', cond: 'c' },
    ] }) };
    return { ok: false, status: 500 };
  };
  const h = mk({ fetchFn, ftsSearch: async p => {
    assert.equal(p.q, 'err');
    return { ok: true, results: [{ ts: 10, text: 'local' }] };
  } });
  try {
    h.db.settings.federation = { id: 'self', name: 'me', secret: 'psk', hub: false, manual: [
      { url: 'http://10.0.0.2:9929', token: 'tok', name: 'N2' },
      { url: 'http://blocked:9929', token: 'x', name: 'Blocked' },
    ] };
    const r = await h.svc.ftsFedSearch({ q: 'err' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.results.map(x => [x.ts, x.origin]), [[20, 'N2'], [10, 'me'], [5, 'N2']]);
    assert.deepEqual(r.nodes, [{ name: 'me', ok: true }, { name: 'N2', ok: true }]);
    const srch = seen.find(x => x.url.includes('/api/v1/search'));
    assert.match(srch.url, /\/api\/v1\/search\?q=err&limit=50$/);
    assert.equal(srch.opts.headers.Authorization, 'Bearer tok');
    /* 远端失败标记 ok:false；blocked 节点不请求 */
    const hf = mk({ fetchFn: async () => ({ ok: false, status: 502 }) });
    try {
      hf.db.settings.federation = { id: 'self', name: 'me', manual: [{ url: 'http://10.0.0.2:9929', token: 'tok', name: 'N2' }] };
      const rf = await hf.svc.ftsFedSearch({ q: 'x' });
      assert.deepEqual(rf.nodes, [{ name: 'me', ok: true }, { name: 'N2', ok: false }]);
    } finally { hf.cleanup(); }

    /* hub 关闭不拉取 */
    await h.svc.fedHubLoop();
    assert.equal(seen.some(x => x.url.includes('/api/v1/alerts')), false);
    h.db.settings.federation.hub = true;
    await h.svc.fedHubLoop();
    assert.equal(h.calls.webhook.length, 1);
    assert.equal(h.calls.webhook[0][0], 'fed-alert');
    assert.match(h.calls.webhook[0][2], /^\[LSM@N2\] 🚨 A1 S c$/);
    /* 重复轮询去重 */
    await h.svc.fedHubLoop();
    assert.equal(h.calls.webhook.length, 1);
    /* 全局静默抑制转发 */
    h.db.settings.alertsMutedUntil = Date.now() + 10000;
    h.db.settings.federation.hub = true;
    const h3 = mk({ fetchFn });
    try {
      h3.db.settings.federation = { id: 'self', name: 'me', hub: true, secret: 'psk', manual: [{ url: 'http://10.0.0.2:9929', token: 'tok', name: 'N2' }] };
      h3.db.settings.alertsMutedUntil = Date.now() + 10000;
      await h3.svc.fedHubLoop();
      assert.equal(h3.calls.webhook.length, 0);
    } finally { h3.cleanup(); }
  } finally { h.cleanup(); }
});

test('[N130 R230] fedGossipDelta：本地快照→版本向量/脏集、增量过滤与全表（含墓碑）', () => {
  const h = mk();
  try {
    h.db.settings.federation = { id: 'nodeA', name: 'A', manual: [] };
    h.db.services = [
      { id: 's1', name: 'S1', type: 'bash', note: 'n', tags: ['a'] },
      { id: 's2', name: 'Old', archived: true, tags: [] },
    ];
    h.db.profiles = [{ id: 'p1', name: 'P1', serviceIds: ['s1'] }];
    h.db.alertHistory = [{ ts: 10, id: 'al1', name: 'A1', kind: 'fire', services: 'S1', cond: 'c' }];
    const d1 = h.svc.fedGossipDelta({ node: 'B', since: {} });
    assert.equal(d1.ok, true);
    assert.equal(d1.v, 2);
    assert.equal(d1.node, 'nodeA');
    assert.equal(d1.entries.length, 4);
    assert.deepEqual(d1.entries.map(e => `${e.kind}:${e.id}:${e.deleted}`).sort(),
      ['alerts:10:al1:fire:false', 'profiles:p1:false', 'services:s1:false', 'services:s2:false']);
    assert.equal(d1.entries.every(e => e.origin === 'nodeA'), true);
    assert.deepEqual(d1.vector.nodeA, { services: 2, profiles: 3, alerts: 4 });
    let stats = h.svc.fedGossipStats();
    assert.equal(stats.node, 'nodeA');
    assert.equal(stats.dirty, 4);
    assert.deepEqual(stats.counts, { services: 2, profiles: 1, alerts: 1 });
    assert.equal(stats.sent, 4);

    /* 删除 s1 + 新增 s3：按对端已知向量仅回增量（s3 set + s1 墓碑） */
    h.db.services = [h.db.services[1], { id: 's3', name: 'S3', type: 'tcp', tags: [] }];
    const d2 = h.svc.fedGossipDelta({ node: 'B', since: d1.vector });
    assert.deepEqual(d2.entries.map(e => `${e.kind}:${e.id}:${e.deleted}`).sort(), ['services:s1:true', 'services:s3:false']);
    /* 全表（分区愈合）：包含墓碑 */
    const full = h.svc.fedGossipDelta({ node: 'C', since: {}, full: true });
    assert.equal(full.full, true);
    assert.equal(full.entries.length, 5);
    assert.ok(full.entries.some(e => e.kind === 'services' && e.id === 's1' && e.deleted === true));
    assert.equal(h.svc.fedGossipStats().sent, 11);
    /* 空/非法 payload 归一为全量摘要，不崩溃 */
    const empty = h.svc.fedGossipDelta(null);
    assert.equal(empty.ok, true);
    assert.equal(empty.entries.length, 5);
  } finally { h.cleanup(); }
});

test('[N130 R230/R231] fedGossipLoop：k=2 轮转、分页拉取、分区审计与恢复全量愈合', async () => {
  let clock = 100000;
  const requests = [];
  const fail = new Set();
  let p1Pages = 0;
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    requests.push({ url, body, headers: opts.headers });
    const peer = url.includes('p1') ? 'p1' : (url.includes('p2') ? 'p2' : 'p3');
    if (fail.has(peer)) return { ok: false, status: 503 };
    if (peer === 'p1' && p1Pages < 2 && !body.full) {
      p1Pages++;
      const entries = p1Pages === 1
        ? [{ kind: 'services', id: 'r1', origin: 'p1', seq: 1, ts: 10, deleted: false, value: { name: 'R1' } }]
        : [{ kind: 'profiles', id: 'rp1', origin: 'p1', seq: 2, ts: 11, deleted: false, value: { name: 'RP1' } }];
      return { ok: true, json: async () => ({ ok: true, v: 2, node: 'p1', entries, more: p1Pages === 1 }) };
    }
    const entries = peer === 'p2'
      ? [{ kind: 'alerts', id: 'ra2', origin: 'p2', seq: 1, ts: 12, deleted: false, value: { name: 'RA2' } }]
      : [];
    return { ok: true, json: async () => ({ ok: true, v: 2, node: peer, entries, more: false }) };
  };
  const h = mk({ fetchFn, nowFn: () => clock });
  try {
    h.db.settings.federation = {
      id: 'nodeA', name: 'A', gossipK: 2, manual: [
        { url: 'http://p1:9929', token: 't1', name: 'P1' },
        { url: 'http://p2:9929', token: 't2', name: 'P2' },
        { url: 'http://p3:9929', token: 't3', name: 'P3' },
      ],
    };
    h.db.services = [{ id: 's1', name: 'S1', type: 'bash' }];
    /* round 0：选 p1,p2（k=2）；p1 分页 2 页合并；p2 1 条；授权头来自手动节点 token */
    let r = await h.svc.fedGossipLoop();
    assert.equal(r.ok, true);
    assert.equal(r.round, 0);
    assert.equal(r.selected.length, 2);
    assert.equal(r.attempted, 2);
    assert.equal(r.succeeded, 2);
    assert.equal(requests.filter(x => x.url.includes('p1')).length, 2);
    assert.equal(requests.filter(x => x.url.includes('p2')).length, 1);
    assert.equal(requests.some(x => x.url.includes('p3')), false);
    assert.equal(requests[0].headers.Authorization, 'Bearer t1');
    assert.equal(requests[0].body.since.nodeA.services >= 1, true);
    let stats = h.svc.fedGossipStats();
    assert.equal(stats.rounds, 1);
    assert.equal(stats.pulled, 3);
    assert.equal(stats.changed, 3);
    assert.equal(stats.dirty, 0);
    assert.deepEqual(stats.counts, { services: 2, profiles: 1, alerts: 1 });
    assert.equal(stats.lastRoundAt, 100000);

    /* round 1：轮转到包含 p3 */
    r = await h.svc.fedGossipLoop();
    assert.equal(r.round, 1);
    assert.equal(r.selected.includes('m:http://p3:9929'), true);
    assert.equal(requests.some(x => x.url === 'http://p3:9929/api/v1/federation/gossip'), true);

    /* 分区：p1 失败；阈值前不报，超阈值仅报一次 */
    fail.add('p1');
    clock = 120000;
    r = await h.svc.fedGossipLoop();
    assert.equal(r.selected.includes('m:http://p1:9929'), true);
    assert.equal(h.svc.fedGossipStats().partitions, 0);
    clock = 140000;
    await h.svc.fedGossipLoop();
    assert.equal(h.svc.fedGossipStats().partitions, 0);
    let sawPartition = false;
    for (let i = 0; i < 4 && !sawPartition; i++) {
      clock += 12000;
      await h.svc.fedGossipLoop();
      if (h.svc.fedGossipStats().partitions > 0) sawPartition = true;
    }
    assert.equal(sawPartition, true);
    stats = h.svc.fedGossipStats();
    assert.equal(stats.partitions, 1);
    assert.equal(stats.peers['m:http://p1:9929'].partitioned, true);
    assert.equal(stats.peers['m:http://p1:9929'].reachable, false);
    assert.ok(h.calls.audit.some(a => a[0] === 'fed.partition' && a[1].startsWith('m:http://p1:9929')));
    assert.ok(h.calls.sent.some(x => x[0] === 'fed:partition' && x[1].state === 'partition'));
    clock += 5000;
    await h.svc.fedGossipLoop();
    assert.equal(h.svc.fedGossipStats().partitions, 1);

    /* 恢复：命中 p1 成功后触发 heal → 追加 full:true 对齐请求 + 审计 + heal 事件 */
    fail.delete('p1');
    const fullBefore = requests.filter(x => x.body.full === true).length;
    let sawHeal = false;
    for (let i = 0; i < 4 && !sawHeal; i++) {
      clock += 5000;
      await h.svc.fedGossipLoop();
      if (h.svc.fedGossipStats().heals > 0) sawHeal = true;
    }
    assert.equal(sawHeal, true);
    stats = h.svc.fedGossipStats();
    assert.equal(stats.heals, 1);
    assert.equal(requests.filter(x => x.body.full === true).length, fullBefore + 1);
    assert.ok(h.calls.audit.some(a => a[0] === 'fed.partitionHeal' && a[1].startsWith('m:http://p1:9929 full=')));
    assert.ok(h.calls.sent.some(x => x[0] === 'fed:partition' && x[1].state === 'heal'));
    assert.equal(stats.peers['m:http://p1:9929'].partitioned, false);
    /* 稳定期不再重复 heal */
    clock += 40000;
    await h.svc.fedGossipLoop();
    await h.svc.fedGossipLoop();
    await h.svc.fedGossipLoop();
    assert.equal(h.svc.fedGossipStats().heals, 1);
  } finally { h.cleanup(); }
});

test('[N130 R230/R231] fedGossipLoop：无对端禁用/在途互斥/冷却期抑制抖动', async () => {
  let clock = 100000;
  const pending = [];
  const h = mk({
    fetchFn: () => new Promise(resolve => { pending.push(() => resolve({ ok: true, json: async () => ({ ok: true, v: 2, entries: [], more: false }) })); }),
    nowFn: () => clock,
  });
  try {
    h.db.settings.federation = { id: 'nodeA', name: 'A', manual: [{ url: 'http://p1:9929', token: 't', name: 'P1' }] };
    const p = h.svc.fedGossipLoop();
    for (let i = 0; i < 50 && !pending.length; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(pending.length, 1);
    assert.deepEqual(await h.svc.fedGossipLoop(), { ok: false, skipped: 'inflight' });
    pending[0]();
    await p;

    h.db.settings.federation.gossip = false;
    assert.deepEqual(await h.svc.fedGossipLoop(), { ok: true, skipped: 'disabled' });
    h.db.settings.federation.gossip = true;
    h.db.settings.federation.manual = [];
    const r = await h.svc.fedGossipLoop();
    assert.equal(r.ok, true);
    assert.equal(r.attempted, 0);
    assert.equal(r.succeeded, 0);
  } finally { h.cleanup(); }

  let clock2 = 200000, fail2 = false;
  const fetch2 = async () => (fail2 ? { ok: false, status: 503 } : { ok: true, json: async () => ({ ok: true, v: 2, entries: [], more: false }) });
  const h2 = mk({ fetchFn: fetch2, nowFn: () => clock2 });
  try {
    h2.db.settings.federation = {
      id: 'n2', name: 'N2', gossipDownMs: 0, gossipHealCooldownMs: 60000,
      manual: [{ url: 'http://x:9929', token: 't', name: 'X' }],
    };
    await h2.svc.fedGossipLoop();                 // up @200000
    fail2 = true; clock2 = 210000; await h2.svc.fedGossipLoop();   // partition 1
    fail2 = false; clock2 = 220000; await h2.svc.fedGossipLoop();  // heal 1 @220000
    fail2 = true; clock2 = 230000; await h2.svc.fedGossipLoop();   // partition 2
    fail2 = false; clock2 = 240000; await h2.svc.fedGossipLoop();  // 20s < 60s 冷却：heal 被抑制但恢复可达
    let st = h2.svc.fedGossipStats();
    assert.equal(st.partitions, 2);
    assert.equal(st.heals, 1);
    assert.equal(st.peers['m:http://x:9929'].reachable, true);
    assert.equal(st.peers['m:http://x:9929'].partitioned, false);
    fail2 = true; clock2 = 250000; await h2.svc.fedGossipLoop();   // partition 3
    fail2 = false; clock2 = 300000; await h2.svc.fedGossipLoop();  // 80s >= 60s → heal 2
    st = h2.svc.fedGossipStats();
    assert.equal(st.partitions, 3);
    assert.equal(st.heals, 2);
    assert.equal(st.peers['m:http://x:9929'].reachable, true);
  } finally { h2.cleanup(); }
});
