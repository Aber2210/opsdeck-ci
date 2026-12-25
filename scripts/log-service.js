/** [N31] 日志域状态服务（自 main.js 迁出）：环形缓冲 + 批量推送 + 文件落盘/轮转 + 错误聚类 + FTS worker。
 *  主进程状态经 deps 注入：send(ch,payload)、logsDir()、analysisDir()、isValidServiceId、t、
 *  proposeAction(source,id,action,args,reason)、onOtlp(id,entry)（可选）、isQuitting()。
 *  IPC 注册与「日志导出」等跨域逻辑仍留在 main.js（P3 再迁）。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Worker } = require('worker_threads');
const { RingBuffer, LogBatcher } = require('./log-ring.js');
const { writeJsonAtomic } = require('./util-lib.js');
const stripAnsiMain = require('./stripansi-lib.js').stripAnsi;   /* [Q-07] 单源（原内联副本 OSC 语义不一致） */

function createLogService(deps) {
  const { getDb, send, logsDir, analysisDir, isValidServiceId, sanitizeDeep, t, dialog, getAnyWin, getDownloadsDir,
    proposeAction, onOtlp, isQuitting } = deps;
  const logBuf = new Map();
  const logWriteQ = new Map();
  const logWriteDepth = new Map();     /* [F-14] 单服务在途文件写深度 */
  const LOG_WRITE_MAX_PENDING = 200;   /* [F-14] 文件写积压上限：超限丢该条文件写（防内存无界），随排水恢复 */
  const LOG_LIMIT = 3000;
  function logRingOf(id) { let r = logBuf.get(id); if (!r) { r = new RingBuffer(LOG_LIMIT); logBuf.set(id, r); } return r; }
  /* 批量推送渲染层：50ms 或 200 条合并一帧，替代逐条 IPC（service:logBatch） */
  const logBatcher = new LogBatcher({ flush: (serviceId, entries) => send('service:logBatch', { serviceId, entries }) });
  /* [v7] 聚类：跨会话持久化（analysis/<id>.json，Top200 LRU） */
  const errClusters = new Map();
  const clusterDirty = new Set();
  function ensureClusters(id) {
    if (errClusters.has(id)) return errClusters.get(id);
    const m = new Map();
    try {
      const j = JSON.parse(fs.readFileSync(path.join(analysisDir(), id + '.json'), 'utf8'));
      for (const [k, v] of Object.entries(j.clusters || {})) if (v && v.count) m.set(k, v);
    } catch {}
    errClusters.set(id, m);
    return m;
  }
  function clusterFeed(id, entry) {
    const raw = String(entry.text || '');
    if (entry.stream !== 'stderr' && !/\b(error|exception|fatal|traceback|failed)\b/i.test(raw)) return;
    const m = ensureClusters(id);
    if (m.size > 500) return;
    const norm = stripAnsiMain(raw)
      .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, 'TS')
      .replace(/\b\d+(\.\d+)?\b/g, 'N')
      .replace(/\b[0-9a-f]{8,}\b/gi, 'H')
      .replace(/(?:[A-Za-z]:)?[\\/][^\s'"`]+/g, 'P')
      .replace(/'[^']*'|"[^"]*"/g, 'Q')
      .replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!norm || norm.length < 4) return;
    const rec = m.get(norm) || { count: 0, first: entry.ts, last: entry.ts, sample: stripAnsiMain(raw).slice(0, 300) };
    rec.count++; rec.last = entry.ts;
    m.set(norm, rec);
    if (rec.count === 1) {
      if (/EADDRINUSE/i.test(raw)) { const pm = /:(\d{4,5})/.exec(raw); if (pm) proposeAction('log', id, 'kill-port', { port: +pm[1] }, '端口占用').catch(() => {}); }
      if (/Cannot find module/i.test(raw)) proposeAction('log', id, 'npm-install', {}, '依赖缺失').catch(() => {});
    }
    clusterDirty.add(id);
  }
  function persistClusters() {
    if (!clusterDirty.size) return;
    for (const id of clusterDirty) {
      const m = errClusters.get(id);
      if (!m) continue;
      const clusters = {};
      [...m.entries()].sort((a, b) => b[1].last - a[1].last).slice(0, 200).forEach(([k, v]) => { clusters[k] = v; });
      writeJsonAtomic(path.join(analysisDir(), id + '.json'), JSON.stringify({ clusters })).catch(e => console.warn('[LSM] 聚类缓存保存失败:', e.message));   /* [R3-B-05] 原子写单源 */
    }
    clusterDirty.clear();
  }
  function pushLog(serviceId, stream, text) {
    const entry = { ts: Date.now(), stream, text: String(text) };
    logRingOf(serviceId).push(entry);          /* 固定容量环：O(1) 写入，满环覆盖最旧（原数组 splice O(N)） */
    logBatcher.push(serviceId, entry);         /* 批量推渲染层（service:logBatch） */
    clusterFeed(serviceId, entry);
    if (typeof onOtlp === 'function') onOtlp(serviceId, entry);
    /* [F-01] 纵深防御：sink 路径仅对合法 id 落盘（与 logs:history 语义一致）；非法 id 跳过文件写，
       内存缓冲/渲染/FTS 照常 */
    const file = isValidServiceId(serviceId) ? path.join(logsDir(), serviceId + '.log') : null;
    /* [F-14] 有界背压：单服务在途文件写 >LOG_WRITE_MAX_PENDING 时丢弃该条文件写（内存缓冲/渲染/FTS
       照常）——原链式 .then 无上限，磁盘慢时积压 promise 无界增长（内存无界）。积压随写完逐条回落，
       低于阈值后自动恢复落盘。 */
    const depth = logWriteDepth.get(serviceId) || 0;
    if (file && depth < LOG_WRITE_MAX_PENDING) {
      const chain = (logWriteQ.get(serviceId) || Promise.resolve()).catch(() => {});
      logWriteDepth.set(serviceId, depth + 1);
      logWriteQ.set(serviceId, chain.then(() => fsp.appendFile(file, JSON.stringify(entry) + '\n', 'utf8'))
        .finally(() => logWriteDepth.set(serviceId, Math.max(0, (logWriteDepth.get(serviceId) || 1) - 1))));
    }
    if (fts.ready) fts.worker.postMessage({ cmd: 'insert', id: serviceId, entry });
    else if (fts.queue.length < 20000) fts.queue.push({ id: serviceId, entry });
  }
  const rotateChains = new Map();   /* [R3-B-05] 每文件单飞链：串行化轮转，杜绝并发 read→truncate 竞态丢尾部 */
  async function rotateIfNeeded(id) {
    const file = isValidServiceId(id) ? path.join(logsDir(), id + '.log') : null;   /* [F-01] */
    if (!file) return;
    const prev = rotateChains.get(file) || Promise.resolve();
    const job = prev.then(async () => {
      try {
        const st1 = await fsp.stat(file);
        if (st1.size < 2 * 1024 * 1024) return;
        const text = await fsp.readFile(file, 'utf8');
        const st2 = await fsp.stat(file);
        /* 读取窗口内有新追加则本轮放弃（下次超限再轮转），避免截断丢掉窗口内写入的新行 */
        if (st2.size !== st1.size) return;
        const keep = text.split('\n').filter(Boolean).slice(-1500);
        const tmp = `${file}.rotate-tmp-${process.pid}`;
        await fsp.writeFile(tmp, keep.join('\n') + '\n', 'utf8');
        await fsp.rename(tmp, file);
      } catch {}
    });
    const tail = job.catch(() => {});
    rotateChains.set(file, tail);
    tail.then(() => { if (rotateChains.get(file) === tail) rotateChains.delete(file); });
    return tail;
  }
  /* ==================== [v7] FTS：worker 线程 + 分片增量落盘 ==================== */
  const fts = { worker: null, ready: false, fatal: false, fails: 0, seq: 0, pending: new Map(), queue: [] };
  function ftsStart() {
    try {
      fts.worker = new Worker(path.join(__dirname, 'fts-worker.js'), { workerData: { dir: logsDir() } });
      fts.worker.on('message', m => {
        if (m.cmd === 'ready') {
          fts.ready = true; fts.fatal = false;
          send('fts:status', { ready: true });
          /* [F-12] 循环排水直至队列空（每批 5000 分批 postMessage）——原仅排首批，积压 >5000
             时余项滞留 fts.queue（上限 20000），重启窗口后首批之外的日志永不入索引 */
          while (fts.queue.length) {
            const q = fts.queue.splice(0, 5000);
            for (const it of q) fts.worker.postMessage({ cmd: 'insert', id: it.id, entry: it.entry });
          }
          return;
        }
        if (m.cmd === 'persisted') return;
        if (m.cmd === 'result' && fts.pending.has(m.ref)) {
          const p = fts.pending.get(m.ref); fts.pending.delete(m.ref); clearTimeout(p.to); p.resolve(m.payload);
        }
      });
      fts.worker.on('error', e => console.warn('[LSM] fts worker error:', e.message));
      fts.worker.on('exit', code => {
        fts.ready = false;
        send('fts:status', { ready: false });
        if (isQuitting && isQuitting()) return;
        if (code !== 0 && fts.fails < 2) { fts.fails++; setTimeout(ftsStart, 1200); }
        else if (fts.fails >= 2) { fts.fatal = true; send('fts:status', { ready: false, fatal: true }); }
      });
    } catch (e) { fts.fatal = true; console.warn('[LSM] fts worker:', e.message); }
  }
  function ftsSearch(p) {
    return new Promise(resolve => {
      if (!fts.worker || !fts.ready) return resolve({ ok: false, error: t('fts.notReady') });
      const ref = ++fts.seq;
      const to = setTimeout(() => { if (fts.pending.has(ref)) { fts.pending.delete(ref); resolve({ ok: false, error: t('llm.errTimeout') }); } }, 10000);
      fts.pending.set(ref, { resolve, to });
      fts.worker.postMessage({ cmd: 'search', ref, p });
    });
  }
  async function history(serviceId) {     /* [N57] 日志尾读（256KB 尾窗、后 400 行 JSON）IPC 迁出 main.js */
    const file = (isValidServiceId(serviceId) ? path.join(logsDir(), String(serviceId) + '.log') : null);
    try {
      const st = await fsp.stat(file);
      let text;
      const TAIL = 256 * 1024;
      if (st.size > TAIL) {
        const fh = await fsp.open(file, 'r');
        const buf = Buffer.alloc(TAIL);
        await fh.read(buf, 0, TAIL, st.size - TAIL);
        await fh.close();
        text = buf.toString('utf8');
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      } else text = await fsp.readFile(file, 'utf8');
      return text.split('\n').filter(Boolean).slice(-400).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }
  async function saveLogFile(p) {          /* [N57] 日志导出保存对话框 IPC 迁出 main.js */
    const { serviceId, text } = p || {};
    const svc = getDb().services.find(s => s.id === serviceId);
    const r = await dialog.showSaveDialog(getAnyWin(), {
      title: t('log.export'),
      defaultPath: path.join(getDownloadsDir(), `lsm-logs-${(svc && svc.name) || 'service'}-${new Date().toISOString().slice(0, 10)}.log`),
      filters: [{ name: 'Log', extensions: ['log', 'txt'] }],
    });
    if (r.canceled || !r.filePath) return null;
    await fsp.writeFile(r.filePath, String(text), 'utf8');
    return r.filePath;
  }
  function registerIpc(ipcHandle) {        /* [N57] IPC 注册迁出 main.js */
    ipcHandle('logs:history', (e, serviceId) => history(serviceId));
    ipcHandle('logs:saveFile', (e, p) => saveLogFile(p));
    ipcHandle('logs:search', (e, p) => ftsSearch(sanitizeDeep(p) || {}));
  }

  return { logBuf, logWriteQ, logWriteDepth, LOG_LIMIT, logBatcher, errClusters, clusterDirty,
    ensureClusters, clusterFeed, persistClusters, pushLog, rotateIfNeeded, fts, ftsStart, ftsSearch,
    history, saveLogFile, registerIpc };
}

module.exports = { createLogService };
