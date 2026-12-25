/**
 * 极简静态更新服务器示例：把 release/ 目录内容放进 public/ 后运行
 *   npm run update-server          （默认 http://localhost:5000）
 *   PORT=8080 ROOT=./release node scripts/update-server.js
 * 然后把 package.json 的 build.publish.url 指向 http://<host>:<port>/
 * electron-updater 会请求 <url>/latest.yml 与安装包
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = Number(process.env.PORT || 5000);
const ROOT = path.resolve(process.env.ROOT || './public');
const MIME = {
  '.yml': 'text/yaml; charset=utf-8', '.json': 'application/json',
  '.exe': 'application/octet-stream', '.dmg': 'application/octet-stream',
  '.AppImage': 'application/octet-stream', '.zip': 'application/zip', '.blockmap': 'application/octet-stream',
};
http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  /* [S-05] 路径穿越修复：拒绝 .. 段；前缀比较须含分隔符（原 startsWith(ROOT) 可被兄弟目录如 ROOT+'-evil' 绕过） */
  if (rel.split(/[\\/]/).includes('..')) { res.writeHead(404); return res.end('not found'); }
  const file = path.resolve(ROOT, rel);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404); return res.end('not found');
  }
  /* [N27] 移除通配 Access-Control-Allow-Origin：electron-updater 走 Node HTTP 不受 CORS 约束，
     静态发布文件无需允许任意网页跨源读取（对齐 crash-server S-13） */
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': fs.statSync(file).size,
  });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, process.env.HOST || '127.0.0.1', () => console.log(`[update-server] http://localhost:${PORT}  root=${ROOT}`));
