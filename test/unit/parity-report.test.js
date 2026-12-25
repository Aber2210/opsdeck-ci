/** [N76] parity-report 语义扫描解析回归：preload/bridge 注释与对象切分、Rust 注册表/桩判定。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { preloadMap, bridgeMap, scanRust } = require('../../scripts/parity-report.js');

test('preloadMap：块注释尾随不吞掉下一条目，invoke/event/local 分类正确', () => {
  const src = `contextBridge.exposeInMainWorld('api', {
  getData: () => ipcRenderer.invoke('data:get'),
  migrated: () => ipcRenderer.invoke('vault:migrate'),   /* [S-11] 尾随注释 */
  syncPush: () => ipcRenderer.invoke('sync:push'),
  onStatus: (cb) => { ipcRenderer.on('service:status', cb); },
  localOnly: (x) => Promise.resolve(x),
  ftsFedSearch: (p) => ipcRenderer.invoke('fts:fedSearch', p),
});`;
  const pm = preloadMap(src);
  assert.deepEqual(pm.getData, { kind: 'invoke', channel: 'data:get' });
  assert.deepEqual(pm.syncPush, { kind: 'invoke', channel: 'sync:push' });
  assert.deepEqual(pm.ftsFedSearch, { kind: 'invoke', channel: 'fts:fedSearch' });
  assert.deepEqual(pm.onStatus, { kind: 'event', event: 'service:status' });
  assert.deepEqual(pm.localOnly, { kind: 'local' });
});

test('bridgeMap：window.api 对象与 A.* 赋值均解析，注释不破坏条目', () => {
  const src = `/* header */
const A = {};
window.api = {
  syncPush: () => invoke('sync_push'),
  onStatus: (cb) => ev('service:status'),
  localOnly: (x) => Promise.resolve(x),
};
A.ftsFedSearch = (p) => invoke('fts_fed_search', { p });
A.alias = () => invoke('alias_cmd');   // line comment
`;
  const bm = bridgeMap(src);
  assert.deepEqual(bm.syncPush, { kind: 'invoke', command: 'sync_push' });
  assert.deepEqual(bm.ftsFedSearch, { kind: 'invoke', command: 'fts_fed_search' });
  assert.deepEqual(bm.alias, { kind: 'invoke', command: 'alias_cmd' });
  assert.deepEqual(bm.onStatus, { kind: 'event', event: 'service:status' });
  assert.deepEqual(bm.localOnly, { kind: 'local' });
});

test('scanRust：解析 generate_handler 注册表并识别真实体/桩体', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-rust-'));
  try {
    fs.writeFileSync(path.join(dir, 'main.rs'), `fn main() { tauri::Builder::default().invoke_handler(tauri::generate_handler![
      commands::real_cmd, extra::stub_cmd, extra::todo_cmd, extra::missing_fn
    ]); }`);
    fs.writeFileSync(path.join(dir, 'commands.rs'), `pub fn real_cmd() -> Value {
  let _ = app.emit("service:status", json!({}));
  util::emit_value(&app, "cred:events", json!([]));
  json!({"ok": true})
}`);
    fs.writeFileSync(path.join(dir, 'extra.rs'), `pub fn stub_cmd() -> Value { stub_v2() }
pub fn todo_cmd() { todo!() }`);
    const r = scanRust(dir);
    assert.equal(r.registered.get('real_cmd'), 'commands');
    assert.equal(r.registered.get('stub_cmd'), 'extra');
    assert.equal(r.isStub('commands', 'real_cmd'), 'ok');
    assert.equal(r.isStub('extra', 'stub_cmd'), 'stub');
    assert.equal(r.isStub('extra', 'todo_cmd'), 'stub');
    assert.equal(r.isStub('extra', 'missing_fn'), 'missing');
    assert.ok(r.emitted.has('service:status'));
    assert.ok(r.emitted.has('cred:events'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
