/** [E-07] 主进程通用纯函数单测（node --test）：scripts/util-lib.js 语义锁 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeDeep, coercePort, mergeShallow, normalizeFederationManual, normalizeMarketMirrors, redactText, toWslPath, packageHashOf, extractLsmAction, parseSecretRef, readBodyCapped, eqToken } = require('../../scripts/util-lib.js');

test('sanitizeDeep: 剥离 BAD_KEYS（自有键断言）', () => {
  const o = sanitizeDeep({ a: 1, __proto__: {}, constructor: 2, nested: { prototype: 1, ok: [1, undefined, 2] } });
  assert.equal(JSON.stringify(o), '{"a":1,"nested":{"ok":[1,2]}}');
  assert.ok(!Object.keys(o).includes('constructor'));
});

test('coercePort: 区间钳制', () => {
  assert.equal(coercePort('x', 1), 1);
  assert.equal(coercePort(8080, 1), 8080);
  assert.equal(coercePort(80, 9927), 9927);
});

test('mergeShallow: 子键合并 + 数组替换', () => {
  const out = mergeShallow({ agent: { enabled: true, autoApprove: true }, theme: 'dark' }, { agent: { whitelist: ['kill-port'] } });
  assert.equal(out.agent.autoApprove, true);   /* Q-05：白名单保存不冲掉开关 */
  assert.equal(out.agent.whitelist[0], 'kill-port');
  assert.equal(out.theme, 'dark');
});

test('normalizeFederationManual: 协议过滤', () => {
  const r = normalizeFederationManual([{ url: 'http://ok:1', token: 'x' }, { url: 'ftp://bad' }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].url, 'http://ok:1');
});

test('redactText: 六类凭据全遮蔽', () => {
  const s = redactText('Bearer abc.def.ghi sk-1234567890abcdefgh ghp_abcdefghijklmnopqrst AKIAIOSFODNN7EXAMPLE eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c https://u:secret@x/');
  assert.ok(s.startsWith('Bearer [REDACTED]'));
  assert.ok(s.includes('[REDACTED:sk]') && s.includes('[REDACTED:github]') && s.includes('[REDACTED:aws]'));
  assert.ok(!s.includes('eyJhbGciOiJIUz') && !s.includes('secret@'));
});

test('redactText: [F-03] 协议无关 URL 凭据 + 下划线复合键形（R1-A-05 回归锁）', () => {
  /* 原 URL 规则仅 http(s)：postgres/redis/mongodb 带凭据连接串穿透出站 */
  assert.ok(redactText('DATABASE_URL=postgres://admin:hunter2@db/x').includes('[REDACTED]@'));
  assert.ok(redactText('redis://default:hunter2pass@redis.local:6379/0').includes('[REDACTED]@'));
  assert.ok(redactText('mongodb://root:verysecret@mongo:27017').includes('[REDACTED]@'));
  assert.ok(redactText('https://alice:hunter2pass@example.com/path').includes('[REDACTED]@'));
  /* 无凭据 URL 不误伤 */
  assert.equal(redactText('https://example.com:8080/path'), 'https://example.com:8080/path');
  /* 原 \b 边界拦不住下划线复合键（aws_secret_access_key 内嵌 secret_access_key 无词边界） */
  assert.ok(redactText('aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY').includes('[REDACTED]'));
  for (const k of ['client_secret', 'auth_token', 'access_key']) assert.ok(redactText(k + ' = supersecretval9').includes('[REDACTED]'), k + ' 未脱敏');
  assert.ok(redactText('password=hunter2pass').includes('password=[REDACTED]'));   /* 原有键形不回退 */
});

test('redactText: [F-03 复评残留] userinfo 容空用户名（redis://:pw@ 纯密码形态）+ 不误报', () => {
  /* 复评（确认席 C）：原 [^:\/\s]+ 要求用户名非空 → 空用户名纯密码形态穿透 */
  assert.ok(redactText('redis://:s3cr3t@h:6379').includes('redis://:[REDACTED]@h:6379'));
  assert.ok(redactText('ftp://:pw@h').includes('ftp://:[REDACTED]@h'));
  /* 回归：带用户名形态不回退 */
  assert.ok(redactText('postgres://admin:hunter2@db/x').includes('postgres://admin:[REDACTED]@db/x'));
  assert.ok(redactText('redis://default:s3cr3t@h:6379').includes('redis://default:[REDACTED]@h:6379'));
  /* 不误报：无凭据 URL / 普通命令行（含冒号但无 :pass@ 形态）原样 */
  assert.equal(redactText('https://example.com/path'), 'https://example.com/path');
  assert.equal(redactText('mysql -h host'), 'mysql -h host');
});

test('toWslPath', () => {
  assert.equal(toWslPath('C:\\a\\b'), '/mnt/c/a/b');
  assert.equal(toWslPath('/unix/path'), '/unix/path');
});

test('packageHashOf: 与顺序无关', () => {
  assert.equal(packageHashOf([{ path: 'a', sha256: '1' }, { path: 'b', sha256: '2' }]),
               packageHashOf([{ path: 'b', sha256: '2' }, { path: 'a', sha256: '1' }]));
});

test('extractLsmAction: 白名单外动作拒绝', () => {
  assert.equal(extractLsmAction('x\n{"lsm_action":"kill-port","port":3000}').action, 'kill-port');
  assert.equal(extractLsmAction('{"lsm_action":"rm-rf"}'), null);
});

test('parseSecretRef: ${SECRET:name} 引用解析（S-11 深化）', () => {
  assert.equal(parseSecretRef('${SECRET:sync.password}'), 'sync.password');
  assert.equal(parseSecretRef('${SECRET:llm.apiKey}'), 'llm.apiKey');
  assert.equal(parseSecretRef('plain-value'), null);
  assert.equal(parseSecretRef(''), null);
  assert.equal(parseSecretRef('${SECRET:}'), null);
});

/* [FC-5] 出站脱敏补形回归锁：Basic 鉴权头 / PEM 私钥块 / PGPASSWORD 键形；正常 URL 不误报 */
test('redactText: Authorization Basic 头脱敏', () => {
  const out = redactText('curl -H "Authorization: Basic dXNlcjpodW50ZXIy" https://api/v1');
  assert.ok(out.includes('Basic [REDACTED]'), out);
  assert.ok(!out.includes('dXNlcjpodW50ZXIy'), out);
});
test('redactText: PEM 私钥块整块脱敏', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7dJ8kQ\n-----END RSA PRIVATE KEY-----';
  assert.equal(redactText('key: ' + pem), 'key: [REDACTED:pem]');
});
test('redactText: PGPASSWORD 键形脱敏（无词边界复合键）', () => {
  assert.ok(redactText('PGPASSWORD=hunter2pass psql -h db').includes('[REDACTED]'));
});
test('redactText: 正常 URL/代码不误报（FC-5 回归对照）', () => {
  assert.equal(redactText('https://example.com/path?x=1'), 'https://example.com/path?x=1');
  assert.equal(redactText('const tokenCount = 12345678;'), 'const tokenCount = 12345678;');
});

/* [N25] 响应体读取上限：正常读取 / content-length 预拒绝 / 流式累计超限（无 content-length 亦拦截） */
test('readBodyCapped: 正常读取与 UTF-8 还原', async () => {
  const res = new globalThis.Response(JSON.stringify({ ok: true, text: '配置' }));
  assert.equal(JSON.parse(await readBodyCapped(res, 1024)).text, '配置');
});
test('readBodyCapped: content-length 超限直接拒绝', async () => {
  const res = new globalThis.Response('x'.repeat(100), { headers: { 'content-length': '100' } });
  await assert.rejects(() => readBodyCapped(res, 10), e => e.code === 'BODY_TOO_LARGE');
});
test('readBodyCapped: 无 content-length 时流式累计超限', async () => {
  const enc = new globalThis.TextEncoder();
  const stream = new globalThis.ReadableStream({ start(c) { c.enqueue(enc.encode('a'.repeat(8))); c.enqueue(enc.encode('b'.repeat(8))); c.close(); } });
  const res = new globalThis.Response(stream);
  assert.equal(res.headers.get('content-length'), null);
  await assert.rejects(() => readBodyCapped(res, 10), e => e.code === 'BODY_TOO_LARGE');
});

/* [N43] 令牌常时比较（摘要化）：相等判定、空值/undefined 安全、差异不抛错 */
test('eqToken: 摘要化常时比较', () => {
  assert.equal(eqToken('abc', 'abc'), true);
  assert.equal(eqToken('abc', 'abd'), false);
  assert.equal(eqToken('', ''), true);
  assert.equal(eqToken(undefined, null), true);
  assert.equal(eqToken('abc', undefined), false);
  assert.equal(eqToken('x'.repeat(100), 'x'), false);
});

test('normalizeMarketMirrors: 文本/数组归一、协议与凭据过滤、去尾斜杠去重、上限 10', () => {
  assert.deepEqual(normalizeMarketMirrors(''), []);
  assert.deepEqual(normalizeMarketMirrors(null), []);
  assert.deepEqual(normalizeMarketMirrors(' http://a:1/ , https://b.example///, ftp://x, http://u:p@c.example, http://a:1 '),
    ['http://a:1', 'https://b.example']);
  assert.deepEqual(normalizeMarketMirrors(['https://x/', 'https://x', 'not a url', 'https://y']), ['https://x', 'https://y']);
  const many = Array.from({ length: 15 }, (_, i) => `https://m${i}.example/`);
  assert.equal(normalizeMarketMirrors(many).length, 10);
  assert.equal(normalizeMarketMirrors(many)[0], 'https://m0.example');
});
