const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractNavLinks, checkSite } = require('../../scripts/check-docs-site.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-site-'));
  const site = path.join(root, 'docs-site');
  fs.mkdirSync(path.join(site, '.vitepress'), { recursive: true });
  fs.mkdirSync(path.join(site, 'guide'), { recursive: true });
  fs.writeFileSync(path.join(site, '.vitepress', 'config.js'),
    "import { defineConfig } from 'vitepress';\nexport default defineConfig({ themeConfig: { nav: [\n  { text: '指南', link: '/guide/' },\n  { text: '变更', link: '/changelog' } ] } });\n");
  fs.writeFileSync(path.join(site, 'index.md'), '# Home\n\n- [指南](/guide/)\n- [变更](/changelog)\n');
  fs.writeFileSync(path.join(site, 'guide', 'index.md'), '# Guide\n\n见 [首页](../index.md)\n');
  fs.writeFileSync(path.join(site, 'changelog.md'), '# Changes\n');
  return site;
}

test('提取导航链接', () => {
  assert.deepStrictEqual(extractNavLinks("{ link: '/a/' }, { link: '/b' }"), ['/a/', '/b']);
});

test('完整站点通过（目录/绝对/相对/changelog 无扩展名）', () => {
  const site = fixture();
  const r = checkSite(site);
  assert.deepStrictEqual(r.errors, []);
  assert.strictEqual(r.files, 3);
  assert.ok(r.links >= 5);
});

test('断链与缺失页面报错', () => {
  const site = fixture();
  fs.writeFileSync(path.join(site, 'index.md'), '# Home\n\n- [坏链](/missing/)\n- [缺文件](../docs/nope.md)\n');
  fs.writeFileSync(path.join(site, '.vitepress', 'config.js'), "export default { nav: [{ link: '/ghost/' }] };");
  const r = checkSite(site);
  assert.equal(r.errors.length, 3);
  assert.match(r.errors.join('\n'), /导航断链 \/ghost\//);
  assert.match(r.errors.join('\n'), /断链 index\.md → \/missing\//);
  assert.match(r.errors.join('\n'), /nope\.md/);
});
