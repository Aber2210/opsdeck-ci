/** [N37] 插件运行时领域服务（自 main.js 迁出）：PluginSandbox 子进程宿主、插件清单扫描、
 *  哈希钉扎（TOFU）与插件列表缓存。
 *  主进程状态/回调经 deps 注入：getDb()、saveDb()、pluginsDir()、verifyPluginDir(opts)，
 *  可选 spawnFn 供单测覆盖（默认 child_process.spawn）。
 *  市场安装/查询 IPC 注册（plugins:install 等）见 [N59] scripts/market-service.js；本服务 registerIpc 承接 plugins:rescan / system:openPlugins。 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pluginUiMeta } = require('./plugin-manifest-lib.js');

const PLUGIN_PERMS = ['ctx:env', 'net', 'fs:logs'];

function createPluginService(deps) {
  const { getDb, saveDb, pluginsDir, verifyPluginDir, shell, logsDir } = deps;
  const spawnFn = typeof deps.spawnFn === 'function' ? deps.spawnFn : spawn;
  /* [N72] 插件宿主权限沙箱（B-lite：Node permission model）：
     仅允许读取脚本目录与插件目录（有就绪插件声明 fs:logs 时追加日志目录只读）；
     默认禁止写文件、越界读、child_process、Worker、原生扩展；网络/原始 process.env 仍不可由该模型限制（见 docs/07） */
  const scriptsDir = __dirname;
  let pluginList = [];

  function sha256File(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } }

  class PluginSandbox {
    constructor() { this.proc = null; this.pending = new Map(); this.seq = 0; this.buf = ''; }
    start() {
      if (this.proc) return;
      try {
        /* [S-01] 只把 status==='ok' 的插件交给宿主加载；tampered/error 一律不 require（原实现宿主会加载目录下全部插件） */
        const ready = pluginList.filter(p => p && p.status === 'ok' && p.name);
        const allowed = ready.map(p => p.name);
        const dir = pluginsDir();
        const args = ['--permission', '--allow-fs-read=' + scriptsDir, '--allow-fs-read=' + dir];   /* [N72] 权限沙箱 */
        const needLogs = ready.some(p => Array.isArray(p.perms) && p.perms.includes('fs:logs'));
        if (needLogs) {
          const lg = typeof logsDir === 'function' ? logsDir() : path.join(path.dirname(dir), 'logs');
          if (lg) args.push('--allow-fs-read=' + lg);
        }
        args.push(path.join(__dirname, 'plugin-host.js'), dir, JSON.stringify(allowed));
        const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
        delete env.NODE_OPTIONS;   /* 防外部预加载钩子绕过/破坏权限模型启动 */
        this.proc = spawnFn(process.execPath, args,
          { env, stdio: ['pipe', 'pipe', 'inherit'] });
        this.buf = '';
        this.proc.stdout.on('data', d => {
          this.buf += d.toString('utf8');
          let i;
          while ((i = this.buf.indexOf('\n')) >= 0) {
            const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
            if (!line.trim()) continue;
            let msg; try { msg = JSON.parse(line); } catch { continue; }
            const p = this.pending.get(msg.id);
            if (p) { this.pending.delete(msg.id); clearTimeout(p.to); p.resolve(msg); }
          }
        });
        this.proc.on('exit', () => {
          this.proc = null;
          for (const [, p] of this.pending) { clearTimeout(p.to); p.resolve({ ok: false, error: 'host exited' }); }
          this.pending.clear();
        });
      } catch (e) { console.warn('[LSM] plugin host:', e.message); }
    }
    kill() { if (this.proc) { try { this.proc.kill(); } catch {} this.proc = null; } }
    call(plugin, svc) {
      this.start();
      if (!this.proc) return Promise.resolve(false);
      const id = 'p' + (++this.seq);
      const st = (pluginList || []).find(x => x && x.name === plugin);
      const perms = Array.isArray(st && st.perms) ? st.perms : [];   /* [权限传递修复] 原未下发 perms → 宿主恒判 ctx:env 未授权 */
      return new Promise(resolve => {
        const to = setTimeout(() => { this.pending.delete(id); this.kill(); this.start(); resolve(false); }, 5000);
        this.pending.set(id, { resolve, to });
        try { this.proc.stdin.write(JSON.stringify({ id, plugin, args: svc, perms }) + '\n'); }
        catch { clearTimeout(to); this.pending.delete(id); resolve(false); }
      });
    }
  }

  const pluginSandbox = new PluginSandbox();

  function scanPlugins() {
    const db = getDb();
    const out = [];
    try { fs.mkdirSync(pluginsDir(), { recursive: true }); } catch {}
    let entries = [];
    try { entries = fs.readdirSync(pluginsDir(), { withFileTypes: true }); } catch { return out; }
    for (const ent of entries) {
      let name = null, main = null, file = ent.name, probeCmd = null;
      if (ent.isDirectory()) {
        const mf = path.join(pluginsDir(), ent.name, 'manifest.json');
        if (!fs.existsSync(mf)) continue;
        let m;
        try { m = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { out.push({ name: ent.name, file, status: 'error' }); continue; }
        name = m.name || ent.name;
        const perms = (Array.isArray(m.permissions) ? m.permissions : []).filter(x => PLUGIN_PERMS.includes(x)).slice(0, 10);
        probeCmd = typeof m.probeCmd === 'string' ? m.probeCmd : null;
        if (m.main) main = path.join(pluginsDir(), ent.name, m.main);
        const pin = db.pluginPins[name];
        /* [F-05] 目录插件完整性核验单源（存量无 files 插件 TOFU 一次性重锚 + 逐文件比对），
           scripts/plugin-verify-lib.js 单测覆盖 tmp pluginsDir 注入→改文件→tampered 全链路 */
        const r = verifyPluginDir({ dirAbs: path.join(pluginsDir(), ent.name), mf, manifest: m, pin, persistPin: p => { db.pluginPins[name] = p; saveDb(); } });
        if (r.status !== 'ok') { out.push({ name, file, status: r.status }); continue; }
        const meta = pluginUiMeta(m);
        out.push({ name, file, status: 'ok', probeCmd, signed: r.signed, perms, ...(Object.keys(meta).length ? { meta } : {}) });
        continue;
      } else if (ent.name.endsWith('.js')) { name = ent.name.replace(/\.js$/, ''); main = path.join(pluginsDir(), ent.name); }
      else continue;
      if (probeCmd && !main) { out.push({ name, file, status: 'ok', probeCmd, signed: db.pluginPins[name] && db.pluginPins[name].pub ? true : false }); continue; }  /* [v7] D8 修复 */
      if (!main || !fs.existsSync(main)) { out.push({ name, file, status: 'error' }); continue; }
      const hash = sha256File(main);
      if (!hash) { out.push({ name, file, status: 'error' }); continue; }
      const pin = db.pluginPins[name];
      if (!pin) { db.pluginPins[name] = { hash, pub: null }; saveDb(); out.push({ name, file, status: 'ok', probeCmd, signed: false }); }
      else if (pin.hash !== hash) out.push({ name, file, status: 'tampered' });
      else {
        const meta = pin.meta ? pluginUiMeta(pin.meta) : {};
        out.push({ name, file, status: 'ok', probeCmd, signed: !!pin.pub, ...(Object.keys(meta).length ? { meta } : {}) });
      }
    }
    return out;
  }
  function getPlugins() { return pluginList; }
  function refreshPlugins() { pluginList = scanPlugins(); return pluginList; }

  function registerIpc(ipcHandle) {     /* [N57] IPC 注册迁出 main.js */
    ipcHandle('plugins:rescan', () => { pluginSandbox.kill(); const list = refreshPlugins(); return { ok: true, list }; });
    ipcHandle('system:openPlugins', () => { shell.openPath(pluginsDir()); return { ok: true }; });
  }

  return { PluginSandbox, pluginSandbox, sha256File, scanPlugins, getPlugins, refreshPlugins, PLUGIN_PERMS, registerIpc };
}

module.exports = { createPluginService };
