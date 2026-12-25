#!/usr/bin/env node
/* global WebSocket */
/** [batch-2/F2-33~35] Tauri 运行时 CDP 门禁（防回归：N-2 内嵌瞬死 / N-3 LAN auth 错位 / A-06 掩码 / R3-A-09 vault 状态 / R3-A-08 死路由）。
 *  激活：LSM_TAURI_CDP_E2E=1 且 src-tauri/target/{debug,release}/lsm(.exe) 已构建（tauri:build/dev 产物）。
 *  原理：以 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port 起 lsm.exe，
 *  经 CDP 驱动渲染层点击启动/停止，REST /api/v1/status、LAN 页、window.api 三通道断言。
 *  userData（%APPDATA%/com.lsm.app）先备份后恢复；端口冲突或二进制缺失则 SKIP。
 *  运行：LSM_TAURI_CDP_E2E=1 node --test test/e2e/tauri-runtime-cdp.test.js */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os'), crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const { specActive, specSkipReason } = require('./runtime-select.js');
const HAS = specActive(process.env, 'tauri-cdp');
const ROOT = path.resolve(__dirname, '..', '..');
const BIN = ['src-tauri/target/debug/lsm.exe', 'src-tauri/target/release/lsm.exe', 'src-tauri/target/debug/lsm', 'src-tauri/target/release/lsm']
  .map(rel => path.join(ROOT, rel)).find(p => fs.existsSync(p));
const CDP_PORT = 9333, API_PORT = 9929, LAN_PORT = 9928;
const SVC_ID = 'e2e-cdp-0000-0000-000000000000';
const API_TOKEN = 'e2e-cdp-token-0001';
const LAN_TOKEN = 'e2ecdb0001';   /* 仅十六进制字符（LAN 路由正则 [0-9a-f]+） */
const UD = path.join(os.homedir(), 'AppData', 'Roaming', 'com.lsm.app');
const SEED = { version: 9, services: [], terminals: [], settings: {}, lastRunning: [], profiles: [], workspaces: [], templates: [], history: [], pluginPins: {}, alertHistory: [], audit: [], fedProfiles: [], syncQueue: [], agentProposals: [] };
const now = Date.now();
SEED.services = [{
  id: SVC_ID, name: 'e2e-cdp', path: os.tmpdir(), type: 'generic', color: '', note: 'e2e',
  commands: [{ id: crypto.randomUUID(), name: 'marker', cmd: `ping -n 60 127.0.0.60`, cmdType: 'generic', terminalId: '', enabled: true, exec: 'and' }],
  pinned: false, archived: false, tags: [], openUrl: '', dependsOn: [],
  health: { type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' },
  autoRestart: { enabled: false, maxRetries: 3, backoffSec: 5 },
  env: [], host: 'local', remote: { sshUser: '', sshHost: '', sshPort: 22, path: '' }, graph: null,
  createdAt: now, updatedAt: now,
}];
SEED.settings = { wizardDone: true, launchMode: 'embedded', language: 'zh-CN',
  api: { enabled: true, port: API_PORT, token: API_TOKEN },
  federation: { id: '', name: '', manual: [], guard: true, discoverable: false },
  metrics: { enabled: false, port: 9927, token: '' },
  lan: { enabled: true, port: LAN_PORT, token: LAN_TOKEN, ops: true },
  crash: { enabled: false, endpoint: '' } };

test.skip(!HAS, specSkipReason(process.env, 'tauri-cdp') + '（需构建产物与桌面会话，docs/14 实验位）');
test.skip(!HAS || !BIN, '未找到 lsm 构建产物：先 npm run tauri:build 或 cargo build');

const req = (u, { method = 'GET', headers = {} } = {}) => new Promise(res => {
  const r = http.request(u, { method, headers }, rs => { let b = ''; rs.on('data', d => b += d); rs.on('end', () => res({ code: rs.statusCode, body: b })); });
  r.on('error', e => res({ code: 0, body: 'ERR:' + e.message })); r.end();
});
const authed = u => req(u, { headers: { Authorization: 'Bearer ' + API_TOKEN } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const markerCount = () => {
  try {
    const o = execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | Where-Object { $_.CommandLine -match '127\\.0\\.0\\.60' } | Measure-Object | Select-Object -ExpandProperty Count"], { encoding: 'utf8' });
    return parseInt(o.trim(), 10) || 0;
  } catch { return -1; }
};

let cdpSeq = 0, cdpPending = new Map(), cdpWs = null;
async function cdpEval(expr) {
  const id = ++cdpSeq;
  const r = await Promise.race([
    new Promise(res => { cdpPending.set(id, res); cdpWs.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } })); }),
    new Promise(res => setTimeout(() => res({ timeout: true }), 15000)),
  ]);
  if (r.timeout) throw new Error('CDP evaluate timeout');
  if (r.result?.exceptionDetails) throw new Error('page exception: ' + (r.result.exceptionDetails.exception?.description || '').slice(0, 120));
  return r.result?.result?.value;
}

test('tauri 运行时：内嵌启停无残留 + LAN auth/路由 + data_get 掩码 + vault 状态 + open_path 白名单', { skip: !HAS || !BIN }, async t => {
  /* userData 备份/恢复：测试种子不得破坏真实数据 */
  const bak = UD + '.e2e-bak-' + Date.now();
  const hadReal = fs.existsSync(path.join(UD, 'data.json'));
  if (hadReal) fs.cpSync(UD, bak, { recursive: true });   /* [delta-5/确认席] 备份必须真实创建——原实现只声明路径，rmSync(UD) 会先毁真实数据、恢复 ENOENT */
  t.after(() => {
    try { execFileSync('taskkill', ['/IM', 'lsm.exe', '/F', '/T'], { stdio: 'ignore' }); } catch {}
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch {}
    if (hadReal) { fs.mkdirSync(UD, { recursive: true }); fs.cpSync(bak, UD, { recursive: true }); }
    try { fs.rmSync(bak, { recursive: true, force: true }); } catch {}
  });
  fs.mkdirSync(UD, { recursive: true });
  fs.writeFileSync(path.join(UD, 'data.json'), JSON.stringify(SEED, null, 2));

  const child = spawn(BIN, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}` },
    stdio: 'ignore', detached: false,
  });
  t.after(() => { try { child.kill(); } catch {} });
  /* 就绪：CDP 与 API 任一不可达即 fail fast */
  let targets = null;
  for (let i = 0; i < 25; i++) {
    await sleep(400);
    try { targets = JSON.parse((await req(`http://127.0.0.1:${CDP_PORT}/json/list`)).body); if (targets.some(x => x.type === 'page' && /tauri\.localhost/.test(x.url))) break; } catch {}
  }
  assert.ok(targets && targets.some(x => x.type === 'page' && /tauri\.localhost/.test(x.url)), 'CDP 未就绪（webview 未起）');
  const page = targets.find(x => x.type === 'page' && /tauri\.localhost/.test(x.url));
  cdpWs = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { cdpWs.onopen = res; cdpWs.onerror = rej; });
  cdpWs.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && cdpPending.has(m.id)) { cdpPending.get(m.id)(m); cdpPending.delete(m.id); } };
  /* 等待 SPA 渲染出目标卡片（数据经 IPC 加载后才有 DOM） */
  const waitFor = async (expr, ms = 20000) => {
    for (let i = 0; i < Math.ceil(ms / 500); i++) { await sleep(500); if (await cdpEval(`!!(${expr})`)) return true; }
    return false;
  };

  /* ① 内嵌启动：UI 点击 → REST running=1 → marker 进程在场（N-2：PtyMaster 保活，瞬死即此处红） */
  assert.ok(await waitFor(`document.querySelector('[data-action="launch"][data-id="${SVC_ID}"]')`), 'start 按钮未渲染（数据加载失败？）');
  await cdpEval(`(() => { const b = document.querySelector('[data-action="launch"][data-id="${SVC_ID}"]'); if (!b) throw new Error('no start btn'); b.click(); return 1; })()`);
  let running = 0;
  for (let i = 0; i < 20; i++) { await sleep(500); try { running = Object.keys(JSON.parse((await authed(`http://127.0.0.1:${API_PORT}/api/v1/status`)).body).running || {}).length; } catch {} if (running > 0) break; }
  assert.equal(running, 1, '内嵌启动失败（N-2 回归：pty 瞬死）');
  assert.ok(markerCount() >= 1, 'marker 进程未出现');

  /* ② 停止：pty_killer 终止整树（F2-02：pid=0 时 kill_tree 无效、残留即此处红） */
  assert.ok(await waitFor(`document.querySelector('[data-action="stop"][data-id="${SVC_ID}"]')`), 'stop 按钮未出现（启动未生效）');
  await cdpEval(`(() => { const b = document.querySelector('[data-action="stop"][data-id="${SVC_ID}"]'); if (!b) throw new Error('no stop btn'); b.click(); return 1; })()`);
  let markers = -1;
  for (let i = 0; i < 15; i++) { await sleep(600); markers = markerCount(); if (markers === 0) break; }
  assert.equal(markers, 0, '停止后 marker 进程残留（F2-02 回归）');
  const st = JSON.parse((await authed(`http://127.0.0.1:${API_PORT}/api/v1/status`)).body);
  assert.equal(Object.keys(st.running || {}).length, 0, '停止后 REST 仍报 running');

  /* ③ LAN 页 auth/路由（N-3：caps[0]=hex 才是令牌；修复前整页 403、api/status 恒 HTML） */
  const lanOk = await req(`http://127.0.0.1:${LAN_PORT}/t/${LAN_TOKEN}/api/status`);
  assert.equal(lanOk.code, 200, 'LAN 正确令牌应 200');
  assert.ok(lanOk.body.startsWith('{"ts"'), 'LAN api/status 应返回 JSON（A-08 死路由回归）');
  const lanBad = await req(`http://127.0.0.1:${LAN_PORT}/t/000000000000/api/status`);
  assert.equal(lanBad.code, 403, 'LAN 错误令牌应 403');

  /* ④ data_get 掩码（A-06：凭据不下发渲染层） */
  const masked = JSON.parse(await cdpEval('window.api.getData().then(d => JSON.stringify({ a: d.settings.api.token, l: d.settings.lan.token }))'));
  assert.equal(masked.a, '', 'settings.api.token 未掩码（A-06 回归）');
  assert.equal(masked.l, '', 'settings.lan.token 未掩码（A-06 回归）');

  /* ⑤ vault 状态真实回传（R3-A-09：修复前硬编码 locked） */
  await cdpEval('window.api.vaultSetup("e2e-cdp-pass")');
  await cdpEval('window.api.vaultUnlock("e2e-cdp-pass")');
  await cdpEval('window.api.vaultSetSecret("E2EKEY", "v")');
  const vault = JSON.parse(await cdpEval('window.api.getData().then(d => JSON.stringify(d.vault))'));
  assert.equal(vault.initialized, true, 'vault.initialized 应为 true');
  assert.equal(vault.unlocked, true, 'vault.unlocked 应为 true（解锁后）');
  assert.ok((vault.names || []).includes('E2EKEY'), 'vault.names 应含 E2EKEY');
  await cdpEval('window.api.vaultLock()');
  const vaultLocked = JSON.parse(await cdpEval('window.api.getData().then(d => JSON.stringify(d.vault))'));
  assert.equal(vaultLocked.unlocked, false, '锁定后 unlocked 应为 false');

  /* ⑥ open_path 白名单（R3-A-07：可执行扩展与白名单外目录拒绝） */
  const rej1 = JSON.parse(await cdpEval('window.api.openPath("C:\\\\Windows\\\\System32\\\\cmd.exe").then(JSON.stringify)'));
  const rej2 = JSON.parse(await cdpEval('window.api.openPath("C:\\\\Windows\\\\System32").then(JSON.stringify)'));
  assert.equal(rej1.ok, false, '可执行文件应被拒');
  assert.equal(rej2.ok, false, '白名单外目录应被拒');
});
