/** 聚合式崩溃接收端：POST /crash 去重计数；GET / HTML 面板；GET /api/summary JSON
 *  用法：PORT=9090 ROOT=./crash-store node scripts/crash-server.js
 *  [S-13] 默认只绑 127.0.0.1（HOST=0.0.0.0 显式开放）；可选 CRASH_TOKEN（客户端把 token 放进
 *  上报端点查询串或 Bearer 头即可，无需改客户端代码）；CORS * 已移除（面板同源使用，Electron 上报不受 CORS 约束） */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PORT = Number(process.env.PORT || 9090);
const HOST = process.env.HOST || '127.0.0.1';
const CRASH_TOKEN = process.env.CRASH_TOKEN || '';
const ROOT = path.resolve(process.env.ROOT || './crash-store');
fs.mkdirSync(ROOT, { recursive: true });
const IDX = path.join(ROOT, 'index.json');
let groups = {};
try { groups = JSON.parse(fs.readFileSync(IDX, 'utf8')); } catch {}
const save = () => fs.writeFileSync(IDX, JSON.stringify(groups));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
http.createServer((req, res) => {
  const end = (code, type, body) => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  if (req.method === 'POST' && req.url.split('?')[0] === '/crash') {
    if (CRASH_TOKEN) {
      const u = new URL(req.url, 'http://x');
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const q = u.searchParams.get('token') || '';
      const ok = (s) => typeof s === 'string' && s.length === CRASH_TOKEN.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(CRASH_TOKEN));
      if (!ok(bearer) && !ok(q)) return end(403, 'application/json', '{"ok":false,"error":"bad token"}');
    }
    let buf = '';
    req.on('data', d => { buf += d; if (buf.length > 2e6) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(buf || '{}');
        const key = crypto.createHash('sha256').update((j.kind || '?') + '|' + ((j.detail && j.detail.message) || '') + '|' + (j.version || '')).digest('hex').slice(0, 16);
        if (!groups[key]) {
          if (Object.keys(groups).length > 2000) groups = {};           // 防无限增长
          const file = `crash-${key}.json`;
          fs.writeFileSync(path.join(ROOT, file), JSON.stringify(j, null, 2));
          groups[key] = { key, file, count: 0, first: j.time, last: j.time, kind: j.kind, version: j.version, platform: j.platform, message: (j.detail && j.detail.message) || '' };
        }
        groups[key].count++;
        groups[key].last = j.time || groups[key].last;
        save();
        console.log('[crash-server]', key, groups[key].kind, 'x' + groups[key].count);
        end(200, 'application/json', '{"ok":true}');
      } catch (e) { end(400, 'application/json', '{"ok":false}'); }
    });
    return;
  }
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/summary')
    return end(200, 'application/json', JSON.stringify(Object.values(groups).sort((a, b) => b.count - a.count)));
  if (req.method === 'GET' && req.url.split('?')[0] === '/') {
    const rows = Object.values(groups).sort((a, b) => b.count - a.count).map(g => `
      <tr><td>${esc(g.kind)}</td><td>${esc(g.version || '')}</td><td><b>${g.count}</b></td>
      <td>${esc(g.message).slice(0, 80)}</td><td>${esc(g.platform || '')}</td>
      <td class="mono">${esc(g.last)}</td><td><a href="/detail/${g.key}">detail</a></td></tr>`).join('');
    return end(200, 'text/html; charset=utf-8', `<!DOCTYPE html><html><head><meta charset="utf-8"><title>LSM Crash Aggregation</title><style>
body{font-family:Consolas,monospace;background:#0b0d13;color:#e8ebf4;padding:20px}table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{padding:6px 10px;border-bottom:1px solid #232a3a;text-align:left}th{color:#6b7488}a{color:#5b8cff}
.mono{color:#6b7488;font-size:11px}</style></head><body><h2>⚡ LSM 崩溃聚合（${Object.keys(groups).length} 组）</h2>
<table><tr><th>kind</th><th>version</th><th>count</th><th>message</th><th>platform</th><th>last</th><th></th></tr>${rows || '<tr><td colspan="7" style="color:#6b7488">暂无数据</td></tr>'}</table>
<script>setTimeout(()=>location.reload(),10000)</script></body></html>`);
  }
  const dm = /^\/detail\/([0-9a-f]+)$/.exec(req.url.split('?')[0]);
  if (dm && req.method === 'GET' && groups[dm[1]]) {
    let detail = {};
    try { detail = JSON.parse(fs.readFileSync(path.join(ROOT, groups[dm[1]].file), 'utf8')); } catch {}
    return end(200, 'application/json', JSON.stringify(detail, null, 2));
  }
  end(404, 'application/json', '{"ok":false}');
}).listen(PORT, HOST, () => console.log(`[crash-server] http://${HOST}:${PORT}  root=${ROOT}${CRASH_TOKEN ? '  token=***' : ''}`));
