/** [N52] 进程运行 / 依赖拓扑启动 / Docker 动作领域服务（自 main.js 迁出）：
 *  运行态表 running/exiting/urlState/urlTail、退出台账与自愈/崩溃通知联动、广播状态、
 *  本地 pty/legacy 与外部终端/WSL/SSH 启动、停止/级联/全部启停/嵌入式退出清理、URL 探测、
 *  Docker compose 动作与 pty 输入/尺寸。
 *  状态由服务持有并导出；进程/健康/指标/告警能力经 deps 注入（后置服务以延迟回调避免初始化环）。
 *  可选 spawnFn/platform/existsSync/homedir 供单测；IPC 注册仍留 main.js（P3 迁移）。 */
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { coercePort, toWslPath } = require('./util-lib.js');
const { buildScript } = require('./build-script-lib.js');
const { topoSortServices, depClosure } = require('./dep-lib.js');

function createProcessService(deps) {
  const {
    getDb, send, t, pushLog, rotateIfNeeded, sanitizeDeep,
    resolveEnvValue, whichSync, asQuote, ptyMod, vault,
    recordLaunch, recordExit, notifyEvent,
    evalEventAlerts, startHealth, stopHealth, waitReady, cancelAutoRestart, maybeAutoRestart,
    startMetrics, stopMetrics, getMetricsPrev, getMetricsHistory,
    spawnFn = (...a) => spawn(...a),
    platform = process.platform,
    existsSync = fs.existsSync,
    homedir = () => os.homedir(),
  } = deps;

  const running = new Map();
  const exiting = new Map();   /* [F-23] 手动停止在途：id→{token}（stopServiceById 先删 running，进程退出事件需兜底补记账） */
  const urlState = new Map();
  const urlTail = new Map();
  let tokenSeq = 0;

  function broadcastStatus() {
    const info = {};
    for (const [id, rec] of running) info[id] = { mode: rec.mode, startedAt: rec.startedAt, pid: rec.pid, terminalId: rec.terminalId, pty: !!rec.pty };
    send('service:status', info);
  }

  function childEnv(svc) {
    const env = Object.assign({}, process.env);
    env.PYTHONIOENCODING = 'utf-8';
    env.FORCE_COLOR = '1';
    if (svc && Array.isArray(svc.env)) for (const { key, value } of svc.env) if (key) env[key] = resolveEnvValue(value);
    return env;
  }

  function killTree(pid) {
    if (!pid) return;
    if (platform === 'win32') {
      /* 异步 taskkill：原 spawnSync 阻塞主进程停止/删除/退出路径；stdio ignore + unref 不持有事件循环 */
      try {
        const c = spawnFn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        c.on('error', () => {});
        if (c.unref) c.unref();
      } catch {}
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
      setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch {} }, 1500).unref?.();
    }
  }

  function onProcExit(id, token, code) {
    const rec = running.get(id);
    if (!rec || rec.token !== token) {
      /* [F-23] 手动停止（stopServiceById 已删 running）命中 exiting → 补 recordExit 后清除：
         原早退导致手动停止的启动历史 exitCode 恒 null */
      const ex = exiting.get(id);
      if (ex && ex.token === token) { exiting.delete(id); recordExit(id, code); broadcastStatus(); }
      return;
    }
    running.delete(id);
    recordExit(id, code);
    pushLog(id, 'system', t('log.exited', { code: code ?? 'null' }));
    const svc = getDb().services.find(s => s.id === id);
    if (svc && code != null && code !== 0 && !rec.manual) { notifyEvent('crash', svc, t('log.exited', { code })); evalEventAlerts('crash', svc); }
    stopHealth(id);
    getMetricsPrev().delete(id);
    getMetricsHistory().delete(id);
    broadcastStatus();
    if (!running.size) stopMetrics();
    if (!rec.manual && code != null && code !== 0) maybeAutoRestart(id, `exit ${code}`);
  }

  const CMD_TYPE_PREF = {
    npm: ['bash', 'powershell', 'pwsh', 'cmd', 'wt'],
    python: ['powershell', 'pwsh', 'cmd', 'bash', 'wt'],
    pwsh: ['pwsh', 'powershell', 'wt'], powershell: ['powershell', 'pwsh', 'wt'],
    bash: ['bash', 'wt', 'powershell', 'pwsh', 'cmd'],
    docker: ['bash', 'powershell', 'pwsh', 'cmd', 'wt'],
    generic: ['bash', 'powershell', 'pwsh', 'cmd', 'wt', 'other'],
  };
  function sniffCmdType(cmd) {
    const c = String(cmd || '').trim();
    if (/^(npm|npx|yarn|pnpm|bun|node|deno|nvm)\b/.test(c)) return 'npm';
    if (/^(python|python3|py|pip|pip3|uv|poetry|conda)\b/.test(c)) return 'python';
    if (/^pwsh\b/.test(c)) return 'pwsh';
    if (/^powershell\b/.test(c)) return 'powershell';
    if (/^(bash|sh|zsh|git)\b/.test(c)) return 'bash';
    if (/^(docker|docker-compose|podman|kubectl)\b/.test(c)) return 'docker';
    return 'generic';
  }
  function resolveTerminal(svc, cmds) {
    const db = getDb();
    if (!db.terminals.length) return null;
    const byId = id => db.terminals.find(x => x.id === id && x.path);
    for (const c of cmds) if (c.terminalId) { const t2 = byId(c.terminalId); if (t2) return t2; }
    const svcFallback = ({ node: 'npm', python: 'python', docker: 'docker' })[svc.type] || 'generic';
    const ordered = [];
    for (const ct of cmds.map(c => c.cmdType || sniffCmdType(c)))
      for (const tt of (CMD_TYPE_PREF[ct] || CMD_TYPE_PREF.generic)) if (!ordered.includes(tt)) ordered.push(tt);
    for (const tt of CMD_TYPE_PREF[svcFallback]) if (!ordered.includes(tt)) ordered.push(tt);
    for (const tt of ordered) { const t2 = db.terminals.find(x => x.type === tt && x.path); if (t2) return t2; }
    return db.terminals.find(x => x.isDefault) || db.terminals[0];
  }
  function findPowerShellExe() {
    const db = getDb();
    const tm = db.terminals.find(x => x.type === 'pwsh' && x.path) || db.terminals.find(x => x.type === 'powershell' && x.path);
    if (tm) return { exe: tm.path, ps7: tm.type === 'pwsh' };
    for (const [p, ps7] of [['C:\\Program Files\\PowerShell\\7\\pwsh.exe', true], ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', false]])
      if (existsSync(p)) return { exe: p, ps7 };
    return null;
  }
  function pickEmbeddedShell(cmds) {
    if (platform === 'win32') {
      if (cmds.some(c => c.exec === 'parallel')) { const ps = findPowerShellExe(); if (ps) return { kind: ps.ps7 ? 'ps7' : 'ps5', exe: ps.exe }; }
      return { kind: 'cmd' };
    }
    return { kind: 'bash' };
  }
  const psQuote = s => "'" + String(s).replace(/'/g, "''") + "'";
  const shQuote = s => "'" + String(s).replace(/'/g, `'\\''`) + "'";
  function remoteFull(svc, cmds, keepAlive) {
    const r = svc.remote || {};
    const dir = svc.host === 'wsl' ? (r.path || toWslPath(svc.path)) : (r.path || svc.path);
    const exports = (svc.env || []).map(({ key, value }) => `export ${key}=${shQuote(resolveEnvValue(value))}`).join(' && ');
    const script = buildScript(cmds, 'bash', { keepAlive });
    return `cd ${shQuote(dir)}${exports ? ' && ' + exports : ''} && ${script}`;
  }
  function spawnExternal(svc, script, terminal) {
    const opts = { cwd: svc.path, detached: true, stdio: 'ignore', windowsHide: false, env: childEnv(svc) };
    if (platform === 'win32') {
      let args;
      switch (terminal.type) {
        case 'bash': args = ['-l', '-c', `${script}; exec bash`]; break;
        case 'cmd':  args = ['/k', `chcp 65001>nul & ${script}`]; break;
        case 'wt':   args = ['-d', svc.path, 'cmd', '/k', `chcp 65001>nul & ${script}`]; break;
        default:     args = ['-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', `Set-Location -LiteralPath ${psQuote(svc.path)}; ${script}`];
      }
      const child = spawnFn(terminal.path, args, opts); child.unref(); return child;
    }
    if (platform === 'darwin') {
      const child = spawnFn('osascript', ['-e', `tell application "Terminal" to do script ${asQuote(`cd ${shQuote(svc.path)} && ${script}`)}`], opts);
      child.unref(); return child;
    }
    for (const [exe, argFn] of [
      ['gnome-terminal', c => ['--', 'bash', '-c', c]], ['konsole', c => ['-e', 'bash', '-c', c]],
      ['x-terminal-emulator', c => ['-e', 'bash', '-c', c]], ['xterm', c => ['-e', 'bash', '-c', c]],
    ]) if (whichSync(exe)) { try { const c = spawnFn(exe, argFn(`${script}; exec bash`), opts); c.unref(); return c; } catch {} }
    return spawnFn(process.env.SHELL || '/bin/bash', ['-lc', script], { cwd: svc.path, stdio: 'ignore', detached: true });
  }
  function spawnRemoteExternal(svc, full) {
    if (svc.host === 'wsl')
      return spawnFn('wsl.exe', ['-e', 'bash', '-lc', `${full}; exec bash`], { detached: true, stdio: 'ignore', windowsHide: false, env: childEnv() });
    const r = svc.remote || {};
    return spawnFn('ssh', ['-t', '-p', String(coercePort(r.sshPort, 22)),   /* [F-15] */ `${r.sshUser || ''}@${r.sshHost}`, full],
      { detached: true, stdio: 'ignore', windowsHide: false, env: childEnv() });
  }
  function startPtyService(svc, cmds) {
    const ptyOpts = { name: 'xterm-256color', cwd: svc.host === 'local' ? svc.path : homedir(), env: childEnv(svc), cols: 100, rows: 30 };
    if (svc.host === 'wsl') {
      const full = remoteFull(svc, cmds, false);
      return { proc: ptyMod.spawn('wsl.exe', ['-e', 'bash', '-lc', full], ptyOpts), script: full };
    }
    if (svc.host === 'ssh') {
      const r = svc.remote || {};
      const full = remoteFull(svc, cmds, false);
      return { proc: ptyMod.spawn('ssh', ['-t', '-p', String(coercePort(r.sshPort, 22)),   /* [F-15] */ `${r.sshUser || ''}@${r.sshHost}`, full], ptyOpts), script: full };
    }
    const shell = pickEmbeddedShell(cmds);
    let effCmds = cmds;
    if (shell.kind === 'cmd' && cmds.some(c => c.exec === 'parallel')) {
      /* [O-7] 与 startLegacyService 同语义：PowerShell 可用则切 PS 承载并行；缺失则并行→any 降级并日志明示 */
      const ps = findPowerShellExe();
      if (ps) shell = { kind: ps.ps7 ? 'ps7' : 'ps5', exe: ps.exe };
      else { effCmds = cmds.map(c => (c.exec === 'parallel' ? Object.assign({}, c, { exec: 'any' }) : c)); pushLog(svc.id, 'system', t('log.parallelDegrade')); }
    }
    const script = buildScript(effCmds, shell.kind === 'bash' ? 'bash' : shell.kind, { keepAlive: false });
    let proc;
    if (shell.kind === 'cmd') { proc = ptyMod.spawn('cmd.exe', [], ptyOpts); proc.write('chcp 65001>nul\r\n' + script + '\r\n'); }
    else if (shell.kind === 'ps5' || shell.kind === 'ps7') {
      proc = ptyMod.spawn(shell.exe, ['-NoLogo'], ptyOpts);
      proc.write(`[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\r\n${script}\r\n`);
    } else { proc = ptyMod.spawn(process.env.SHELL || '/bin/bash', ['-l'], ptyOpts); proc.write(script + '\n'); }
    return { proc, script };
  }
  function startLegacyService(svc, cmds) {
    if (svc.host !== 'local') {
      const full = remoteFull(svc, cmds, true);
      const file = svc.host === 'wsl' ? 'wsl.exe' : 'ssh';
      const r = svc.remote || {};
      const args = svc.host === 'wsl' ? ['-e', 'bash', '-lc', full] : ['-p', String(coercePort(r.sshPort, 22)), `${r.sshUser || ''}@${r.sshHost}`, full];   /* [F-15] */
      const child = spawnFn(file, args, { cwd: homedir(), env: childEnv(), windowsHide: true, detached: true });
      child.stdout.on('data', d => { pushLog(svc.id, 'stdout', d.toString('utf8')); detectUrls(svc.id, d.toString('utf8')); });
      child.stderr.on('data', d => pushLog(svc.id, 'stderr', d.toString('utf8')));
      child.on('error', err => pushLog(svc.id, 'system', t('log.procError', { msg: err.message })));
      return { proc: child, script: full };
    }
    let shell = pickEmbeddedShell(cmds);
    let effCmds = cmds;
    if (shell.kind === 'cmd' && cmds.some(c => c.exec === 'parallel')) {
      const ps = findPowerShellExe();
      if (ps) shell = { kind: ps.ps7 ? 'ps7' : 'ps5', exe: ps.exe };
      else {
        effCmds = cmds.map(c => (c.exec === 'parallel' ? Object.assign({}, c, { exec: 'any' }) : c));
        pushLog(svc.id, 'system', t('log.parallelDegrade'));
      }
    }
    const script = buildScript(effCmds, shell.kind === 'bash' ? 'bash' : shell.kind, { keepAlive: true });
    let file, args;
    if (shell.kind === 'cmd') { file = 'cmd.exe'; args = ['/d', '/s', '/c', `chcp 65001>nul & ${script}`]; }
    else if (shell.kind === 'ps5' || shell.kind === 'ps7') { file = shell.exe; args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]; }
    else { file = process.env.SHELL || '/bin/bash'; args = ['-lc', script]; }
    const child = spawnFn(file, args, { cwd: svc.path, env: childEnv(svc), windowsHide: true, detached: true });
    child.stdout.on('data', d => { pushLog(svc.id, 'stdout', d.toString('utf8')); detectUrls(svc.id, d.toString('utf8')); });
    child.stderr.on('data', d => pushLog(svc.id, 'stderr', d.toString('utf8')));
    child.on('error', err => pushLog(svc.id, 'system', t('log.procError', { msg: err.message })));
    return { proc: child, script };
  }
  function detectUrls(id, text) {
    let s = urlState.get(id);
    if (!s) { s = new Set(); urlState.set(id, s); }
    const buf = (urlTail.get(id) || '') + String(text);
    urlTail.set(id, buf.slice(-200));
    const ports = new Set();
    let m;
    const re1 = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(?!\d)/gi;
    while ((m = re1.exec(buf))) ports.add(m[1]);
    const re2 = /\b(?:on port|端口)\s*[:：]?\s*(\d{4,5})\b/gi;
    while ((m = re2.exec(buf))) ports.add(m[1]);
    let changed = false;
    for (const p of ports) { const u = 'http://localhost:' + p; if (!s.has(u)) { s.add(u); changed = true; } }
    if (changed) send('service:url', { serviceId: id, urls: [...s] });
  }
  function missingSecrets(svc) {
    const miss = new Set();
    for (const { value } of svc.env || []) {
      for (const mm of (String(value).match(/\$\{SECRET:([^}]+)\}/g) || [])) {
        const name = mm.slice(9, -1);
        if (!(vault.key && vault.data.secrets[name] != null)) miss.add(name);
      }
    }
    return [...miss];
  }
  function launchServiceById(serviceId, mode, terminalId) {
    const db = getDb();
    const svc = db.services.find(s => s.id === serviceId);
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    if (svc.archived) return { ok: false, error: t('err.archived') };
    if (running.has(serviceId)) return { ok: false, error: t('err.running') };
    const cmds = (svc.commands || []).filter(c => c && c.cmd && c.enabled !== false);
    if (!cmds.length) return { ok: false, error: t('err.noCmds') };
    if (svc.host === 'wsl' && platform !== 'win32') return { ok: false, error: t('err.wslWin') };
    if (svc.host === 'ssh' && !(svc.remote && svc.remote.sshHost)) return { ok: false, error: t('err.sshHost') };
    const useMode = (mode === 'external' || mode === 'embedded') ? mode : db.settings.launchMode;
    const token = ++tokenSeq;
    const miss = missingSecrets(svc);
    if (miss.length) pushLog(serviceId, 'system', t('log.secretMissing', { name: miss.join('、') }));
    urlState.set(serviceId, new Set()); urlTail.delete(serviceId);
    send('service:url', { serviceId, urls: [] });
    rotateIfNeeded(serviceId);
    cancelAutoRestart(serviceId);
    try {
      if (svc.host !== 'local') {
        const full = remoteFull(svc, cmds, useMode === 'external');
        pushLog(serviceId, 'system',
          `${svc.host === 'wsl' ? t('log.launchExtWsl') : t('log.launchExtSsh', { user: svc.remote.sshUser, host: svc.remote.sshHost })}\n  $ ${full}`);
        if (useMode === 'external') {
          const child = spawnRemoteExternal(svc, full);
          running.set(serviceId, { procs: [child], pid: child.pid, mode: 'external', pty: false, terminalId: null, startedAt: Date.now(), token, manual: false });
          const cb = code => onProcExit(serviceId, token, code);
          if (child.on) child.on('exit', cb);
          recordLaunch(serviceId, full, 'external');
        } else if (ptyMod) {
          const r = startPtyService(svc, cmds);
          pushLog(serviceId, 'system', `${t('log.launchEmbPty')}\n  $ ${r.script}`);
          r.proc.onData(d => { pushLog(serviceId, 'stdout', d); detectUrls(serviceId, d); send('pty:data', { serviceId, data: d }); });
          running.set(serviceId, { procs: [r.proc], pid: r.proc.pid, mode: 'embedded', pty: true, terminalId: null, startedAt: Date.now(), token, manual: false });
          r.proc.onExit(({ exitCode }) => onProcExit(serviceId, token, exitCode));
          recordLaunch(serviceId, r.script, 'embedded');
        } else return launchLegacy(svc, cmds, token);
      } else if (useMode === 'external') {
        const terminal = (terminalId && db.terminals.find(x => x.id === terminalId)) || resolveTerminal(svc, cmds);
        if (!terminal) return { ok: false, error: t('err.noTerminal') };
        const kind = terminal.type === 'bash' ? 'bash' : terminal.type === 'pwsh' ? 'ps7' : terminal.type === 'powershell' ? 'ps5' : 'cmd';
        const script = buildScript(cmds, kind, { keepAlive: true });
        pushLog(serviceId, 'system', `${t('log.launchExt', { term: terminal.name })}\n  $ ${script}\n  ⤷ ${svc.path}`);
        const child = spawnExternal(svc, script, terminal);
        running.set(serviceId, { procs: [child], pid: child.pid, mode: 'external', pty: false, terminalId: terminal.id, startedAt: Date.now(), token, manual: false });
        const cb = code => onProcExit(serviceId, token, code);
        if (child.on) child.on('exit', cb); else if (child.onExit) child.onExit(({ exitCode }) => cb(exitCode));
        recordLaunch(serviceId, script, 'external:' + terminal.name);
      } else if (ptyMod) {
        try {
          const r = startPtyService(svc, cmds);
          pushLog(serviceId, 'system', `${t('log.launchEmbPty')}\n  $ ${r.script}\n  ⤷ ${svc.path}`);
          r.proc.onData(d => { pushLog(serviceId, 'stdout', d); detectUrls(serviceId, d); send('pty:data', { serviceId, data: d }); });
          running.set(serviceId, { procs: [r.proc], pid: r.proc.pid, mode: 'embedded', pty: true, terminalId: null, startedAt: Date.now(), token, manual: false });
          r.proc.onExit(({ exitCode }) => onProcExit(serviceId, token, exitCode));
          recordLaunch(serviceId, r.script, 'embedded');
        } catch (err) {
          pushLog(serviceId, 'system', t('log.ptyFail', { msg: err.message }));
          return launchLegacy(svc, cmds, token);
        }
      } else return launchLegacy(svc, cmds, token);
    } catch (err) {
      pushLog(serviceId, 'system', t('log.launchFail', { msg: err.message }));
      return { ok: false, error: err.message };
    }
    broadcastStatus(); startMetrics(); startHealth(serviceId);
    const rec = running.get(serviceId);
    return { ok: true, pid: rec ? rec.pid : null, mode: useMode, pty: rec ? !!rec.pty : false };
  }
  function launchLegacy(svc, cmds, token) {
    const r = startLegacyService(svc, cmds);
    pushLog(svc.id, 'system', `${t('log.launchEmbLog')}\n  $ ${r.script}\n  ⤷ ${svc.host === 'local' ? svc.path : (svc.remote && svc.remote.path) || svc.path}`);
    running.set(svc.id, { procs: [r.proc], pid: r.proc.pid, mode: 'embedded', pty: false, terminalId: null, startedAt: Date.now(), token, manual: false });
    r.proc.on('exit', code => onProcExit(svc.id, token, code));
    recordLaunch(svc.id, r.script, 'embedded');
    broadcastStatus(); startMetrics(); startHealth(svc.id);
    return { ok: true, pid: r.proc.pid, mode: 'embedded', pty: false };
  }
  function stopServiceById(serviceId) {
    const rec = running.get(serviceId);
    if (!rec) return { ok: false, error: t('err.notRunning') };
    rec.manual = true;
    cancelAutoRestart(serviceId);
    pushLog(serviceId, 'system', t('log.stopping'));
    killTree(rec.pid);
    if (rec.pty) { try { rec.procs[0].kill(); } catch {} }
    else for (const p of rec.procs) { try { p.kill(); } catch {} }
    exiting.set(serviceId, { token: rec.token });   /* [F-23] running.delete 前登记：onProcExit 兜底补 recordExit */
    running.delete(serviceId);
    stopHealth(serviceId);
    getMetricsPrev().delete(serviceId);
    broadcastStatus();
    if (!running.size) stopMetrics();
    return { ok: true };
  }
  async function launchWithDeps(serviceId) {
    const db = getDb();
    const target = db.services.find(s => s.id === serviceId);
    if (!target) return { ok: false, error: t('err.svcNotFound') };
    const { order, cycle } = topoSortServices(depClosure(db.services, serviceId));
    if (cycle) return { ok: false, error: t('err.cycle') };
    for (const id of order) {
      if (id === serviceId) continue;
      const dep = db.services.find(s => s.id === id);
      if (running.has(id)) { pushLog(serviceId, 'system', t('log.depSkip', { name: dep.name })); continue; }
      const r = launchServiceById(id);
      if (!r.ok) { pushLog(serviceId, 'system', t('log.depFail', { name: dep.name, msg: r.error || '' })); continue; }
      if (dep.health && dep.health.type !== 'none') {
        pushLog(serviceId, 'system', t('log.depWaitReady', { name: dep.name }));
        const okReady = await waitReady(id, Math.max(10, Number(dep.health.timeout) || 120) * 1000);
        if (!okReady) pushLog(serviceId, 'system', t('log.depReadyTimeout', { name: dep.name }));
      }
    }
    return launchServiceById(serviceId);
  }
  function cascadeStop(id) {
    const db = getDb();
    const dependents = new Set();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop();
      for (const s of db.services)
        if ((s.dependsOn || []).includes(cur) && running.has(s.id) && !dependents.has(s.id)) { dependents.add(s.id); stack.push(s.id); }
    }
    const list = [id, ...dependents];
    const { order } = topoSortServices(db.services.filter(s => list.includes(s.id)));
    for (const sid of order.slice().reverse()) if (running.has(sid)) stopServiceById(sid);
    return [...dependents];
  }
  function startAllRunning() {
    const db = getDb();
    for (const s of db.services) {
      if (s.archived || running.has(s.id)) continue;
      if (!(s.commands || []).some(c => c && c.cmd && c.enabled !== false)) continue;
      launchServiceById(s.id);
    }
  }
  function stopAllRunning() {
    const db = getDb();
    const { order } = topoSortServices(db.services.filter(s => !s.archived));
    for (const id of order.slice().reverse()) if (running.has(id)) stopServiceById(id);
  }
  function stopAllEmbedded() {
    const db = getDb();
    if (!(db.settings || {}).stopEmbeddedOnQuit) return;
    for (const [id, rec] of [...running]) {
      if (rec.mode !== 'embedded' || !rec.pid) continue;
      rec.manual = true;
      cancelAutoRestart(id);
      killTree(rec.pid);
      running.delete(id);
    }
  }
  /* ==================== pty 输入/尺寸 / Docker ==================== */
  function ptyWrite(p) {
    const { serviceId, data } = p || {};
    const rec = running.get(serviceId);
    if (!rec || !rec.pty) return { ok: false };
    try { rec.procs[0].write(String(data)); return { ok: true }; } catch { return { ok: false }; }
  }
  function ptyResize(p) {
    const { serviceId, cols, rows } = p || {};
    const rec = running.get(serviceId);
    if (!rec || !rec.pty) return { ok: false };
    try { rec.procs[0].resize(cols, rows); } catch {}
    return { ok: true };
  }
  function dockerAction(p) {
    const db = getDb();
    const { serviceId, action } = p || {};
    const svc = db.services.find(s => s.id === serviceId);
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    const map = { up: 'docker compose up -d', down: 'docker compose down', restart: 'docker compose restart', logs: 'docker compose logs -f --tail=200' };
    const cmd = map[action];
    if (!cmd) return { ok: false, error: 'unknown action' };
    pushLog(serviceId, 'system', t('log.docker', { cmd }));
    const file = platform === 'win32' ? 'cmd.exe' : 'bash';
    const args = platform === 'win32' ? ['/d', '/c', `chcp 65001>nul & ${cmd}`] : ['-lc', cmd];
    const child = spawnFn(file, args, { cwd: svc.path, env: childEnv(), windowsHide: true });
    child.stdout.on('data', d => pushLog(serviceId, 'stdout', d.toString('utf8')));
    child.stderr.on('data', d => pushLog(serviceId, 'stderr', d.toString('utf8')));
    child.on('error', err => pushLog(serviceId, 'system', t('log.procError', { msg: err.message })));
    return { ok: true };
  }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('service:launch', (e, payload) => {
      const p = sanitizeDeep(payload) || {};
      if (p.withDeps) return launchWithDeps(p.serviceId);
      return launchServiceById(p.serviceId, p.mode, p.terminalId);
    });
    ipcHandle('service:stop', (e, serviceId) => stopServiceById(String(serviceId)));
    ipcHandle('service:stopCascade', (e, p) => ({ ok: true, stopped: cascadeStop(String((p || {}).id)) }));
    ipcHandle('pty:write', (e, p) => ptyWrite(p));
    ipcHandle('pty:resize', (e, p) => ptyResize(p));
    ipcHandle('docker:action', (e, p) => dockerAction(p));
  }

  return {
    running, exiting, urlState, urlTail,
    broadcastStatus, childEnv, killTree, detectUrls,
    launchServiceById, stopServiceById, launchWithDeps, cascadeStop,
    startAllRunning, stopAllRunning, stopAllEmbedded,
    ptyWrite, ptyResize, dockerAction, registerIpc,
  };
}

module.exports = { createProcessService };
