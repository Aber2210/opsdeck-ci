/** [N66] 日志渲染/过滤/worker offload 逻辑（自 logPanel.js 外移，行为等价）：
 *  依赖（stripAnsi/escapeRe/fmtTime/ansiToHtml/esc/t 与共享 filter/foldOpen/panes/focusPane）经工厂注入。 */
export function createLogRenderLib({ stripAnsi, escapeRe, fmtTime, ansiToHtml, esc, t, filter, foldOpen, panes, getFocusPane }) {
  let ansiW = null, ansiTried = false, pageSeq = 0, filterSeq = 0;
  const pagePending = new Map();
  const filterPending = new Map();
  const logLowCache = new WeakMap();
  function getAnsiWorker() {
    if (ansiTried) return ansiW;
    ansiTried = true;
    try {
      ansiW = new Worker(new URL('js/workers/ansi-worker.js', location.href), { type: 'module' });   /* [Q-07] module worker：与主线程共用 ansi-lib 单源 */
      ansiW.onmessage = e => {
        const m = e.data || {};
        if (m.id < 0) { const fp = filterPending.get(m.id); if (fp) { filterPending.delete(m.id); clearTimeout(fp.to); fp.resolve(m.idxs || []); } return; }
        const p = pagePending.get(m.id);
        if (p) { pagePending.delete(m.id); clearTimeout(p.to); p.resolve(m.htmls || []); }
      };
    } catch { ansiW = null; }
    return ansiW;
  }
  function filterIdxsOffload(all) {    /* [v13.1] 过滤下放：大集时 q/stream/from/to 在 worker 匹配（超时回退主线程） */
    const w = getAnsiWorker();
    if (!w || all.length < 400) return null;
    return new Promise(resolve => {
      const id = -(++filterSeq);                       // 负 id 与分页正 id 区分
      const to = setTimeout(() => { filterPending.delete(id); resolve(null); }, 3000);
      filterPending.set(id, { resolve, to });
      w.postMessage({ id, cmd: 'filter', entries: all.map(en => ({ ts: en.ts, stream: en.stream, text: en.text })),
        f: { q: filter.q, stream: filter.stream, from: filter.from, to: filter.to } });
    });
  }
  function logLow(en) {
    let v = logLowCache.get(en);
    if (v === undefined) { v = stripAnsi(en.text).toLowerCase(); logLowCache.set(en, v); }
    return v;
  }
  function filterEntry(en, i = getFocusPane()) {
    if (filter.from != null && en.ts < filter.from) return false;
    if (filter.to != null && en.ts > filter.to) return false;
    const rp = panes[i].replay;
    if (rp && en.ts > rp) return false;
    if (filter.stream !== 'all' && en.stream !== filter.stream) return false;
    if (filter.q) return logLow(en).includes(filter.q.toLowerCase());
    return true;
  }
  function hlRegex() {
    if (!filter.q) return null;
    try { return new RegExp(filter.regex ? filter.q : escapeRe(filter.q), 'gi'); } catch { return null; }
  }
  function lineHtml(en) {
    const cls = en.stream === 'stderr' ? 'err' : (en.stream === 'system' ? 'sys' : '');
    return `<div class="log-line ${cls}"><span class="log-ts">${fmtTime(en.ts)}</span><pre class="log-text">${ansiToHtml(en.text, { highlight: hlRegex() })}</pre></div>`;
  }
  function buildItems(entries, noFilter) {
    const items = [];
    let run = [];
    const flush = () => {
      if (!run.length) return;
      if (noFilter && run.length >= 4 && run[0].stream === 'stderr' && !foldOpen.get(run[0])) {
        items.push({ fold: run });
        run = [];
        return;
      }
      for (const en of run) items.push({ e: en });
      run = [];
    };
    for (const en of entries) {
      if (noFilter && en.stream === 'stderr') run.push(en);
      else { flush(); items.push({ e: en }); }
    }
    flush();
    return items;
  }
  function itemHtml(it) {
    if (it.fold) return `<div class="fold-head" data-fold="${it.fold[0].ts}">⚠ ${esc(t('log.foldedN', { n: it.fold.length }))}</div>`;
    return lineHtml(it.e);
  }
  function pageHtmls(items) {
    const w = getAnsiWorker();
    const lines = items.map(it => it.fold ? null : { text: it.e.text, stream: it.e.stream, q: filter.q || '', regex: !!filter.regex });
    if (w && items.length >= 40) {
      return new Promise(resolve => {
        const id = ++pageSeq;
        const to = setTimeout(() => { pagePending.delete(id); resolve(items.map(itemHtml)); }, 5000);
        pagePending.set(id, { resolve, to });
        w.postMessage({ id, lines });
      });
    }
    return Promise.resolve(items.map(itemHtml));
  }
  /* 虚拟滚动：按 VPAGE 分子页；仅挂载视口 ±400px 的子页；页高缓存（实测后回填，估算误差仅首次轻微跳动） */
  function pageKeyOf(i, tab, slice) {
    const a = slice[0];
    const anchor = a ? (a.e ? a.e.ts : (a.fold ? a.fold[0].ts : 0)) : 0;
    return `${i}|${tab}|${anchor}|`;
  }
  function noFilterNow(i) { return !filter.q && filter.stream === 'all' && filter.from == null && filter.to == null && !panes[i].replay; }
  return { filterIdxsOffload, pageHtmls, logLow, filterEntry, hlRegex, lineHtml, buildItems, itemHtml, pageKeyOf, noFilterNow };
}
