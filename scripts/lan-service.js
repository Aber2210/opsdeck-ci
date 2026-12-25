/** [N41] LAN 只读状态页与凭据栈领域服务（自 main.js 迁出）：
 *  HTTPS 自签证书、状态页/PWA 静态与 API 路由、PIN/bio/恢复码统一凭据校验与 5 次锁定、
 *  恢复码生成、生物凭据管理、QR 生成、PIN 设置。
 *  主进程状态/依赖经 deps 注入：getDb()、saveDb()、getUserData()、t()、resolvedLang()、send()、
 *  auditLog()、sendWebhook()、opsLimiter()、launchServiceById()、stopServiceById()、
 *  running/healthState/lastMetrics/urlState、closeHttpServer()、listenHttp()、eqToken()。
 *  IPC 注册（lan:*）仍留 main.js（P3 迁移）。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { verifyAssertion, normalizeResidentKey, normalizeUserVerification, registrationOptions, assertionOptions } = require('./webauthn-lib.js');   /* [N127 R248] resident key/可发现断言 */
const { sanitizeDeep, coercePort, scryptVerify, writeJsonAtomic } = require('./util-lib.js');

const SW_V2_SRC = fs.readFileSync(path.join(__dirname, 'pwa-sw.js'), 'utf8');

function createLanService(deps) {
  const {
    getDb, saveDb, getUserData, t, resolvedLang, send, auditLog, sendWebhook,
    launchServiceById, stopServiceById,
    running, healthState, lastMetrics, urlState,
    closeHttpServer, listenHttp, eqToken, opsLimiter = defaultOpsLimiter,
    decideAgentProposal = async () => ({ ok: false, error: 'agent unavailable' }), agentLimiter,
    verifyAssertionFn = verifyAssertion, scryptVerifyFn = scryptVerify,
    writeJsonAtomicFn = writeJsonAtomic,
  } = deps;

  let lanSrv = null;
  const opsBucket = { n: 5, resetAt: 0 };
  function defaultOpsLimiter() {
    const now = Date.now();
    if (now > opsBucket.resetAt) { opsBucket.n = 5; opsBucket.resetAt = now + 60000; }
    return opsBucket.n-- > 0;
  }
  const agentBucket = { n: 10, resetAt: 0 };   /* 代理审批独立限流桶（不与 ops 互挤） */
  function defaultAgentLimiter() {
    const now = Date.now();
    if (now > agentBucket.resetAt) { agentBucket.n = 10; agentBucket.resetAt = now + 60000; }
    return agentBucket.n-- > 0;
  }
  const agentLimitOk = agentLimiter || defaultAgentLimiter;
  /* [LAN HTTPS] 自签证书（node-forge 纯 JS）：SAN 覆盖本机全部 LAN IPv4，持久化 userData，825 天有效期 */
  function lanCertPaths(rpId) {   /* [N118 R294] 证书按 rpId 命名/复用（WebAuthn 绑定 rpId 的前提） */
    const key = String(rpId == null ? 'default' : rpId).trim().toLowerCase() || 'default';
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
    return {
      rpId: key,
      certFile: path.join(getUserData(), `lan-https-cert-${hash}.pem`),
      keyFile: path.join(getUserData(), `lan-https-key-${hash}.pem`),
    };
  }
  function certSanFor(rpId) {
    const ips = ['127.0.0.1'];
    for (const list of Object.values(os.networkInterfaces()))
      for (const ni of list || []) if (ni.family === 'IPv4' && !ni.internal) ips.push(ni.address);
    const altNames = [{ type: 2, value: 'localhost' }].concat(ips.map(ip => ({ type: 7, ip })));
    const id = String(rpId || '');
    if (id && !/^\d{1,3}(\.\d{1,3}){3}$/.test(id) && !/^[0-9a-f:]+$/i.test(id) && id !== 'localhost') altNames.push({ type: 2, value: id });
    return altNames;
  }
  function ensureLanHttpsCert(rpId) {
    const target = String(rpId || lanRpId() || 'default');
    const { certFile, keyFile } = lanCertPaths(target);
    if (fs.existsSync(certFile) && fs.existsSync(keyFile)) return { rpId: target, certFile, keyFile, reused: true };
    const forge = require('node-forge');
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const attrs = [{ name: 'commonName', value: 'OpsDeck LAN' }];
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01' + crypto.randomBytes(8).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 86400000);
    cert.validity.notAfter = new Date(Date.now() + 825 * 86400000);
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: certSanFor(target) },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    fs.writeFileSync(certFile, forge.pki.certificateToPem(cert));
    fs.writeFileSync(keyFile, forge.pki.privateKeyToPem(keys.privateKey));
    return { rpId: target, certFile, keyFile, reused: false };
  }
  function lanHttpsFingerprint(rpId) {
    try {
      const target = String(rpId || lanRpId() || 'default');
      const own = lanCertPaths(target).certFile;
      const legacy = path.join(getUserData(), 'lan-https-cert.pem');
      const pem = fs.readFileSync(fs.existsSync(own) ? own : legacy, 'utf8');
      return crypto.createHash('sha256').update(pem.replace(/-----[^-]+-----|s/g, '')).digest('hex');
    } catch { return null; }
  }
  function lanToken() { return String((getDb().settings.lan || {}).token || ''); }
  function svcUrlsMain(s) {
    const auto = [...(urlState.get(s.id) || [])];
    return s.openUrl ? [s.openUrl, ...auto.filter(u => u !== s.openUrl)] : auto;
  }
  function alertsApiPayload() {
    const db = getDb();
    return { ts: Date.now(), origin: (db.settings.federation || {}).name || os.hostname(),
      muted: !!((+db.settings.alertsMutedUntil || 0) > Date.now()),
      alerts: (db.alertHistory || []).slice(0, 100) };
  }
  /* ==========【v13.1/v13.2/v14.0/v14.1 LAN 凭据栈接线】WebAuthn bio + PIN/恢复码统一 + 锁定持久化 ========== */
  const bioChallenges = new Set();                     /* 一次性 challenge（容量上限防膨胀） */
  const bioGateTokens = new Map();                     /* [N129 R225] 生物识别门短时页面令牌（存在性门控，非服务端鉴权边界） */
  const credState = { fails: 0, lockedUntil: 0 };
  function lanRpId() {                                 /* [v14.0 P5] rpId 三模式 */
    const cfg = getDb().settings.lan || {};
    const mode = cfg.rpIdMode || 'ip';
    if (mode === 'custom') return String(cfg.rpIdCustom || '') || lanIp();
    if (mode === 'mdns') return `${String(os.hostname() || 'lsm').replace(/\..*$/, '')}.local`;
    return lanIp();
  }
  function normalizeBioCreds() {                       /* [v14.1 P7] 迁移：单 bio → bioCreds 数组首元素 */
    const db = getDb();
    const lan = db.settings.lan || {};
    if (lan.bio && !Array.isArray(lan.bioCreds)) {
      lan.bioCreds = [Object.assign({ name: 'default', ts: Date.now() }, lan.bio)];
      delete lan.bio;
      saveDb();
    }
  }
  function pickBioCred(creds, credentialIdB64, userHandle) {   /* [N127 R248] 可单测：优先 credentialId，其次可发现流 userHandle，缺省回落首项 */
    const list = creds || [];
    const cid = String(credentialIdB64 || '');
    if (cid) { const hit = list.find(c => c.credentialId === cid); if (hit) return hit; }
    const uh = String(userHandle || '');
    if (uh) { const hitU = list.find(c => c.userHandle && c.userHandle === uh); if (hitU) return hitU; }
    return list[0] || null;
  }
  async function verifyBioAssertion(b) {               /* 多凭据路由 + challenge 一次性保持 */
    const creds = (getDb().settings.lan || {}).bioCreds || [];
    if (!creds.length || !b || !b.assert) return { ok: true, passthrough: true };
    const ch = String(b.assert.challenge || '');
    if (!bioChallenges.has(ch)) return { ok: false, error: t('err.challengeInvalid') };
    bioChallenges.delete(ch);
    const cred = pickBioCred(creds, b.assert.credentialIdB64 || b.assert.credentialId, b.assert.userHandle);
    if (!cred) return { ok: false, error: t('err.noCredential') };
    const r = verifyAssertionFn({ spkiB64: cred.spki, authenticatorDataB64: b.assert.authenticatorData,
      clientDataJSONB64: b.assert.clientDataJSON, signatureB64: b.assert.signature,
      expectedChallenge: ch, rpId: lanRpId(), prevCount: cred.signCount || 0,
      userHandle: b.assert.userHandle || '', expectedUserHandle: cred.userHandle || '' });   /* [N127 R248] 可发现凭据 userHandle 绑定校验 */
    if (r.ok) { cred.signCount = r.signCount || 0; cred.lastUsed = Date.now(); saveDb(); }
    return r;
  }
  function bioOptions(mode) {                          /* [N127 R248] 注册/断言选项下发（含一次性 challenge） */
    const rpId = lanRpId();
    const challenge = issueChallenge();
    const ts = Date.now();
    if (mode === 'register') {
      const opts = registrationOptions({ rpId, challenge, userId: 'lan', userName: 'lan', residentKey: 'required', userVerification: 'preferred' });
      return Object.assign({ ok: true, mode: 'register', challenge, rpId, ts }, opts);
    }
    const opts = assertionOptions({ rpId, challenge, discoverable: true });
    return Object.assign({ ok: true, mode: 'assert', challenge, rpId, ts }, opts);
  }
  function bioGateEnabled() {                          /* [N129 R225] 存在已注册生物凭据时启用 PWA 门控层 */
    return ((getDb().settings.lan || {}).bioCreds || []).length > 0;
  }
  async function bioGateCheck(b) {                      /* 断言通过后发 5 分钟页面令牌（仅存在性门控；ops/agent 仍需凭据校验） */
    const now = Date.now();
    for (const [k, exp] of bioGateTokens) if (exp <= now) bioGateTokens.delete(k);
    if (!bioGateEnabled()) return { ok: true, passthrough: true };
    const r = await verifyBioAssertion(b || {});
    if (!r.ok) return { ok: false, error: r.error || 'bio gate failed' };
    const token = crypto.randomBytes(16).toString('hex');
    bioGateTokens.set(token, now + 300000);
    if (bioGateTokens.size > 100) bioGateTokens.delete(bioGateTokens.keys().next().value);
    auditLog('lan.bioGate', 'ok');
    return { ok: true, token, expiresIn: 300 };
  }
  async function checkLanPin(b) {                      /* PIN 校验（含未设置直过）——自 handleOps 抽出复用 */
    const lan = getDb().settings.lan || {};
    const ph = String(lan.pinHash || '');
    if (!ph) return { ok: true, code: 200, body: { ok: true, passthrough: true } };
    const salt = String(lan.pinSalt || '');
    try {
      /* [F-17] 经 util-lib.scryptVerify 产品封装（scrypt+长度前置+常时比较，单测覆盖） */
      if (!(await scryptVerifyFn(String((b || {}).pin || ''), salt, ph))) return { ok: false, code: 403, body: { ok: false, error: 'bad pin' } };
    } catch { return { ok: false, code: 403, body: { ok: false, error: 'bad pin' } }; }
    return { ok: true, code: 200, body: { ok: true } };
  }
  async function checkRecoveryCode(code) {             /* [v13.2] 一次性恢复码（scrypt 校验即烧毁） */
    const db = getDb();
    for (const e of ((db.settings.lan || {}).recovery || [])) {
      if (e.used) continue;
      /* [F-17] 经 util-lib.scryptVerify 产品封装（scrypt+长度前置+常时比较，单测覆盖） */
      if (await scryptVerifyFn(String(code || ''), e.salt, e.hash)) { e.used = true; saveDb(); auditLog('lan.recoveryUsed', ''); return true; }
    }
    return false;
  }
  const credStateFile = () => path.join(getUserData(), 'cred-state.json');
  function credStateLoad() { try { const j = JSON.parse(fs.readFileSync(credStateFile(), 'utf8'));
    credState.fails = j.fails || 0; credState.lockedUntil = Math.max(0, j.lockedUntil || 0); } catch {} }
  function credStateSave() {   /* [R3-B-05] 接入原子写单源（原 fs.writeFileSync 直写，崩溃窗口截断凭据锁定状态） */
    writeJsonAtomicFn(credStateFile(), JSON.stringify({ fails: credState.fails, lockedUntil: credState.lockedUntil, ts: Date.now() })).catch(e => console.warn('[LSM] 凭据锁定状态保存失败:', e.message));
  }
  function credEvent(factor, ok, extra) {              /* [v14.1 P8] 凭据事件流 */
    const db = getDb();
    db.credEvents = db.credEvents || [];
    db.credEvents.unshift(Object.assign({ ts: Date.now(), factor, ok }, sanitizeDeep(extra) || {}));
    if (db.credEvents.length > 50) db.credEvents.length = 50;
    saveDb();
    send('cred:events', db.credEvents.slice(0, 10));
  }
  async function opsCredentialCheck(b) {               /* [v14.0 P4] PIN/bio/恢复码统一入口 + 锁定 */
    const db = getDb();
    const now = Date.now();
    if (credState.lockedUntil > now) {
      credEvent('none', false, { locked: true });
      return { ok: false, error: t('cred.locked', { s: Math.ceil((credState.lockedUntil - now) / 1000) }) };
    }
    const lan = db.settings.lan || {};
    const hasPin = !!String(lan.pinHash || '');
    const hasBio = (Array.isArray(lan.bioCreds) && lan.bioCreds.length) || (lan.bio || {}).spki;
    if (hasBio && b.assert) {
      const bv = await verifyBioAssertion(b);
      if (bv.ok) { credState.fails = 0; credStateSave(); credEvent('bio', true, {}); return { ok: true, factor: 'bio' }; }
    }
    /* [S-07] 无凭据不再放行（原 factor:'none' 时同网段任意人可启停服务）：ops 强制要求先设置 PIN */
    if (!hasPin && !hasBio) {
      credEvent('none', false, { noCreds: true });
      return { ok: false, error: t('cred.required') };
    }
    if (hasPin) {
      const pinOk = await checkLanPin(b);
      if (pinOk.ok && (pinOk.body || {}).ok) { credState.fails = 0; credStateSave(); credEvent('pin', true, {}); return { ok: true, factor: 'pin' }; }
    }
    if (b.recoveryCode && await checkRecoveryCode(String(b.recoveryCode))) { credState.fails = 0; credStateSave(); credEvent('recovery', true, {}); return { ok: true, factor: 'recovery' }; }
    credState.fails++;
    credEvent('none', false, { fails: credState.fails });
    if (credState.fails >= 5) {
      credState.lockedUntil = now + 300000; credState.fails = 0; credStateSave();
      auditLog('cred.lockout', '');
      sendWebhook('cred-lockout', null, '[LSM] LAN credential locked for 5 minutes after 5 failures');
    }
    return { ok: false, error: t('err.credVerifyFailed') };
  }
  async function generateRecoveryCodes() {             /* [v13.2] 明文仅此一次返回 */
    const db = getDb();
    const codes = [], entries = [];
    for (let i = 0; i < 5; i++) {
      const code = `${crypto.randomBytes(5).toString('hex')}-${crypto.randomBytes(5).toString('hex')}`;
      const salt = crypto.randomBytes(16).toString('hex');
      codes.push(code);
      entries.push({ salt, hash: crypto.scryptSync(code, salt, 32).toString('base64'), used: false });
    }
    db.settings.lan.recovery = entries;
    saveDb();
    auditLog('lan.recoveryGen', '5');
    return { ok: true, codes };
  }
  function bioCredsManage(pRaw) {                      /* [v14.1 P7] 凭据管理（删/改名/列表） */
    const db = getDb();
    const p = sanitizeDeep(pRaw) || {};
    const lan = db.settings.lan || {};
    if (p.del) { lan.bioCreds = (lan.bioCreds || []).filter(c => c.credentialId !== String(p.del)); saveDb(); auditLog('lan.bioDel', String(p.del).slice(0, 12)); }
    if (p.rename) { const c = (lan.bioCreds || []).find(x => x.credentialId === String(p.rename)); if (c) { c.name = String(p.name || c.name).slice(0, 30); saveDb(); } }
    return { ok: true, creds: (lan.bioCreds || []).map(c => ({
      credentialId: c.credentialId, name: c.name, signCount: c.signCount || 0, lastUsed: c.lastUsed || null,
      createdAt: c.ts || null, residentKey: c.residentKey || null, userVerification: c.userVerification || null })) };   /* [N127 R248] 凭据元数据 */
  }
  async function handleOps(bodyJson) {                 /* 从 API 服务器抽出共享 */
    const db = getDb();
    if (!(db.settings.lan || {}).ops) return { code: 403, body: { ok: false, error: 'ops disabled' } };
    const b = bodyJson || {};
    if (b.confirm !== true) return { code: 400, body: { ok: false, error: 'confirm required' } };
    /* [v14.0 P4] 凭据统一入口（PIN/bio/恢复码 + 5 次锁定） */
    const cred = await opsCredentialCheck(b);
    if (!cred.ok) return { code: 403, body: { ok: false, error: cred.error } };
    if (!opsLimiter()) return { code: 429, body: { ok: false, error: 'rate limited' } };
    const svc = db.services.find(s => s.id === b.serviceId && !s.archived);
    if (!svc) return { code: 404, body: { ok: false } };
    if (b.op === 'start') { const r = launchServiceById(b.serviceId); auditLog('pwa.ops', `start ${svc.name}`); return { code: r.ok ? 200 : 500, body: r.ok ? { ok: true } : { ok: false, error: r.error } }; }
    if (b.op === 'stop') { if (!running.has(b.serviceId)) return { code: 409, body: { ok: false, error: 'not running' } }; stopServiceById(b.serviceId); auditLog('pwa.ops', `stop ${svc.name}`); return { code: 200, body: { ok: true } }; }
    return { code: 400, body: { ok: false } };
  }
  function agentProposalsView() {   /* [N102] LAN/PWA 待审批列表（仅 pending，脱敏字段） */
    const db = getDb();
    return (db.agentProposals || []).filter(p => p && p.status === 'pending').slice(0, 20).map(p => ({
      id: p.id, action: p.action, serviceId: p.serviceId || null,
      serviceName: ((db.services || []).find(s => s.id === p.serviceId) || {}).name || '',
      reason: String(p.reason || '').slice(0, 200), dryDesc: String(p.dryDesc || '').slice(0, 200),
      source: p.source || '', ts: p.ts || null, status: p.status,
    }));
  }
  async function handleAgent(bRaw) {   /* [N102] PWA 代理审批：两段 confirm + PIN/bio/恢复码 + 独立限流 */
    const db = getDb();
    const b = bRaw && typeof bRaw === 'object' ? bRaw : {};
    const p = (db.agentProposals || []).find(x => x && x.id === String(b.id || ''));
    if (!p) return { code: 404, body: { ok: false, error: 'not found' } };
    if (p.status !== 'pending') return { code: 409, body: { ok: false, error: 'not pending' } };
    if (b.confirm !== true) return { code: 400, body: { ok: false, error: 'confirm required' } };
    if (typeof b.approve !== 'boolean') return { code: 400, body: { ok: false, error: 'approve required' } };
    const cred = await opsCredentialCheck(b);
    if (!cred.ok) return { code: 403, body: { ok: false, error: cred.error } };
    if (!agentLimitOk()) return { code: 429, body: { ok: false, error: 'rate limited' } };
    const r = await decideAgentProposal(p.id, b.approve);
    if (!r || !r.ok) return { code: 409, body: { ok: false, error: (r && r.error) || 'failed' } };
    auditLog('pwa.agent', `${p.action} ${b.approve ? 'approve' : 'reject'}`);
    return { code: 200, body: { ok: true, result: r.result || '' } };
  }
  function issueChallenge() {
    if (bioChallenges.size > 100) bioChallenges.clear();   /* 容量约束：防膨胀（未见吊销需求） */
    const ch = crypto.randomBytes(32).toString('base64');
    bioChallenges.add(ch);
    return ch;
  }
  let lanSrvChain = Promise.resolve();
  function startLanServer() {
    lanSrvChain = lanSrvChain.then(startLanServerNow, startLanServerNow)
      .catch(e => console.warn('[LSM] lan 重启失败:', e.message));
    return lanSrvChain;
  }
  async function startLanServerNow() {
    if (lanSrv) { const old = lanSrv; lanSrv = null; await closeHttpServer(old); }
    const db = getDb();
    const cfg = db.settings.lan || {};
    if (!cfg.enabled) return;
    if (!cfg.token) { db.settings.lan.token = crypto.randomBytes(16).toString('hex'); saveDb(); }
    const port = coercePort(cfg.port, 9928);
    const token = lanToken();
    /* [LAN HTTPS] 设置 lan.https 时用自签证书走 https（URL/二维码随协议切换） */
    const lanHttpsOn = !!(db.settings.lan || {}).https;
    let srv;
    if (lanHttpsOn) {
      const { certFile, keyFile } = ensureLanHttpsCert(lanRpId());
      srv = require('https').createServer({ key: fs.readFileSync(keyFile, 'utf8'), cert: fs.readFileSync(certFile, 'utf8') }, lanRequestHandler);
    } else {
      srv = http.createServer(lanRequestHandler);
    }
    function lanRequestHandler(req, res) {
      const db2 = getDb();
      const u = req.url.split('?')[0];
      const mSw = /^\/t\/([0-9a-f]+)\/sw\.js$/.exec(u);
      const mMan = /^\/t\/([0-9a-f]+)\/manifest\.webmanifest$/.exec(u);
      const tokEq = (s) => typeof s === 'string' && eqToken(s, token);   /* [S-07][O-6] 摘要化常时比较 */
      if (mMan && tokEq(mMan[1])) {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
        return res.end(JSON.stringify({ name: 'LSM Companion', short_name: 'LSM', start_url: `./`, display: 'standalone', background_color: '#0b0d13', theme_color: '#0b0d13' }));
      }
      if (mSw && tokEq(mSw[1])) {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        return res.end(SW_V2_SRC);
      }
      const m = /^\/t\/([0-9a-f]+)(\/(api\/status|api\/alerts|api\/ops|api\/agent|api\/challenge|api\/bio\/options|api\/bio\/gate|api\/bio\/register))?\/?$/.exec(u);
      if (!m || !eqToken(m[1], token)) {   /* [O-6] 摘要化常时比较 */
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('forbidden');
      }
      if (m[3] === 'api/agent') {   /* [N102] PWA 代理审批：GET 列表 / POST 决定（离线经 SW 队列重放） */
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({ ok: true, proposals: agentProposalsView() }));
        }
        if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
        let body = '';
        req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
        req.on('end', async () => {
          let j = null; try { j = JSON.parse(body || '{}'); } catch {}
          const r = await handleAgent(j);
          res.writeHead(r.code, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(r.body));
        });
        return;
      }
      if (m[3] === 'api/alerts') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(alertsApiPayload())); }
      if (m[3] === 'api/challenge') {                      /* [v13.1] WebAuthn challenge 下发（一次性） */
        const ch = issueChallenge();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ challenge: ch, rpId: lanRpId(), ts: Date.now() }));
      }
      if (m[3] === 'api/bio/gate') {                       /* [N129 R225] 生物识别门（存在性门控：断言 → 短时页面令牌；PIN 回退在页面侧） */
        if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
        let body = '';
        req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
        req.on('end', async () => {
          let b = null; try { b = JSON.parse(body || '{}'); } catch {}
          const r = await bioGateCheck(b);
          res.writeHead(r.ok ? 200 : 403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(r.ok ? r : { ok: false, error: r.error }));
        });
        return;
      }
      if (m[3] === 'api/bio/options') {                    /* [N127 R248] 注册/可发现断言选项（mode=register|assert） */
        if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
        const q = new URL(req.url, 'http://x').searchParams;
        const mode = q.get('mode') === 'register' ? 'register' : 'assert';
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(bioOptions(mode)));
      }
      if (m[3] === 'api/bio/register' && req.method === 'POST') {   /* [v14.1 P4] 禁自举：注册须真实凭据授权 */
        let body = '';
        req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
        req.on('end', async () => {
          let b = null; try { b = JSON.parse(body || '{}'); } catch {}
          const cred = await opsCredentialCheck(Object.assign({}, b, { assert: null, recoveryCode: null }));
          if (!cred.ok) { res.writeHead(403); return res.end(JSON.stringify({ ok: false, error: cred.error })); }
          if (cred.factor === 'none') { res.writeHead(403); return res.end(JSON.stringify({ ok: false, error: t('err.registerNeedPin') })); }
          const spki = String((b || {}).spki || '');
          const credentialId = String((b || {}).credentialId || '');
          const creds = (db2.settings.lan || {}).bioCreds || [];
          if (creds.some(c => c.credentialId === credentialId)) { res.writeHead(409); return res.end(JSON.stringify({ ok: false, error: t('err.credentialIdTaken') })); }
          if (creds.length >= 3) { res.writeHead(409); return res.end(JSON.stringify({ ok: false, error: t('err.credentialLimit') })); }
          const residentKey = normalizeResidentKey((b || {}).residentKey, 'required');   /* [N127 R248] 落盘 residentKey/userVerification/userHandle */
          const userVerification = normalizeUserVerification((b || {}).userVerification, 'preferred');
          try {
            crypto.createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });
            db.settings.lan.bioCreds = creds.concat([{ spki, credentialId, name: String((b || {}).name || `凭据${creds.length + 1}`).slice(0, 30), signCount: 0, ts: Date.now(),
              residentKey, userVerification, userHandle: String((b || {}).userHandle || '').slice(0, 128) }]);
            saveDb();
            auditLog('lan.bioRegister', `${cred.factor} credentialId=${credentialId.slice(0, 12)} rk=${residentKey}`);
            return res.end(JSON.stringify({ ok: true }));
          } catch { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'bad spki' })); }
        });
        return;
      }
      if (m[3] === 'api/ops') {
        if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
        let body = '';
        req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
        req.on('end', async () => {
          let j = null; try { j = JSON.parse(body || '{}'); } catch {}
          const r = await handleOps(j);
          res.writeHead(r.code, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(r.body));
        });
        return;
      }
      if (m[3] === 'api/status') {
        const data = db2.services.filter(s => !s.archived).map(s => ({
          id: s.id,   /* [F-09] LAN ops 按 serviceId 寻址（handleOps），客户端 data-id 依赖此字段——原 payload 缺 id 致 doOp 恒发 "undefined" */
          name: s.name, type: s.type, running: running.has(s.id),
          health: healthState.get(s.id) || null,
          mode: (running.get(s.id) || {}).mode || null,
          cpu: (lastMetrics.get(s.id) || {}).cpu ?? null,
          mem: (lastMetrics.get(s.id) || {}).mem ?? null,
          urls: svcUrlsMain(s), note: s.note || '',
        }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ts: Date.now(), services: data }));
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(lanPageHtml());
    }
    srv.on('error', e => console.warn('[LSM] lan:', e.message));
    lanSrv = srv;
    await listenHttp(srv, port, '0.0.0.0');
  }
  async function stopLanServer() {
    if (!lanSrv) return;
    const old = lanSrv; lanSrv = null;
    await closeHttpServer(old);
  }
  function lanPageHtml() {
    const db = getDb();
    const zh = resolvedLang() === 'zh-CN';
    const T = { title: '⚡ OpsDeck', running: zh ? '运行中' : 'Running', stopped: zh ? '已停止' : 'Stopped',
      ready: zh ? '已就绪' : 'Ready', no: zh ? '暂无服务' : 'No services', upd: zh ? '更新于 ' : 'Updated ',
      alerts: zh ? '告警' : 'Alerts', noAlerts: zh ? '无告警' : 'No alerts', opsOn: zh ? '操作已启用（长按卡片二次确认）' : 'Ops enabled (long-press to confirm)',
      start: zh ? '启动' : 'Start', stop: zh ? '停止' : 'Stop', sure: zh ? '再次点击确认' : 'Click again to confirm',
      props: zh ? '待审批' : 'Approvals', noProps: zh ? '暂无待审批' : 'No pending approvals',
      approve: zh ? '批准' : 'Approve', reject: zh ? '拒绝' : 'Reject',
      batchAll: zh ? '全部批准' : 'Approve all', pinPh: zh ? 'PIN（如已设置）' : 'PIN (if set)',
      bioReg: zh ? '注册通行密钥' : 'Register passkey', bioOk: zh ? '已注册' : 'Registered', bioFail: zh ? '通行密钥失败' : 'Passkey failed',
      gateTitle: zh ? '验证通行密钥以继续' : 'Verify passkey to continue', gateBio: zh ? '使用通行密钥' : 'Use passkey', gatePin: zh ? '改用 PIN' : 'Use PIN',
      cachePolicy: zh ? '缓存策略：nf 网络优先 / swr 缓存优先' : 'Cache policy: nf network-first / swr stale-while-revalidate' };
    const opsEnabled = !!(db.settings.lan || {}).ops;
    const bioGate = bioGateEnabled();
    const gateHtml = bioGate
      ? `<div id="biogate" style="position:fixed;inset:0;background:#0b0d13;z-index:99;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:20px;text-align:center"><div style="font-size:15px">${T.gateTitle}</div><button id="gateBio" type="button" style="position:static;padding:8px 16px">${T.gateBio}</button><button id="gatePin" type="button" style="position:static;padding:8px 16px">${T.gatePin}</button></div>`
      : '';
    const jsT = JSON.stringify(T);
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="manifest" href="manifest.webmanifest"><title>LSM</title><style>
*{box-sizing:border-box;margin:0}body{font-family:-apple-system,"PingFang SC","Segoe UI",sans-serif;background:#0b0d13;color:#e8ebf4;padding:14px;padding-bottom:env(safe-area-inset-bottom)}
h1{font-size:17px;margin-bottom:4px}.sub{color:#6b7488;font-size:12px;margin-bottom:14px}
.c{background:#151a26;border:1px solid #232a3a;border-radius:14px;padding:14px;margin-bottom:10px;position:relative}
.n{font-weight:650;font-size:15px}.t{font-size:11px;color:#6b7488;margin-top:3px}
.p{float:right;display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 10px;border-radius:99px;background:#1a2030;color:#aab2c5}
.p.on{background:rgba(52,211,153,.12);color:#34d399}.i{width:7px;height:7px;border-radius:50%;background:#6b7488}.p.on .i{background:#34d399}
.m{font-size:11.5px;color:#6b7488;margin-top:8px}a{color:#5b8cff;text-decoration:none;font-size:12px;margin-right:10px}
.ops{position:absolute;right:12px;bottom:10px}.ob{font-size:12px;padding:6px 14px;border-radius:99px;border:1px solid #232a3a;background:#1a2030;color:#aab2c5}
.ob.danger{color:#f87171;border-color:rgba(248,113,113,.4)}.ob.confirm{background:#5b8cff;color:#fff}
.al{border-left:3px solid #fbbf24;padding:8px 10px;margin-bottom:8px;font-size:12px;background:#151a26;border-radius:8px}
h2{font-size:13px;color:#6b7488;margin:16px 0 8px}
</style></head><body>${gateHtml}<h1>${T.title}</h1>
<div class="sub" id="sub">—</div>
<div class="sub"><input id="lanPin" type="password" inputmode="numeric" placeholder="${T.pinPh}" style="width:130px;padding:6px 10px;border-radius:8px;border:1px solid #232a3a;background:#151a26;color:#e8ebf4">
 <button id="bioReg" type="button" style="padding:6px 10px;border-radius:8px;border:1px solid #232a3a;background:#151a26;color:#aab2c5">${T.bioReg}</button>
 <select id="cachePolicy" title="${T.cachePolicy}" style="padding:6px 8px;border-radius:8px;border:1px solid #232a3a;background:#151a26;color:#e8ebf4">
  <option value="nf">nf</option><option value="swr">swr</option></select>
 <span style="color:#6b7488;font-size:11px">${T.cachePolicy}</span></div>
<div id="list"></div>
<h2>${T.props}</h2><div id="props"><span style="color:#6b7488;font-size:12px">${T.noProps}</span></div>
<h2>${T.alerts}</h2><div id="alerts"><span style="color:#6b7488;font-size:12px">${T.noAlerts}</span></div>
<script>var T=${jsT},OPS=${opsEnabled ? 'true' : 'false'},BIOGATE=${bioGate ? 'true' : 'false'},PENDING_IDS=[];
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function cred(){var p=document.getElementById('lanPin');return p?p.value:""}
function pill(s){var rdy=s.running&&s.health==="ready";
 return '<span class="p '+(s.running?"on":"")+'"><i class="i"></i>'+(s.running?(rdy?T.ready:T.running):T.stopped)+'</span>'}
var armId=null,armTimer=null,armBatch=null,armBatchTimer=null;
function arm(btn,id,op){if(armId===id+op){clearTimeout(armTimer);armId=null;doOp(id,op);btn.classList.remove('confirm');btn.textContent=op==='start'?T.start:T.stop;return;}
 armId=id+op;btn.classList.add('confirm');btn.textContent=T.sure;clearTimeout(armTimer);
 armTimer=setTimeout(function(){armId=null;btn.classList.remove('confirm');btn.textContent=op==='start'?T.start:T.stop;},3000);}
function b64u(buf){var b=new Uint8Array(buf),s='';for(var i=0;i<b.length;i++)s+=String.fromCharCode(b[i]);return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}
function b64(buf){var b=new Uint8Array(buf),s='';for(var i=0;i<b.length;i++)s+=String.fromCharCode(b[i]);return btoa(s)}
function unb64u(s){var p=s.replace(/-/g,'+').replace(/_/g,'/');while(p.length%4)p+='=';var bin=atob(p),out=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out}
function bioOn(){try{return localStorage.getItem('lsmBio')==='1'&&!!(window.PublicKeyCredential&&navigator.credentials)}catch(e){return false}}
function bioAssertRaw(){if(!(window.PublicKeyCredential&&navigator.credentials))return Promise.reject(new Error('no webauthn'));
 return fetch('api/bio/options?mode=assert').then(function(r){return r.json()}).then(function(o){var pk=o.publicKey;pk.challenge=unb64u(pk.challenge);
  return navigator.credentials.get({publicKey:pk}).then(function(c){var rs=c.response;
   return {challenge:o.challenge,credentialIdB64:b64u(c.rawId),authenticatorData:b64u(rs.authenticatorData),clientDataJSON:b64u(rs.clientDataJSON),signature:b64u(rs.signature),userHandle:rs.userHandle?b64u(rs.userHandle):''};});});}
function unlockGate(){var g=document.getElementById('biogate');if(g&&g.parentNode)g.parentNode.removeChild(g);}
function gateBio(){bioAssertRaw().then(function(a){return fetch('api/bio/gate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assert:a})});}).then(function(r){return r.json();}).then(function(j){if(j&&j.ok){unlockGate();}else{alert(T.bioFail);}}).catch(function(){alert(T.bioFail);});}
var gb=document.getElementById('gateBio');if(gb)gb.onclick=gateBio;
var gp=document.getElementById('gatePin');if(gp)gp.onclick=function(){unlockGate();var p=document.getElementById('lanPin');if(p){try{p.focus();}catch(e){}}};
function bioRegister(){if(!(window.PublicKeyCredential&&navigator.credentials)){alert(T.bioFail);return;}
 var pin=cred();
 fetch('api/bio/options?mode=register').then(function(r){return r.json()}).then(function(o){
  var pk=o.publicKey,uid=pk.user.id;pk.challenge=unb64u(pk.challenge);pk.user.id=new TextEncoder().encode(uid);
  return navigator.credentials.create({publicKey:pk}).then(function(c){
   return fetch('api/bio/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:pin,spki:b64(c.response.getPublicKey()),credentialId:b64u(c.rawId),name:'Passkey',residentKey:pk.authenticatorSelection.residentKey,userVerification:pk.authenticatorSelection.userVerification,userHandle:String(uid)})}).then(function(r){return r.json()});
  });
 }).then(function(j){if(j&&j.ok){try{localStorage.setItem('lsmBio','1')}catch(e){}alert(T.bioOk);}else{alert(T.bioFail);}}).catch(function(){alert(T.bioFail);});}
function bioAssert(){if(!bioOn()||cred())return Promise.resolve(null);
 return fetch('api/bio/options?mode=assert').then(function(r){return r.json()}).then(function(o){
  var pk=o.publicKey;pk.challenge=unb64u(pk.challenge);
  return navigator.credentials.get({publicKey:pk}).then(function(c){var rs=c.response;
   return {challenge:o.challenge,credentialIdB64:b64u(c.rawId),authenticatorData:b64u(rs.authenticatorData),clientDataJSON:b64u(rs.clientDataJSON),signature:b64u(rs.signature),userHandle:rs.userHandle?b64u(rs.userHandle):''};});
 }).catch(function(){return null;});}
function withBio(body){return bioAssert().then(function(a){if(a)body.assert=a;return body;});}
var bRegBtn=document.getElementById('bioReg');if(bRegBtn)bRegBtn.onclick=bioRegister;
function doOp(id,op){withBio({serviceId:id,op:op,confirm:true,pin:cred()}).then(function(body){return fetch('api/ops',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}).then(function(r){return r.json()}).then(function(j){tick()}).catch(function(){})}
function postAgent(id,approve){return withBio({id:id,approve:approve,confirm:true,pin:cred()}).then(function(body){return fetch('api/agent',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}).then(function(r){return r.json().catch(function(){return {}})})}
function approveAll(){var ids=PENDING_IDS.slice(),i=0;function next(){if(i>=ids.length){tickAgent();return;}
 var id=ids[i++];postAgent(id,true).then(next).catch(next);}next();}
function armB(btn){if(armBatch==='all'){clearTimeout(armBatchTimer);armBatch=null;btn.classList.remove('confirm');btn.textContent=T.batchAll;approveAll();return;}
 armBatch='all';btn.classList.add('confirm');btn.textContent=T.sure;clearTimeout(armBatchTimer);
 armBatchTimer=setTimeout(function(){armBatch=null;btn.classList.remove('confirm');btn.textContent=T.batchAll;},3000);}
function renderProps(d){var list=(d&&d.proposals)||[];PENDING_IDS=list.map(function(p){return p.id});
 var el=document.getElementById('props');if(!el)return;
 if(!list.length){el.innerHTML='<span style="color:#6b7488;font-size:12px">'+T.noProps+'</span>';return;}
 var h='';list.forEach(function(p,i){
  h+='<div class="c" style="padding:12px"><div class="n">'+esc(p.action||'')+'</div><div class="t">'+esc(p.serviceName||'')+(p.reason?' · '+esc(p.reason):'')+(p.dryDesc?' · '+esc(p.dryDesc):'')+'</div>'+
   '<div style="margin-top:8px"><button class="ob" data-pa="ok" data-pi="'+i+'">'+T.approve+'</button> <button class="ob danger" data-pa="no" data-pi="'+i+'">'+T.reject+'</button></div></div>';});
 if(list.length>3)h+='<div style="margin-bottom:10px"><button class="ob" id="approveAllBtn">'+T.batchAll+'</button></div>';
 el.innerHTML=h;
 el.querySelectorAll('[data-pi]').forEach(function(b){b.onclick=function(){var p=list[+b.dataset.pi];if(!p)return;var key='p:'+p.id+b.dataset.pa;
  if(armId===key){clearTimeout(armTimer);armId=null;postAgent(p.id,b.dataset.pa==='ok').then(function(j){if(j&&j.ok)tickAgent();}).catch(function(){});}
  else{armId=key;b.classList.add('confirm');b.textContent=T.sure;clearTimeout(armTimer);
   armTimer=setTimeout(function(){armId=null;b.classList.remove('confirm');b.textContent=b.dataset.pa==='ok'?T.approve:T.reject;},3000);}};});
 var bAll=document.getElementById('approveAllBtn');if(bAll)bAll.onclick=function(){armB(bAll)};}
function tickAgent(){fetch("api/agent").then(function(r){return r.json()}).then(renderProps).catch(function(){})}
 function tickQ(){if(navigator.serviceWorker.controller)navigator.serviceWorker.controller.postMessage({type:'drain'});else swReady().then(function(reg){var sw=reg&&(reg.active||navigator.serviceWorker.controller);if(sw)sw.postMessage({type:'drain'});}).catch(function(){});}
 setInterval(tickQ,16000);

function render(d){document.getElementById("sub").textContent=T.upd+new Date(d.ts).toLocaleTimeString()+(navigator.onLine?"":" · offline");
 var h="";(d.services||[]).forEach(function(s){
  h+='<div class="c">'+pill(s)+'<div class="n">'+esc(s.name)+'</div>'+
   '<div class="t">'+esc(s.type||"")+(s.note?" · "+esc(s.note):"")+'</div>';
  if(s.running)h+='<div class="m">'+(s.cpu==null?"—":s.cpu)+"% · "+(s.mem==null?"—":s.mem)+"MB</div>";
  if(s.urls&&s.urls.length)h+='<div class="m">'+s.urls.map(function(u){return '<a href="'+esc(u)+'" target="_blank">'+esc(u.replace(/^https?:\\/\\//,""))+'</a>'}).join("")+'</div>';
  if(OPS)h+='<div class="ops"><button class="ob'+(s.running?' danger':'')+'" data-op="'+(s.running?'stop':'start')+'" data-id="'+esc(s.id)+'">'+(s.running?T.stop:T.start)+'</button></div>';
  h+='</div>'});
 document.getElementById("list").innerHTML=h||'<div class="c"><div class="t">'+T.no+'</div></div>';
 document.querySelectorAll('#list .ob').forEach(function(b){b.onclick=function(){arm(b,b.dataset.id,b.dataset.op)}});
}
function renderAlerts(a){var el=document.getElementById("alerts");
 if(!a||!a.length){el.innerHTML='<span style="color:#6b7488;font-size:12px">'+T.noAlerts+(a&&a.muted?' · 🔇':'')+'</span>';return;}
 el.innerHTML=a.slice(0,20).map(function(x){return '<div class="al">'+(x.kind==='fire'?'🚨':'✅')+' '+esc(x.name)+' <span style="color:#6b7488">'+esc(x.services||'')+'</span></div>'}).join('');}
function tick(){fetch("api/status").then(function(r){return r.json()}).then(render).catch(function(){});
 fetch("api/alerts").then(function(r){return r.json()}).then(renderAlerts).catch(function(){});tickAgent();}
tick();setInterval(tick,3000);
function swReady(){return new Promise(function(res){if(!('serviceWorker' in navigator))return res(null);
 navigator.serviceWorker.ready.then(function(reg){if(navigator.serviceWorker.controller)return res(reg);
  var done=false;function fin(){if(done)return;done=true;navigator.serviceWorker.removeEventListener('controllerchange',fin);res(reg);}
  navigator.serviceWorker.addEventListener('controllerchange',fin);setTimeout(fin,3000);}).catch(function(){res(null);});});}
function applyPolicy(v){try{localStorage.setItem('lsmCachePolicy',v)}catch(e){}
 swReady().then(function(reg){var sw=reg&&(reg.active||navigator.serviceWorker.controller);if(sw)sw.postMessage({type:'cachepolicy',policy:v});}).catch(function(){});}
var polSel=document.getElementById('cachePolicy');
if(polSel){try{polSel.value=localStorage.getItem('lsmCachePolicy')||'nf'}catch(e){}polSel.onchange=function(){applyPolicy(polSel.value)};applyPolicy(polSel.value);}
if('serviceWorker' in navigator){navigator.serviceWorker.register('sw.js').then(function(reg){
 if(polSel)applyPolicy(polSel.value);
 navigator.serviceWorker.addEventListener('message',function(e){
  var b=document.getElementById('qbadge');
  if(e.data&&e.data.type==='qsize'){if(!b){b=document.createElement('div');b.id='qbadge';
   b.style.cssText='position:fixed;top:10px;right:10px;background:#5b8cff;color:#fff;border-radius:99px;padding:2px 10px;font-size:11px;z-index:9';
   document.body.appendChild(b);}b.textContent='⏳'+e.data.n;b.style.display=e.data.n?'':'none';}
 });}).catch(function(){});}

</script></body></html>`;
  }
  function lanIp() {
    const cand = [];
    for (const list of Object.values(os.networkInterfaces()))
      for (const ni of list || []) if (ni.family === 'IPv4' && !ni.internal) cand.push(ni.address);
    cand.sort((a, b) => {
      const w = ip => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3;
      return w(a) - w(b);
    });
    return cand[0] || '127.0.0.1';
  }
  async function lanQr() {
    const db = getDb();
    const cfg = db.settings.lan || {};
    if (!cfg.enabled) return { ok: false, error: t('lan.off') };
    const scheme = cfg.https ? 'https' : 'http';   /* [LAN HTTPS] */
    const url = `${scheme}://${lanIp()}:${coercePort(cfg.port, 9928)}/t/${lanToken()}/`;
    try {
      const QRCode = require('qrcode');
      const dataUrl = await QRCode.toDataURL(url, { width: 220, margin: 1 });
      return { ok: true, url, dataUrl, https: !!cfg.https, fingerprint: cfg.https ? lanHttpsFingerprint() : null };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  async function lanRegen() {
    const db = getDb();
    db.settings.lan.token = crypto.randomBytes(16).toString('hex'); saveDb(); return { ok: true };
  }
  async function setPin(pRaw) {
    const db = getDb();
    const p = sanitizeDeep(pRaw) || {};
    const pin = String(p.pin || '');
    if (pin && !/^\d{4,8}$/.test(pin)) return { ok: false, error: t('pin.errFmt') };
    if (!pin) { delete db.settings.lan.pinHash; delete db.settings.lan.pinSalt; saveDb(); return { ok: true, cleared: true }; }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(pin, salt, 32).toString('base64');
    db.settings.lan.pinHash = hash; db.settings.lan.pinSalt = salt;
    saveDb();
    auditLog('lan.setPin', pin ? '' : 'cleared');
    return { ok: true };
  }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('lan:generateRecoveryCodes', () => generateRecoveryCodes());
    ipcHandle('lan:bioCreds', (e, pRaw) => bioCredsManage(pRaw));
    ipcHandle('lan:qr', () => lanQr());
    ipcHandle('lan:regen', () => lanRegen());
    ipcHandle('lan:SetPin', (e, pRaw) => setPin(pRaw));
  }

  return {
    startLanServer, stopLanServer, handleOps, handleAgent, agentProposalsView, alertsApiPayload, svcUrlsMain, lanHttpsFingerprint, lanIp,
    normalizeBioCreds, credStateLoad, credStateSave, lanRpId, pickBioCred, verifyBioAssertion, issueChallenge, bioOptions, bioGateCheck, bioGateEnabled,
    checkLanPin, checkRecoveryCode, opsCredentialCheck, credEvent,
    generateRecoveryCodes, bioCredsManage, lanQr, lanRegen, setPin, lanPageHtml, registerIpc,
    lanCertPaths, certSanFor, ensureLanHttpsCert,
  };
}

module.exports = { createLanService };
