/** [N58] 密钥保险库领域服务单测：scripts/vault-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createVaultService } = require('../../scripts/vault-service.js');

function mk(overrides = {}) {
  const dir = overrides.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-vault-'));
  const file = overrides.file || path.join(dir, 'vault.lsm');
  const db = { settings: overrides.settings || {} };
  const calls = { save: 0, audit: [] };
  const svc = createVaultService({
    getDb: () => db,
    saveDb: () => { calls.save++; },
    t: k => k,
    auditLog: (a, d) => calls.audit.push([a, d]),
    vaultFile: () => file,
    writeJsonAtomicFn: overrides.writeJsonAtomicFn,
  });
  return { svc, db, calls, file, dir };
}

test('vaultInit/setup/unlock/lock：加密落盘、密钥增删与跨实例解锁', async () => {
  const env = mk();
  const { svc } = env;
  await svc.vaultInit();
  assert.equal(svc.vault.blob, null);
  assert.deepEqual(await svc.setup({}), { ok: false, error: 'password required' });
  assert.equal(svc.resolveEnvValue('${SECRET:a}'), '');
  assert.deepEqual(await svc.setSecret({ name: 'a', value: 'b' }), { ok: false, error: 'va.locked' });
  assert.deepEqual(svc.unlock({ password: 'pw' }), { ok: false, error: 'va.init' });

  assert.deepEqual(await svc.setup({ password: 'pw' }), { ok: true });
  assert.equal(fs.existsSync(env.file), true);
  assert.ok(svc.vault.key && svc.vault.key.length === 32);
  assert.deepEqual(await svc.setSecret({ name: '', value: 'x' }), { ok: false, error: 'va.errName' });
  assert.deepEqual(await svc.setSecret({ name: 'api.token', value: 'tok-1' }), { ok: true });
  assert.equal(svc.resolveEnvValue('x ${SECRET:api.token} y ${SECRET:none}'), 'x tok-1 y ');
  assert.equal(svc.resolveEnvValue(null), '');

  assert.deepEqual(svc.lock(), { ok: true });
  assert.equal(svc.vault.key, null);
  assert.equal(svc.resolveEnvValue('${SECRET:api.token}'), '');
  assert.deepEqual(await svc.setup({ password: 'new' }), { ok: false, error: 'va.locked' });
  assert.deepEqual(svc.unlock({ password: 'bad' }), { ok: false, error: 'va.pwWrong' });
  assert.deepEqual(svc.unlock({ password: 'pw' }), { ok: true });
  assert.equal(svc.resolveEnvValue('${SECRET:api.token}'), 'tok-1');

  /* 删除密钥并落盘：重新锁定后跨实例仍为已删除 */
  assert.deepEqual(await svc.deleteSecret({ name: 'api.token' }), { ok: true });
  assert.equal(svc.resolveEnvValue('${SECRET:api.token}'), '');
  assert.deepEqual(svc.lock(), { ok: true });

  const env2 = mk({ dir: env.dir, file: env.file });
  await env2.svc.vaultInit();
  assert.ok(env2.svc.vault.blob);
  assert.deepEqual(env2.svc.unlock({ password: 'pw' }), { ok: true });
  assert.equal(env2.svc.resolveEnvValue('${SECRET:api.token}'), '');
  assert.ok(env.calls.audit.some(([a]) => a === 'vault.setup'));
  assert.ok(env.calls.audit.some(([a]) => a === 'vault.unlock'));
  assert.ok(env.calls.audit.some(([a]) => a === 'vault.lock'));
  assert.ok(env.calls.audit.some(([a, d]) => a === 'vault.setSecret' && d === 'api.token'));
  assert.ok(env.calls.audit.some(([a, d]) => a === 'vault.delSecret' && d === 'api.token'));
});

test('migrateCredentials：仅可优雅降级凭据入库、幂等且持久化后解锁一致', async () => {
  const env = mk({
    settings: {
      llm: { apiKey: 'sk-1' },
      api: { token: 'keep' },
      notify: { webhook: { url: 'https://hook.example/x' } },
      metrics: { token: '${SECRET:metrics.token}' },
      sync: { password: '' },
      lan: { token: 'lan-keep' },
      federation: { secret: 'fed-keep' },
    },
  });
  const { svc, db, calls } = env;
  assert.deepEqual(await svc.migrateCredentials(), { ok: false, error: 'va.locked' });
  await svc.setup({ password: 'pw' });

  assert.deepEqual(await svc.migrateCredentials(), { ok: true, moved: 2 });
  assert.equal(db.settings.llm.apiKey, '${SECRET:llm.apiKey}');
  assert.equal(db.settings.notify.webhook.url, '${SECRET:notify.webhook.url}');
  assert.equal(db.settings.api.token, 'keep');
  assert.equal(db.settings.lan.token, 'lan-keep');
  assert.equal(db.settings.federation.secret, 'fed-keep');
  assert.equal(db.settings.metrics.token, '${SECRET:metrics.token}');
  assert.equal(svc.resolveEnvValue(db.settings.llm.apiKey), 'sk-1');
  assert.equal(svc.resolveEnvValue(db.settings.notify.webhook.url), 'https://hook.example/x');
  assert.equal(calls.save, 1);
  assert.ok(calls.audit.some(([a, d]) => a === 'vault.migrate' && d === '2'));

  /* 幂等：引用已存在不再迁移 */
  assert.deepEqual(await svc.migrateCredentials(), { ok: true, moved: 0 });
  assert.ok(svc.MIGRATABLE_SECRETS.every(p => !['api', 'lan', 'federation'].includes(p[0])));

  /* 重新锁定再解锁：引用解析恢复 */
  svc.lock();
  assert.deepEqual(svc.unlock({ password: 'pw' }), { ok: true });
  assert.equal(svc.resolveEnvValue('${SECRET:llm.apiKey}'), 'sk-1');
});

test('persistVault 失败：上抛错误并记审计（不静默成功）', async () => {
  const env = mk({ writeJsonAtomicFn: async () => { throw new Error('disk full'); } });
  const origWarn = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    assert.deepEqual(await env.svc.setup({ password: 'pw' }), { ok: false, error: 'disk full' });
    assert.ok(env.svc.vault.key);
    env.svc.vault.blob = { salt: 's', iv: 'i', tag: 't', ct: 'c' };
    assert.deepEqual(await env.svc.setSecret({ name: 'k', value: 'v' }), { ok: false, error: 'disk full' });
    assert.deepEqual(await env.svc.deleteSecret({ name: 'k' }), { ok: false, error: 'disk full' });
    assert.ok(env.calls.audit.some(([a]) => a === 'vault.persistFail'));
    assert.ok(warns.some(x => x.includes('vault persist failed')));
  } finally { console.warn = origWarn; }
});

test('registerIpc：vault:* 通道注册完整且可经处理器驱动', async () => {
  const env = mk();
  await env.svc.vaultInit();
  const map = new Map();
  env.svc.registerIpc((ch, fn) => { map.set(ch, fn); });
  assert.deepEqual([...map.keys()], ['vault:migrateCredentials', 'vault:setup', 'vault:unlock', 'vault:lock', 'vault:setSecret', 'vault:deleteSecret']);
  for (const fn of map.values()) assert.equal(typeof fn, 'function');
  assert.deepEqual(await map.get('vault:setup')(null, { password: 'pw' }), { ok: true });
  assert.deepEqual(await map.get('vault:setSecret')(null, { name: 'k', value: 'v' }), { ok: true });
  assert.equal(env.svc.resolveEnvValue('${SECRET:k}'), 'v');
  assert.deepEqual(map.get('vault:lock')(), { ok: true });
  assert.equal(env.svc.resolveEnvValue('${SECRET:k}'), '');
  assert.deepEqual(map.get('vault:unlock')(null, { password: 'pw' }), { ok: true });
  assert.equal(env.svc.resolveEnvValue('${SECRET:k}'), 'v');
});
