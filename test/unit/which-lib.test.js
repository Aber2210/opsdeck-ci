/** [N125] PATH 探测缓存单测：scripts/which-lib.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWhichSync } = require('../../scripts/which-lib.js');

test('whichSync：按平台调用 where/which 并取首个非空行', () => {
  const calls = [];
  const which = createWhichSync({
    platform: 'win32',
    spawnSync: (cmd, args, opts) => {
      calls.push([cmd, args, opts]);
      return { status: 0, stdout: '\r\nC:\\Git\\git.exe\r\nC:\\Other\\git.exe\r\n' };
    },
  });
  assert.equal(which('git'), 'C:\\Git\\git.exe');
  assert.deepEqual(calls, [['where', ['git'], { encoding: 'utf8', windowsHide: true }]]);

  const lynx = [];
  const whichUnix = createWhichSync({ platform: 'linux', spawnSync: (cmd, args) => { lynx.push([cmd, args]); return { status: 0, stdout: '/usr/bin/gh\n' }; } });
  assert.equal(whichUnix('gh'), '/usr/bin/gh');
  assert.deepEqual(lynx, [['which', ['gh']]]);
});

test('whichSync：命中缓存（同 exe 仅探测一次），缺失/异常返回 null 且缓存', () => {
  let n = 0;
  const which = createWhichSync({
    platform: 'linux',
    spawnSync: (cmd, args) => {
      n++;
      if (args[0] === 'boom') throw new Error('spawn failed');
      if (args[0] === 'missing') return { status: 1, stdout: '' };
      return { status: 0, stdout: '  \n/bin/tool\n' };
    },
  });
  assert.equal(which('tool'), '/bin/tool');
  assert.equal(which('tool'), '/bin/tool');
  assert.equal(n, 1);
  assert.equal(which('missing'), null);
  assert.equal(which('missing'), null);
  assert.equal(which('boom'), null);
  assert.equal(which('boom'), null);
  assert.equal(n, 3);
});
