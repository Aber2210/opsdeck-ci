/** [N129 R213] OIDC 授权码 + PKCE S256 纯函数库（零外部依赖，crypto/fetch 由调用方注入）。
 *  信任模型要点：issuer 精确匹配 discovery；授权端点/令牌端点/JWKS/userinfo 必须 https（仅回环允许 http）；
 *  state+nonce 防重放/CSRF；PKCE S256 绑定 code_verifier；ID Token 仅接受非对称白名单算法（默认 RS256）并验签；
 *  exp/nbf/iat 带时钟偏移；aud/azp/nonce/sub 强校验；userinfo 的 sub 必须与 ID Token 一致；组→角色按白名单映射。 */
const crypto = require('crypto');

const ROLE_ORDER = ['viewer', 'operator', 'approver', 'admin'];
const ALG_MAP = { RS256: 'RSA-SHA256', RS384: 'RSA-SHA384', RS512: 'RSA-SHA512' };

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function fromB64url(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('base64url 非法');
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}
function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}
function parseSecureUrl(raw, label) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error(`${label} 不是合法 URL`); }
  if (u.username || u.password) throw new Error(`${label} 不得包含用户信息`);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname)))
    throw new Error(`${label} 必须为 https（仅回环地址允许 http）`);
  return u;
}
function pkceChallengeS256(verifier) {
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(verifier))
    throw new Error('code_verifier 非法（43~128 位 unreserved 字符）');
  return b64url(crypto.createHash('sha256').update(verifier).digest());
}
function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallengeS256(verifier), method: 'S256' };
}
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function discoveryUrl(issuer) {
  parseSecureUrl(issuer, 'issuer');
  const raw = String(issuer);
  if (/[?#]/.test(raw)) throw new Error('issuer 不得包含 query 或 fragment');
  return raw.replace(/\/+$/, '') + '/.well-known/openid-configuration';
}
function parseDiscovery(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('discovery 文档必须为对象');
  const issuerUrl = parseSecureUrl(doc.issuer, 'issuer');
  if (issuerUrl.search || issuerUrl.hash) throw new Error('issuer 不得包含 query 或 fragment');
  const out = { issuer: String(doc.issuer) };
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (typeof doc[k] !== 'string' || !doc[k]) throw new Error(`discovery 缺少 ${k}`);
    out[k] = parseSecureUrl(doc[k], k).toString();
  }
  if (doc.userinfo_endpoint != null && doc.userinfo_endpoint !== '') {
    out.userinfo_endpoint = parseSecureUrl(doc.userinfo_endpoint, 'userinfo_endpoint').toString();
  } else {
    out.userinfo_endpoint = null;
  }
  return out;
}
function buildAuthUrl(discovery, opts = {}) {
  const d = parseDiscovery(discovery);
  const { clientId, redirectUri, scopes = ['openid', 'profile', 'email'], state, nonce, codeChallenge, responseMode } = opts;
  if (typeof clientId !== 'string' || !clientId) throw new Error('缺少 clientId');
  if (typeof redirectUri !== 'string' || !redirectUri) throw new Error('缺少 redirectUri');
  const scopeList = (Array.isArray(scopes) ? scopes : String(scopes || '').split(/\s+/)).map(s => String(s).trim()).filter(Boolean);
  if (!scopeList.includes('openid')) scopeList.unshift('openid');
  if (typeof state !== 'string' || !state) throw new Error('缺少 state');
  if (typeof nonce !== 'string' || !nonce) throw new Error('缺少 nonce');
  if (typeof codeChallenge !== 'string' || !codeChallenge) throw new Error('缺少 codeChallenge');
  const u = new URL(d.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', [...new Set(scopeList)].join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('nonce', nonce);
  u.searchParams.set('code_challenge', codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (responseMode) u.searchParams.set('response_mode', String(responseMode));
  return u.toString();
}

function decodeJwtParts(jwt) {
  if (typeof jwt !== 'string') throw new Error('id_token 必须为字符串');
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new Error('id_token 格式非法');
  let header, payload;
  try { header = JSON.parse(fromB64url(parts[0]).toString('utf8')); } catch { throw new Error('id_token header 非法'); }
  try { payload = JSON.parse(fromB64url(parts[1]).toString('utf8')); } catch { throw new Error('id_token payload 非法'); }
  if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error('id_token header 非法');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('id_token payload 非法');
  const signature = fromB64url(parts[2]);
  return { header, payload, signingInput: parts[0] + '.' + parts[1], signature };
}
function validateIdToken(idToken, opts = {}) {
  const { issuer, clientId, nonce, jwks, allowedAlgorithms = ['RS256'], now = Date.now(), clockSkewSec = 60 } = opts;
  if (typeof issuer !== 'string' || !issuer) throw new Error('缺少期望 issuer');
  if (typeof clientId !== 'string' || !clientId) throw new Error('缺少 clientId');
  if (typeof nonce !== 'string' || !nonce) throw new Error('缺少期望 nonce');
  if (!Number.isFinite(now) || !Number.isFinite(clockSkewSec) || clockSkewSec < 0) throw new Error('时间参数非法');
  const { header, payload, signingInput, signature } = decodeJwtParts(idToken);
  const alg = header.alg;
  if (typeof alg !== 'string' || alg === 'none' || /^HS/i.test(alg) || !ALG_MAP[alg])
    throw new Error('id_token 算法不受支持');
  const allowed = (Array.isArray(allowedAlgorithms) ? allowedAlgorithms : []).filter(a => ALG_MAP[a]);
  if (!allowed.includes(alg)) throw new Error('id_token 算法不在白名单');
  if (header.typ && String(header.typ).toUpperCase() !== 'JWT') throw new Error('id_token typ 非法');
  const keys = Array.isArray(jwks) ? jwks : (jwks && Array.isArray(jwks.keys) ? jwks.keys : []);
  const rsaKeys = keys.filter(k => k && typeof k === 'object' && k.kty === 'RSA' && (!k.use || k.use === 'sig'));
  if (!rsaKeys.length) throw new Error('JWKS 无可用 RSA 签名公钥');
  let candidates;
  if (header.kid != null && header.kid !== '') {
    candidates = rsaKeys.filter(k => k.kid === header.kid && (!k.alg || k.alg === alg));
  } else {
    if (rsaKeys.length !== 1) throw new Error('id_token 缺少 kid 且 JWKS 含多个密钥');
    candidates = rsaKeys.filter(k => !k.alg || k.alg === alg);
  }
  if (!candidates.length) throw new Error('id_token kid 未命中 JWKS');
  let verified = false;
  for (const jwk of candidates) {
    try {
      const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      if (crypto.verify(ALG_MAP[alg], Buffer.from(signingInput), key, signature)) { verified = true; break; }
    } catch {}
  }
  if (!verified) throw new Error('id_token 签名校验失败');
  if (payload.iss !== issuer) throw new Error('id_token iss 不匹配');
  const aud = payload.aud;
  const audOk = typeof aud === 'string' ? aud === clientId : (Array.isArray(aud) && aud.every(a => typeof a === 'string') && aud.includes(clientId));
  if (!audOk) throw new Error('id_token aud 不匹配');
  if (payload.azp != null && payload.azp !== clientId) throw new Error('id_token azp 不匹配');
  if (Array.isArray(aud) && aud.length > 1 && payload.azp !== clientId) throw new Error('id_token 多 aud 缺少匹配 azp');
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 255) throw new Error('id_token sub 缺失');
  const nowSec = now / 1000;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec >= payload.exp + clockSkewSec)
    throw new Error('id_token 已过期');
  if (payload.nbf != null) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || nowSec < payload.nbf - clockSkewSec)
      throw new Error('id_token 尚未生效');
  }
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + clockSkewSec)
    throw new Error('id_token iat 非法');
  if (payload.nonce !== nonce) throw new Error('id_token nonce 不匹配');
  return payload;
}

async function fetchJson(url, { fetchFn = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (typeof fetchFn !== 'function') throw new Error('缺少 fetch 实现');
  const res = await fetchFn(url, {
    method: 'GET', headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res || !res.ok) throw new Error(`请求失败${res && res.status ? ' ' + res.status : ''}: ${url}`);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`响应非 JSON 对象: ${url}`);
  return data;
}
async function fetchDiscovery(issuer, opts = {}) {
  return parseDiscovery(await fetchJson(discoveryUrl(issuer), opts));
}
async function fetchJwks(jwksUri, opts = {}) {
  parseSecureUrl(jwksUri, 'jwks_uri');
  const doc = await fetchJson(jwksUri, opts);
  if (!Array.isArray(doc.keys) || !doc.keys.length) throw new Error('jwks 缺少 keys');
  const keys = doc.keys.filter(k => k && typeof k === 'object' && k.kty === 'RSA');
  if (!keys.length) throw new Error('jwks 无可用 RSA 公钥');
  return keys;
}
async function exchangeCode(opts = {}) {
  const { discovery, clientId, clientSecret = '', code, redirectUri, codeVerifier, fetchFn = globalThis.fetch, timeoutMs = 5000, tokenAuthMethod } = opts;
  const d = parseDiscovery(discovery);
  if (typeof fetchFn !== 'function') throw new Error('缺少 fetch 实现');
  if (!clientId || !code || !redirectUri || !codeVerifier) throw new Error('exchangeCode 参数缺失');
  const form = new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: codeVerifier,
  });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const method = tokenAuthMethod || (clientSecret ? 'client_secret_basic' : 'none');
  if (clientSecret && method === 'client_secret_basic') {
    const basic = Buffer.from(encodeURIComponent(clientId) + ':' + encodeURIComponent(clientSecret)).toString('base64');
    headers.Authorization = 'Basic ' + basic;
  } else if (clientSecret && method === 'client_secret_post') {
    form.set('client_secret', clientSecret);
  } else if (clientSecret) {
    throw new Error('不支持的 token 认证方式');
  }
  const res = await fetchFn(d.token_endpoint, {
    method: 'POST', headers, body: form.toString(),
    signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res || !res.ok) {
    const msg = data && data.error ? `: ${data.error}` : '';
    throw new Error(`token 端点失败${res && res.status ? ' ' + res.status : ''}${msg}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('token 响应非对象');
  if (typeof data.id_token !== 'string' || !data.id_token) throw new Error('token 响应缺少 id_token');
  if (typeof data.access_token !== 'string' || !data.access_token) throw new Error('token 响应缺少 access_token');
  if (data.token_type && String(data.token_type).toLowerCase() !== 'bearer') throw new Error('token_type 非 Bearer');
  return data;
}
async function fetchUserinfo(userinfoEndpoint, accessToken, opts = {}) {
  const { expectedSub, fetchFn = globalThis.fetch, timeoutMs = 5000 } = opts;
  parseSecureUrl(userinfoEndpoint, 'userinfo_endpoint');
  if (typeof fetchFn !== 'function') throw new Error('缺少 fetch 实现');
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('缺少 access_token');
  const res = await fetchFn(userinfoEndpoint, {
    method: 'GET', headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
  });
  let info = null;
  try { info = await res.json(); } catch {}
  if (!res || !res.ok) throw new Error(`userinfo 请求失败${res && res.status ? ' ' + res.status : ''}`);
  if (!info || typeof info !== 'object' || Array.isArray(info)) throw new Error('userinfo 响应非对象');
  if (typeof info.sub !== 'string' || !info.sub.trim()) throw new Error('userinfo 缺少 sub');
  if (expectedSub != null && info.sub !== expectedSub) throw new Error('userinfo sub 与 id_token 不一致');
  return info;
}

function normalizeGroups(raw) {
  const arr = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[,\s]+/) : []);
  const out = [];
  for (const g of arr) {
    if (typeof g !== 'string') continue;
    const v = g.trim();
    if (!v || v.length > 128 || out.includes(v)) continue;
    out.push(v);
    if (out.length >= 200) break;
  }
  return out;
}
function mapGroupsToRole(groups, groupRoleMap, opts = {}) {
  const { defaultRole = 'viewer', allowedRoles = ROLE_ORDER } = opts;
  const allowedList = (Array.isArray(allowedRoles) ? allowedRoles : ROLE_ORDER).filter(r => ROLE_ORDER.includes(r));
  const allowed = new Set(allowedList.length ? allowedList : ['viewer']);
  const fallback = allowed.has(defaultRole) ? defaultRole : 'viewer';
  const map = (groupRoleMap && typeof groupRoleMap === 'object' && !Array.isArray(groupRoleMap)) ? groupRoleMap : {};
  let best = null;
  for (const g of normalizeGroups(groups)) {
    if (!Object.prototype.hasOwnProperty.call(map, g)) continue;
    const role = map[g];
    if (typeof role !== 'string' || !allowed.has(role)) continue;
    if (best === null || ROLE_ORDER.indexOf(role) > ROLE_ORDER.indexOf(best)) best = role;
  }
  return best || fallback;
}
function sanitizeUsername(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/[^A-Za-z0-9._@-]/g, '');
  return s.slice(0, 64);
}
function pickOidcIdentity(opts = {}) {
  const { idClaims = {}, userinfo = null, usernameClaim = '' } = opts;
  const sub = String((idClaims && idClaims.sub) || (userinfo && userinfo.sub) || '').trim();
  if (!sub) throw new Error('缺少 sub');
  const claims = ['preferred_username', 'email', 'upn', 'name'];
  if (usernameClaim) claims.unshift(String(usernameClaim));
  let username = '';
  for (const c of claims) {
    const raw = (userinfo && userinfo[c] != null) ? userinfo[c] : (idClaims ? idClaims[c] : null);
    const s = sanitizeUsername(raw);
    if (s) { username = s; break; }
  }
  if (!username) username = sanitizeUsername(sub);
  if (!username) username = 'oidc-' + crypto.createHash('sha256').update(sub).digest('hex').slice(0, 16);
  return { sub, username };
}
/* 账号绑定：已有同 sub 的 OIDC 用户复用；否则不得占用/覆盖同名本地账号，改用 oidc.<name> 或摘要后缀 */
function resolveOidcUsername(desired, sub, usersList) {
  const list = Array.isArray(usersList) ? usersList : [];
  const existing = list.find(x => x && x.oidc && x.oidcSub === sub);
  if (existing) return existing.user;
  const name = sanitizeUsername(desired) || ('oidc-' + crypto.createHash('sha256').update(String(sub)).digest('hex').slice(0, 16));
  if (!list.some(x => x && x.user === name)) return name;
  const prefixed = sanitizeUsername('oidc.' + name);
  if (prefixed && !list.some(x => x && x.user === prefixed)) return prefixed;
  const tail = sanitizeUsername('oidc.' + crypto.createHash('sha256').update(String(sub)).digest('hex').slice(0, 12));
  return tail;
}

module.exports = {
  ROLE_ORDER, ALG_MAP,
  b64url, fromB64url, isLoopbackHost, parseSecureUrl,
  pkceChallengeS256, createPkcePair, randomToken,
  discoveryUrl, parseDiscovery, buildAuthUrl,
  decodeJwtParts, validateIdToken,
  fetchDiscovery, fetchJwks, exchangeCode, fetchUserinfo,
  normalizeGroups, mapGroupsToRole, sanitizeUsername, pickOidcIdentity, resolveOidcUsername,
};
