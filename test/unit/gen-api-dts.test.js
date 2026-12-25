/** [N112][R258] window.api TS 类型生成单测：参数/事件签名、计数与落盘产物同源一致 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildApiDts, tsParams } = require('../../scripts/gen-api-dts.js');

const ROOT = path.join(__dirname, '..', '..');
const PRELOAD = [
  '  getData: () => ipcRenderer.invoke(\'data:get\'),',
  '  launchService: (serviceId, mode) => ipcRenderer.invoke(\'service:launch\', serviceId, mode),',
  '  e2eSeed: (p) => IS_E2E ? ipcRenderer.invoke(\'e2e:seed\', p) : Promise.resolve(null),',
  '  onLog: (cb) => ipcRenderer.on(\'service:log\', (e, x) => cb(x)),',
].join('\n');
const PARITY = '| `data:get` | ✅ | ✅ |\n| `service:launch` | ✅ | ✅ |\n| `e2e:seed` | ✅ | ⛔ |';

test('buildApiDts: 生成接口/参数/事件签名与 parity 注释', () => {
  const r = buildApiDts(PRELOAD, PARITY);
  assert.equal(r.invoke, 3);
  assert.equal(r.events, 1);
  assert.match(r.dts, /export interface OpsDeckApi \{/);
  assert.match(r.dts, /getData\(\): Promise<any>;/);
  assert.match(r.dts, /launchService\(serviceId: any, mode: any\): Promise<any>;/);
  assert.match(r.dts, /通道 `data:get`（Electron ✅）/);
  assert.match(r.dts, /onLog\(cb: \(data: any\) => void\): \(\) => void;/);
  assert.match(r.dts, /事件 `service:log`/);
  assert.match(r.dts, /interface Window \{\s*api: OpsDeckApi;/);
  assert.equal(tsParams('a = 1, ...rest'), 'a: any, ...rest: any[]');
  assert.equal(tsParams(''), '');
});

test('sdk/lsm-api.d.ts 与 preload.js + parity 同源且计数一致', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const parityPath = path.join(ROOT, 'docs', '09-parity.md');
  if (!fs.existsSync(parityPath)) {   /* [N128] 公开代码镜像不含 docs/：降级为计数与产物存在断言，本地仍完整同源校验 */
    const r = buildApiDts(preload, '');
    assert.equal(r.invoke, 121);
    assert.equal(r.events, 15);
    const onDisk = fs.readFileSync(path.join(ROOT, 'sdk', 'lsm-api.d.ts'), 'utf8');
    assert.match(onDisk, /export interface OpsDeckApi \{/);
    assert.match(onDisk, /  getData\(\): Promise<any>;/);
    return;
  }
  const parity = fs.readFileSync(parityPath, 'utf8');
  const { dts, invoke, events } = buildApiDts(preload, parity);
  assert.equal(invoke, 121);
  assert.equal(events, 15);
  const onDisk = fs.readFileSync(path.join(ROOT, 'sdk', 'lsm-api.d.ts'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(onDisk, dts, 'sdk/lsm-api.d.ts 需由 node scripts/gen-api-dts.js 重新生成');
});
