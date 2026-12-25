/** [N129 R213] config-server 的 OIDC 重定向流集成：discovery/JWKS 缓存、state↔cookie 绑定、会话 Cookie、
 *  组→角色映射、本地用户自动建档（不覆盖同名本地账号）与审计。协议细节见 scripts/oidc-lib.js。 */
const crypto = require('crypto');
const {
  ROLE_ORDER, createPkcePair, randomToken, buildAuthUrl, fetchDiscovery, fetchJwks,
  exchangeCode, validateIdToken, fetchUserinfo, normalizeGroups, mapGroupsToRole,
  pickOidcIdentity, resolveOidcUsername,
} = require('./oidc-lib.js');

const MAX_STATES = 500;
const MAX_SESSIONS = 2000;
const DISCOVERY_TTL_MS = 5 * 60 * 1000;
const JWKS_TTL_MS = 10 * 60 * 1000;

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    let v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch {}
    out[k] = v;
  }
  return out;
}
function safeEq(a, b) {
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(String(a ?? '')).digest(),
    crypto.createHash('sha256').update(String(b ?? '')).digest());
}
function clampMs(v, def, min, max) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
function oidcConfig(policy, env = process.env) {
  const p = (policy && policy.oidc && typeof policy.oidc === 'object' && !Array.isArray(policy.oidc)) ? policy.oidc : null;
  if (!p && !(env && (env.LSM_OIDC_ISSUER || env.LSM_OIDC_CLIENT_ID))) return null;
  const src = p || {};
  const issuer = String((env && env.LSM_OIDC_ISSUER) || src.issuer || '').trim();
  const clientId = String((env && env.LSM_OIDC_CLIENT_ID) || src.clientId || '').trim();
  if (!issuer || !clientId) return null;
  const rawScopes = src.scopes;
  let scopes = Array.isArray(rawScopes) ? rawScopes : (typeof rawScopes === 'string' ? rawScopes.split(/\s+/) : []);
  scopes = scopes.map(x => String(x).trim()).filter(Boolean).slice(0, 20);
  if (!scopes.includes('openid')) scopes.unshift('openid');
  const map = (src.groupRoleMap && typeof src.groupRoleMap === 'object' && !Array.isArray(src.groupRoleMap)) ? src.groupRoleMap : {};
  const groupRoleMap = {};
  for (const k of Object.keys(map)) {
    if (typeof map[k] === 'string' && ROLE_ORDER.includes(map[k])) groupRoleMap[k] = map[k];
  }
  const algs = Array.isArray(src.allowedAlgorithms)
    ? src.allowedAlgorithms.filter(a => typeof a === 'string' && /^RS(256|384|512)$/.test(a))
    : [];
  const allowedAlgorithms = algs.length ? [...new Set(algs)] : ['RS256'];
  return {
    issuer, clientId,
    clientSecret: String((env && env.LSM_OIDC_CLIENT_SECRET) || src.clientSecret || ''),
    redirectUri: String((env && env.LSM_OIDC_REDIRECT_URI) || src.redirectUri || '').trim(),
    scopes,
    groupRoleMap,
    defaultRole: ROLE_ORDER.includes(src.defaultRole) ? src.defaultRole : 'viewer',
    allowedAlgorithms,
    usernameClaim: typeof src.usernameClaim === 'string' ? src.usernameClaim.trim().slice(0, 64) : '',
    sessionTtlMs: clampMs(src.sessionTtlMs, 60 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
    stateTtlMs: clampMs(src.stateTtlMs, 5 * 60 * 1000, 30 * 1000, 15 * 60 * 1000),
    clockSkewSec: clampMs(src.clockSkewSec, 60, 0, 300),
  };
}

function createOidcService(opts = {}) {
  const { policy, env = process.env, getUsers, saveUsers, logAudit } = opts;
  const doFetch = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const cfg = oidcConfig(policy, env);
  const sessions = new Map();
  const states = new Map();
  let discCache = null;
  let jwksCache = null;

  const audit = (user, action, detail) => { if (typeof logAudit === 'function') logAudit(user, action, detail); };
  const secureReq = req => String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase() === 'https';
  const cookie = (name, value, { path = '/', maxAge, httpOnly = true, secure = false } = {}) => {
    let c = `${name}=${encodeURIComponent(value)}; Path=${path}; SameSite=Lax`;
    if (httpOnly) c += '; HttpOnly';
    if (maxAge != null) c += `; Max-Age=${maxAge}`;
    if (secure) c += '; Secure';
    return c;
  };
  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const redirect = (res, location, cookies = []) => {
    const headers = { Location: location, 'Cache-Control': 'no-store' };
    if (cookies.length) headers['Set-Cookie'] = cookies;
    res.writeHead(302, headers);
    res.end();
  };
  const findUser = name => {
    const users = typeof getUsers === 'function' ? getUsers() : null;
    const list = users && Array.isArray(users.list) ? users.list : [];
    return list.find(x => x && x.user === name) || null;
  };
  const pruneStates = () => {
    const now = Date.now();
    for (const [k, v] of states) if (!v || v.expiresAt <= now) states.delete(k);
  };
  const pruneSessions = () => {
    const now = Date.now();
    for (const [k, v] of sessions) if (!v || v.expiresAt <= now) sessions.delete(k);
  };
  const ensureDiscovery = async force => {
    if (!force && discCache && discCache.expiresAt > Date.now()) return discCache.value;
    const value = await fetchDiscovery(cfg.issuer, { fetchFn: doFetch });
    discCache = { value, expiresAt: Date.now() + DISCOVERY_TTL_MS };
    return value;
  };
  const ensureJwks = async force => {
    if (!force && jwksCache && jwksCache.expiresAt > Date.now()) return jwksCache.value;
    const discovery = await ensureDiscovery(false);
    const value = await fetchJwks(discovery.jwks_uri, { fetchFn: doFetch });
    jwksCache = { value, expiresAt: Date.now() + JWKS_TTL_MS };
    return value;
  };
  const defaultRedirectUri = req => {
    const host = String((req.headers && req.headers.host) || '').trim();
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) throw new Error('未配置 redirectUri 且 Host 非回环地址');
    return `http://${host}/api/auth/callback`;
  };

  function sessionUser(req) {
    const cookies = parseCookies(req && req.headers && req.headers.cookie);
    const sid = cookies.lsm_session;
    if (!sid) return null;
    const rec = sessions.get(sid);
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) { sessions.delete(sid); return null; }
    const u = findUser(rec.user);
    if (!u) { sessions.delete(sid); return null; }
    return u;
  }

  async function login(req, res) {
    if (!cfg) return sendJson(res, 404, { ok: false, error: 'oidc not configured' });
    try {
      const discovery = await ensureDiscovery(false);
      const pkce = createPkcePair();
      const state = randomToken(24);
      const nonce = randomToken(24);
      const redirectUri = cfg.redirectUri || defaultRedirectUri(req);
      pruneStates();
      if (states.size >= MAX_STATES) states.delete(states.keys().next().value);
      states.set(state, { nonce, verifier: pkce.verifier, redirectUri, expiresAt: Date.now() + cfg.stateTtlMs });
      const url = buildAuthUrl(discovery, {
        clientId: cfg.clientId, redirectUri, scopes: cfg.scopes,
        state, nonce, codeChallenge: pkce.challenge,
      });
      const stateCookie = cookie('lsm_oidc_state', state, {
        path: '/api/auth', maxAge: Math.floor(cfg.stateTtlMs / 1000), secure: secureReq(req),
      });
      return redirect(res, url, [stateCookie]);
    } catch (e) {
      audit('oidc', 'oidc.login.fail', `login ${e.message}`);
      return sendJson(res, 502, { ok: false, error: 'oidc discovery failed' });
    }
  }

  async function callback(req, res, q) {
    if (!cfg) return sendJson(res, 404, { ok: false, error: 'oidc not configured' });
    const clearState = cookie('lsm_oidc_state', '', { path: '/api/auth', maxAge: 0, secure: secureReq(req) });
    const fail = (msg, code = 403, err = 'oidc login failed') => {
      audit('oidc', 'oidc.login.fail', String(msg).slice(0, 160));
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': clearState,
      });
      res.end(JSON.stringify({ ok: false, error: err }));
    };
    if (q.get('error')) {
      return fail(`provider error ${q.get('error')} ${q.get('error_description') || ''}`.trim(), 403, 'oidc provider error');
    }
    const state = String(q.get('state') || '');
    const code = String(q.get('code') || '');
    const cookies = parseCookies(req.headers && req.headers.cookie);
    const cookieState = String(cookies.lsm_oidc_state || '');
    const rec = state ? states.get(state) : null;
    if (!state || !rec || rec.expiresAt <= Date.now() || !cookieState || !safeEq(cookieState, state)) {
      if (state) states.delete(state);
      return fail('invalid state', 403, 'invalid state');
    }
    states.delete(state);
    if (!code) return fail('missing code', 400, 'missing code');
    try {
      const discovery = await ensureDiscovery(false);
      const token = await exchangeCode({
        discovery, clientId: cfg.clientId, clientSecret: cfg.clientSecret,
        code, redirectUri: rec.redirectUri, codeVerifier: rec.verifier, fetchFn: doFetch,
      });
      const check = keys => validateIdToken(token.id_token, {
        issuer: discovery.issuer, clientId: cfg.clientId, nonce: rec.nonce, jwks: keys,
        allowedAlgorithms: cfg.allowedAlgorithms, clockSkewSec: cfg.clockSkewSec,
      });
      let claims;
      try {
        claims = check(await ensureJwks(false));
      } catch (first) {
        try {
          claims = check(await ensureJwks(true));
        } catch { throw first; }
      }
      let info = null;
      if (discovery.userinfo_endpoint) {
        info = await fetchUserinfo(discovery.userinfo_endpoint, token.access_token, {
          expectedSub: claims.sub, fetchFn: doFetch,
        });
      }
      const groups = normalizeGroups((info && info.groups !== undefined) ? info.groups : claims.groups);
      const role = mapGroupsToRole(groups, cfg.groupRoleMap, { defaultRole: cfg.defaultRole, allowedRoles: ROLE_ORDER });
      const ident = pickOidcIdentity({ idClaims: claims, userinfo: info, usernameClaim: cfg.usernameClaim });
      const users = typeof getUsers === 'function' ? getUsers() : null;
      const list = users && Array.isArray(users.list) ? users.list : [];
      let u = list.find(x => x && x.oidc && x.oidcSub === ident.sub);
      let changed = false, provisioned = false;
      if (!u) {
        const name = resolveOidcUsername(ident.username, ident.sub, list);
        u = { user: name, oidc: true, oidcSub: ident.sub, sso: true, role };
        list.push(u);
        changed = true;
        provisioned = true;
      } else if (u.role !== role) {
        u.role = role;
        changed = true;
      }
      if (changed && typeof saveUsers === 'function') saveUsers();
      if (provisioned) audit(u.user, 'oidc.provision', `role=${role}`);
      pruneSessions();
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      const sid = randomToken(32);
      sessions.set(sid, { user: u.user, expiresAt: Date.now() + cfg.sessionTtlMs });
      const setCookies = [
        cookie('lsm_session', sid, { path: '/', maxAge: Math.floor(cfg.sessionTtlMs / 1000), secure: secureReq(req) }),
        clearState,
      ];
      audit(u.user, 'oidc.login', `role=${role} groups=${groups.length}`);
      return redirect(res, '/', setCookies);
    } catch (e) {
      return fail(e.message);
    }
  }

  function logout(req, res) {
    const cookies = parseCookies(req.headers && req.headers.cookie);
    const sid = cookies.lsm_session || '';
    if (sid && sessions.has(sid)) {
      const rec = sessions.get(sid);
      const u = findUser(rec.user);
      sessions.delete(sid);
      if (u) audit(u.user, 'oidc.logout', '');
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Set-Cookie': cookie('lsm_session', '', { path: '/', maxAge: 0, secure: secureReq(req) }),
    });
    res.end(JSON.stringify({ ok: true }));
  }

  async function handle(req, res, p, q) {
    if (p === '/api/auth/login' && req.method === 'GET') return login(req, res);
    if (p === '/api/auth/callback' && req.method === 'GET') return callback(req, res, q);
    if (p === '/api/auth/logout' && req.method === 'POST') return logout(req, res);
    return sendJson(res, 404, { ok: false, error: 'not found' });
  }

  return { configured: !!cfg, sessionUser, handle };
}

module.exports = { createOidcService, oidcConfig, parseCookies };
