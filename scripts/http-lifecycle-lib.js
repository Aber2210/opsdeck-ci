/** [N123] HTTP 服务生命周期工具（自 main.js 迁出）：异步关闭（含 keep-alive 清理，避免重启端口冲突）与监听等待。
 *  metrics/lan/rest 三类主进程 HTTP 服务共用；纯工具无业务依赖。 */
function closeHttpServer(srv) {
  return new Promise(resolve => {
    if (!srv) return resolve();
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    try {
      if (typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections();
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      srv.close(fin);
    } catch { fin(); }
    setTimeout(fin, 2000).unref?.();
  });
}
function listenHttp(srv, port, host) {
  return new Promise(resolve => {
    const done = () => { srv.off('error', onErr); srv.off('listening', done); resolve(); };
    const onErr = () => done();
    srv.once('error', onErr);
    srv.once('listening', done);
    srv.listen(port, host);
  });
}
module.exports = { closeHttpServer, listenHttp };
