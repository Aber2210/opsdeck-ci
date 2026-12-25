/* global navigator, setTimeout */
/** [N118 R296/D8] PWA E2E helper：等待 serviceWorker ready 且取得控制权（controllerchange），
 *  供后续离线队列 E2E（R272/R276）复用；仅测试使用，不进入应用代码。 */
async function waitSwControl(page, timeoutMs = 10000) {
  return page.evaluate(async (ms) => {
    if (!('serviceWorker' in navigator)) return { ok: false, reason: 'no serviceWorker' };
    const reg = await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return { ok: true, scope: reg.scope };
    return await new Promise(resolve => {
      let done = false;
      const fin = ok => { if (done) return; done = true; navigator.serviceWorker.removeEventListener('controllerchange', on); resolve({ ok, scope: reg.scope }); };
      const on = () => fin(true);
      navigator.serviceWorker.addEventListener('controllerchange', on);
      setTimeout(() => fin(!!navigator.serviceWorker.controller), ms);
    });
  }, timeoutMs);
}
module.exports = { waitSwControl };
