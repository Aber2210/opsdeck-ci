/** [N47] 自动更新领域服务（自 main.js 迁出）：
 *  GitHub 发布通道（publishTarget/ghHeaders/updateGhCheck/updateGhDownload）与 electron-updater（updateCheck/updateInstall）。
 *  状态/主进程能力经 deps 注入：getDb()、t()、app、autoUpdater、auditLog()、resolveEnvValue()、
 *  packageJsonPath、downloadsDir()；可选 fetchFn 供单测。IPC 注册仍留 main.js（P3 迁移）。 */
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

function createUpdateService(deps) {
  const {
    getDb, t, app, autoUpdater, auditLog, resolveEnvValue,
    packageJsonPath, downloadsDir,
    fetchFn = (...a) => fetch(...a),
  } = deps;

  /* [更新通道] 免安装版（zip）+ 私有仓库：GitHub API + 设置中存储的 PAT（最小权限：Contents:read）。
     与 electron-updater（devOnly）并存：打包版走此通道（检查/下载 zip，手动替换免安装目录完成更新）。 */
  function publishTarget() {
    const p = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const pub = [].concat((p.build || {}).publish || [])[0] || {};
    return { provider: pub.provider || '', owner: pub.owner || '', repo: pub.repo || '' };
  }
  function ghHeaders(token) {
    const h = { 'User-Agent': 'OpsDeck', Accept: 'application/vnd.github+json' };
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  }
  async function updateGhCheck() {
    const { owner, repo } = publishTarget();
    if (!owner || !repo) return { ok: false, error: t('st.upErrNoCfg') };
    const token = resolveEnvValue((getDb().settings.update || {}).ghToken || '');   /* [S-11 深化] */
    try {
      const r = await fetchFn(`https://api.github.com/repos/${owner}/${repo}/releases/latest`,
        { headers: ghHeaders(token), signal: AbortSignal.timeout(12000) });
      if (r.status === 404) return { ok: true, latest: null, current: app.getVersion(), newer: false, none: true };
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status + (r.status === 401 || r.status === 403 ? '（检查 PAT 权限/有效期）' : '') };
      const j = await r.json();
      const latest = String(j.tag_name || '').replace(/^v/, '');
      const cur = app.getVersion().split('.').map(Number), lat = latest.split('.').map(Number);
      const newer = lat[0] > cur[0] || (lat[0] === cur[0] && (lat[1] > cur[1] || (lat[1] === cur[1] && lat[2] > cur[2])));
      return { ok: true, latest, current: app.getVersion(), newer, url: j.html_url, notes: String(j.body || '').slice(0, 600) };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function updateGhDownload() {
    const { owner, repo } = publishTarget();
    const token = resolveEnvValue((getDb().settings.update || {}).ghToken || '');   /* [S-11 深化] */
    try {
      const meta = await fetchFn(`https://api.github.com/repos/${owner}/${repo}/releases/latest`,
        { headers: ghHeaders(token), signal: AbortSignal.timeout(12000) });
      if (!meta.ok) return { ok: false, error: 'HTTP ' + meta.status };
      const rel = await meta.json();
      const asset = (rel.assets || []).find(a => /-win\.zip$/.test(a.name) || /portable/i.test(a.name));
      if (!asset) return { ok: false, error: t('st.upErrNoAsset') };
      const dl = await fetchFn(asset.url, { headers: Object.assign(ghHeaders(token), { Accept: 'application/octet-stream' }), signal: AbortSignal.timeout(300000) });
      if (!dl.ok) return { ok: false, error: 'HTTP ' + dl.status };
      const dest = path.join(downloadsDir(), asset.name);
      await new Promise((res, rej) => {
        const ws = fs.createWriteStream(dest);
        Readable.fromWeb(dl.body).pipe(ws).on('finish', res).on('error', rej);
      });
      auditLog('update.download', asset.name);
      return { ok: true, path: dest, name: asset.name, size: asset.size };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function updateCheck() {
    if (!autoUpdater) return { ok: false, devOnly: true };
    try {
      const r = await autoUpdater.checkForUpdates();
      const v = r && r.updateInfo && r.updateInfo.version;
      return { ok: true, current: app.getVersion(), version: v, hasUpdate: !!v && v !== app.getVersion() };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  function updateInstall() { if (autoUpdater) autoUpdater.quitAndInstall(); return { ok: !!autoUpdater }; }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('update:ghCheck', () => updateGhCheck());
    ipcHandle('update:ghDownload', () => updateGhDownload());
    ipcHandle('update:check', () => updateCheck());
    ipcHandle('update:install', () => updateInstall());
  }

  return { publishTarget, ghHeaders, updateGhCheck, updateGhDownload, updateCheck, updateInstall, registerIpc };
}

module.exports = { createUpdateService };
