/** [N73] zip 产物更新清单（latest*.yml）纯函数。
 *  electron-builder 26 的 zip ArchiveTarget 未启用 isWriteUpdateInfo，不产出 latest*.yml；
 *  这里按 electron-updater 字段格式生成（version/files[url,sha512,size]/path/sha512/releaseDate）。 */
const crypto = require('crypto');

const CHANNEL_BY_OS = { win: 'latest.yml', mac: 'latest-mac.yml', linux: 'latest-linux.yml' };

function sha512Base64(buf) {
  return crypto.createHash('sha512').update(buf).digest('base64');
}

function channelForZip(file) {
  const m = /-(win|mac|linux)\.zip$/i.exec(String(file || ''));
  return m ? CHANNEL_BY_OS[m[1].toLowerCase()] : null;
}

function matchesVersion(file, version) {
  const v = String(version || '');
  if (!v) return false;
  const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[-_])${esc}(?:[-_.]|$)`).test(String(file || ''));
}

function renderLatestYml({ version, files, releaseDate }) {
  if (!version || !/^\d+\.\d+\.\d+/.test(String(version))) throw new Error('version 格式非法');
  if (!Array.isArray(files) || !files.length) throw new Error('files 不能为空');
  for (const f of files) {
    if (!f || !f.url || !f.sha512) throw new Error('files 条目缺 url/sha512');
  }
  const date = releaseDate || new Date().toISOString();
  const lines = [`version: ${version}`, 'files:'];
  for (const f of files) {
    lines.push(`  - url: ${f.url}`, `    sha512: ${f.sha512}`);
    if (Number.isFinite(f.size)) lines.push(`    size: ${f.size}`);
  }
  lines.push(`path: ${files[0].url}`, `sha512: ${files[0].sha512}`, `releaseDate: '${date}'`);
  return lines.join('\n') + '\n';
}

module.exports = { sha512Base64, channelForZip, matchesVersion, renderLatestYml };
