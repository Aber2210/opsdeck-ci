/** [N58] 密钥保险库领域服务（自 main.js 迁出）：
 *  AES-256-GCM 加密封装与原子落盘、初始化/解锁/锁定/清零、`${SECRET:path}` 引用解析
 *  `resolveEnvValue`、凭据迁移 `migrateCredentials`（settings 明文 → vault 引用，单源派生 `SECRET_PATHS`）、
 *  密钥增删 `setSecret`/`deleteSecret` 与 `vault:*` IPC 注册。
 *  状态/能力经 deps 注入：getDb/saveDb/t/auditLog/vaultFile；可选 writeJsonAtomicFn 供单测。 */
const fsp = require('fs/promises');
const crypto = require('crypto');
const { SECRET_PATHS, writeJsonAtomic } = require('./util-lib.js');

function createVaultService(deps) {
  const {
    getDb, saveDb, t, auditLog, vaultFile,
    writeJsonAtomicFn = writeJsonAtomic,
  } = deps;

  const vault = { key: null, blob: null, data: { secrets: {} } };

  async function vaultInit() { try { vault.blob = JSON.parse(await fsp.readFile(vaultFile(), 'utf8')); } catch { vault.blob = null; } }

  async function persistVault(saltB64) {
    if (!vault.key) return;
    const salt = saltB64 || (vault.blob ? vault.blob.salt : crypto.randomBytes(16).toString('base64'));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', vault.key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(vault.data), 'utf8'), cipher.final()]);
    vault.blob = { salt, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
    /* [C-06] 原子写。 [F-13] 持久化失败必须向调用方上抛（vault 损坏 = 全部密钥不可恢复）——
       原 .catch(()=>{}) 静默吞错，setSecret 报 ok 实则落盘失败 */
    try {
      await writeJsonAtomicFn(vaultFile(), JSON.stringify(vault.blob));
    } catch (e) {
      console.warn('[LSM] vault persist failed:', e.message);
      auditLog('vault.persistFail', String(e.message || e));
      throw e;
    }
  }

  /* [S-11 深化] 凭据入库：把可优雅降级的 settings 凭据迁入 vault（${SECRET:路径} 引用）。
     排除锁定态即不可用的鉴权面（api.token/lan.token/federation.secret/pin*）。
     [F-02] 单源派生：MIGRATABLE = util-lib SECRET_PATHS 的可优雅降级子集（剔 api/lan/federation 三组），
     与脱敏/导入回写共用同一清单，杜绝三处手抄漂移。 */
  const MIGRATABLE_SECRETS = SECRET_PATHS.filter(p => !['api', 'lan', 'federation'].includes(p[0]));

  async function migrateCredentials() {
    const db = getDb();
    if (!vault.key) return { ok: false, error: t('va.locked') };
    let moved = 0;
    for (const p of MIGRATABLE_SECRETS) {
      let o = db.settings;
      for (let i = 0; i < p.length - 1 && o; i++) o = o[p[i]];
      const last = p[p.length - 1];
      const v = o ? o[last] : undefined;
      if (v == null || v === '' || String(v).startsWith('${SECRET:')) continue;
      const name = p.join('.');
      vault.data.secrets[name] = String(v);
      o[last] = '${SECRET:' + name + '}';
      moved++;
    }
    try { await persistVault(); } catch (err) { return { ok: false, error: String(err.message || err) }; }   /* [F-13] */
    saveDb();
    auditLog('vault.migrate', String(moved));
    return { ok: true, moved };
  }

  function vaultLockZero() { if (vault.key) { try { vault.key.fill(0); } catch {} } vault.key = null; vault.data = { secrets: {} }; }

  async function setup({ password } = {}) {
    if (!password) return { ok: false, error: 'password required' };
    if (vault.blob && !vault.key) return { ok: false, error: t('va.locked') };
    const salt = crypto.randomBytes(16).toString('base64');
    vault.key = crypto.scryptSync(password, Buffer.from(salt, 'base64'), 32);
    if (!vault.data || !vault.data.secrets) vault.data = { secrets: {} };
    try { await persistVault(salt); } catch (err) { return { ok: false, error: String(err.message || err) }; }   /* [F-13] */
    auditLog('vault.setup', '');
    return { ok: true };
  }

  function unlock({ password } = {}) {
    if (!vault.blob) return { ok: false, error: t('va.init') };
    try {
      const key = crypto.scryptSync(String(password ?? ''), Buffer.from(vault.blob.salt, 'base64'), 32);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(vault.blob.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(vault.blob.tag, 'base64'));
      const pt = Buffer.concat([decipher.update(Buffer.from(vault.blob.ct, 'base64')), decipher.final()]);
      if (vault.key) { try { vault.key.fill(0); } catch {} }
      vault.key = key; vault.data = JSON.parse(pt.toString('utf8'));
      if (!vault.data.secrets) vault.data.secrets = {};
      auditLog('vault.unlock', '');
      return { ok: true };
    } catch { return { ok: false, error: t('va.pwWrong') }; }
  }

  function lock() { vaultLockZero(); auditLog('vault.lock', ''); return { ok: true }; }

  async function setSecret({ name, value } = {}) {
    if (!vault.key) return { ok: false, error: t('va.locked') };
    if (!name) return { ok: false, error: t('va.errName') };
    vault.data.secrets[name] = String(value ?? '');
    try { await persistVault(); } catch (err) { return { ok: false, error: String(err.message || err) }; }   /* [F-13] */
    auditLog('vault.setSecret', name);
    return { ok: true };
  }

  async function deleteSecret({ name } = {}) {
    if (!vault.key) return { ok: false, error: t('va.locked') };
    delete vault.data.secrets[name];
    try { await persistVault(); } catch (err) { return { ok: false, error: String(err.message || err) }; }   /* [F-13] */
    auditLog('vault.delSecret', name);
    return { ok: true };
  }

  function resolveEnvValue(v) {
    return String(v ?? '').replace(/\$\{SECRET:([^}]+)\}/g, (all, name) =>
      (vault.key && vault.data.secrets[name] != null) ? vault.data.secrets[name] : '');
  }

  function registerIpc(ipcHandle) {     /* [N58] IPC 注册迁出 main.js */
    ipcHandle('vault:migrateCredentials', () => migrateCredentials());
    ipcHandle('vault:setup', (e, p) => setup(p));
    ipcHandle('vault:unlock', (e, p) => unlock(p));
    ipcHandle('vault:lock', () => lock());
    ipcHandle('vault:setSecret', (e, p) => setSecret(p));
    ipcHandle('vault:deleteSecret', (e, p) => deleteSecret(p));
  }

  return {
    vault, MIGRATABLE_SECRETS, vaultInit, persistVault, vaultLockZero, resolveEnvValue,
    migrateCredentials, setup, unlock, lock, setSecret, deleteSecret, registerIpc,
  };
}

module.exports = { createVaultService };
