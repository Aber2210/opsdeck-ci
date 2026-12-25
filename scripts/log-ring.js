/** 日志环形缓冲与批量 IPC 合并器（纯 Node 模块，供 main.js 与单测复用）。
 *  RingBuffer：固定容量、O(1) push（满环覆盖最旧），toArray() 按时间序输出。
 *  LogBatcher：按 serviceId 合并日志条目，达到 maxEntries 或 intervalMs 触发一次批量 flush；
 *  discard 可丢弃某服务尚未发出的条目（清空/恢复前防旧批次回放）。 */
class RingBuffer {
  constructor(capacity) {
    this.capacity = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : 1;
    this.buf = new Array(this.capacity);
    this.start = 0;
    this.count = 0;
  }
  static from(items, capacity) {
    const r = new RingBuffer(capacity);
    if (items) for (const it of items) r.push(it);
    return r;
  }
  get length() { return this.count; }
  push(item) {
    const idx = (this.start + this.count) % this.capacity;
    this.buf[idx] = item;
    if (this.count < this.capacity) this.count++;
    else this.start = (this.start + 1) % this.capacity;
  }
  clear() { this.buf = new Array(this.capacity); this.start = 0; this.count = 0; }
  toArray() {
    const out = new Array(this.count);
    for (let i = 0; i < this.count; i++) out[i] = this.buf[(this.start + i) % this.capacity];
    return out;
  }
}

class LogBatcher {
  constructor({ flush, maxEntries = 200, intervalMs = 50, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.flushFn = flush;
    this.maxEntries = maxEntries > 0 ? maxEntries : 200;
    this.intervalMs = intervalMs >= 0 ? intervalMs : 50;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.pending = new Map();
    this.count = 0;
    this.timer = null;
  }
  push(serviceId, entry) {
    let arr = this.pending.get(serviceId);
    if (!arr) { arr = []; this.pending.set(serviceId, arr); }
    arr.push(entry);
    this.count++;
    if (this.count >= this.maxEntries) this.flush();
    else if (this.timer === null) this.timer = this.setTimer(() => { this.timer = null; this.flush(); }, this.intervalMs);
  }
  flush() {
    if (this.timer !== null) { this.clearTimer(this.timer); this.timer = null; }
    if (!this.pending.size) return;
    const batches = [...this.pending.entries()];
    this.pending.clear();
    this.count = 0;
    for (const [id, entries] of batches) {
      try { if (this.flushFn) this.flushFn(id, entries); } catch { /* 单服务 flush 失败不影响其他服务 */ }
    }
  }
  discard(serviceId) {
    const arr = this.pending.get(serviceId);
    if (!arr) return;
    this.count -= arr.length;
    this.pending.delete(serviceId);
    if (!this.pending.size && this.timer !== null) { this.clearTimer(this.timer); this.timer = null; }
  }
}

module.exports = { RingBuffer, LogBatcher };
