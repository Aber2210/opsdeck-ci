/** [F-11] FTS 水位收缩实测（node --test，真 worker + @sqlite.org/sqlite-wasm）：
 *  3000 行索引 → 轮转保留尾部 1500 → worker 重启 migrate → 检索零重复
 *  （原实现仅重置水位不删行，重启重灌 → 检索结果重复）。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const WURL = new URL(require('node:url').pathToFileURL(path.join(__dirname, '..', '..', 'scripts', 'fts-worker.js')).href);
const LINES = 3000, KEEP = 1500;

function runWorker(dir) {
  return new Promise((res, rej) => {
    const w = new Worker(WURL, { workerData: { dir } });
    w.on('message', m => { if (m.cmd === 'ready') res({ w, loaded: m.loaded || 0 }); });   /* [note-2] loaded=migrate 前磁盘分片行数 */
    w.on('error', rej);
  });
}
function post(w, msg, waitCmd, timeout = 30000) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('fts-worker timeout: ' + waitCmd)), timeout);
    w.once('message', m => { if (m.cmd === waitCmd) { clearTimeout(t); res(m); } });
    w.postMessage(msg);
  });
}

test('fts migrate: 轮转+重启零重复（inv-ftsmigrate 真库复验）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-fts-migrate-'));
  const id = 'abcdef12-1111-2222-3333-444455556666';
  const log = path.join(dir, id + '.log');
  fs.writeFileSync(log, Array.from({ length: LINES }, (_, i) => JSON.stringify({ text: 'L' + i, ts: i, stream: 'out' })).join('\n') + '\n');
  let { w } = await runWorker(dir);                   /* 首启：全量索引 3000 行 */
  await post(w, { cmd: 'persist' }, 'persisted');     /* 落盘分片 + checkpoint */
  await w.terminate();
  /* 模拟 rotateIfNeeded：日志收缩至尾部 1500 行（主进程行为，worker 不重启时水位 3000 > 行数） */
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, LINES);
  fs.writeFileSync(log, lines.slice(-KEEP).join('\n') + '\n');
  /* 重启 → init→migrate：收缩分支按 rowid 删旧行 + 水位续传 */
  ({ w } = await runWorker(dir));
  const r = await post(w, { cmd: 'search', ref: 1, p: { q: 'L150' } }, 'result');
  await w.terminate();
  assert.equal(r.payload.ok, true);
  /* 'L150' trigram 子串匹配恰命中 10 行（L1500..L1509）——重复灌行即 >10（修复前为 20） */
  assert.equal(r.payload.results.length, 10, '轮转重启后检索重复：' + JSON.stringify(r.payload.results.map(x => x.snip)));
  const snips = r.payload.results.map(x => x.snip);
  assert.equal(new Set(snips).size, snips.length, 'snip 全集应两两不同（零重复）');
}, { timeout: 120000 });

/* [note-2] 分片持久化加载判别：重启后 ready.loaded 应=磁盘分片行数（缺陷版恒 0：oo1.DB(Buffer)
   被 normalizeArgs 判为 options → :memory:，分片从不加载、每次重启全量重灌） */
test('note-2: 重启后分片自磁盘加载（loaded=3000）且检索走持久化索引', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-fts-note2-'));
  const id = 'abcdef12-1111-2222-3333-444455556666';
  const log = path.join(dir, id + '.log');
  fs.writeFileSync(log, Array.from({ length: LINES }, (_, i) => JSON.stringify({ text: 'N' + i, ts: i, stream: 'out' })).join('\n') + '\n');
  const first = await runWorker(dir);
  assert.equal(first.loaded, 0, '首启无分片文件，loaded 应为 0');
  await post(first.w, { cmd: 'persist' }, 'persisted');
  await first.w.terminate();
  assert.ok(fs.existsSync(path.join(dir, 'fts-0.db')), 'persist 应产出分片文件');
  const second = await runWorker(dir);                /* 重启：应从分片加载 3000 行，而非 ：memory: 重灌 */
  assert.equal(second.loaded, LINES, '分片未从磁盘加载（note-2 复现）：' + second.loaded);
  const r = await post(second.w, { cmd: 'search', ref: 2, p: { q: 'N150' } }, 'result');
  await second.w.terminate();
  assert.equal(r.payload.ok, true);
  /* 未轮转：N150 与 N1500..N1509 共 11 行（若重灌即翻倍）；snip 两两不同=零重复 */
  assert.equal(r.payload.results.length, 11, JSON.stringify(r.payload.results.map(x => x.snip)));
  assert.equal(new Set(r.payload.results.map(x => x.snip)).size, 11, '零重复');
}, { timeout: 120000 });
