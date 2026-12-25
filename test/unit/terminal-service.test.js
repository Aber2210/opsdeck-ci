/** [N40] 终端管理领域服务单测：scripts/terminal-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalService } = require('../../scripts/terminal-service.js');

function mk(overrides = {}) {
  const db = { terminals: [], services: [] };
  let saves = 0, seq = 0;
  const calls = [];
  let unrefed = 0;
  const svc = createTerminalService(Object.assign({
    getDb: () => db,
    saveDb: () => { saves++; },
    uuid: () => `tid-${++seq}`,
    sanitizeDeep: x => (x && typeof x === 'object' ? JSON.parse(JSON.stringify(x)) : x),
    t: k => `t:${k}`,
    whichSync: () => null,
    asQuote: s => `"${s}"`,
    platform: 'linux',
    existsSync: () => false,
    homedir: () => '/home/u',
    spawnFn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref: () => { unrefed++; } }; },
  }, overrides));
  return { svc, db, calls, saves: () => saves, unrefed: () => unrefed };
}

test('scan: win32 预设+which/posix 候选探测、去重与默认终端', () => {
  const h = mk({
    platform: 'win32',
    existsSync: p => p === 'C:\\Program Files\\Git\\bin\\bash.exe' || p === 'C:\\Windows\\System32\\cmd.exe' || p === 'C:\\extra\\bash.exe',
    whichSync: e => (e === 'bash' ? 'C:\\extra\\bash.exe' : null),
  });
  const r = h.svc.scan();
  assert.equal(r.total, 2);
  assert.deepEqual(r.added.map(x => [x.name, x.type, x.path]), [
    ['Git Bash', 'bash', 'C:\\Program Files\\Git\\bin\\bash.exe'],
    ['CMD', 'cmd', 'C:\\Windows\\System32\\cmd.exe'],
  ]);
  assert.equal(h.db.terminals[0].isDefault, true);
  assert.equal(h.db.terminals[1].isDefault, false);
  assert.equal(h.saves(), 1);
  /* 二次扫描不重复添加 */
  const r2 = h.svc.scan();
  assert.deepEqual(r2.added, []);
  assert.equal(r2.total, 2);
  assert.equal(h.saves(), 2);
  /* posix 平台候选 */
  const h2 = mk({ platform: 'linux', existsSync: p => p === '/bin/bash' || p === '/usr/bin/pwsh' });
  const r3 = h2.svc.scan();
  assert.deepEqual(r3.added.map(x => [x.type, x.path]), [['bash', '/bin/bash'], ['pwsh', '/usr/bin/pwsh']]);
  assert.equal(h2.db.terminals.filter(x => x.isDefault).length, 1);
});

test('save: 参数校验、新建默认/类型、更新合并与默认唯一性', () => {
  const h = mk();
  assert.deepEqual(h.svc.save({}), { ok: false, error: 't:tm.errName' });
  assert.equal(h.saves(), 0);
  assert.deepEqual(h.svc.save({ name: 'A', path: '/a', isDefault: true }), { ok: true });
  assert.equal(h.db.terminals.length, 1);
  const a = h.db.terminals[0];
  assert.equal(a.type, 'other');
  assert.equal(a.isDefault, true);
  assert.match(a.id, /^tid-\d+$/);
  assert.deepEqual(h.svc.save({ name: 'B', path: '/b', isDefault: true, type: 'bash' }), { ok: true });
  assert.equal(h.db.terminals[0].isDefault, false);
  assert.equal(h.db.terminals[1].isDefault, true);
  assert.equal(h.db.terminals[1].type, 'bash');
  /* 更新既有项（不改默认时保持原默认） */
  assert.deepEqual(h.svc.save({ id: h.db.terminals[0].id, name: 'A2', path: '/a2' }), { ok: true });
  assert.equal(h.db.terminals[0].name, 'A2');
  assert.equal(h.db.terminals[0].path, '/a2');
  assert.equal(h.db.terminals[0].isDefault, false);
  /* 非默认新增时若全无默认则回落首项 */
  const h2 = mk();
  h2.svc.save({ name: 'X', path: '/x' });
  h2.db.terminals[0].isDefault = false;
  h2.svc.save({ name: 'Y', path: '/y' });
  assert.equal(h2.db.terminals[0].isDefault, true);
  assert.equal(h2.saves(), 2);
});

test('remove: 删除终端、清理服务命令引用与默认再选举', () => {
  const h = mk();
  h.db.terminals = [{ id: 't1', isDefault: true }, { id: 't2', isDefault: false }];
  h.db.services = [
    { id: 's1', commands: [{ terminalId: 't1' }, { terminalId: 't2' }] },
    { id: 's2' },
  ];
  assert.deepEqual(h.svc.remove('t1'), { ok: true });
  assert.deepEqual(h.db.terminals.map(x => x.id), ['t2']);
  assert.equal(h.db.terminals[0].isDefault, true);
  assert.equal(h.db.services[0].commands[0].terminalId, '');
  assert.equal(h.db.services[0].commands[1].terminalId, 't2');
  assert.equal(h.saves(), 1);
  /* 不存在的 id 返回 false 但仍保存 */
  assert.deepEqual(h.svc.remove('nope'), { ok: false });
  assert.equal(h.saves(), 2);
  /* 删除最后一项清空且不抛错 */
  assert.deepEqual(h.svc.remove('t2'), { ok: true });
  assert.equal(h.db.terminals.length, 0);
});

test('test: 各平台/终端类型启动参数、unref 与失败兜底', () => {
  const h = mk();
  assert.deepEqual(h.svc.test('missing'), { ok: false, error: 't:err.terminalNotFound' });
  assert.equal(h.calls.length, 0);

  const win = mk({ platform: 'win32' });
  win.db.terminals = [
    { id: 'b', type: 'bash', path: 'bash.exe' },
    { id: 'c', type: 'cmd', path: 'cmd.exe' },
    { id: 'w', type: 'wt', path: 'wt.exe' },
    { id: 'p', type: 'powershell', path: 'pwsh.exe' },
  ];
  for (const id of ['b', 'c', 'w', 'p']) assert.deepEqual(win.svc.test(id), { ok: true });
  assert.equal(win.calls.length, 4);
  assert.equal(win.calls[0].cmd, 'bash.exe');
  assert.equal(win.calls[0].args[0], '-l');
  assert.match(win.calls[0].args[2], /terminal OK; exec bash$/);
  assert.deepEqual(win.calls[1].args, ['/k', 'echo [Local-Service-Manager] terminal OK']);
  assert.deepEqual(win.calls[2].args, ['-d', '/home/u', 'cmd', '/k', 'echo [Local-Service-Manager] terminal OK']);
  assert.deepEqual(win.calls[3].args, ['-NoExit', '-Command', 'echo [Local-Service-Manager] terminal OK']);
  assert.deepEqual(win.calls[0].opts, { detached: true, stdio: 'ignore', windowsHide: false });
  assert.equal(win.unrefed(), 4);

  const mac = mk({ platform: 'darwin' });
  mac.db.terminals = [{ id: 't', type: 'bash', path: '/bin/bash' }];
  assert.deepEqual(mac.svc.test('t'), { ok: true });
  assert.equal(mac.calls[0].cmd, 'osascript');
  assert.equal(mac.calls[0].args[0], '-e');
  assert.match(mac.calls[0].args[1], /^tell application "Terminal" to do script "echo/);

  const linux = mk({ platform: 'linux' });
  linux.db.terminals = [{ id: 't', type: 'bash', path: '/bin/bash' }];
  assert.deepEqual(linux.svc.test('t'), { ok: true });
  assert.equal(linux.calls[0].cmd, 'bash');
  assert.deepEqual(linux.calls[0].args, ['-lc', 'echo [Local-Service-Manager] terminal OK; exec bash']);

  const bad = mk({ spawnFn: () => { throw new Error('boom'); } });
  bad.db.terminals = [{ id: 't', type: 'bash', path: '/bin/bash' }];
  assert.deepEqual(bad.svc.test('t'), { ok: false, error: 'boom' });
});
