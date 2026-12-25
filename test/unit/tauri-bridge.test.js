const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'tauri-bridge.js'), 'utf8');

function mountBridge(opts = {}) {
  const dispatched = [], hits = [], invokes = [], listens = [];
  class FakeEvent {
    constructor(type, init = {}) { this.type = type; this.bubbles = !!init.bubbles; this.cancelable = !!init.cancelable; this.defaultPrevented = false; }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this._stopped = true; }
  }
  class FakeFile { constructor(parts, name) { this.name = name; this.type = ''; this.size = 0; } }
  const target = { dispatchEvent(ev) { dispatched.push(ev); return true; } };
  const doc = {
    body: target, documentElement: target,
    elementFromPoint(x, y) { hits.push([x, y]); return opts.noTarget ? null : target; },
  };
  let dragHandler = null;
  const tauri = {
    core: {
      invoke: async (cmd, args) => { invokes.push({ cmd, args }); return {}; },
      convertFileSrc: (p) => 'asset://' + p,
    },
    event: { listen: async (name, cb) => { listens.push(name); return () => {}; } },
    webview: opts.noWebview ? undefined : {
      getCurrentWebview: () => ({
        onDragDropEvent: (cb) => { dragHandler = cb; return Promise.resolve(() => {}); },
      }),
    },
  };
  const win = { __TAURI__: tauri, devicePixelRatio: opts.dpr || 1, document: doc };
  const ctx = { window: win, document: doc, Event: FakeEvent, File: FakeFile, WeakMap, Promise, console };
  vm.runInNewContext(bridgeSrc, ctx);
  return {
    win, dispatched, hits, invokes, listens,
    call: (payload) => {
      assert.equal(typeof dragHandler, 'function');
      dragHandler({ payload });
    },
  };
}

test('tauri-bridge：原生拖拽转 DOM 事件并经 getPathForFile 返回绝对路径', () => {
  const b = mountBridge({ dpr: 2 });
  assert.equal(b.win.api.getPathForFile({ name: 'untracked' }), null);
  b.call({ type: 'enter', paths: ['C:\\work\\proj-a', '/tmp/proj-b'], position: { x: 200, y: 100 } });
  b.call({ type: 'over', paths: ['C:\\work\\proj-a'], position: { x: 220, y: 120 } });
  b.call({ type: 'drop', paths: ['C:\\work\\proj-a', '/tmp/proj-b'], position: { x: 220, y: 120 } });
  assert.deepEqual(b.dispatched.map(e => e.type), ['dragenter', 'dragover', 'drop', 'dragleave']);
  const drop = b.dispatched.find(e => e.type === 'drop');
  assert.ok(drop.dataTransfer.types.includes('Files'));
  assert.equal(drop.dataTransfer.files.length, 2);
  assert.equal(drop.dataTransfer.files[0].name, 'proj-a');
  assert.equal(drop.dataTransfer.files[1].name, 'proj-b');
  assert.equal(b.win.api.getPathForFile(drop.dataTransfer.files[0]), 'C:\\work\\proj-a');
  assert.equal(b.win.api.getPathForFile(drop.dataTransfer.files[1]), '/tmp/proj-b');
  assert.equal(b.win.api.getPathForFile(drop.dataTransfer.files[0]), 'C:\\work\\proj-a');
  assert.deepEqual(b.hits[0], [100, 50]);
  assert.equal(drop.clientX, 110);
  assert.equal(drop.clientY, 60);
});

test('tauri-bridge：无 webview drag-drop API 时优雅降级且基础桥接仍可用', async () => {
  const b = mountBridge({ noWebview: true });
  assert.equal(b.win.api.getPathForFile({}), null);
  await b.win.api.getI18n();
  assert.equal(b.invokes[0].cmd, 'i18n_get');
  assert.equal(b.win.__lsmFileUrl('C:\\x'), 'asset://C:\\x');
});
