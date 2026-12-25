/** 插件沙箱宿主：以 ELECTRON_RUN_AS_NODE 运行；stdin/stdout JSON-lines 协议
 *  请求：{id, plugin, args}   响应：{id, ok, value|error}   */
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
/* [S-01] 允许加载名单（主进程传入 status==='ok' 的插件）：tampered/error 一律不 require，
   否则"指纹变化将被禁用"只是 UI 状态，篡改插件的顶层代码仍会在 require 时执行 */
let allowed = new Set();
try { allowed = new Set(JSON.parse(process.argv[3] || '[]')); } catch { allowed = new Set(); }
const mods = new Map();
try {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    let name = null, main = null;
    if (ent.isDirectory()) {
      const mf = path.join(dir, ent.name, 'manifest.json');
      if (!fs.existsSync(mf)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
        name = m.name || ent.name;
        if (!allowed.has(name)) continue;
        main = path.join(dir, ent.name, m.main || 'index.js');
        if (!m.main && typeof m.probeCmd === 'string') { main = null; mods.set(name, () => probeCommand(m.probeCmd)); continue; }  // 纯命令插件
      } catch { continue; }
    } else if (ent.name.endsWith('.js')) { name = ent.name.replace(/\.js$/, ''); if (!allowed.has(name)) continue; main = path.join(dir, ent.name); }
    else continue;
    try { const mod = require(main); if (typeof mod.probe === 'function') mods.set(name, mod.probe); }
    catch (e) { console.error('[plugin-host] load fail:', name, e.message); }
  }
} catch (e) { console.error('[plugin-host] no plugin dir:', e.message); }
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim() || line.length > 1e6) continue;
    let req; try { req = JSON.parse(line); } catch { continue; }
    const fn = mods.get(req.plugin);
    Promise.resolve()
      .then(() => {
        if (typeof fn !== 'function') return Promise.reject(new Error('no probe export'));
        const ctx = Object.assign({}, req.args);
        const perms = Array.isArray(req.perms) ? req.perms.filter(x => x === 'ctx:env' || x === 'net' || x === 'fs:logs') : [];
        if (!perms.includes('ctx:env')) delete ctx.env;
        return fn(ctx);
      })
      .then(v => send({ id: req.id, ok: true, value: !!v }))
      .catch(e => send({ id: req.id, ok: false, error: String(e && e.message || e) }));
  }
});
function send(o) { process.stdout.write(JSON.stringify(o) + '\n'); }
console.error(`[plugin-host] ready, plugins: ${[...mods.keys()].join(', ') || '(none)'}`);
const { exec } = require('child_process');
function probeCommand(cmd) {
  return new Promise(resolve => {
    exec(cmd, { timeout: 8000, windowsHide: true }, (e) => resolve(!e || e.code === 0));
  });
}
