/** [N41] LAN 只读状态页与凭据栈领域服务单测：scripts/lan-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { createLanService } = require('../../scripts/lan-service.js');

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-lansvc-'));
  const db = { settings: { lan: {} }, services: [], alertHistory: [], credEvents: [] };
  let saves = 0;
  const calls = { audit: [], webhook: [], sent: [], launch: [], stop: [], verify: [] };
  const running = new Map(), healthState = new Map(), lastMetrics = new Map(), urlState = new Map();
  const svc = createLanService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    getUserData: () => tmp,
    t: (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k),
    resolvedLang: () => 'zh-CN',
    send: (...a) => calls.sent.push(a),
    auditLog: (...a) => calls.audit.push(a),
    sendWebhook: (...a) => calls.webhook.push(a),
    opsLimiter: () => true,
    launchServiceById: id => { calls.launch.push(id); return { ok: true }; },
    stopServiceById: id => calls.stop.push(id),
    running, healthState, lastMetrics, urlState,
    closeHttpServer: closeServer,
    listenHttp: listenServer,
    eqToken: (a, b) => String(a) === String(b),
    scryptVerifyFn: async () => false,
    verifyAssertionFn: opts => { calls.verify.push(opts); return { ok: false }; },
    writeJsonAtomicFn: (file, data) => { fs.writeFileSync(file, data); return Promise.resolve(); },
  }, overrides));
  return {
    svc, db, tmp, calls, running, healthState, lastMetrics, urlState,
    saves: () => saves,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} },
  };
}

test('lanRpId/normalizeBioCreds/pickBioCred/alertsApiPayload/svcUrlsMain', () => {
  const h = mk();
  try {
    /* rpId 三模式 */
    assert.equal(h.svc.lanRpId(), h.svc.lanIp());
    h.db.settings.lan = { rpIdMode: 'mdns' };
    assert.equal(h.svc.lanRpId(), `${String(os.hostname() || 'lsm').replace(/\..*$/, '')}.local`);
    h.db.settings.lan = { rpIdMode: 'custom', rpIdCustom: 'lan.example' };
    assert.equal(h.svc.lanRpId(), 'lan.example');
    h.db.settings.lan = { rpIdMode: 'custom', rpIdCustom: '' };
    assert.equal(h.svc.lanRpId(), h.svc.lanIp());

    /* 单凭据迁移 */
    h.db.settings.lan = { bio: { spki: 's', credentialId: 'c' } };
    h.svc.normalizeBioCreds();
    assert.equal(h.saves(), 1);
    assert.equal(Array.isArray(h.db.settings.lan.bioCreds), true);
    assert.equal(h.db.settings.lan.bioCreds[0].name, 'default');
    assert.equal(h.db.settings.lan.bioCreds[0].spki, 's');
    assert.equal('bio' in h.db.settings.lan, false);
    h.svc.normalizeBioCreds();
    assert.equal(h.saves(), 1);

    /* 凭据路由 */
    const creds = [{ spki: 'a', credentialId: 'id-a' }, { spki: 'b', credentialId: 'id-b' }];
    assert.equal(h.svc.pickBioCred(creds, 'id-b'), creds[1]);
    assert.equal(h.svc.pickBioCred(creds, 'missing'), creds[0]);
    assert.equal(h.svc.pickBioCred([], 'x'), null);

    /* alerts 载荷 */
    h.db.alertHistory = Array.from({ length: 120 }, (_, i) => ({ i }));
    h.db.settings.federation = { name: 'nodeA' };
    h.db.settings.alertsMutedUntil = Date.now() + 10000;
    let p = h.svc.alertsApiPayload();
    assert.equal(p.origin, 'nodeA');
    assert.equal(p.muted, true);
    assert.equal(p.alerts.length, 100);
    assert.equal(typeof p.ts, 'number');
    delete h.db.settings.federation;
    h.db.settings.alertsMutedUntil = 0;
    p = h.svc.alertsApiPayload();
    assert.equal(p.origin, os.hostname());
    assert.equal(p.muted, false);

    /* 服务 URL 列表 */
    h.urlState.set('s1', new Set(['http://a', 'http://b']));
    assert.deepEqual(h.svc.svcUrlsMain({ id: 's1', openUrl: 'http://b' }), ['http://b', 'http://a']);
    assert.deepEqual(h.svc.svcUrlsMain({ id: 's1' }), ['http://a', 'http://b']);
    assert.deepEqual(h.svc.svcUrlsMain({ id: 'none' }), []);
  } finally { h.cleanup(); }
});

test('凭据校验：bio challenge 一次性、PIN/恢复码、无凭据拒绝与 5 次锁定', async () => {
  const h = mk({ scryptVerifyFn: async plain => plain === '1234' || plain === 'REC-OK' });
  try {
    /* 无凭据不再放行 */
    let r = await h.svc.opsCredentialCheck({ pin: '1234' });
    assert.deepEqual(r, { ok: false, error: 'cred.required' });
    assert.equal(h.calls.sent[0][1][0].noCreds, true);

    h.db.settings.lan = {
      pinHash: 'ph', pinSalt: 'ps',
      recovery: [{ salt: 'rs', hash: 'rh', used: false }],
      bioCreds: [{ credentialId: 'c1', spki: 'SPKI', signCount: 2 }, { credentialId: 'c2', spki: 'SPKI2', signCount: 0 }],
    };
    assert.deepEqual(await h.svc.checkLanPin({ pin: '0000' }), { ok: false, code: 403, body: { ok: false, error: 'bad pin' } });
    assert.deepEqual(await h.svc.checkLanPin({ pin: '1234' }), { ok: true, code: 200, body: { ok: true } });
    assert.equal(await h.svc.checkRecoveryCode('REC-OK'), true);
    assert.equal(h.db.settings.lan.recovery[0].used, true);
    assert.equal(await h.svc.checkRecoveryCode('REC-OK'), false);

    /* bio：challenge 一次性 + 路由 + signCount/lastUsed 落盘 */
    const hb = mk({ scryptVerifyFn: async () => false, verifyAssertionFn: opts => { hb.calls.verify.push(opts); return { ok: true, signCount: 7 }; } });
    try {
      hb.db.settings.lan = { pinHash: 'ph', pinSalt: 'ps', bioCreds: [{ credentialId: 'c1', spki: 'S', signCount: 0 }] };
      const c1 = hb.svc.issueChallenge();
      const br = await hb.svc.opsCredentialCheck({ assert: { challenge: c1, credentialIdB64: 'c1' } });
      assert.deepEqual(br, { ok: true, factor: 'bio' });
      assert.equal(hb.db.settings.lan.bioCreds[0].signCount, 7);
      assert.equal(typeof hb.db.settings.lan.bioCreds[0].lastUsed, 'number');
      assert.equal(hb.calls.verify.length, 1);
      assert.equal(hb.calls.verify[0].expectedChallenge, c1);
      /* 重用 challenge → 校验失败，不调用 verify，回落 PIN 失败 */
      const br2 = await hb.svc.opsCredentialCheck({ assert: { challenge: c1, credentialIdB64: 'c1' }, pin: 'bad' });
      assert.equal(br2.ok, false);
      assert.equal(hb.calls.verify.length, 1);
      /* 未知 challenge */
      const v = await hb.svc.verifyBioAssertion({ assert: { challenge: 'nope' } });
      assert.deepEqual(v, { ok: false, error: 'err.challengeInvalid' });
    } finally { hb.cleanup(); }

    /* 恢复码作为兜底因子 */
    h.db.settings.lan = { pinHash: 'ph', pinSalt: 'ps', recovery: [{ salt: 'rs', hash: 'rh', used: false }] };
    r = await h.svc.opsCredentialCheck({ pin: 'bad', recoveryCode: 'REC-OK' });
    assert.deepEqual(r, { ok: true, factor: 'recovery' });
    assert.equal(h.db.settings.lan.recovery[0].used, true);

    /* 5 次失败锁定 5 分钟并通知 */
    const hl = mk({ scryptVerifyFn: async () => false });
    try {
      hl.db.settings.lan = { pinHash: 'ph', pinSalt: 'ps' };
      for (let i = 0; i < 5; i++) {
        const rr = await hl.svc.opsCredentialCheck({ pin: 'wrong' });
        assert.deepEqual(rr, { ok: false, error: 'err.credVerifyFailed' });
      }
      assert.deepEqual(hl.calls.audit.find(x => x[0] === 'cred.lockout'), ['cred.lockout', '']);
      assert.equal(hl.calls.webhook.length, 1);
      assert.equal(hl.calls.webhook[0][0], 'cred-lockout');
      const locked = await hl.svc.opsCredentialCheck({ pin: '1234' });
      assert.equal(locked.ok, false);
      assert.match(locked.error, /^cred\.locked:/);
      assert.ok(hl.db.credEvents.some(e => e.locked));
    } finally { hl.cleanup(); }
  } finally { h.cleanup(); }
});

test('credStateLoad/credEvent/credStateSave: 锁定状态持久化与事件上限 50', async () => {
  const h = mk();
  try {
    fs.writeFileSync(path.join(h.tmp, 'cred-state.json'), JSON.stringify({ fails: 3, lockedUntil: 12345 }));
    h.svc.credStateLoad();
    for (let i = 0; i < 55; i++) h.svc.credEvent('pin', false, { i });
    assert.equal(h.db.credEvents.length, 50);
    assert.equal(h.db.credEvents[0].factor, 'pin');
    assert.equal(h.db.credEvents[0].ok, false);
    assert.equal(h.db.credEvents[0].i, 54);
    assert.equal(h.saves(), 55);
    assert.equal(h.calls.sent.length, 55);
    assert.equal(h.calls.sent[0][0], 'cred:events');
    assert.equal(h.calls.sent.at(-1)[1].length, 10);
    /* credStateSave 落盘（writeJsonAtomic 异步） */
    fs.writeFileSync(path.join(h.tmp, 'cred-state.json'), '{}');
    h.svc.credStateSave();
    const file = path.join(h.tmp, 'cred-state.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(j.fails, 3);
    assert.equal(j.lockedUntil, 12345);
    assert.equal(typeof j.ts, 'number');
  } finally { h.cleanup(); }
});

test('handleOps/setPin/bioCredsManage/generateRecoveryCodes/lanQr/lanRegen', async () => {
  const h = mk({ scryptVerifyFn: async plain => plain === '1234' });
  try {
    /* setPin */
    assert.deepEqual(await h.svc.setPin({ pin: '12' }), { ok: false, error: 'pin.errFmt' });
    assert.deepEqual(await h.svc.setPin({ pin: '1234' }), { ok: true });
    assert.ok(h.db.settings.lan.pinHash);
    assert.ok(h.db.settings.lan.pinSalt);
    assert.deepEqual(h.calls.audit.at(-1), ['lan.setPin', '']);
    assert.deepEqual(await h.svc.setPin({ pin: '' }), { ok: true, cleared: true });
    assert.equal('pinHash' in h.db.settings.lan, false);
    assert.equal('pinSalt' in h.db.settings.lan, false);

    /* handleOps */
    h.db.settings.lan = { ops: false };
    assert.deepEqual(await h.svc.handleOps({}), { code: 403, body: { ok: false, error: 'ops disabled' } });
    h.db.settings.lan = { ops: true, pinHash: 'h', pinSalt: 's' };
    assert.deepEqual(await h.svc.handleOps({}), { code: 400, body: { ok: false, error: 'confirm required' } });
    h.db.services = [{ id: 's1', name: 'Svc1' }];
    assert.equal((await h.svc.handleOps({ confirm: true, serviceId: 's1', op: 'start' })).code, 403);
    let r = await h.svc.handleOps({ confirm: true, pin: '1234', serviceId: 's1', op: 'start' });
    assert.deepEqual(r, { code: 200, body: { ok: true } });
    assert.deepEqual(h.calls.launch, ['s1']);
    assert.ok(h.calls.audit.some(x => x[0] === 'pwa.ops' && x[1].startsWith('start Svc1')));
    assert.deepEqual(await h.svc.handleOps({ confirm: true, pin: '1234', serviceId: 's1', op: 'stop' }), { code: 409, body: { ok: false, error: 'not running' } });
    h.running.set('s1', { mode: 'embedded' });
    assert.deepEqual(await h.svc.handleOps({ confirm: true, pin: '1234', serviceId: 's1', op: 'stop' }), { code: 200, body: { ok: true } });
    assert.deepEqual(h.calls.stop, ['s1']);
    assert.deepEqual(await h.svc.handleOps({ confirm: true, pin: '1234', serviceId: 's1', op: 'x' }), { code: 400, body: { ok: false } });
    assert.deepEqual(await h.svc.handleOps({ confirm: true, pin: '1234', serviceId: 'none', op: 'start' }), { code: 404, body: { ok: false } });
    const hr = mk({ opsLimiter: () => false, scryptVerifyFn: async () => true });
    try {
      hr.db.settings.lan = { ops: true, pinHash: 'h', pinSalt: 's' };
      hr.db.services = [{ id: 's1', name: 'Svc1' }];
      assert.deepEqual(await hr.svc.handleOps({ confirm: true, pin: 'x', serviceId: 's1', op: 'start' }), { code: 429, body: { ok: false, error: 'rate limited' } });
    } finally { hr.cleanup(); }

    /* bioCredsManage */
    h.db.settings.lan = { bioCreds: [{ credentialId: 'c1', spki: 'secret-spki', name: 'n1', signCount: 1 }, { credentialId: 'c2', spki: 'spki2', name: 'n2', signCount: 0, lastUsed: 5 }] };
    let m = h.svc.bioCredsManage({ rename: 'c1', name: 'x'.repeat(40) });
    assert.equal(m.creds[0].name.length, 30);
    assert.equal('spki' in m.creds[0], false);
    m = h.svc.bioCredsManage({ del: 'c2' });
    assert.deepEqual(m.creds.map(c => c.credentialId), ['c1']);
    assert.ok(h.calls.audit.some(x => x[0] === 'lan.bioDel' && x[1] === 'c2'));

    /* 恢复码生成 */
    const before = h.saves();
    const g = await h.svc.generateRecoveryCodes();
    assert.equal(g.ok, true);
    assert.equal(g.codes.length, 5);
    for (const c of g.codes) assert.match(c, /^[0-9a-f]{10}-[0-9a-f]{10}$/);
    assert.equal(h.db.settings.lan.recovery.length, 5);
    assert.ok(h.db.settings.lan.recovery.every(e => e.used === false && e.salt && e.hash));
    assert.equal(h.saves(), before + 1);
    assert.deepEqual(h.calls.audit.at(-1), ['lan.recoveryGen', '5']);

    /* QR / regen */
    h.db.settings.lan = { enabled: false };
    assert.deepEqual(await h.svc.lanQr(), { ok: false, error: 'lan.off' });
    assert.deepEqual(await h.svc.lanRegen(), { ok: true });
    assert.match(h.db.settings.lan.token, /^[0-9a-f]{32}$/);
    h.db.settings.lan = { enabled: true, token: 'abc123', port: 9999, https: false };
    const q = await h.svc.lanQr();
    assert.equal(q.ok, true);
    assert.match(q.url, /^http:\/\/.+:9999\/t\/abc123\/$/);
    assert.match(q.dataUrl, /^data:image\/png;base64,/);
    assert.equal(q.fingerprint, null);
  } finally { h.cleanup(); }
});

test('startLanServer: 路由鉴权/状态页/PWA 资源/API 与停止', async () => {
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const h = mk();
  const req = (method, p, body) => new Promise((resolve, reject) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, path: p, method,
      headers: Object.assign({ Connection: 'close' }, data != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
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
  try {
    /* 未启用不监听 */
    h.db.settings.lan = { enabled: false };
    await h.svc.startLanServer();
    h.db.settings.lan = { enabled: true, token: 'abc123', port, ops: false };
    h.db.services = [
      { id: 's1', name: 'Svc1', type: 'bash', note: 'note1', openUrl: 'http://open' },
      { id: 's2', name: 'Archived', archived: true },
    ];
    h.running.set('s1', { mode: 'embedded' });
    h.healthState.set('s1', 'ready');
    h.lastMetrics.set('s1', { cpu: 12, mem: 34 });
    h.urlState.set('s1', new Set(['http://auto', 'http://open']));
    await h.svc.startLanServer();

    let res = await req('GET', '/t/abc123/manifest.webmanifest');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /application\/manifest\+json/);
    assert.equal(JSON.parse(res.body).name, 'LSM Companion');

    res = await req('GET', '/t/abc123/sw.js');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /application\/javascript/);
    assert.ok(res.body.length > 0);

    res = await req('GET', '/t/bad/');
    assert.equal(res.status, 403);
    assert.equal(res.body, 'forbidden');

    res = await req('GET', '/t/abc123/api/status');
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const st = JSON.parse(res.body);
    assert.equal(st.services.length, 1);
    const svc0 = st.services[0];
    assert.equal(svc0.id, 's1');
    assert.equal(svc0.name, 'Svc1');
    assert.equal(svc0.running, true);
    assert.equal(svc0.health, 'ready');
    assert.equal(svc0.mode, 'embedded');
    assert.equal(svc0.cpu, 12);
    assert.equal(svc0.mem, 34);
    assert.deepEqual(svc0.urls, ['http://open', 'http://auto']);
    assert.equal(svc0.note, 'note1');

    res = await req('GET', '/t/abc123/api/alerts');
    assert.equal(res.status, 200);
    let al = JSON.parse(res.body);
    assert.equal(al.muted, false);
    assert.deepEqual(al.alerts, []);
    h.db.settings.alertsMutedUntil = Date.now() + 5000;
    h.db.alertHistory = [{ kind: 'fire', name: 'x' }];
    res = await req('GET', '/t/abc123/api/alerts');
    al = JSON.parse(res.body);
    assert.equal(al.muted, true);
    assert.equal(al.alerts.length, 1);

    res = await req('GET', '/t/abc123/api/challenge');
    assert.equal(res.status, 200);
    const ch = JSON.parse(res.body);
    assert.equal(typeof ch.challenge, 'string');
    assert.ok(ch.challenge.length > 0);
    assert.equal(typeof ch.rpId, 'string');

    /* [N127 R248] 注册/可发现断言选项端点 */
    res = await req('GET', '/t/abc123/api/bio/options?mode=register');
    assert.equal(res.status, 200);
    let bo = JSON.parse(res.body);
    assert.equal(bo.ok, true);
    assert.equal(bo.mode, 'register');
    assert.equal(bo.publicKey.authenticatorSelection.residentKey, 'required');
    assert.equal(bo.publicKey.authenticatorSelection.requireResidentKey, true);
    assert.equal(bo.publicKey.user.id, 'lan');
    assert.equal(bo.challenge, bo.publicKey.challenge);
    res = await req('GET', '/t/abc123/api/bio/options');
    assert.equal(res.status, 200);
    bo = JSON.parse(res.body);
    assert.equal(bo.mode, 'assert');
    assert.deepEqual(bo.publicKey.allowCredentials, []);
    res = await req('POST', '/t/abc123/api/bio/options', {});
    assert.equal(res.status, 405);
    /* [N129 R225] 生物识别门路由：无凭据 passthrough；GET 405 */
    res = await req('POST', '/t/abc123/api/bio/gate', {});
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true, passthrough: true });
    res = await req('GET', '/t/abc123/api/bio/gate');
    assert.equal(res.status, 405);

    res = await req('GET', '/t/abc123/');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.ok(res.body.includes('OPS=false'));
    h.db.settings.lan.ops = true;
    res = await req('GET', '/t/abc123/');
    assert.ok(res.body.includes('OPS=true'));

    res = await req('GET', '/t/abc123/api/ops');
    assert.equal(res.status, 405);
    res = await req('POST', '/t/abc123/api/ops', { confirm: false });
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'confirm required' });
    res = await req('POST', '/t/abc123/api/ops', { confirm: true, serviceId: 's1', op: 'start' });
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error, 'cred.required');
    res = await req('POST', '/t/abc123/api/bio/register', {});
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error, 'cred.required');

    await h.svc.stopLanServer();
  } finally {
    await h.svc.stopLanServer();
    h.cleanup();
  }
});

test('PWA 代理审批 api/agent 与 SW v2.4 缓存策略/离线队列/审批区', async () => {
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const agentCalls = [];
  const h = mk({
    scryptVerifyFn: async plain => plain === '1234',
    decideAgentProposal: async (id, approve) => { agentCalls.push([id, approve]); return { ok: true, result: 'done' }; },
    agentLimiter: () => true,
  });
  const req = (method, p, body) => new Promise((resolve, reject) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, path: p, method,
      headers: Object.assign({ Connection: 'close' }, data != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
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
  try {
    h.db.settings.lan = { enabled: true, token: 'abc123', port, ops: false, pinHash: 'ph', pinSalt: 'ps' };
    h.db.services = [{ id: 's1', name: 'Svc1', type: 'bash' }];
    h.db.agentProposals = [
      { id: 'p1', action: 'restart-service', serviceId: 's1', reason: 'r1', dryDesc: 'd1', source: 'llm', status: 'pending', ts: 1, args: { secret: 'x' }, snapshot: { hidden: true } },
      { id: 'p2', action: 'kill-port', serviceId: 's1', reason: 'r2', source: 'log', status: 'done', ts: 2 },
      { id: 'p3', action: 'prune-logs', serviceId: 's1', reason: 'r3', source: 'log', status: 'pending', ts: 3 },
      { id: 'p4', action: 'restart-service', serviceId: 's1', status: 'pending', ts: 4 },
    ];
    await h.svc.startLanServer();

    /* SW v2.4：版本常量、旧缓存清理、缓存策略消息、api/agent 队列与 URL 保留 */
    let res = await req('GET', '/t/abc123/sw.js');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("lsm-shell-v24"));
    assert.ok(res.body.includes("cachepolicy"));
    assert.ok(res.body.includes("api/agent"));
    assert.ok(res.body.includes("caches.keys()"));
    assert.ok(res.body.includes("it.url"));
    assert.ok(res.body.includes("staleWhileRevalidate"));
    assert.ok(res.body.includes("netFirst"));

    /* PWA 页：审批区/PIN/缓存策略下拉/批量批准/真实 PENDING_IDS */
    res = await req('GET', '/t/abc123/');
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('id="lanPin"'));
    assert.ok(res.body.includes('id="cachePolicy"'));
    assert.ok(res.body.includes('PENDING_IDS=[]'));
    assert.ok(res.body.includes('PENDING_IDS=list.map'));
    assert.ok(res.body.includes('function approveAll'));
    assert.ok(res.body.includes('function armB'));
    assert.ok(res.body.includes("api/agent"));
    assert.ok(res.body.includes("type:'cachepolicy'"));

    /* GET api/agent：仅 pending 且字段脱敏 */
    res = await req('GET', '/t/abc123/api/agent');
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    let list = JSON.parse(res.body).proposals;
    assert.deepEqual(list.map(x => x.id), ['p1', 'p3', 'p4']);
    assert.equal(list[0].serviceName, 'Svc1');
    assert.equal(list[0].reason, 'r1');
    assert.equal('args' in list[0], false);
    assert.equal('snapshot' in list[0], false);

    /* POST api/agent：方法/存在性/confirm/approve/凭据校验 */
    res = await req('GET', '/t/abc123/api/agent');   /* 已测 GET；非 GET/POST 405 */
    res = await req('PUT', '/t/abc123/api/agent', {});
    assert.equal(res.status, 405);
    res = await req('POST', '/t/abc123/api/agent', { id: 'nope', confirm: true, approve: true, pin: '1234' });
    assert.equal(res.status, 404);
    res = await req('POST', '/t/abc123/api/agent', { id: 'p2', confirm: true, approve: true, pin: '1234' });
    assert.equal(res.status, 409);
    res = await req('POST', '/t/abc123/api/agent', { id: 'p1', approve: true, pin: '1234' });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error, 'confirm required');
    res = await req('POST', '/t/abc123/api/agent', { id: 'p1', confirm: true, pin: '1234' });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error, 'approve required');
    res = await req('POST', '/t/abc123/api/agent', { id: 'p1', confirm: true, approve: true, pin: 'bad' });
    assert.equal(res.status, 403);
    assert.equal(agentCalls.length, 0);
    res = await req('POST', '/t/abc123/api/agent', { id: 'p1', confirm: true, approve: true, pin: '1234' });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true, result: 'done' });
    assert.deepEqual(agentCalls, [['p1', true]]);
    assert.ok(h.calls.audit.some(x => x[0] === 'pwa.agent' && x[1] === 'restart-service approve'));
    res = await req('POST', '/t/abc123/api/agent', { id: 'p3', confirm: true, approve: false, pin: '1234' });
    assert.equal(res.status, 200);
    assert.deepEqual(agentCalls[1], ['p3', false]);

    /* 独立限流桶：agentLimiter 拒绝 → 429 */
    const hl = mk({
      scryptVerifyFn: async () => true,
      decideAgentProposal: async () => ({ ok: true }),
      agentLimiter: () => false,
    });
    try {
      hl.db.settings.lan = { pinHash: 'ph', pinSalt: 'ps' };
      hl.db.agentProposals = [{ id: 'a1', action: 'restart-service', status: 'pending' }];
      const rr = await hl.svc.handleAgent({ id: 'a1', confirm: true, approve: true, pin: 'x' });
      assert.deepEqual(rr, { code: 429, body: { ok: false, error: 'rate limited' } });
    } finally { hl.cleanup(); }

    await h.svc.stopLanServer();
  } finally {
    await h.svc.stopLanServer();
    h.cleanup();
  }
});

test('[N118 R294/R296] 证书按 rpId 签发复用、HTTPS 重启幂等与 PWA swReady 控制等待', async () => {
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const https = require('https');
  const get = () => new Promise((resolve, reject) => {
    const r = https.request({ host: '127.0.0.1', port, path: '/t/abc123/api/status', method: 'GET', rejectUnauthorized: false }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', reject); r.end();
  });
  const h = mk();
  try {
    const a = h.svc.lanCertPaths('lan.example');
    const b = h.svc.lanCertPaths('LAN.example');
    const c = h.svc.lanCertPaths('192.168.1.5');
    assert.equal(a.rpId, 'lan.example');
    assert.equal(a.certFile, b.certFile);
    assert.notEqual(a.certFile, c.certFile);
    assert.ok(path.basename(a.certFile).startsWith('lan-https-cert-'));
    const san = h.svc.certSanFor('lan.example').map(x => x.value || x.ip);
    assert.ok(san.includes('lan.example') && san.includes('localhost') && san.includes('127.0.0.1'));
    assert.ok(!h.svc.certSanFor('192.168.1.5').map(x => x.value || x.ip).includes('192.168.1.5'));

    h.db.settings.lan = { enabled: true, token: 'abc123', port, https: true, rpIdMode: 'custom', rpIdCustom: 'lan.example' };
    await h.svc.startLanServer();
    const certs = () => fs.readdirSync(h.tmp).filter(f => f.startsWith('lan-https-cert-'));
    assert.equal(certs().length, 1);
    let r = await get();
    assert.equal(r.status, 200);
    assert.ok(JSON.parse(r.body).services);
    const fp1 = h.svc.lanHttpsFingerprint();
    assert.match(fp1, /^[0-9a-f]{64}$/);

    /* setupLan 幂等（含 TLS）：重复 startLanServer 复用证书、不抛错仍可服务 */
    await h.svc.startLanServer();
    await h.svc.startLanServer();
    assert.equal(certs().length, 1);
    assert.equal(h.svc.lanHttpsFingerprint(), fp1);
    r = await get();
    assert.equal(r.status, 200);

    /* rpId 变更：按新 rpId 签发独立证书，旧证书保留可复用 */
    h.db.settings.lan.rpIdCustom = 'other.example';
    await h.svc.startLanServer();
    assert.equal(certs().length, 2);
    assert.notEqual(h.svc.lanHttpsFingerprint(), fp1);
    r = await get();
    assert.equal(r.status, 200);
    const fp2 = h.svc.lanHttpsFingerprint();
    await h.svc.startLanServer();
    assert.equal(h.svc.lanHttpsFingerprint(), fp2);
    assert.equal(certs().length, 2);

    const page = h.svc.lanPageHtml();
    assert.ok(page.includes('function swReady('));
    assert.ok(page.includes('controllerchange'));
    assert.ok(page.includes("localStorage.getItem('lsmCachePolicy')"));
    await h.svc.stopLanServer();
  } finally { try { await h.svc.stopLanServer(); } catch {} h.cleanup(); }
});

test('[N127 R248] 可发现断言 userHandle 路由/绑定 + 注册选项 + 凭据元数据', async () => {
  const h = mk({ scryptVerifyFn: async () => false, verifyAssertionFn: opts => {
    h.calls.verify.push(opts);
    if (opts.expectedUserHandle && opts.userHandle && opts.expectedUserHandle !== opts.userHandle) return { ok: false, error: 'userHandle 不匹配' };
    return { ok: true, signCount: 5 };
  } });
  try {
    h.db.settings.lan = { pinHash: 'ph', pinSalt: 'ps', bioCreds: [
      { credentialId: 'c1', spki: 'S1', signCount: 0, ts: 111, residentKey: 'required', userVerification: 'preferred', userHandle: 'u1' },
    ] };
    /* 可发现流：credentialId 缺省，按 userHandle 路由并绑定校验 */
    const ch = h.svc.issueChallenge();
    const r = await h.svc.opsCredentialCheck({ assert: { challenge: ch, credentialIdB64: '', userHandle: 'u1' } });
    assert.deepEqual(r, { ok: true, factor: 'bio' });
    assert.equal(h.calls.verify.at(-1).spkiB64, 'S1');
    assert.equal(h.calls.verify.at(-1).userHandle, 'u1');
    assert.equal(h.calls.verify.at(-1).expectedUserHandle, 'u1');
    assert.equal(h.db.settings.lan.bioCreds[0].signCount, 5);
    assert.equal(typeof h.db.settings.lan.bioCreds[0].lastUsed, 'number');
    /* userHandle 不匹配：拒绝并回落 PIN 失败 */
    const ch2 = h.svc.issueChallenge();
    const bad = await h.svc.opsCredentialCheck({ assert: { challenge: ch2, credentialIdB64: '', userHandle: 'u2' } });
    assert.equal(bad.ok, false);
    /* pickBioCred：credentialId 优先、其次 userHandle、缺省首项 */
    assert.equal(h.svc.pickBioCred(h.db.settings.lan.bioCreds, '', 'u1'), h.db.settings.lan.bioCreds[0]);
    assert.equal(h.svc.pickBioCred(h.db.settings.lan.bioCreds, 'c1', 'u2'), h.db.settings.lan.bioCreds[0]);
    assert.equal(h.svc.pickBioCred(h.db.settings.lan.bioCreds, '', 'nope'), h.db.settings.lan.bioCreds[0]);
    /* 凭据管理暴露元数据且不泄漏 spki */
    const m = h.svc.bioCredsManage({ rename: 'c1', name: 'my-passkey' });
    assert.equal(m.creds[0].name, 'my-passkey');
    assert.equal(m.creds[0].createdAt, 111);
    assert.equal(m.creds[0].residentKey, 'required');
    assert.equal(m.creds[0].userVerification, 'preferred');
    assert.equal('spki' in m.creds[0], false);
    /* 选项：注册强制 residentKey + 可发现断言空 allowCredentials */
    const ro = h.svc.bioOptions('register');
    assert.equal(ro.ok, true);
    assert.equal(ro.mode, 'register');
    assert.equal(ro.rpId, h.svc.lanRpId());
    assert.equal(ro.publicKey.rp.id, h.svc.lanRpId());
    assert.equal(ro.publicKey.authenticatorSelection.residentKey, 'required');
    assert.equal(ro.publicKey.authenticatorSelection.requireResidentKey, true);
    assert.equal(ro.publicKey.authenticatorSelection.userVerification, 'preferred');
    assert.equal(ro.publicKey.user.id, 'lan');
    assert.equal(ro.challenge, ro.publicKey.challenge);
    const ao = h.svc.bioOptions('assert');
    assert.equal(ao.mode, 'assert');
    assert.deepEqual(ao.publicKey.allowCredentials, []);
    assert.equal(ao.publicKey.rpId, h.svc.lanRpId());
    /* PWA 页面含注册通行密钥控件与可发现断言调用 */
    const page = h.svc.lanPageHtml();
    assert.ok(page.includes('id="bioReg"'));
    assert.ok(page.includes('api/bio/options?mode=register'));
    assert.ok(page.includes('api/bio/options?mode=assert'));
    assert.ok(page.includes('navigator.credentials.get'));
    assert.ok(page.includes('navigator.credentials.create'));
    assert.ok(page.includes('userHandle'));
  } finally { h.cleanup(); }
});

test('[N129 R225] PWA 生物识别门：无凭据 passthrough / 断言通过发短时令牌 / 失败拒绝 / 页面门控', async () => {
  const h = mk({ verifyAssertionFn: opts => { h.calls.verify.push(opts); return { ok: true, signCount: 3 }; } });
  try {
    assert.equal(h.svc.bioGateEnabled(), false);
    assert.deepEqual(await h.svc.bioGateCheck({}), { ok: true, passthrough: true });
    assert.equal(h.svc.lanPageHtml().includes('BIOGATE=false'), true);
    assert.equal(h.svc.lanPageHtml().includes('id="biogate"'), false);
    h.db.settings.lan = { pinHash: 'ph', pinSalt: 'ps', bioCreds: [{ credentialId: 'c1', spki: 'S1', signCount: 0, userHandle: 'u1' }] };
    assert.equal(h.svc.bioGateEnabled(), true);
    const page = h.svc.lanPageHtml();
    assert.ok(page.includes('id="biogate"'));
    assert.ok(page.includes('BIOGATE=true'));
    assert.ok(page.includes('api/bio/gate'));
    assert.ok(page.includes('bioAssertRaw'));
    const bad = await h.svc.bioGateCheck({ assert: { challenge: 'nope' } });
    assert.equal(bad.ok, false);
    const ch = h.svc.issueChallenge();
    const ok = await h.svc.bioGateCheck({ assert: { challenge: ch, credentialIdB64: '', userHandle: 'u1' } });
    assert.equal(ok.ok, true);
    assert.equal(typeof ok.token, 'string');
    assert.ok(ok.token.length >= 32);
    assert.equal(ok.expiresIn, 300);
    assert.equal(h.calls.verify.at(-1).expectedUserHandle, 'u1');
    assert.ok(h.calls.audit.some(a => a[0] === 'lan.bioGate' && a[1] === 'ok'));
  } finally { h.cleanup(); }
});
