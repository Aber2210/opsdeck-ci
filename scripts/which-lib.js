/* [N125] PATH 可执行探测（自 main.js whichSync 归位：变化原因=工具探测+进程内缓存；spawnSync/platform 经 deps 注入便于单测） */
function createWhichSync(deps = {}) {
  const spawnSync = deps.spawnSync;
  const platform = deps.platform || process.platform;
  const cache = new Map();   /* PATH 探测结果缓存：自检/示例/gh 多次调用避免重复 spawnSync 阻塞主进程 */
  return function whichSync(exe) {
    if (cache.has(exe)) return cache.get(exe);
    let out = null;
    try {
      const r = spawnSync(platform === 'win32' ? 'where' : 'which', [exe], { encoding: 'utf8', windowsHide: true });
      if (r && r.status === 0) out = String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || null;
    } catch {}
    cache.set(exe, out);
    return out;
  };
}

module.exports = { createWhichSync };
