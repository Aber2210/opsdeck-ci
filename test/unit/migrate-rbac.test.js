/** [E-02] 迁移解析 + RBAC 矩阵 + 角色镜像一致性单测（node --test） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseComposeText, parseLaunchd, parseScQc, parseIni } = require('../../scripts/migrate-lib.js');
const { can, LEVEL } = require('../../scripts/rbac-lib.js');

test('parseComposeText: working_dir/ports/container_name', () => {
  const items = parseComposeText('services:\n  web:\n    working_dir: /a\n    ports:\n      - "3000:3000"\n  db:\n    working_dir: /b\n    container_name: mydb\n', '/d');
  const web = items.find(i => i.name === 'web');
  const dbI = items.find(i => i.name === 'mydb');
  assert.equal(web.cwd, '/a');
  assert.equal(web.port, 3000);
  assert.equal(dbI.cwd, '/b');
});

test('parseLaunchd / parseScQc', () => {
  const l = parseLaunchd('<key>Label</key><string>com.x</string><key>ProgramArguments</key><array><string>/bin/a</string><string>-v</string></array>');
  assert.equal(l.name, 'com.x');
  assert.equal(l.cmd, '/bin/a -v');
  const s = parseScQc('SERVICE_NAME: svc1\n        BINARY_PATH_NAME   : C:\\app\\x.exe --run\n');
  assert.equal(s.name, 'svc1');
  assert.ok(s.cmd.includes('x.exe'));
});

test('rbac can() 矩阵（deny-by-default）', () => {
  assert.ok(can('viewer', 'read') && !can('viewer', 'propose'));
  assert.ok(can('operator', 'propose') && !can('operator', 'approve'));
  assert.ok(can('approver', 'approve') && !can('approver', 'admin'));
  assert.ok(can('admin', 'admin') && !can('unknown', 'read'));
});

test('roleAllows 渲染端镜像与服务端 LEVEL 一致（D4）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'ui.js'), 'utf8');
  const rm = /const ROLE_LEVEL = \{([^}]*)\}/.exec(src);
  assert.ok(rm, 'ui.js 缺 ROLE_LEVEL');
  const got = {};
  for (const kv of rm[1].split(',')) {
    const [k, v] = kv.split(':');
    if (k && k.trim()) got[k.trim().replace(/['"]/g, '')] = +v;
  }
  for (const [k, v] of Object.entries(LEVEL)) assert.equal(got[k], v, `${k} 镜像漂移`);
  assert.ok(/if \(r == null\) return false/.test(src), 'deny-by-default 缺失');
});

test('[N131 R285] parseIni 共享 JSON 向量（Rust ini.rs 对齐）', () => {
  const f = require('../../test/fixtures/ini-vectors.json');
  for (const c of f.parseCases) assert.deepEqual(parseIni(c.text), c.expect, c.name);
  assert.deepEqual(parseIni(f.duplicate.text), f.duplicate.expectSections);
});
