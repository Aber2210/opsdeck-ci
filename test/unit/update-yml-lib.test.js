/** [N73] 更新清单生成纯函数 + CLI 夹具测试 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const { sha512Base64, channelForZip, matchesVersion, renderLatestYml } = require('../../scripts/update-yml-lib');

test('update-yml-lib: sha512 base64 与渲染字段符合 update-test 解析格式', () => {
  const buf = Buffer.from('opsdeck-zip-fixture');
  const sha = sha512Base64(buf);
  assert.equal(sha, crypto.createHash('sha512').update(buf).digest('base64'));
  const text = renderLatestYml({
    version: '15.0.2',
    files: [{ url: 'OpsDeck-15.0.2-win.zip', sha512: sha, size: buf.length }],
    releaseDate: '2026-12-19T00:00:00.000Z',
  });
  assert.match(text, /^version: 15\.0\.2$/m);
  assert.match(text, /^  - url: OpsDeck-15\.0\.2-win\.zip$/m);
  assert.match(text, new RegExp(`^    sha512: ${sha.replace(/[+/=]/g, '\\$&')}$`, 'm'));
  assert.match(text, new RegExp(`^    size: ${buf.length}$`, 'm'));
  assert.match(text, /^path: OpsDeck-15\.0\.2-win\.zip$/m);
  assert.match(text, /^releaseDate: '2026-12-19T00:00:00\.000Z'$/m);
  assert.throws(() => renderLatestYml({ version: '15.0.2', files: [] }), /files/);
  assert.throws(() => renderLatestYml({ version: 'bad', files: [{ url: 'a.zip', sha512: 'x' }] }), /version/);
});

test('update-yml-lib: 平台通道映射与版本边界匹配', () => {
  assert.equal(channelForZip('OpsDeck-15.0.2-win.zip'), 'latest.yml');
  assert.equal(channelForZip('OpsDeck-15.0.2-mac.zip'), 'latest-mac.yml');
  assert.equal(channelForZip('OpsDeck-15.0.2-linux.zip'), 'latest-linux.yml');
  assert.equal(channelForZip('OpsDeck-15.0.2.zip'), null);
  assert.equal(matchesVersion('OpsDeck-15.0.2-win.zip', '15.0.2'), true);
  assert.equal(matchesVersion('OpsDeck-15.0.20-win.zip', '15.0.2'), false);
  assert.equal(matchesVersion('OpsDeck-15.0.2.zip', '15.0.2'), true);
  assert.equal(matchesVersion('OpsDeck-15.0.2-win.zip', ''), false);
});

test('gen-update-yml CLI: 仅当前版本 zip 生成 latest.yml，忽略旧版本，sha512/size 一致', () => {
  const root = path.join(__dirname, '..', '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-update-yml-'));
  try {
    const data = Buffer.from('fake-zip-payload-' + pkg.version);
    const name = `OpsDeck-${pkg.version}-win.zip`;
    fs.writeFileSync(path.join(dir, name), data);
    fs.writeFileSync(path.join(dir, 'OpsDeck-0.0.1-win.zip'), Buffer.from('old'));
    const r = cp.spawnSync(process.execPath, [path.join(root, 'scripts', 'gen-update-yml.js')], {
      cwd: root, encoding: 'utf8', env: { ...process.env, LSM_RELEASE_DIR: dir },
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const yml = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8');
    assert.match(yml, new RegExp(`^version: ${pkg.version.replace(/\./g, '\\.')}$`, 'm'));
    assert.match(yml, new RegExp(`^  - url: ${name.replace(/\./g, '\\.')}$`, 'm'));
    assert.ok(yml.includes(`sha512: ${sha512Base64(data)}`));
    assert.ok(yml.includes(`size: ${data.length}`));
    assert.ok(!yml.includes('0.0.1'));
    assert.ok(!fs.existsSync(path.join(dir, 'latest-mac.yml')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
