/** [N129 R213] OIDC 纯函数单测：PKCE S256 / discovery / 授权 URL / ID Token(JWKS+声明) / token 交换 / userinfo / 组→角色 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const lib = require('../../scripts/oidc-lib.js');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk1 = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const { privateKey: privateKey2, publicKey: publicKey2 } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk2 = { ...publicKey2.export({ format: 'jwk' }), kid: 'k2', alg: 'RS256', use: 'sig' };

function signJwt(payload, { alg = 'RS256', kid = 'k1', key = privateKey, headerExtra = {} } = {}) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const header = { alg, typ: 'JWT', ...(kid ? { kid } : {}), ...headerExtra };
  const input = b64(header) + '.' + b64(payload);
  let sig;
  if (alg === 'none') sig = 'AA';
  else if (/^HS/.test(alg)) sig = crypto.createHmac('sha256', 'topsecret').update(input).digest('base64url');
  else sig = crypto.sign(alg === 'RS256' ? 'RSA-SHA256' : 'RSA-SHA384', Buffer.from(input), key).toString('base64url');
  return input + '.' + sig;
}
const NOW = 1700000000000;
const NOW_SEC = Math.floor(NOW / 1000);
const ISSUER = 'https://idp.example.com';
const CLIENT = 'lsm-client';
const basePayload = (over = {}) => ({
  iss: ISSUER, sub: 'user-123', aud: CLIENT, exp: NOW_SEC + 300, iat: NOW_SEC - 10, nbf: NOW_SEC - 10,
  nonce: 'nonce-1', ...over,
});
const baseOpts = (over = {}) => ({
  issuer: ISSUER, clientId: CLIENT, nonce: 'nonce-1', jwks: [jwk1], now: NOW, ...over,
});
const mkRes = (obj, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => obj });

test('[N129 R213] PKCE S256：RFC7636 测试向量与随机对', () => {
  assert.equal(lib.pkceChallengeS256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.throws(() => lib.pkceChallengeS256('short'), /code_verifier/);
  assert.throws(() => lib.pkceChallengeS256('a'.repeat(43) + ' '), /code_verifier/);
  const a = lib.createPkcePair();
  const b = lib.createPkcePair();
  assert.equal(a.method, 'S256');
  assert.ok(a.verifier.length >= 43 && a.verifier.length <= 128);
  assert.equal(a.challenge, lib.pkceChallengeS256(a.verifier));
  assert.notEqual(a.verifier, b.verifier);
  assert.notEqual(a.challenge, b.challenge);
  assert.ok(lib.randomToken(24).length >= 32);
});

test('[N129 R213] discovery：校验字段/协议（仅回环允许 http）/issuer 精确匹配前置', () => {
  const doc = {
    issuer: ISSUER,
    authorization_endpoint: ISSUER + '/authorize',
    token_endpoint: ISSUER + '/token',
    jwks_uri: ISSUER + '/jwks',
    userinfo_endpoint: ISSUER + '/userinfo',
  };
  const d = lib.parseDiscovery(doc);
  assert.equal(d.issuer, ISSUER);
  assert.equal(d.token_endpoint, ISSUER + '/token');
  assert.equal(d.userinfo_endpoint, ISSUER + '/userinfo');
  assert.equal(lib.parseDiscovery({ ...doc, userinfo_endpoint: undefined }).userinfo_endpoint, null);
  assert.equal(lib.discoveryUrl(ISSUER), ISSUER + '/.well-known/openid-configuration');
  assert.equal(lib.discoveryUrl(ISSUER + '/'), ISSUER + '/.well-known/openid-configuration');
  assert.equal(lib.discoveryUrl('http://127.0.0.1:9999'), 'http://127.0.0.1:9999/.well-known/openid-configuration');
  assert.equal(lib.discoveryUrl('http://localhost:8080/realms/x'), 'http://localhost:8080/realms/x/.well-known/openid-configuration');

  assert.throws(() => lib.parseDiscovery(null), /对象/);
  for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    const bad = { ...doc };
    delete bad[k];
    assert.throws(() => lib.parseDiscovery(bad), new RegExp(k === 'issuer' ? 'issuer' : k));
  }
  assert.throws(() => lib.parseDiscovery({ ...doc, token_endpoint: 'http://idp.example.com/token' }), /https/);
  assert.throws(() => lib.parseDiscovery({ ...doc, jwks_uri: 'https://u:p@idp.example.com/jwks' }), /用户信息/);
  assert.throws(() => lib.parseDiscovery({ ...doc, issuer: ISSUER + '?x=1' }), /query/);
  assert.throws(() => lib.discoveryUrl('http://idp.example.com'), /https/);
  assert.throws(() => lib.discoveryUrl('ftp://idp.example.com'), /https/);
});

test('[N129 R213] buildAuthUrl：授权码+PKCE S256+state/nonce，保留端点既有 query', () => {
  const disc = {
    issuer: ISSUER, authorization_endpoint: ISSUER + '/authorize?tenant=t1', token_endpoint: ISSUER + '/token',
    jwks_uri: ISSUER + '/jwks',
  };
  const url = new URL(lib.buildAuthUrl(disc, {
    clientId: CLIENT, redirectUri: 'http://127.0.0.1:9310/api/auth/callback',
    scopes: ['profile', 'email'], state: 'st-1', nonce: 'no-1', codeChallenge: 'cc-1',
  }));
  assert.equal(url.origin + url.pathname, ISSUER + '/authorize');
  assert.equal(url.searchParams.get('tenant'), 't1');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), CLIENT);
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:9310/api/auth/callback');
  assert.equal(url.searchParams.get('scope'), 'openid profile email');
  assert.equal(url.searchParams.get('state'), 'st-1');
  assert.equal(url.searchParams.get('nonce'), 'no-1');
  assert.equal(url.searchParams.get('code_challenge'), 'cc-1');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.throws(() => lib.buildAuthUrl(disc, { clientId: CLIENT, redirectUri: 'http://x/cb', state: 's', nonce: 'n' }), /codeChallenge/);
  assert.throws(() => lib.buildAuthUrl(disc, { clientId: '', redirectUri: 'http://x/cb', state: 's', nonce: 'n', codeChallenge: 'c' }), /clientId/);
});

test('[N129 R213] ID Token 校验：RS256 验签 + iss/aud/azp/sub/exp/nbf/iat/nonce 声明', () => {
  const ok = lib.validateIdToken(signJwt(basePayload()), baseOpts());
  assert.equal(ok.sub, 'user-123');
  assert.equal(ok.iss, ISSUER);
  /* 多 aud 且 azp=clientId 允许；azp 存在时必须匹配 */
  assert.equal(lib.validateIdToken(signJwt(basePayload({ aud: [CLIENT, 'other'], azp: CLIENT })), baseOpts()).sub, 'user-123');
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ aud: [CLIENT, 'other'] })), baseOpts()), /azp/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ aud: [CLIENT, 'other'], azp: 'other' })), baseOpts()), /azp/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ aud: 'other' })), baseOpts()), /aud/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ iss: ISSUER + '/' })), baseOpts()), /iss/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ nonce: 'other' })), baseOpts()), /nonce/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ sub: '' })), baseOpts()), /sub/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ exp: NOW_SEC - 61 })), baseOpts()), /过期/);
  assert.equal(lib.validateIdToken(signJwt(basePayload({ exp: NOW_SEC - 30 })), baseOpts()).sub, 'user-123');   /* 60s skew 内 */
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ nbf: NOW_SEC + 120 })), baseOpts()), /尚未生效/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload({ iat: NOW_SEC + 120 })), baseOpts()), /iat/);
  const noExp = basePayload(); delete noExp.exp;
  assert.throws(() => lib.validateIdToken(signJwt(noExp), baseOpts()), /过期/);
  /* 算法混淆：none / HS256 / 非白名单 RS384 一律拒绝 */
  assert.throws(() => lib.validateIdToken(signJwt(basePayload(), { alg: 'none' }), baseOpts()), /算法/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload(), { alg: 'HS256' }), baseOpts()), /算法/);
  const rs384 = signJwt(basePayload(), { alg: 'RS384' });
  assert.throws(() => lib.validateIdToken(rs384, baseOpts()), /白名单/);
  assert.equal(lib.validateIdToken(rs384, baseOpts({ allowedAlgorithms: ['RS256', 'RS384'], jwks: [{ ...jwk1, alg: undefined }] })).sub, 'user-123');
  /* 签名篡改 / 错密钥 / kid 轮换 */
  const good = signJwt(basePayload());
  assert.throws(() => lib.validateIdToken(good.slice(0, -4) + 'AAAA', baseOpts()), /签名/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload(), { key: privateKey2 }), baseOpts()), /签名/);
  assert.throws(() => lib.validateIdToken(signJwt(basePayload(), { kid: 'k9' }), baseOpts()), /kid/);
  const rotated = signJwt(basePayload(), { kid: 'k2', key: privateKey2 });
  assert.throws(() => lib.validateIdToken(rotated, baseOpts()), /kid/);
  assert.equal(lib.validateIdToken(rotated, baseOpts({ jwks: [jwk1, jwk2] })).sub, 'user-123');
  /* 无 kid：单密钥可用，多密钥拒绝（不猜测） */
  const noKid = signJwt(basePayload(), { kid: null });
  assert.equal(lib.validateIdToken(noKid, baseOpts()).sub, 'user-123');
  assert.throws(() => lib.validateIdToken(noKid, baseOpts({ jwks: [jwk1, jwk2] })), /kid/);
  assert.throws(() => lib.validateIdToken(good, baseOpts({ jwks: [] })), /JWKS/);
  assert.throws(() => lib.validateIdToken('a.b', baseOpts()), /格式/);
});

test('[N129 R213] exchangeCode：PKCE 交换 + Basic/post 客户端认证 + 错误响应', async () => {
  const disc = lib.parseDiscovery({
    issuer: ISSUER, authorization_endpoint: ISSUER + '/authorize', token_endpoint: ISSUER + '/token', jwks_uri: ISSUER + '/jwks',
  });
  const calls = [];
  const okFetch = async (url, init) => {
    calls.push({ url, init });
    return mkRes({ access_token: 'at-1', id_token: 'id-1', token_type: 'Bearer', expires_in: 3600 });
  };
  const tok = await lib.exchangeCode({
    discovery: disc, clientId: CLIENT, clientSecret: 's3cr3t', code: 'code-1',
    redirectUri: 'http://127.0.0.1:9310/api/auth/callback', codeVerifier: 'v'.repeat(43), fetchFn: okFetch,
  });
  assert.equal(tok.id_token, 'id-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ISSUER + '/token');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(calls[0].init.headers.Authorization, 'Basic ' + Buffer.from(CLIENT + ':s3cr3t').toString('base64'));
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'code-1');
  assert.equal(form.get('code_verifier'), 'v'.repeat(43));
  assert.equal(form.get('redirect_uri'), 'http://127.0.0.1:9310/api/auth/callback');
  assert.equal(form.get('client_id'), CLIENT);
  assert.equal(form.get('client_secret'), null);
  /* client_secret_post：密钥在表单、无 Basic 头 */
  await lib.exchangeCode({
    discovery: disc, clientId: CLIENT, clientSecret: 's3cr3t', tokenAuthMethod: 'client_secret_post',
    code: 'code-2', redirectUri: 'http://127.0.0.1:9/cb', codeVerifier: 'v'.repeat(43), fetchFn: okFetch,
  });
  const postInit = calls[1].init;
  assert.equal(postInit.headers.Authorization, undefined);
  assert.equal(new URLSearchParams(postInit.body).get('client_secret'), 's3cr3t');
  /* 公共客户端（无密钥）：无 Authorization 头、无 client_secret */
  await lib.exchangeCode({
    discovery: disc, clientId: CLIENT, code: 'code-3', redirectUri: 'http://127.0.0.1:9/cb',
    codeVerifier: 'v'.repeat(43), fetchFn: okFetch,
  });
  assert.equal(calls[2].init.headers.Authorization, undefined);
  assert.equal(new URLSearchParams(calls[2].init.body).get('client_secret'), null);
  /* 错误响应 / 缺字段 / 非 Bearer */
  await assert.rejects(lib.exchangeCode({
    discovery: disc, clientId: CLIENT, code: 'c', redirectUri: 'http://127.0.0.1:9/cb', codeVerifier: 'v'.repeat(43),
    fetchFn: async () => mkRes({ error: 'invalid_grant' }, 400),
  }), /token 端点失败 400: invalid_grant/);
  await assert.rejects(lib.exchangeCode({
    discovery: disc, clientId: CLIENT, code: 'c', redirectUri: 'http://127.0.0.1:9/cb', codeVerifier: 'v'.repeat(43),
    fetchFn: async () => mkRes({ access_token: 'a' }),
  }), /id_token/);
  await assert.rejects(lib.exchangeCode({
    discovery: disc, clientId: CLIENT, code: 'c', redirectUri: 'http://127.0.0.1:9/cb', codeVerifier: 'v'.repeat(43),
    fetchFn: async () => mkRes({ access_token: 'a', id_token: 'i', token_type: 'mac' }),
  }), /Bearer/);
  await assert.rejects(lib.exchangeCode({ discovery: disc, clientId: CLIENT, code: 'c', redirectUri: 'http://127.0.0.1:9/cb', codeVerifier: 'v'.repeat(43), clientSecret: 'x', tokenAuthMethod: 'weird', fetchFn: okFetch }), /认证方式/);
});

test('[N129 R213] fetchDiscovery/fetchJwks/fetchUserinfo：网络注入、sub 绑定与错误路径', async () => {
  const discDoc = {
    issuer: ISSUER, authorization_endpoint: ISSUER + '/authorize', token_endpoint: ISSUER + '/token',
    jwks_uri: ISSUER + '/jwks', userinfo_endpoint: ISSUER + '/userinfo',
  };
  const d = await lib.fetchDiscovery(ISSUER, { fetchFn: async (url, init) => {
    assert.equal(url, ISSUER + '/.well-known/openid-configuration');
    assert.equal(init.redirect, 'error');
    return mkRes(discDoc);
  } });
  assert.equal(d.issuer, ISSUER);
  await assert.rejects(lib.fetchDiscovery(ISSUER, { fetchFn: async () => mkRes({}, 500) }), /请求失败 500/);
  await assert.rejects(lib.fetchDiscovery(ISSUER, { fetchFn: async () => mkRes(null) }), /非 JSON 对象/);

  const keys = await lib.fetchJwks(ISSUER + '/jwks', { fetchFn: async () => mkRes({ keys: [jwk1, { kty: 'oct', k: 'x' }] }) });
  assert.equal(keys.length, 1);
  assert.equal(keys[0].kid, 'k1');
  await assert.rejects(lib.fetchJwks(ISSUER + '/jwks', { fetchFn: async () => mkRes({ keys: [{ kty: 'oct', k: 'x' }] }) }), /RSA/);
  await assert.rejects(lib.fetchJwks(ISSUER + '/jwks', { fetchFn: async () => mkRes({ keys: [] }) }), /keys/);

  const info = await lib.fetchUserinfo(ISSUER + '/userinfo', 'at-1', { expectedSub: 'user-123', fetchFn: async (url, init) => {
    assert.equal(url, ISSUER + '/userinfo');
    assert.equal(init.headers.Authorization, 'Bearer at-1');
    return mkRes({ sub: 'user-123', groups: ['admins'], preferred_username: 'alice' });
  } });
  assert.equal(info.preferred_username, 'alice');
  await assert.rejects(lib.fetchUserinfo(ISSUER + '/userinfo', 'at-1', { expectedSub: 'other', fetchFn: async () => mkRes({ sub: 'user-123' }) }), /sub 与 id_token 不一致/);
  await assert.rejects(lib.fetchUserinfo(ISSUER + '/userinfo', 'at-1', { expectedSub: 'user-123', fetchFn: async () => mkRes({ groups: [] }) }), /缺少 sub/);
  await assert.rejects(lib.fetchUserinfo(ISSUER + '/userinfo', 'at-1', { expectedSub: 'user-123', fetchFn: async () => mkRes({}, 401) }), /userinfo 请求失败 401/);
  await assert.rejects(lib.fetchUserinfo('http://idp.example.com/userinfo', 'at-1', { expectedSub: 'x', fetchFn: async () => mkRes({ sub: 'x' }) }), /https/);
});

test('[N129 R213] 组→角色映射、用户名提取与本地账号防碰撞绑定', () => {
  const map = { admins: 'admin', approvers: 'approver', devs: 'operator', junk: 'root', viewers: 'viewer' };
  assert.equal(lib.mapGroupsToRole(['devs', 'approvers'], map), 'approver');
  assert.equal(lib.mapGroupsToRole('devs,admins', map), 'admin');
  assert.equal(lib.mapGroupsToRole(['unknown'], map), 'viewer');
  assert.equal(lib.mapGroupsToRole(['junk'], map, { defaultRole: 'operator' }), 'operator');
  assert.equal(lib.mapGroupsToRole(['admins'], map, { allowedRoles: ['viewer', 'approver'] }), 'viewer');
  assert.equal(lib.mapGroupsToRole(['unknown'], map, { defaultRole: 'root' }), 'viewer');
  assert.deepEqual(lib.normalizeGroups([' a ', 'a', '', 3, 'b'.repeat(200), 'c']), ['a', 'c']);
  assert.deepEqual(lib.normalizeGroups('a b,a'), ['a', 'b']);

  const ident = lib.pickOidcIdentity({
    idClaims: { sub: 'sub-1', email: 'x@example.com' },
    userinfo: { sub: 'sub-1', preferred_username: 'alice' },
  });
  assert.deepEqual(ident, { sub: 'sub-1', username: 'alice' });
  assert.equal(lib.pickOidcIdentity({ idClaims: { sub: 'sub-1' }, usernameClaim: 'upn', userinfo: { upn: 'a.b' } }).username, 'a.b');
  assert.equal(lib.pickOidcIdentity({ idClaims: { sub: 'weird sub/中' } }).username, 'weirdsub');
  assert.equal(lib.pickOidcIdentity({ idClaims: { sub: '中文' } }).username.startsWith('oidc-'), true);
  assert.throws(() => lib.pickOidcIdentity({ idClaims: {} }), /sub/);

  /* 已有同 sub OIDC 用户复用；同名本地账号不被占用（加 oidc. 前缀） */
  const users = [
    { user: 'admin', role: 'admin' },
    { user: 'alice', role: 'operator' },
  ];
  assert.equal(lib.resolveOidcUsername('admin', 'sub-admin', users), 'oidc.admin');
  assert.equal(lib.resolveOidcUsername('alice', 'sub-alice', users), 'oidc.alice');
  assert.equal(lib.resolveOidcUsername('bob', 'sub-bob', users), 'bob');
  users.push({ user: 'carol', role: 'viewer', oidc: true, oidcSub: 'sub-carol' });
  assert.equal(lib.resolveOidcUsername('different-name', 'sub-carol', users), 'carol');
  const users2 = [{ user: 'admin', role: 'admin' }, { user: 'oidc.admin', role: 'viewer' }];
  assert.equal(lib.resolveOidcUsername('admin', 'sub-admin', users2), 'oidc.' + crypto.createHash('sha256').update('sub-admin').digest('hex').slice(0, 12));
});
