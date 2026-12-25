/** [Q-07] Node 侧 ANSI 剥离单源（main.js 的 stripAnsiMain 与 scripts/fts-worker.js 共用）。
 *  渲染端/worker 见 src/js/ansi-lib.js（ESM）；两侧输出由 test/unit/ansi.test.mjs 奇偶校验锁定。
 *  OSC 终止符同时接受 BEL（\x07）与 ST（\x1b\\）。 */
function stripAnsi(s) {
  return String(s ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\r(?!\n)/g, '\n');
}
module.exports = { stripAnsi };
