/** FTS worker：4 分片 FTS5(trigram)；插入/检索/迁移/仅脏分片落盘 全在本线程 */
const { parentPort, workerData } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const readline = require('readline');
const SHARDS = 4, CAP_ROWS = 200000, CAP_TEXT = 4000;
let dbs = [], ready = false;
const dirty = new Set();
const rows = new Array(SHARDS).fill(0);
const stripAnsi = require('./stripansi-lib.js').stripAnsi;   /* [Q-07] 单源 */
const shardOf = id => [...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % SHARDS;
const cpFile = () => path.join(workerData.dir, 'fts-checkpoint.json');
function sha256File(p) { try { const h = crypto.createHash('sha256'); h.update(fs.readFileSync(p)); return h.digest('hex'); } catch { return null; } }
function checkpoint() { try { return JSON.parse(fs.readFileSync(cpFile(), 'utf8')); } catch { return { files: null }; } }
async function init() {
  /* [缺陷 #12] 原依赖 sql.js——其 npm 发行版 WASM **不含 FTS5**，建表即失败（"no such module: fts5"），
     全文检索自发布起从未工作（优雅降级掩盖）。改用官方 @sqlite.org/sqlite-wasm（构建含 FTS5）。
     API 映射：run→exec(sql,{bind})；prepare/bind/step/get→exec({rowMode,callback}) 与 selectValue；
     free→finalize；export→sqlite3_js_db_export。 */
  const sqlite3 = await require('@sqlite.org/sqlite-wasm').default({ print: () => {}, printErr: m => console.warn('[fts-worker][sql]', m) });
  globalThis.__sql3Export = sqlite3.capi.sqlite3_js_db_export;   /* [缺陷 #12] persist 用（capi 命名空间下） */
  const cp = checkpoint();
  let loadedFromDisk = 0;   /* [note-2] 诊断：migrate 前从磁盘分片加载的行数（恒 0 = 分片未加载） */
  for (let i = 0; i < SHARDS; i++) {
    const f = path.join(workerData.dir, `fts-${i}.db`);
    let d = null;
    try { d = fs.readFileSync(f); } catch {}
    if (d && d.length && cp.files && cp.files[`fts-${i}.db`] && sha256File(f) !== cp.files[`fts-${i}.db`]) {
      console.warn(`[fts-worker] 分片 ${i} 校验失败（checkpoint 不匹配）→ 重建（.log 为事实源，无损）`);
      try { fs.unlinkSync(f); } catch {}
      d = null;                              /* 水位随之丢失 → migrate 全量重建该分片 */
    }
    /* [note-2] Node 构建仅支持内存库（sqlite-wasm README:25），持久化唯一合法路径是字节导出/导回。
       原实现把分片内容 Buffer 作 oo1.DB 首参——normalizeArgs 对单 object 参数按 options 处理且
       filename 默认 :memory: → 字节被无视、恒开空库，分片从不加载、每次重启全量重灌、F-11 删除分支不可达。
       正确形态：开内存库后 sqlite3_deserialize 直接接管字节镜像（FREEONCLOSE 交还 sqlite3_free 所有权）。 */
    dbs[i] = new sqlite3.oo1.DB(':memory:');
    if (d && d.length) {
      const bytes = new Uint8Array(d);
      const p = sqlite3.wasm.allocFromTypedArray(bytes);
      const rc = sqlite3.capi.sqlite3_deserialize(dbs[i].pointer, 'main', p, bytes.length, bytes.length, 2 /* SQLITE_DESERIALIZE_RESIZEABLE */);
      /* flag 矩阵实测（_tpir/round-02/work/systematic/probe-flags.js）：本构建 FREEONCLOSE(4/6) 反而
         诱发 SQLITE_READONLY；RESIZEABLE(2) 可读写可增长。所有权代价：p 归 sqlite 管理不显式释放，
         生命周期=worker 存续期（失败路径仍显式 sqlite3_free）。 */
      if (rc !== 0) {
        sqlite3.wasm.exports.sqlite3_free(p);
        throw new Error(`[fts-worker] 分片 ${i} 反序列化失败 rc=${rc}（${sqlite3.capi.sqlite3_js_rc_str(rc)}）`);
      }
    }
    dbs[i].exec(`CREATE VIRTUAL TABLE IF NOT EXISTS logidx USING fts5(text, ts UNINDEXED, service UNINDEXED, stream UNINDEXED, tokenize='trigram')`);
    dbs[i].exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)');
    rows[i] = dbs[i].selectValue('SELECT COUNT(*) FROM logidx') || 0;
    loadedFromDisk += rows[i];
  }
  try { fs.unlinkSync(path.join(workerData.dir, 'logs.db')); } catch {}   /* 清理 v5/v6 单库缓存 */
  await migrate();
  ready = true;
  parentPort.postMessage({ cmd: 'ready', loaded: loadedFromDisk });
}
async function migrate() {
  let files = [];
  try { files = fs.readdirSync(workerData.dir).filter(f => f.endsWith('.log')); } catch { return; }
  for (const f of files) {
    const id = f.slice(0, -4);
    const sh = shardOf(id);
    let done = Number(metaGet(sh, 'idx:' + id) || 0);
    let n = 0;
    const rl = readline.createInterface({ input: fs.createReadStream(path.join(workerData.dir, f), { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      n++;
      if (n <= done) continue;
      try { insert(JSON.parse(line), id, sh); } catch {}
    }
    if (n < done) {
      /* [F-11] 轮转收缩：按 rowid 删除该服务新水位之上的旧行（保留最近 n 行=当前日志尾部），
         再以新水位续传——原仅重置水位不删行，下次 init done=0 重灌全部已索引行 → 检索重复 */
      dbs[sh].exec(`DELETE FROM logidx WHERE service = ? AND rowid NOT IN (SELECT rowid FROM logidx WHERE service = ? ORDER BY rowid DESC LIMIT ${n})`, { bind: [id, id] });
      rows[sh] = dbs[sh].selectValue('SELECT COUNT(*) FROM logidx') || 0;   /* DELETE 后行数计数失真 → 重算 */
      dirty.add(sh);
    }
    if (n !== done) { metaSet(sh, 'idx:' + id, String(n)); dirty.add(sh); }
  }
}
function metaGet(sh, k) { return dbs[sh].selectValue('SELECT v FROM meta WHERE k = ?', [k]); }
function metaSet(sh, k, v) { dbs[sh].exec('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)', { bind: [k, v] }); }
function insert(entry, id, sh) {
  dbs[sh].exec('INSERT INTO logidx(text, ts, service, stream) VALUES (?, ?, ?, ?)',
    { bind: [stripAnsi(entry.text).slice(0, CAP_TEXT), entry.ts, id, entry.stream] });
  if (++rows[sh] > CAP_ROWS + 1000) {
    dbs[sh].exec(`DELETE FROM logidx WHERE rowid IN (SELECT rowid FROM logidx ORDER BY rowid ASC LIMIT ${rows[sh] - CAP_ROWS})`);
    rows[sh] = CAP_ROWS;
  }
  dirty.add(sh);
}
function search(p) {
  const q = String(p.q || '').trim();
  if (!q) return { ok: true, results: [] };
  const conds = [], params = [];
  if (p.serviceId) { conds.push('service = ?'); params.push(p.serviceId); }
  if (p.stream && p.stream !== 'all') { conds.push('stream = ?'); params.push(p.stream); }
  if (p.from) { conds.push('ts >= ?'); params.push(+p.from); }
  if (p.to) { conds.push('ts <= ?'); params.push(+p.to); }
  let sql, bind;
  if (q.length >= 3) {
    sql = `SELECT ts, service, stream, snippet(logidx, 0, '⟦', '⟧', '…', 14) AS snip FROM logidx WHERE logidx MATCH ?`;
    bind = ['"' + q.replace(/"/g, '""') + '"'];
  } else {
    sql = `SELECT ts, service, stream, text AS snip FROM logidx WHERE text LIKE ? ESCAPE '\\'`;
    bind = ['%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%'];
  }
  if (conds.length) sql += ' AND ' + conds.join(' AND ');
  sql += ' ORDER BY ts DESC LIMIT ?';
  const limit = Math.min(500, Number(p.limit) || 200);
  const results = [];
  for (let sh = 0; sh < SHARDS; sh++) {
    dbs[sh].exec({ sql, bind: [...bind, ...params, limit], rowMode: 'object', callback: row => results.push(row) });
  }
  results.sort((a, b) => b.ts - a.ts);
  return { ok: true, results: results.slice(0, limit) };
}
/* persist() 替换（仅脏分片 + checkpoint）： */
function atomicWriteFile(f, data) {   /* [SYS-P2] 分片/checkpoint 原子写：损坏的恢复状态文件比不写更危险 */
  const tmp = f + '.tmp-' + process.pid + '-' + Date.now();
  try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); }
  catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
function persist() {
  let cp;
  try { cp = JSON.parse(fs.readFileSync(cpFile(), 'utf8')); } catch { cp = { files: {} }; }
  cp.files = cp.files || {};
  cp.ts = Date.now();
  for (const sh of dirty) {
    const f = path.join(workerData.dir, `fts-${sh}.db`);
    try { atomicWriteFile(f, Buffer.from(globalThis.__sql3Export(dbs[sh]))); cp.files[`fts-${sh}.db`] = sha256File(f); }
    catch (e) { console.error('[fts-worker] persist', e.message); }
  }
  dirty.clear();
  try { atomicWriteFile(cpFile(), JSON.stringify(cp)); } catch {}
  parentPort.postMessage({ cmd: 'persisted' });
}


setInterval(() => { if (ready && dirty.size) persist(); }, 120000).unref?.();
parentPort.on('message', m => {
  if (m.cmd === 'insert' && ready) { try { insert(m.entry, m.id, shardOf(m.id)); } catch {} }
  else if (m.cmd === 'search' && ready) parentPort.postMessage({ cmd: 'result', ref: m.ref, payload: search(m.p) });
  else if (m.cmd === 'search' && !ready) parentPort.postMessage({ cmd: 'result', ref: m.ref, payload: { ok: false, error: 'not ready' } });
  else if (m.cmd === 'persist') persist();
else if (m.cmd === 'invalidate' && ready) {
  reindexOne(String(m.id)).then(n => parentPort.postMessage({ cmd: 'invalidated', id: m.id, rows: n }));
}
});
init().catch(e => { console.error('[fts-worker] init:', e.message); process.exit(1); });
async function reindexOne(id) {
  const sh = shardOf(id);
  let lines = [];
  try { lines = fs.readFileSync(path.join(workerData.dir, id + '.log'), 'utf8').split('\n').filter(Boolean); } catch {}
  dbs[sh].exec('DELETE FROM logidx WHERE service = ?', { bind: [id] });   /* FTS5 支持按列条件删除 */
  for (const line of lines) { try { insert(JSON.parse(line), id, sh); } catch {} }
  rows[sh] = dbs[sh].selectValue('SELECT COUNT(*) FROM logidx') || 0;   /* DELETE 后行数计数失真 → 重算 */
  metaSet(sh, 'idx:' + id, String(lines.length));               /* 水位与新行数严格一致 */
  dirty.add(sh);
  return lines.length;
}
