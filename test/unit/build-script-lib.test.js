/** [N30] buildScript 单测：bash/cmd/ps5/ps7 编排语义（自 main.js 迁出后的回归锁） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildScript } = require('../../scripts/build-script-lib.js');

test('buildScript: bash 串联与 keepAlive', () => {
  const s = buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'any' }, { cmd: 'c', exec: 'parallel' }], 'bash', { keepAlive: true });
  assert.equal(s, 'a && b; (c) & wait');
  assert.equal(buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'and' }], 'bash'), 'a && b');
});

test('buildScript: 并行后接串行分隔与邻接并行', () => {
  assert.equal(buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'bash', {}), 'a && (b) & wait && c');
  assert.equal(buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'cmd', {}), 'start "" /b cmd /c "a" & start "" /b cmd /c "b" & c');
  assert.equal(buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }, { cmd: 'c', exec: 'and' }], 'bash', {}), '(a) & (b) & wait && c');
  assert.equal(buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }], 'bash', { keepAlive: true }), '(a) & (b) & wait');
});

test('buildScript: 空/禁用命令过滤', () => {
  assert.equal(buildScript([], 'bash'), '');
  assert.equal(buildScript([{ cmd: '  ', exec: 'and' }, { cmd: 'x', exec: 'and', enabled: false }], 'bash'), '');
});

test('buildScript: ps5 并行块与平台注入', () => {
  const s = buildScript([{ cmd: "echo 'q'", exec: 'parallel' }], 'ps5', { platform: 'linux' });
  assert.equal(s, `$lsmp0 = Start-Process -NoNewWindow -PassThru -FilePath "bash" -ArgumentList '-c', 'echo ''q'''; Wait-Process -Id $lsmp0.Id`);
  const w = buildScript([{ cmd: 'a', exec: 'parallel' }, { cmd: 'b', exec: 'parallel' }], 'ps5', { platform: 'win32' });
  assert.equal(w, `$lsmp0 = Start-Process -NoNewWindow -PassThru -FilePath "cmd" -ArgumentList '/c', 'a'; $lsmp1 = Start-Process -NoNewWindow -PassThru -FilePath "cmd" -ArgumentList '/c', 'b'; Wait-Process -Id $lsmp0.Id,$lsmp1.Id`);
  assert.equal(buildScript([{ cmd: 'a', exec: 'and' }, { cmd: 'b', exec: 'and' }], 'ps5', { platform: 'linux' }), 'a; b');
});
