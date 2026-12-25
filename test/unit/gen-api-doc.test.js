const test = require('node:test');
const assert = require('node:assert');
const { parsePreload, buildApiDoc } = require('../../scripts/gen-api-doc.js');

const PRELOAD = [
  '  getData: () => ipcRenderer.invoke(\'data:get\'),',
  '  launchService: (serviceId, mode) => ipcRenderer.invoke(\'service:launch\', serviceId, mode),',
  '  e2eSeed: (p) => IS_E2E ? ipcRenderer.invoke(\'e2e:seed\', p) : Promise.resolve(null),',
  '  onLog: (cb) => ipcRenderer.on(\'service:log\', (e, x) => cb(x)),',
].join('\n');
const PARITY = '| `data:get` | ✅ | ✅ |\n| `service:launch` | ✅ | ⛔ |\n| `e2e:seed` | ✅ | ✅ |';

test('preload 解析：参数/通道正确，兼容条件 invoke 与事件', () => {
  const { rows, evs } = parsePreload(PRELOAD);
  assert.deepStrictEqual(rows, [
    { fn: 'getData', args: '', ch: 'data:get' },
    { fn: 'launchService', args: 'serviceId, mode', ch: 'service:launch' },
    { fn: 'e2eSeed', args: 'p', ch: 'e2e:seed' },
  ]);
  assert.deepStrictEqual(evs, [{ fn: 'onLog', ch: 'service:log' }]);
});

test('API 文档通道与状态正确（修复原空通道/全 ⛔ 失真）', () => {
  const { md, invoke, events } = buildApiDoc(PRELOAD, PARITY);
  assert.strictEqual(invoke, 3);
  assert.strictEqual(events, 1);
  assert.match(md, /\| `api\.getData\(\)` \| — \| `data:get` \| ✅ \|/);
  assert.match(md, /\| `api\.launchService\(serviceId, mode\)` \| serviceId, mode \| `service:launch` \| ✅ \|/);
  assert.match(md, /\| `api\.e2eSeed\(p\)` \| p \| `e2e:seed` \| ✅ \|/);
  assert.match(md, /\| `api\.onLog\(cb\)` \| `service:log` \|/);
});
