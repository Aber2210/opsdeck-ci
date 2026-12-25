/** [v15] 固定窗口限速（registry 发布速率：每 namespace 每窗口 cap 次；纯函数可测） */
function makeWindow(cap, windowMs) {
  const hits = new Map();
  return {
    take(key, now = Date.now()) {
      const bucket = Math.floor(now / windowMs);
      const cur = hits.get(key);
      const n = cur && cur.bucket === bucket ? cur.n : 0;
      if (n >= cap) return false;
      hits.set(key, { bucket, n: n + 1 });
      return true;
    }
  };
}
module.exports = { makeWindow };
