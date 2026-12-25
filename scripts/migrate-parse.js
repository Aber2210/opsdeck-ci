#!/usr/bin/env node
/** [v9] 迁移解析器（在 ELECTRON_RUN_AS_NODE 子进程运行）：pm2-jlist|pm2-dump|pm2-ecosystem|compose|k8s|launchd|win-service|nomad-json|systemd|supervisor
 *  输出 JSON：{ok, items:[{name,cwd,cmd,type,port,source}]} */
const fs = require('fs'), path = require('path'), cp = require('child_process');
const { parseIni, parseComposeText, parseK8sText, parseLaunchd, parseScQc, parseNomad } = require('./migrate-lib.js');
const [kind, arg] = process.argv.slice(2);
const out = [];
const push = (name, cwd, cmd, type, port, source) => { if (name && cwd && cmd) out.push({ name: String(name).slice(0, 60), cwd, cmd, type, port: port || null, source }); };
try {
  if (kind === 'pm2-jlist') {
    const r = cp.spawnSync('pm2', ['jlist'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (r.status !== 0) throw new Error('pm2 jlist failed');
    for (const p of JSON.parse(r.stdout)) {
      const e = p.pm2_env || {};
      const interp = String(e.exec_interpreter || 'node').toLowerCase();
      const cmd = interp.includes('python') ? `python ${p.script || e.pm_exec_path || ''}`.trim()
        : `node ${p.script || e.pm_exec_path || ''}`.trim();
      push(p.name, e.pm_cwd || process.cwd(), cmd, 'generic', null, 'pm2');
    }
  } else if (kind === 'pm2-dump' || kind === 'pm2-ecosystem') {
    const file = path.resolve(arg);
    const r = cp.spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(require(process.argv[1]).apps||require(process.argv[1])||[]))', file],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, env: process.env });
    if (r.status !== 0) throw new Error(String(r.stderr || 'parse failed').slice(0, 200));
    for (const a of JSON.parse(r.stdout)) {
      const script = a.script || '';
      const interp = String(a.interpreter || (String(script).endsWith('.py') ? 'python' : 'node'));
      push(a.name || path.basename(script || 'pm2'), a.cwd || path.dirname(file), `${interp} ${script}`.trim(), 'generic', null, 'pm2');
    }
  } else if (kind === 'compose') {
    const file = path.resolve(arg);
    for (const s of parseComposeText(fs.readFileSync(file, 'utf8'), path.dirname(file)))
      push(s.name, s.cwd, `docker compose up -d ${s.name.includes(' ') ? '' : s.name}`.trim(), 'docker', s.port, 'compose');
  } else if (kind === 'k8s') {
    const p = path.resolve(arg);
    const st = fs.statSync(p);
    const files = st.isDirectory() ? fs.readdirSync(p).filter(f => /\.(ya?ml)$/i.test(f)).map(f => path.join(p, f)) : [p];
    for (const f of files) for (const it of parseK8sText(fs.readFileSync(f, 'utf8'), path.dirname(f)))
      push(it.name, it.cwd, it.cmd, 'generic', it.port, 'k8s');
  } else if (kind === 'launchd') {
    const p = path.resolve(arg);
    const files = fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter(f => f.endsWith('.plist')).map(f => path.join(p, f)) : [p];
    for (const f of files) { const l = parseLaunchd(fs.readFileSync(f, 'utf8')); if (l.cmd) push(l.name, l.cwd || path.dirname(f), l.cmd, 'generic', null, 'launchd'); }
  } else if (kind === 'win-service') {
    for (const name of String(arg || '').split(/[\s,]+/).filter(Boolean)) {
      const r = cp.spawnSync('sc', ['qc', name], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      const s = parseScQc(String(r.stdout || ''));
      if (s) push(s.name, null, s.cmd, 'generic', null, 'win-service');
    }
  } else if (kind === 'nomad-json') {
    const obj = JSON.parse(fs.readFileSync(path.resolve(arg), 'utf8'));
    for (const it of parseNomad(obj, path.dirname(path.resolve(arg)))) push(it.name, it.cwd, it.cmd, 'generic', null, 'nomad');
  } else if (kind === 'systemd') {
    const dir = path.resolve(arg);
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.service'))) {
      const sec = parseIni(fs.readFileSync(path.join(dir, f), 'utf8'));
      const svc = sec.Service || {}, unit = sec.Unit || {};
      if (svc.ExecStart) push(unit.Description || f.replace(/\.service$/, ''), svc.WorkingDirectory || '/', svc.ExecStart, 'generic', null, 'systemd');
    }
  } else if (kind === 'supervisor') {
    const sec = parseIni(fs.readFileSync(path.resolve(arg), 'utf8'));
    for (const [k, v] of Object.entries(sec)) {
      if (k.startsWith('program:') && v.command)
        push(k.slice(8) || 'sup', v.directory || path.dirname(path.resolve(arg)), v.command, 'generic', null, 'supervisor');
    }
  } else throw new Error('unknown kind: ' + kind);
  console.log(JSON.stringify({ ok: true, items: out }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 300) }));
  process.exit(0);
}
