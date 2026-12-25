/** [N71] SSRF 防线：出站 URL 协议/凭据/主机约束 + DNS 解析后私网/回环/链路本地校验 +
 *  连接期 lookup 锁定（防 DNS rebinding TOCTOU）。默认拒绝内网/回环/保留地址；
 *  仅当设置 `settings.ssrf.allowPrivate` 显式为 true 时放行（自托管局域网场景）。
 *  纯函数与 DNS lookup 可注入供单测。 */
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { Readable } = require('stream');

function normalizeHost(hostname) {
  return String(hostname || '').trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/%.*$/, '');
}
function ipv4ToInt(ip) {
  const p = String(ip).split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}
function intToIpv4(n) {
  return [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.');
}
function ipv6ToHextets(ip) {
  let s = String(ip).toLowerCase();
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':');
    if (idx < 0) return null;
    const v4 = s.slice(idx + 1);
    const n = ipv4ToInt(v4);
    if (n == null) return null;
    s = s.slice(0, idx) + ':' + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (parts.length === 1 && fill !== 0)) return null;
  const all = [...head, ...Array(fill).fill('0'), ...tail];
  if (all.length !== 8 || all.some(x => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return all.map(x => parseInt(x, 16));
}
/** 私网/回环/链路本地/保留/组播地址判定（IPv4 与 IPv6，含 IPv4-mapped/兼容/NAT64 嵌入） */
function isPrivateIp(ipRaw) {
  const ip = normalizeHost(ipRaw);
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    if (n == null) return false;
    const a = (n >>> 24) & 255, b = (n >>> 16) & 255, c = (n >>> 8) & 255;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;       /* 本网/私网/回环/组播/保留 */
    if (a === 100 && b >= 64 && b <= 127) return true;                    /* CGNAT 100.64/10 */
    if (a === 169 && b === 254) return true;                              /* 链路本地/云元数据 */
    if (a === 172 && b >= 16 && b <= 31) return true;                     /* 172.16/12 */
    if (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99))) return true;
    if (a === 198 && ((b === 18 || b === 19) || (b === 51 && c === 100))) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const h = ipv6ToHextets(ip);
    if (!h) return true;                                                   /* 畸形 IPv6 保守拒绝 */
    const zeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (zeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;   /* :: 与 ::1 */
    if (zeroPrefix && h[5] === 0xffff) return isPrivateIp(intToIpv4(((h[6] << 16) | h[7]) >>> 0));   /* ::ffff:a.b.c.d */
    if (zeroPrefix && h[5] === 0) return isPrivateIp(intToIpv4(((h[6] << 16) | h[7]) >>> 0));        /* ::a.b.c.d 兼容 */
    if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0)
      return isPrivateIp(intToIpv4(((h[6] << 16) | h[7]) >>> 0));          /* NAT64 64:ff9b::/96 */
    if ((h[0] & 0xfe00) === 0xfc00) return true;                           /* fc00::/7 唯一本地 */
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;   /* 链路本地/站点本地 */
    if ((h[0] & 0xff00) === 0xff00) return true;                           /* 组播 */
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true;                   /* 文档保留 */
    return false;
  }
  return false;
}
/** 同步 URL 约束：协议白名单 + 拒绝 userinfo + 主机存在；未放行时拒绝私网/回环字面量与 localhost */
function assertSafeUrl(u, opts = {}) {
  try {
    const url = new URL(String(u || ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: `协议 ${url.protocol} 不允许` };
    if (url.username || url.password) return { ok: false, error: 'URL 含 userinfo（凭证泄漏面）' };
    if (!url.hostname) return { ok: false, error: '无主机名' };
    const allowPrivate = opts.allowPrivate === true;
    const host = normalizeHost(url.hostname);
    if (!host) return { ok: false, error: '无主机名' };
    if (!allowPrivate) {
      if (host === 'localhost' || host.endsWith('.localhost')) return { ok: false, error: '回环主机名不允许' };
      if (net.isIP(host) && isPrivateIp(host)) return { ok: false, error: '目标为内网/回环/保留地址' };
    }
    return { ok: true, host, url };
  } catch { return { ok: false, error: 'URL 解析失败' }; }
}
function normalizeAddrs(list) {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  return arr.map(x => {
    if (typeof x === 'string') return { address: normalizeHost(x), family: net.isIP(normalizeHost(x)) || 4 };
    const address = normalizeHost(x && (x.address || x));
    return { address, family: (x && x.family) || net.isIP(address) || 4 };
  }).filter(a => a.address);
}
async function lookupHost(host, opts = {}) {
  if (net.isIP(host)) return [{ address: host, family: net.isIP(host) }];
  if (typeof opts.lookup === 'function') return normalizeAddrs(await opts.lookup(host));
  return normalizeAddrs(await dns.promises.lookup(host, { all: true, verbatim: true }));
}
/** 异步出站校验：解析所有地址，任一落入私网/回环/链路本地/保留区即拒绝（防 DNS 重绑定与混合应答绕过） */
async function checkHostSafe(u, opts = {}) {
  const allowPrivate = opts.allowPrivate === true;
  const syn = assertSafeUrl(u, { allowPrivate });
  if (!syn.ok) return syn;
  const host = syn.host;
  if (allowPrivate) return { ok: true, host, addresses: [] };
  let addrs;
  try { addrs = normalizeAddrs(await lookupHost(host, opts)); }
  catch (e) { return { ok: false, error: 'DNS 解析失败：' + String(e && e.message || e) }; }
  if (!addrs.length) return { ok: false, error: 'DNS 无解析结果' };
  for (const a of addrs) if (isPrivateIp(a.address)) return { ok: false, error: `解析到内网/回环地址（${a.address}）`, addresses: addrs };
  return { ok: true, host, addresses: addrs };
}
function headersToObject(h) {
  if (!h) return {};
  if (typeof h.forEach === 'function' && typeof h.get === 'function') {
    const o = {};
    h.forEach((v, k) => { o[k] = v; });
    return o;
  }
  return Object.assign({}, h);
}
function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers).some(k => k.toLowerCase() === target);
}
/** 创建受保护的 fetch 兼容函数：http(s) 直连（不跟随重定向），连接期 lookup 校验并锁定地址。
 *  opts.allowPrivate: boolean | () => boolean；true 时跳过私网拦截并使用默认 DNS 解析（保留用户显式放行语义）。
 *  opts.lookup: async (host) => [{address,family}]（单测注入）。 */
function createSafeFetch(opts = {}) {
  function isAllowed() {
    const v = opts.allowPrivate;
    if (typeof v === 'function') { try { return !!v(); } catch { return false; } }
    return !!v;
  }
  async function resolveFor(host, allowed) {
    const addrs = normalizeAddrs(await lookupHost(host, { lookup: opts.lookup }));
    if (!addrs.length) { const e = new Error('DNS 无解析结果'); e.code = 'ENOTFOUND'; throw e; }
    if (!allowed) {
      const bad = addrs.find(a => isPrivateIp(a.address));
      if (bad) { const e = new Error('目标解析到内网/回环地址（' + bad.address + '）'); e.code = 'ERR_SSRF_BLOCKED'; throw e; }
    }
    return addrs;
  }
  return function safeFetch(input, init = {}) {
    return new Promise((resolve, reject) => {
      let target;
      try { target = new URL(String(input)); } catch { return reject(new Error('URL 解析失败')); }
      const allowed = isAllowed();
      const syn = assertSafeUrl(target.href, { allowPrivate: allowed });
      if (!syn.ok) { const e = new Error(syn.error); e.code = 'ERR_SSRF_BLOCKED'; return reject(e); }
      const host = syn.host;
      const headers = headersToObject(init.headers);
      if (!hasHeader(headers, 'accept-encoding')) headers['Accept-Encoding'] = 'identity';
      let bodyBuf = null;
      if (init.body != null) {
        if (Buffer.isBuffer(init.body)) bodyBuf = init.body;
        else if (typeof init.body === 'string') bodyBuf = Buffer.from(init.body);
        else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
        else { return reject(new Error('不支持的请求体类型')); }
        if (!hasHeader(headers, 'content-length')) headers['Content-Length'] = String(bodyBuf.length);
      }
      const transport = target.protocol === 'https:' ? https : http;
      const options = {
        method: String(init.method || 'GET').toUpperCase(),
        hostname: host,
        port: target.port || undefined,
        path: target.pathname + target.search,
        headers,
      };
      if (init.signal) options.signal = init.signal;
      if (!allowed) {
        options.lookup = (hostname, lookupOpts, cb) => {
          if (typeof lookupOpts === 'function') { cb = lookupOpts; lookupOpts = {}; }
          resolveFor(normalizeHost(hostname), false).then(addrs => {
            if (lookupOpts && lookupOpts.all) return cb(null, addrs);
            const pick = addrs[0];
            cb(null, pick.address, pick.family);
          }, err => cb(err));
        };
      }
      const onResponse = res => {
        const H = globalThis.Headers;
        const headersObj = H ? new H() : new Map();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v == null) continue;
          if (Array.isArray(v)) { for (const x of v) H ? headersObj.append(k, x) : headersObj.set(k, v); }
          else if (H) headersObj.set(k, v);
        }
        const status = res.statusCode || 0;
        let bodyCache = null;
        const absorb = () => {
          if (!bodyCache) bodyCache = new Promise((ok, bad) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => ok(Buffer.concat(chunks)));
            res.on('error', bad);
            res.on('aborted', () => bad(Object.assign(new Error('响应中止'), { name: 'AbortError' })));
          });
          return bodyCache;
        };
        const out = {
          ok: status >= 200 && status < 300, status, statusText: res.statusMessage || '', headers: headersObj, url: target.href,
          text: async () => (await absorb()).toString('utf8'),
          json: async () => JSON.parse(await out.text()),
          arrayBuffer: async () => { const b = await absorb(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
        };
        Object.defineProperty(out, 'body', { enumerable: true, get() { return Readable.toWeb(res); } });
        resolve(out);
      };
      let req;
      try { req = transport.request(options, onResponse); } catch (e) { return reject(e); }
      req.on('error', err => reject(err));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

module.exports = { assertSafeUrl, isPrivateIp, checkHostSafe, createSafeFetch };
