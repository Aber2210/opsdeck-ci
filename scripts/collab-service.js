/** [N50] 协作链接线领域服务（自 main.js 迁出）：
 *  日历视图构建（cal:month）、评审 quorum 判定（quorum:review）与市场 registry owners 管理转发（market:ownersSave）。
 *  状态/主进程能力经 deps 注入：getDb()、t()、marketOrigins()、marketHeaders()；可选 fetchFn/now 供单测。
 *  IPC 注册仍留 main.js（P3 迁移）。 */
const { sanitizeDeep } = require('./util-lib.js');
const { buildCalendarMonth } = require('./calendar-lib.js');
const { quorumReviewCore } = require('./quorum-review.js');

function createCollabService(deps) {
  const {
    getDb, t, marketOrigins, marketHeaders,
    fetchFn = (...a) => fetch(...a),
    now = () => Date.now(),
  } = deps;

  function calMonth(pRaw) {
    return buildCalendarMonth(sanitizeDeep(pRaw && pRaw.props) || [], new Date(now()));
  }
  function quorumReview() {
    const db = getDb();
    const stats = db.fedLeaseStats || null;
    const days = stats && stats.firstAt ? Math.floor((now() - stats.firstAt) / 86400000) : 0;
    return { ok: true, stats, daysCollected: days, verdict: quorumReviewCore(stats, days) };
  }
  async function ownersSave(pRaw) {      /* [v14.2][R307] registry owners 管理转发 */
    const p = sanitizeDeep(pRaw) || {};
    const origins = marketOrigins();
    if (!origins.length) return { ok: false, error: t('mk.errUrl') };
    try {
      const r = await fetchFn(origins[0] + '/owners', { method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, marketHeaders()),
        body: JSON.stringify({ namespace: String(p.namespace || ''),
          add: (p.add || []).map(String), remove: (p.remove || []).map(String),
          quota: p.quota || null }), signal: AbortSignal.timeout(8000) });
      return await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }

  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('cal:month', (e, pRaw) => calMonth(pRaw));
    ipcHandle('quorum:review', () => quorumReview());
    ipcHandle('market:ownersSave', (e, pRaw) => ownersSave(pRaw));      /* [v14.2][R307] registry owners 管理转发 */
  }

  return { calMonth, quorumReview, ownersSave, registerIpc };
}

module.exports = { createCollabService };
