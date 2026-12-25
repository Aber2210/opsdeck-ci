/** [N40] 终端管理领域服务（自 main.js 迁出）：终端预设探测/增删改/试启动。
 *  主进程状态/依赖经 deps 注入：getDb()、saveDb()、uuid()、sanitizeDeep(x)、t(key)、
 *  whichSync(exe)、asQuote(s)；可选 platform/spawnFn/existsSync/homedir 供单测：
 *  IPC 注册（terminals:scan/terminal:save/terminal:delete/terminal:test）仍留 main.js。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function createTerminalService(deps) {
  const {
    getDb, saveDb, uuid, sanitizeDeep, t, whichSync, asQuote,
    platform = process.platform, spawnFn = spawn, existsSync = fs.existsSync, homedir = os.homedir,
  } = deps;

  const TERMINAL_PRESETS = [
    { name: 'Git Bash', type: 'bash', win: ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'], posix: ['/bin/bash', '/usr/bin/bash', '/bin/zsh', '/usr/bin/zsh'] },
    { name: 'PowerShell (Windows)', type: 'powershell', win: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'], posix: [] },
    { name: 'PowerShell 7 (pwsh)', type: 'pwsh', win: ['C:\\Program Files\\PowerShell\\7\\pwsh.exe'], posix: ['/usr/bin/pwsh', '/usr/local/bin/pwsh', '/opt/homebrew/bin/pwsh'] },
    { name: 'CMD', type: 'cmd', win: ['C:\\Windows\\System32\\cmd.exe'], posix: [] },
    { name: 'Windows Terminal', type: 'wt', win: [() => path.join(process.env.LOCALAPPDATA || 'C:\\Users\\Public', 'Microsoft', 'WindowsApps', 'wt.exe')], posix: [] },
  ];

  function scan() {
    const db = getDb();
    const found = [];
    for (const p of TERMINAL_PRESETS) {
      const candidates = [];
      if (platform === 'win32') {
        for (const c of (p.win || [])) candidates.push(typeof c === 'function' ? c() : c);
        const probe = p.type === 'bash' ? 'bash' : (p.type === 'wt' ? 'wt' : null);
        if (probe) { const w = whichSync(probe); if (w) candidates.push(w); }
      } else candidates.push(...(p.posix || []));
      for (const c of candidates) if (c && existsSync(c)) { found.push({ id: uuid(), name: p.name, type: p.type, path: c, isDefault: false }); break; }
    }
    const existing = new Set(db.terminals.map(x => (x.path || '').toLowerCase()));
    const added = found.filter(x => !existing.has(x.path.toLowerCase()));
    db.terminals.push(...added);
    if (!db.terminals.some(x => x.isDefault) && db.terminals.length) db.terminals[0].isDefault = true;
    saveDb();
    return { added, total: db.terminals.length };
  }

  function save(tmRaw) {
    const db = getDb();
    const tm = sanitizeDeep(tmRaw);
    if (!tm || !tm.name || !tm.path) return { ok: false, error: t('tm.errName') };
    if (tm.id && db.terminals.some(x => x.id === tm.id)) {
      const idx = db.terminals.findIndex(x => x.id === tm.id);
      db.terminals[idx] = Object.assign({}, db.terminals[idx], tm);
      if (tm.isDefault) db.terminals.forEach((x, i) => { if (i !== idx) x.isDefault = false; });
    } else {
      const created = Object.assign({ id: uuid(), type: 'other', isDefault: false }, tm, { id: tm.id || uuid() });
      if (created.isDefault) db.terminals.forEach(x => x.isDefault = false);
      db.terminals.push(created);
    }
    if (!db.terminals.some(x => x.isDefault) && db.terminals.length) db.terminals[0].isDefault = true;
    saveDb(); return { ok: true };
  }

  function remove(id) {
    const db = getDb();
    const before = db.terminals.length;
    db.terminals = db.terminals.filter(x => x.id !== id);
    for (const s of db.services) for (const c of (s.commands || [])) if (c.terminalId === id) c.terminalId = '';
    if (db.terminals.length && !db.terminals.some(x => x.isDefault)) db.terminals[0].isDefault = true;
    saveDb(); return { ok: db.terminals.length < before };
  }

  function test(id) {
    const db = getDb();
    const tm = db.terminals.find(x => x.id === id);
    if (!tm) return { ok: false, error: t('err.terminalNotFound') };
    const msg = 'echo [Local-Service-Manager] terminal OK';
    try {
      let child;
      if (platform === 'win32') {
        let args;
        switch (tm.type) {
          case 'bash': args = ['-l', '-c', `${msg}; exec bash`]; break;
          case 'cmd':  args = ['/k', msg]; break;
          case 'wt':   args = ['-d', homedir(), 'cmd', '/k', msg]; break;
          default:     args = ['-NoExit', '-Command', msg];
        }
        child = spawnFn(tm.path, args, { detached: true, stdio: 'ignore', windowsHide: false });
      } else if (platform === 'darwin') child = spawnFn('osascript', ['-e', `tell application "Terminal" to do script ${asQuote(msg)}`]);
      else child = spawnFn('bash', ['-lc', `${msg}; exec bash`]);
      child.unref();
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('terminals:scan', () => scan());
    ipcHandle('terminal:save', (e, tmRaw) => save(tmRaw));
    ipcHandle('terminal:delete', (e, { id }) => remove(id));
    ipcHandle('terminal:test', (e, { id }) => test(id));
  }

  return { scan, save, remove, test, registerIpc };
}

module.exports = { createTerminalService };
