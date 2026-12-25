/** [F-05] 多文件插件完整性核验单源（main.js scanPlugins 目录分支调用；node --test 直接可测）。
 *  背景：旧版多文件安装落盘 manifest 不带 files，rescan 无比对基准 → 安装后改任意 js 静默通过。
 *  语义：manifest.files 逐文件 sha256 比对；无 files 的存量插件按目录实际文件 TOFU 一次性重锚 pin
 *  并回写 manifest（跳过顶层 manifest.json 自引用）；已有 pin 且与磁盘不符 → tampered 不重锚。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { packageHashOf } = require('./util-lib.js');

function sha256File(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } }

/* 递归枚举插件目录实际文件 → [{path(相对, / 分隔), sha256}]；顶层 manifest.json 为 files 载体，自引用剔除 */
function walkPluginFiles(dirAbs) {
  const files = [];
  const walk = (d, rel) => {
    let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else { if (r === 'manifest.json') continue;
        const h = sha256File(path.join(d, e.name)); if (h) files.push({ path: r, sha256: h }); }
    }
  };
  walk(dirAbs, '');
  return files;
}

/* 目录插件核验：{status:'ok'|'tampered', signed, pkgHash}。pin 持久化经 persistPin 注入（main.js 侧 db.pluginPins+saveDb）。 */
function verifyPluginDir({ dirAbs, mf, manifest, pin, persistPin }) {
  /* [O-3] manifest 自身入指纹基：probeCmd 是主进程 cmd /c 直执面且不在 files 内，manifest 被改必须触发 tampered。
     manifestHash 为增量字段：存量 pin 无此字段时本次核验补登记（TOFU），已登记后不一致即 tampered */
  const manifestHash = (() => { try { return sha256File(mf); } catch { return null; } })();
  const mfChanged = !!(pin && pin.manifestHash && manifestHash && pin.manifestHash !== manifestHash);
  const files = (Array.isArray(manifest.files) ? manifest.files : []).map(f => ({ path: f.path, sha256: f.sha256 }));
  if (!files.length) {
    /* 存量无 files 插件：按磁盘实际文件 TOFU 重锚（已有 pin 且与磁盘不符 = 安装后被改动 → tampered） */
    const diskFiles = walkPluginFiles(dirAbs);
    if (!diskFiles.length) return { status: 'ok', signed: !!(pin && pin.pub) };
    const diskHash = packageHashOf(diskFiles);
    if ((pin && pin.hash && pin.hash !== diskHash) || mfChanged) return { status: 'tampered' };
    try { manifest.files = diskFiles; fs.writeFileSync(mf, JSON.stringify(manifest, null, 2)); } catch {}
    /* [O-3] manifest 回写后再取指纹（重锚会改写 manifest，预取值必与回写后不一致） */
    const manifestHashAfter = (() => { try { return sha256File(mf); } catch { return null; } })();
    const newPin = { hash: diskHash, pub: (pin && pin.pub) || null, manifestHash: manifestHashAfter };
    if (persistPin) persistPin(newPin);
    return { status: 'ok', signed: !!newPin.pub, pkgHash: diskHash };
  }
  const pkgHash = packageHashOf(files);
  for (const f of files) { if (sha256File(path.join(dirAbs, f.path)) !== f.sha256) return { status: 'tampered' }; }
  if (mfChanged) return { status: 'tampered' };
  if (!pin) { if (persistPin) persistPin({ hash: pkgHash, pub: null, manifestHash }); return { status: 'ok', signed: false, pkgHash }; }
  if (pin.hash !== pkgHash) return { status: 'tampered' };
  if (!pin.manifestHash && manifestHash && persistPin) persistPin({ hash: pin.hash, pub: pin.pub, manifestHash });   /* [O-3] 存量 pin 补登记 */
  return { status: 'ok', signed: !!pin.pub, pkgHash };
}

module.exports = { sha256File, walkPluginFiles, verifyPluginDir };
