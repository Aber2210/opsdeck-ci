/** [v14.3] quorum 复核流程化：证据判据纯函数 + CLI（数据 <90 天 → insufficient，诚实区分“无数据”与“零冲突”） */
function quorumReviewCore(stats, daysCollected) {
  if (!stats || !daysCollected || daysCollected < 90) return 'insufficient';
  if ((stats.conflicts || 0) > 10) return 'review';
  return 'hold';
}
const LABEL = { insufficient: '证据不足（<90 天或无数据）——维持暂缓，不视为零冲突',
  review: '真实冲突高频——进入 15.0 实装评审', hold: '数据充分且冲突低——维持暂缓' };
if (require.main === module) {
  const fs = require('fs'), path = require('path');
  const dp = process.argv[2] || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.local-service-manager', 'data.json');
  let stats = null, days = 0;
  try {
    const db = JSON.parse(fs.readFileSync(dp, 'utf8'));
    stats = db.fedLeaseStats || null;
    const firstAt = (stats || {}).firstAt || (stats || {}).lastAt;
    days = firstAt ? Math.floor((Date.now() - firstAt) / 86400000) : 0;
  } catch {}
  const verdict = quorumReviewCore(stats, days);
  console.log(`[quorum-review] verdict=${verdict}`);
  console.log(`  冲突累计：${stats ? stats.conflicts : '无数据（≠0）'} · 采集天数：${days}`);
  console.log(`  结论：${LABEL[verdict]}`);
}
module.exports = { quorumReviewCore, LABEL };
