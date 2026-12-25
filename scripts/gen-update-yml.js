#!/usr/bin/env node
/** [N73] 为当前版本的 zip 产物生成 release/latest*.yml（electron-builder 26 的 zip target 不写 updateInfo）。
 *  postdist 自动执行；无匹配 zip 时跳过（非 zip 平台不报错）。LSM_RELEASE_DIR 仅用于单测隔离。 */
const fs = require('fs');
const path = require('path');
const { sha512Base64, channelForZip, matchesVersion, renderLatestYml } = require('./update-yml-lib');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const rel = process.env.LSM_RELEASE_DIR ? path.resolve(process.env.LSM_RELEASE_DIR) : path.join(root, 'release');

if (!fs.existsSync(rel)) {
  console.log('[update-yml] release/ 不存在，跳过');
  process.exit(0);
}

const groups = new Map();
for (const name of fs.readdirSync(rel).sort()) {
  if (!/\.zip$/i.test(name) || !matchesVersion(name, pkg.version)) continue;
  const channel = channelForZip(name);
  if (!channel) continue;
  const file = path.join(rel, name);
  if (!fs.statSync(file).isFile()) continue;
  const buf = fs.readFileSync(file);
  if (!groups.has(channel)) groups.set(channel, []);
  groups.get(channel).push({ url: name, sha512: sha512Base64(buf), size: buf.length });
}

if (!groups.size) {
  console.log(`[update-yml] 未发现 v${pkg.version} 的 zip 产物，跳过`);
  process.exit(0);
}

const releaseDate = new Date().toISOString();
for (const [channel, artifacts] of groups) {
  artifacts.sort((a, b) => a.url.localeCompare(b.url));
  const out = path.join(rel, channel);
  const tmp = out + '.tmp';
  fs.writeFileSync(tmp, renderLatestYml({ version: pkg.version, files: artifacts, releaseDate }), 'utf8');
  fs.renameSync(tmp, out);
  console.log(`[update-yml] ✓ ${channel} ← ${artifacts.map(a => a.url).join(', ')}`);
}
