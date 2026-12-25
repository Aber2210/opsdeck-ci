/** [v13] Market transparency log (chained hash): shared by market-server & smoke */
const crypto = require('crypto');
const FIELDS = ['ts', 'name', 'version', 'pubkey', 'sha256', 'rotate'];
const canon = e => FIELDS.map(k => JSON.stringify(e[k] ?? null)).join(',');
const entryHash = (prev, e) => crypto.createHash('sha256').update(prev + '|' + canon(e)).digest('hex');
function appendEntry(log, raw) {
  const e = {};
  for (const k of FIELDS) e[k] = raw[k] ?? null;
  const prev = log.length ? log[log.length - 1].hash : '';
  e.prev = prev;
  e.hash = entryHash(prev, e);
  log.push(e);
  return log;
}
function verifyChain(log) {
  let prev = '';
  for (const e of log) {
    if (e.prev !== prev) return false;
    const c = {};
    for (const k of FIELDS) c[k] = e[k] ?? null;
    if (entryHash(prev, c) !== e.hash) return false;
    prev = e.hash;
  }
  return true;
}
function rotationAllowed(chain, fromPub, toPub) {   /* [E-02] 自 main.js 迁入（纯函数，单测锁定） */
  return (chain || []).some(x => x.rotate && x.rotate.from === fromPub && x.rotate.to === toPub);
}
module.exports = { appendEntry, verifyChain, rotationAllowed };
