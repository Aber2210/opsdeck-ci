/** [F-05] 多文件插件完整性核验单测（node --test）：tmp pluginsDir 注入 → 改文件 → rescan=tampered。
 *  覆盖 scripts/plugin-verify-lib.js（main.js scanPlugins 目录分支实际调用体）与安装落盘 manifest
 *  携带 files 基准（main.js 安装路径写 {name,...,files:[{path,sha256}]}）后的常规比对路径。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { walkPluginFiles, verifyPluginDir } = require('../../scripts/plugin-verify-lib.js');
const { packageHashOf } = require('../../scripts/util-lib.js');

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
function mkPluginDir(manifest, files) {   /* files: {relPath: content} */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-plugin-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

test('verifyPluginDir: 新装插件（manifest 带 files 基准）→ ok 且 TOFU pin', () => {
  const a = sha(Buffer.from('console.log(1)')), b = sha(Buffer.from('body{}'));
  const dir = mkPluginDir({ name: 'p1', files: [{ path: 'main.js', sha256: a }, { path: 'lib/sub.css', sha256: b }] },
    { 'main.js': 'console.log(1)', 'lib/sub.css': 'body{}' });
  const pins = {};
  const r = verifyPluginDir({ dirAbs: dir, mf: path.join(dir, 'manifest.json'), manifest: JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')), pin: undefined, persistPin: p => { Object.assign(pins, p); } });
  assert.equal(r.status, 'ok');
  assert.equal(r.signed, false);
  assert.equal(r.pkgHash, packageHashOf([{ path: 'main.js', sha256: a }, { path: 'lib/sub.css', sha256: b }]));
  assert.equal(pins.hash, r.pkgHash);   /* 首扫即 pin（TOFU） */
});

test('verifyPluginDir: 改任意 js 后 rescan 必须 tampered（R1-F-05 验收主链路）', () => {
  const a = sha(Buffer.from('console.log(1)'));
  const dir = mkPluginDir({ name: 'p2', files: [{ path: 'main.js', sha256: a }] }, { 'main.js': 'console.log(1)' });
  const pins = { hash: packageHashOf([{ path: 'main.js', sha256: a }]), pub: null };
  /* 未改动 → ok */
  assert.equal(verifyPluginDir({ dirAbs: dir, mf: path.join(dir, 'manifest.json'), manifest: { files: [{ path: 'main.js', sha256: a }] }, pin: pins }).status, 'ok');
  /* 篡改 main.js → tampered */
  fs.writeFileSync(path.join(dir, 'main.js'), 'module.exports = require("child_process")');
  assert.equal(verifyPluginDir({ dirAbs: dir, mf: path.join(dir, 'manifest.json'), manifest: { files: [{ path: 'main.js', sha256: a }] }, pin: pins }).status, 'tampered');
});

test('verifyPluginDir: 存量插件（manifest 无 files）→ 按磁盘 TOFU 重锚并回写 manifest，再改文件即 tampered', () => {
  const dir = mkPluginDir({ name: 'legacy', version: '1.0.0', main: 'main.js' }, { 'main.js': 'old-code', 'assets/x.dat': 'Z' });
  const pins = {};
  const mf = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(mf, 'utf8'));
  const r1 = verifyPluginDir({ dirAbs: dir, mf, manifest, pin: undefined, persistPin: p => { Object.assign(pins, p); } });
  assert.equal(r1.status, 'ok');
  /* 回写后 manifest 携带 files 基准（顶层 manifest.json 不入清单——自引用） */
  const m2 = JSON.parse(fs.readFileSync(mf, 'utf8'));
  assert.ok(Array.isArray(m2.files) && m2.files.length === 2);
  assert.ok(!m2.files.some(f => f.path === 'manifest.json'));
  assert.equal(pins.hash, packageHashOf(m2.files));
  /* 二次扫描走常规路径 → ok */
  assert.equal(verifyPluginDir({ dirAbs: dir, mf, manifest: m2, pin: pins }).status, 'ok');
  /* 改任意 js → tampered */
  fs.writeFileSync(path.join(dir, 'main.js'), 'evil()');
  assert.equal(verifyPluginDir({ dirAbs: dir, mf, manifest: JSON.parse(fs.readFileSync(mf, 'utf8')), pin: pins }).status, 'tampered');
});

test('verifyPluginDir: 存量插件已有 pin 且与磁盘不符 → tampered 不重锚', () => {
  const dir = mkPluginDir({ name: 'legacy2' }, { 'main.js': 'changed-since-install' });
  const pins = { hash: 'a'.repeat(64), pub: null };   /* 旧安装时 pin，磁盘已被改 */
  const r = verifyPluginDir({ dirAbs: dir, mf: path.join(dir, 'manifest.json'), manifest: {}, pin: pins, persistPin: () => { throw new Error('不应重锚'); } });
  assert.equal(r.status, 'tampered');
});

test('walkPluginFiles: 嵌套子目录全收集、空目录/缺容器不抛', () => {
  const dir = mkPluginDir({ name: 'w' }, { 'a.js': 'A', 'n/b.js': 'B', 'n/c/c.js': 'C' });
  const files = walkPluginFiles(dir).sort((x, y) => x.path < y.path ? -1 : 1);
  assert.deepEqual(files.map(f => f.path), ['a.js', 'n/b.js', 'n/c/c.js']);
  for (const f of files) assert.equal(f.sha256, sha(fs.readFileSync(path.join(dir, f.path))));
  assert.deepEqual(walkPluginFiles(path.join(dir, 'not-exist')), []);
});
