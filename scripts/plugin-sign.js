#!/usr/bin/env node
/** 插件签名工具：node scripts/plugin-sign.js <plugin.js> [--name X] [--probeCmd "..."] [--out dir]
 *  密钥：--key <pem私钥> 或 env LSM_PLUGIN_KEY；无则生成并保存 ./plugin-key.pem（请妥善保管） */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const argv = process.argv.slice(2);
const file = argv[0];
const opt = k => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : null; };
if (!file || !fs.existsSync(file)) { console.error('用法：node scripts/plugin-sign.js <plugin.js> [--name] [--probeCmd] [--out] [--key]'); process.exit(1); }
let keyPem = opt('key') || process.env.LSM_PLUGIN_KEY;
if (keyPem && fs.existsSync(keyPem)) keyPem = fs.readFileSync(keyPem, 'utf8');
if (!keyPem || !keyPem.includes('PRIVATE KEY')) {
  const kp = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync('plugin-key.pem', kp.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  keyPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
  console.log('已生成新密钥 plugin-key.pem（妥善保管，丢失将无法升级签名插件）');
}
const priv = crypto.createPrivateKey({ key: keyPem });
const pubRaw = priv.asymmetricKeyType === 'ed25519' ? crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).slice(-32) : null;
if (!pubRaw) { console.error('仅支持 ed25519 私钥'); process.exit(1); }
const buf = fs.readFileSync(file);
const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
const name = opt('name') || path.basename(file).replace(/\.js$/, '');
const probeCmd = opt('probeCmd') || undefined;
const manifest = {
  name, version: '1.0.0',
  main: probeCmd ? undefined : path.basename(file),
  probeCmd,
  description: opt('name') ? '' : `plugin ${name}`,
  dist: { url: `./${path.basename(file)}`, sha256 },
};
/* [C-04] canonical 与验签方（main.js / market.rs）共用 canon-lib 单源：原顶层排序实现与递归排序验签不一致 */
const { stableStringify } = require('./canon-lib.js');
const canonical = stableStringify(manifest);
const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), priv);
manifest.signature = { algo: 'ed25519', pubkey: pubRaw.toString('base64'), sig: sig.toString('base64') };
const outDir = opt('out') || path.dirname(path.resolve(file));
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'lsm-plugin.json');
fs.writeFileSync(outFile, JSON.stringify(manifest, null, 2));
console.log(`✓ 已签名：${outFile}`);
console.log(`  name=${name} sha256=${sha256.slice(0, 16)}…`);
console.log(`  发布：把 lsm-plugin.json 与插件文件放同一 HTTP 目录，安装时填 lsm-plugin.json 的 URL`);
