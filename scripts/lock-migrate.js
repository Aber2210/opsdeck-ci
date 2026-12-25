/** [v15] lockfile 迁移：补 range（缺省 '*'）+ schema:2；幂等（无变化 changed=false） */
function migrateLock(lock) {
  const entries = (lock && lock.entries || []).map(en => Object.assign({}, en, { range: en.range || '*' }));
  const changed = JSON.stringify(entries) !== JSON.stringify((lock && lock.entries) || [])
    || (lock && lock.schema) !== 2;
  return { lock: Object.assign({}, lock, { schema: 2, entries }), changed };
}
module.exports = { migrateLock };
