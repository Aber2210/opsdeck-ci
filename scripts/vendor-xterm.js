/** 把 xterm UMD 资源拷入 src/vendor，供零构建的渲染层直接引用 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const dest = path.join(root, 'src', 'vendor');
const files = [
  ['@xterm/xterm', 'lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm', 'css/xterm.css', 'xterm.css'],
  ['@xterm/addon-fit', 'lib/addon-fit.js', 'addon-fit.js'],
];
fs.mkdirSync(dest, { recursive: true });
let ok = 0;
for (const [pkg, rel, out] of files) {
  try { fs.copyFileSync(path.join(root, 'node_modules', pkg, rel), path.join(dest, out)); ok++; }
  catch { console.warn(`[vendor] 缺少 ${pkg}/${rel}，交互终端不可用（日志模式仍可用）`); }
}
console.log(`[vendor] xterm 资源就绪 ${ok}/3`);
