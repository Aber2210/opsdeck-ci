/** [N71] SSRF 防线单测：scripts/safe-url-lib.js（纯函数/解析校验/连接期锁定 fetch） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { assertSafeUrl, isPrivateIp, checkHostSafe, createSafeFetch } = require('../../scripts/safe-url-lib.js');

test('isPrivateIp: IPv4/IPv6 私网、回环、链路本地、保留与公有地址', () => {
  for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '127.0.0.1', '169.254.169.254',
    '0.0.0.0', '100.64.0.1', '192.0.2.1', '198.18.0.1', '203.0.113.1', '224.0.0.1', '255.255.255.255'])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.255.255', '172.32.0.1', '172.16.0.1'.replace('172', '173')])
    assert.equal(isPrivateIp(ip), false, ip);
  for (const ip of ['::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    '64:ff9b::7f00:1', '2001:db8::1'])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8'])
    assert.equal(isPrivateIp(ip), false, ip);
});

test('assertSafeUrl: 协议/userinfo/主机/私网字面量与显式放行', () => {
  assert.equal(assertSafeUrl('https://example.com/path?q=1').ok, true);
  assert.equal(assertSafeUrl('http://example.com:8080').ok, true);
  assert.equal(assertSafeUrl('ftp://example.com').ok, false);
  assert.equal(assertSafeUrl('file:///etc/passwd').ok, false);
  assert.equal(assertSafeUrl('http://user:pass@example.com').ok, false);
  assert.equal(assertSafeUrl('').ok, false);
  assert.equal(assertSafeUrl('http://127.0.0.1/').ok, false);
  assert.equal(assertSafeUrl('http://[::1]/').ok, false);
  assert.equal(assertSafeUrl('http://localhost/').ok, false);
  assert.equal(assertSafeUrl('http://a.localhost/').ok, false);
  assert.equal(assertSafeUrl('http://127.0.0.1/', { allowPrivate: true }).ok, true);
  assert.equal(assertSafeUrl('http://localhost/', { allowPrivate: true }).ok, true);
});

test('checkHostSafe: 公网解析通过、私网/混合/IPv6/失败/空结果拒绝、allowPrivate 放行', async () => {
  const pub = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
  assert.equal((await checkHostSafe('https://example.com', pub)).ok, true);
  assert.equal((await checkHostSafe('https://example.com', { lookup: async () => [{ address: '2606:4700:4700::1111', family: 6 }] })).ok, true);
  const priv = await checkHostSafe('https://evil.example', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  assert.equal(priv.ok, false);
  assert.match(priv.error, /解析到内网\/回环地址/);
  const mixed = await checkHostSafe('https://evil.example', { lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.2', family: 4 }] });
  assert.equal(mixed.ok, false);
  const v6 = await checkHostSafe('https://evil.example', { lookup: async () => [{ address: '::ffff:127.0.0.1', family: 6 }] });
  assert.equal(v6.ok, false);
  const dnsErr = await checkHostSafe('https://nope.example', { lookup: async () => { throw new Error('ENOTFOUND'); } });
  assert.equal(dnsErr.ok, false);
  assert.match(dnsErr.error, /DNS 解析失败/);
  assert.equal((await checkHostSafe('https://empty.example', { lookup: async () => [] })).ok, false);
  assert.equal((await checkHostSafe('http://localhost/', { allowPrivate: true })).ok, true);
  const literal = await checkHostSafe('http://127.0.0.1/');
  assert.equal(literal.ok, false);
  assert.equal((await checkHostSafe('http://8.8.8.8/')).ok, true);
});

test('createSafeFetch: 放行模式请求/JSON/重定向不跟随/流式 body；拦截模式 DNS 私网拒绝', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redir') { res.writeHead(302, { Location: 'http://127.0.0.1/' }); return res.end(); }
    if (req.url === '/sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: 1\n\n');
      setTimeout(() => { res.write('data: 2\n\n'); res.end(); }, 10);
      return;
    }
    let b = '';
    req.on('data', d => { b += d; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, url: req.url, body: b, ae: req.headers['accept-encoding'] }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port;
  const allowed = createSafeFetch({ allowPrivate: true });
  const r = await allowed(`http://127.0.0.1:${port}/x?a=1`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"x":1}' });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { method: 'POST', url: '/x?a=1', body: '{"x":1}', ae: 'identity' });
  const redir = await allowed(`http://127.0.0.1:${port}/redir`);
  assert.equal(redir.ok, false);
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get('location'), 'http://127.0.0.1/');
  const sse = await allowed(`http://127.0.0.1:${port}/sse`);
  assert.equal(sse.headers.get('content-type'), 'text/event-stream');
  const reader = sse.body.getReader();
  let text = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; text += Buffer.from(value).toString('utf8'); }
  assert.equal(text, 'data: 1\n\ndata: 2\n\n');
  const ab = await (await allowed(`http://127.0.0.1:${port}/json`)).arrayBuffer();
  assert.ok(ab instanceof ArrayBuffer && ab.byteLength > 0);

  let flag = false;
  const toggle = createSafeFetch({ allowPrivate: () => flag });
  await assert.rejects(() => toggle(`http://127.0.0.1:${port}/json`), e => e.code === 'ERR_SSRF_BLOCKED');
  flag = true;
  assert.equal((await toggle(`http://127.0.0.1:${port}/json`)).ok, true);

  const guarded = createSafeFetch({ lookup: async () => [{ address: '10.0.0.8', family: 4 }] });
  await assert.rejects(() => guarded('http://rebind.example/'), e => e.code === 'ERR_SSRF_BLOCKED' && /10\.0\.0\.8/.test(e.message));
  await assert.rejects(() => allowed('ftp://example.com/x'), e => e.code === 'ERR_SSRF_BLOCKED');
  await assert.rejects(() => allowed('http://u:p@example.com/x'), e => e.code === 'ERR_SSRF_BLOCKED');
});
