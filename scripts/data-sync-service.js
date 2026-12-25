/** [N44] 导入导出 / WebDAV 同步领域服务（自 main.js 迁出）：
 *  备份导入合并（脱敏/凭据保留/环检测/id 逃逸修复）、导出掩码与文件对话框、
 *  WebDAV 认证/URL/失败入队/推送/拉取与重试。
 *  主进程状态/依赖经 deps 注入：getDb()、saveDb()、uuid()、hasCycle()、t()、auditLog()、
 *  send()、resolveEnvValue()、outboundOk()、dialog、getAnyWin()、getDownloadsDir()、
 *  snapshotConfigBase()、configPushNow()、cfgsvcPushNow()；可选 fetchFn 供单测。
 *  IPC 注册（data:export/data:import/sync:*）仍留 main.js（P3 迁移）。 */
const fsp = require('fs/promises');
const path = require('path');
const { sanitizeDeep, maskSettings, snapshotSecrets, restoreSecrets, mergeShallow } = require('./util-lib.js');
const { normalizeService, normalizeProfile, isValidServiceId } = require('./normalize-lib.js');

function createDataSyncService(deps) {
  const {
    getDb, saveDb, uuid, hasCycle, t, auditLog, send, resolveEnvValue, outboundOk,
    dialog, getAnyWin, getDownloadsDir, snapshotConfigBase, configPushNow, cfgsvcPushNow,
    fetchFn = (...a) => fetch(...a),
  } = deps;

  function applyImportedData(imported) {
    const db = getDb();
    /* [S-03] 入口消毒：data:import / sync:pull 的远端内容直达此处，必须剥离 __proto__/constructor/prototype，
       否则 Object.assign 合并 settings 时可实现原型污染（→ agent autoApprove RCE 链） */
    if (!imported || typeof imported !== 'object') return { ok: false, error: 'invalid backup' };
    imported = sanitizeDeep(imported);
    if (!Array.isArray(imported.services) && !Array.isArray(imported.terminals)) return { ok: false, error: 'invalid backup' };
    let addS = 0, updS = 0, addT = 0;
    /* [R3-B-03] 依赖环防护：先在副本上合并服务，hasCycle() 不过则整体回滚（对齐 service:save 的拒环语义）；
       原实现直写 db.services 且无环检，含环备份导入后 topoSort 拒绝启动，实例陷入"有服务起不来" */
    const servicesBackup = db.services;
    db.services = [...db.services];
    for (const s of (imported.services || [])) {
      if (!s || !s.path) continue;
      /* [F-01] id 路径逃逸防护：缺失/非法 id（如 ..\..\pwn）在 normalizeService 前一律重生成 uuid，
         否则日志 sink（pushLog/rotateIfNeeded/restoreLogs）按 id 裸拼路径会越出 logsDir 读写任意文件 */
      if (!s.id || !isValidServiceId(s.id)) s.id = uuid();
      const sv = normalizeService(Object.assign({}, s));
      const idx = db.services.findIndex(x => x.id === sv.id);
      if (idx >= 0) { db.services[idx] = Object.assign({}, db.services[idx], sv); updS++; }
      else { db.services.push(sv); addS++; }
    }
    if (hasCycle()) { db.services = servicesBackup; return { ok: false, error: t('err.cycle') }; }
    for (const tm of (imported.terminals || [])) {
      if (!tm || !tm.path) continue;
      /* [F-01] 终端 id 同样重生成（终端 id 亦会进入日志/状态键） */
      if (!tm.id || !isValidServiceId(tm.id)) tm.id = uuid();
      if (!db.terminals.some(x => x.id === tm.id || x.path === tm.path)) { db.terminals.push(tm); addT++; }
    }
    for (const p of (imported.profiles || [])) {
      if (!p || !p.id || !p.name) continue;
      if (!db.profiles.some(x => x.id === p.id)) db.profiles.push(normalizeProfile(p));
    }
    if (imported.settings) {
      /* [S-03/Q-05] 统一一层深合并（原为整体替换）；[F-06] 本机凭据保留：merge 前按 SECRET_PATHS 逐路径
         取样、merge 后逐路径回写——原 keep 列表在 merge 后取样（值已被掩码空值覆盖，恒无操作），
         官方导出→导入往返即静默清空全部凭据字段，且仅手抄 4 项 */
      const saved = snapshotSecrets(db.settings);
      db.settings = mergeShallow(db.settings, imported.settings);
      restoreSecrets(db.settings, saved);
    }
    saveDb(true);
    auditLog('data.import', `+${addS}/~${updS}`);
    return { ok: true, added: addS, updated: updS, terminals: addT };
  }
  function maskedDb() {
    const clone = JSON.parse(JSON.stringify(getDb()));
    /* [F-02] 掩码单源：maskSettings 按 util-lib SECRET_PATHS 全量置空——原手工清单漏
       update.ghToken/metrics.token（PAT 明文进导出与 WebDAV 上行）与 federation.manual[].token 漂移；
       '' 形掩码保持导出/上行格式不变。 [F-24] 原 notify.webhook.ntfyToken 死字段行随手工清单一并删除 */
    clone.settings = maskSettings(clone.settings, '');
    /* crash 端点非凭据但属出站面（渲染态需可见），仅导出/上行路径整体清空，不进 SECRET_PATHS */
    if (clone.settings && clone.settings.crash) clone.settings.crash = { endpoint: '', enabled: false };
    clone.history = [];
    clone.pluginPins = {};
    return clone;
  }
  async function exportData() {
    const r = await dialog.showSaveDialog(getAnyWin(), {
      title: t('st.export'),
      defaultPath: path.join(getDownloadsDir() || '', `lsm-backup-${new Date().toISOString().slice(0, 10)}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    await fsp.writeFile(r.filePath, JSON.stringify(maskedDb(), null, 2), 'utf-8');
    auditLog('data.export', r.filePath);
    return r.filePath;
  }
  async function importData() {
    const r = await dialog.showOpenDialog(getAnyWin(), { title: t('st.import'), filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return null;
    let imported;
    try { imported = JSON.parse(await fsp.readFile(r.filePaths[0], 'utf-8')); }
    catch (e) { return { ok: false, error: e.message }; }
    return applyImportedData(imported);
  }
  function syncAuthHeader() {
    const db = getDb();
    const s = db.settings.sync || {};
    if (s.username) return { Authorization: 'Basic ' + Buffer.from(`${s.username}:${resolveEnvValue(s.password)}`).toString('base64') };   /* [S-11 深化] */
    return {};
  }
  function syncUrl() {
    const u = String((getDb().settings.sync || {}).url || '').trim().replace(/\/+$/, '');
    return u ? u + '/data.json' : '';
  }
  function enqueueSync(target, error) {
    const db = getDb();
    db.syncQueue = (db.syncQueue || []).filter(q => q.target !== target);
    db.syncQueue.push({ target, ts: Date.now(), error: String(error || '').slice(0, 200) });
    if (db.syncQueue.length > 4) db.syncQueue.splice(0, db.syncQueue.length - 4);
    saveDb();
    send('sync:queue', db.syncQueue);
  }
  async function webdavPushNow() {
    const url = syncUrl();
    if (!url) return { ok: false, error: t('sy.err', { msg: 'URL' }) };
    if (!outboundOk(url)) return { ok: false, error: t('sy.err', { msg: 'URL 不允许（协议须 http/https 且不含凭据）' }) };   /* [R309] */
    try {
      const res = await fetchFn(url, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, syncAuthHeader()), body: JSON.stringify(maskedDb(), null, 2) });
      if (!res.ok) return { ok: false, error: t('sy.err', { msg: 'HTTP ' + res.status }) };
      auditLog('sync.push', '');
      return { ok: true };
    } catch (e) { return { ok: false, error: t('sy.err', { msg: e.message }) }; }
  }
  async function retrySyncNow() {
    const db = getDb();
    const out = [];
    for (const q of (db.syncQueue || [])) {
      const r = q.target === 'git' ? await configPushNow(false)
        : q.target === 'svc' ? await cfgsvcPushNow()
        : await webdavPushNow();
      out.push({ target: q.target, ok: !!(r && r.ok) });
    }
    db.syncQueue = (db.syncQueue || []).filter(q => { const r = out.find(x => x.target === q.target); return !(r && r.ok); });
    saveDb();
    send('sync:queue', db.syncQueue);
    return { ok: true, results: out };
  }
  function queueStatus() { return getDb().syncQueue || []; }
  async function syncPull() {
    const url = syncUrl();
    if (!url) return { ok: false, error: t('sy.err', { msg: 'URL' }) };
    if (!outboundOk(url)) return { ok: false, error: t('sy.err', { msg: 'URL 不允许（协议须 http/https 且不含凭据）' }) };   /* [R309] */
    try {
      const res = await fetchFn(url, { headers: syncAuthHeader() });
      if (!res.ok) return { ok: false, error: t('sy.err', { msg: 'HTTP ' + res.status }) };
      auditLog('sync.pull', '');
      snapshotConfigBase();
      return applyImportedData(await res.json());
    } catch (e) { enqueueSync('webdav', e.message); return { ok: false, error: t('sy.err', { msg: e.message }) }; }
  }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('data:export', () => exportData());
    ipcHandle('data:import', () => importData());
    ipcHandle('sync:push', () => webdavPushNow());
    ipcHandle('sync:retryNow', () => retrySyncNow());
    ipcHandle('sync:queueStatus', () => queueStatus());
    ipcHandle('sync:pull', () => syncPull());
  }

  return { applyImportedData, maskedDb, exportData, importData, syncAuthHeader, syncUrl, enqueueSync, webdavPushNow, retrySyncNow, queueStatus, syncPull, registerIpc };
}

module.exports = { createDataSyncService };
