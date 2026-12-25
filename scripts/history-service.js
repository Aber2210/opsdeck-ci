/** [N39] 启动历史与崩溃记录领域服务（自 main.js 迁出）：启动/退出历史（500 条上限与落盘）、
 *  崩溃报告落盘与脱敏上报（出站校验）。
 *  主进程状态/回调经 deps 注入：getDb()、saveDb()、uuid()、crashDir()、getAppVersion()、
 *  outboundOk(url)、redactText(s)。
 *  IPC 注册（history:get）与 uncaughtException 钩子仍留 main.js。 */
const fsp = require('fs/promises');
const path = require('path');

function createHistoryService(deps) {
  const { getDb, saveDb, uuid, crashDir, getAppVersion, outboundOk, redactText, fetchFn = (...a) => fetch(...a) } = deps;

  function recordLaunch(id, script, mode) {
    const db = getDb();
    if (!Array.isArray(db.history)) db.history = [];
    db.history.push({ id: uuid(), ts: Date.now(), serviceId: id, script: String(script || ''), mode: String(mode || ''), exitCode: null, durationMs: null });
    if (db.history.length > 500) db.history.splice(0, db.history.length - 500);
    saveDb();
  }
  function recordExit(id, code) {
    const db = getDb();
    const list = Array.isArray(db.history) ? db.history : [];
    const h = list.slice().reverse().find(x => x.serviceId === id && x.exitCode == null);
    if (h) { h.exitCode = code; h.durationMs = Date.now() - h.ts; saveDb(); }
  }
  async function writeCrash(kind, detail) {
    try {
      await fsp.mkdir(crashDir(), { recursive: true });
      await fsp.writeFile(path.join(crashDir(), `crash-${Date.now()}.json`),
        JSON.stringify({ time: new Date().toISOString(), kind, detail }, null, 2), 'utf8');
    } catch {}
    const c = ((getDb().settings || {}).crash) || {};
    if (c.enabled && c.endpoint) {
      const body = JSON.stringify({ time: new Date().toISOString(), kind, detail: JSON.parse(redactText(JSON.stringify(detail))), version: getAppVersion(), platform: process.platform, arch: process.arch });
      if (outboundOk(c.endpoint))   /* [R309] */
        fetchFn(c.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => {});
    }
  }

  function registerIpc(ipcHandle) {     /* [N57] IPC 注册迁出 main.js */
    ipcHandle('history:get', (e, serviceId) =>
      (getDb().history || []).filter(h => !serviceId || h.serviceId === serviceId).slice(-100).reverse());
  }

  return { recordLaunch, recordExit, writeCrash, registerIpc };
}

module.exports = { createHistoryService };
