/** [N123 R172/R251/R252] 插件 manifest audit/sbom/provenance 校验、签名覆盖、安装/扫描联动 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { normalizeAudit, normalizeSbom, normalizeProvenance, normalizePluginMeta, metaFieldsOf, pluginUiMeta } = require('../../scripts/plugin-manifest-lib.js');
const { stableStringify } = require('../../scripts/canon-lib.js');
const { createMarketService } = require('../../scripts/market-service.js');
const { createPluginService } = require('../../scripts/plugin-service.js');

const SHA = 'a'.repeat(64);
const validAudit = { url: 'https://audit.example/report', sha256: SHA, ts: 1735689600 };
const validSbom = {
  bomFormat: 'CycloneDX', specVersion: '1.5',
  components: [
    { name: 'left-pad', version: '1.3.0', license: 'MIT', hash: 'b'.repeat(64) },
    { name: 'other', version: 2, licenses: ['Apache-2.0', 'MIT'] },
  ],
};
const validProv = { builder: 'ci-runner', sourceRepo: 'https://github.com/acme/plugin', commit: 'ABCDEF1', builtAt: '2026-01-01', signatureRef: 'sig-1' };

test('manifest meta：缺失允许；合法 audit/sbom/provenance 规范化为可透传子集', () => {
  const empty = normalizePluginMeta({});
  assert.equal(empty.ok, true);
  assert.equal(empty.audit, null);
  assert.equal(empty.sbom, null);
  assert.equal(empty.provenance, null);
  assert.deepEqual(metaFieldsOf({}), {});
  assert.deepEqual(pluginUiMeta({}), {});

  const r = normalizePluginMeta({ audit: validAudit, sbom: validSbom, provenance: validProv });
  assert.equal(r.ok, true, r.errors.join(';'));
  assert.deepEqual(r.audit, validAudit);
  assert.equal(r.sbom.bomFormat, 'CycloneDX');
  assert.equal(r.sbom.components.length, 2);
  assert.equal(r.sbom.components[1].version, '2');
  assert.deepEqual(r.sbomSummary, { format: 'CycloneDX', specVersion: '1.5', componentCount: 2, licenses: ['MIT', 'Apache-2.0'] });
  assert.equal(r.provenance.commit, 'abcdef1');
  assert.deepEqual(Object.keys(metaFieldsOf({ audit: validAudit })), ['audit']);
  assert.equal(pluginUiMeta({ audit: { url: 'file:///etc/passwd' }, sbom: validSbom }).audit, undefined);
  assert.equal(pluginUiMeta({ sbom: validSbom }).sbom.componentCount, 2);
});

test('audit 校验：仅 http/https、无 userinfo、≤2048、字段白名单与 sha256/ts 类型', () => {
  assert.equal(normalizeAudit(null).ok, true);
  assert.equal(normalizeAudit({ url: 'file:///etc/hosts' }).ok, false);
  assert.equal(normalizeAudit({ url: 'https://user:pass@audit.example/r' }).ok, false);
  assert.equal(normalizeAudit({ url: 'https://audit.example/' + 'a'.repeat(2050) }).ok, false);
  assert.equal(normalizeAudit({ url: 'https://audit.example/r', extra: 1 }).ok, false);
  assert.equal(normalizeAudit({ url: 'https://audit.example/r', sha256: 'xyz' }).ok, false);
  assert.equal(normalizeAudit({ url: 'https://audit.example/r', ts: -1 }).ok, false);
  assert.equal(normalizeAudit({ url: 'https://audit.example/r' }, { outboundOk: () => false }).ok, false);
  assert.equal(normalizeAudit(validAudit).ok, true);
  assert.equal(normalizeAudit({ url: 'http://audit.example/r', ts: '2026-01-01T00:00:00Z' }).ok, true);
});

test('sbom 校验：CycloneDX/SPDX 子集、组件上限/长度、许可证汇总', () => {
  assert.equal(normalizeSbom(null).ok, true);
  assert.equal(normalizeSbom({ bomFormat: 'SPDX', specVersion: '2.3', components: [] }).ok, true);
  assert.equal(normalizeSbom({ bomFormat: 'other', specVersion: '1', components: [] }).ok, false);
  assert.equal(normalizeSbom({ bomFormat: 'SPDX', specVersion: '', components: [] }).ok, false);
  assert.equal(normalizeSbom({ bomFormat: 'SPDX', specVersion: '2.3', components: 'x' }).ok, false);
  assert.equal(normalizeSbom({ bomFormat: 'SPDX', specVersion: '2.3', components: Array.from({ length: 501 }, () => ({ name: 'x' })) }).ok, false);
  assert.equal(normalizeSbom({ bomFormat: 'SPDX', specVersion: '2.3', components: [{ name: '' }] }).ok, false);
  assert.equal(normalizeSbom({ bomFormat: 'SPDX', specVersion: '2.3', components: [{ name: 'x', version: 'v'.repeat(51) }] }).ok, false);
  const r = normalizeSbom({ bomFormat: 'spdx', specVersion: '2.3', components: [{ name: 'a', licenses: ['MIT'] }], extra: true });
  assert.equal(r.ok, true);
  assert.equal(r.value.bomFormat, 'SPDX');
  assert.equal('extra' in r.value, false);
});

test('provenance 校验：字段白名单、commit/sourceRepo/长度与未知字段拒绝', () => {
  assert.equal(normalizeProvenance(null).ok, true);
  assert.equal(normalizeProvenance(validProv).ok, true);
  assert.equal(normalizeProvenance({ ...validProv, evil: true }).ok, false);
  assert.equal(normalizeProvenance({ commit: 'xyz' }).ok, false);
  assert.equal(normalizeProvenance({ sourceRepo: 'file:///repo' }).ok, false);
  assert.equal(normalizeProvenance({ sourceRepo: 'https://u:p@example.com/x' }).ok, false);
  assert.equal(normalizeProvenance({ builder: 'b'.repeat(121) }).ok, false);
  assert.equal(normalizeProvenance({ builder: 'bad\nname' }).ok, false);
  assert.equal(normalizeProvenance({ signatureRef: 's'.repeat(201) }).ok, false);
  assert.equal(normalizeProvenance({ builtAt: { nope: 1 } }).ok, false);
});

test('R251 签名覆盖：audit/sbom/provenance 参与 canonical，篡改任一字段验签失败', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const man = { name: 'signed-meta', version: '1.0.0', main: 'index.js', audit: validAudit, sbom: validSbom, provenance: validProv };
  const sig = crypto.sign(null, Buffer.from(stableStringify(man), 'utf8'), privateKey);
  assert.equal(crypto.verify(null, Buffer.from(stableStringify(man), 'utf8'), publicKey, sig), true);
  const tampered = { ...man, provenance: { ...validProv, builder: 'evil' } };
  assert.equal(crypto.verify(null, Buffer.from(stableStringify(tampered), 'utf8'), publicKey, sig), false);
});

test('安装/扫描联动：meta 校验通过后落盘 manifest、返回摘要，scanPlugins 输出 UI 元数据；非法 meta 拒绝', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-plugin-meta-'));
  const plugins = path.join(tmp, 'plugins');
  const cache = path.join(tmp, 'cache');
  fs.mkdirSync(plugins, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  const db = { settings: { market: {} }, pluginPins: {} };
  const fileBuf = Buffer.from('module.exports={probe:async()=>true}');
  const fileHash = crypto.createHash('sha256').update(fileBuf).digest('hex');
  const man = {
    name: 'metaplug', version: '1.0.0', main: 'index.js', permissions: ['net'],
    files: [{ path: 'index.js', sha256: fileHash, url: 'http://m.test/index.js' }],
    audit: validAudit, sbom: validSbom, provenance: validProv,
  };
  const resp = (obj, buf) => ({
    ok: true, status: 200,
    json: async () => obj,
    arrayBuffer: async () => { const b = buf || Buffer.from(''); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
  });
  const svc = createMarketService({
    getDb: () => db, saveDb: () => {}, t: k => k, auditLog: () => {}, outboundOk: u => /^https?:\/\//.test(String(u)),
    sanitizeDeep: v => v,
    fetchFn: async u => String(u).endsWith('manifest.json') ? resp(man) : resp(null, fileBuf),
    fetchAny: async () => ({}), fetchBufAny: async () => fileBuf, marketHeaders: () => ({}),
    marketCacheDir: () => cache, pluginsDir: () => plugins,
    pluginSandbox: { kill: () => {} }, refreshPlugins: () => {},
  });
  try {
    const first = await svc.installPlugin({ url: 'http://m.test/manifest.json' });
    assert.equal(first.needsConsent, true);
    const r = await svc.installPlugin({ url: 'http://m.test/manifest.json', consent: true });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.meta.audit.url, validAudit.url);
    assert.equal(r.meta.sbom.componentCount, 2);
    assert.equal(r.meta.provenance.commit, 'abcdef1');
    const written = JSON.parse(fs.readFileSync(path.join(plugins, 'metaplug', 'manifest.json'), 'utf8'));
    assert.equal(written.audit.url, validAudit.url);
    assert.equal(written.sbom.specVersion, '1.5');
    assert.equal(written.provenance.builder, 'ci-runner');

    const psvc = createPluginService({
      getDb: () => db, saveDb: () => {}, pluginsDir: () => plugins,
      verifyPluginDir: () => ({ status: 'ok', signed: false, pkgHash: fileHash }),
      shell: { openPath: () => {} },
    });
    const list = psvc.scanPlugins();
    const mp = list.find(x => x.name === 'metaplug');
    assert.equal(mp.status, 'ok');
    assert.equal(mp.meta.audit.url, validAudit.url);
    assert.equal(mp.meta.sbom.componentCount, 2);
    assert.equal(mp.meta.provenance.sourceRepo, validProv.sourceRepo);

    const badSvc = createMarketService({
      getDb: () => db, saveDb: () => {}, t: k => k, auditLog: () => {}, outboundOk: u => /^https?:\/\//.test(String(u)),
      sanitizeDeep: v => v, fetchFn: async () => resp({ ...man, audit: { url: 'javascript:alert(1)' } }),
      fetchAny: async () => ({}), fetchBufAny: async () => fileBuf, marketHeaders: () => ({}),
      marketCacheDir: () => cache, pluginsDir: () => plugins,
      pluginSandbox: { kill: () => {} }, refreshPlugins: () => {},
    });
    const bad = await badSvc.installPlugin({ url: 'http://m.test/manifest.json', consent: true });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'pm.errManifest');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});
