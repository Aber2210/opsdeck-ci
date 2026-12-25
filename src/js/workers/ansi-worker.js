/** [v8→v15.0.1] ANSI→HTML 解析 worker：[Q-07] 解析器单源化——import src/js/ansi-lib.js（原 60 行内联副本
 *  含与 ui.js 相同的"\x1b 预清洗吞 ESC"存量着色 bug，单源后一并修复）。module worker（logPanel 构造处 type:'module'）。 */
import { ansiToHtml as toHtml, stripAnsi } from '../ansi-lib.js';

function renderWithHighlight(text, q, regexMode) {
  let hl = null;
  if (q) { try { hl = new RegExp(regexMode ? q : String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'); } catch {} }
  return toHtml(text, { highlight: hl });
}
onmessage = e => {
  const m = e.data || {};
  if (m.cmd === 'filter') {                     /* [v13.1] 过滤下放：q/stream/from/to 匹配在 worker 完成 */
    const { entries, f } = m;
    const q = String(f.q || '').toLowerCase();
    const idxs = [];
    for (let i = 0; i < entries.length; i++) {
      const en = entries[i];
      if (f.stream && f.stream !== 'all' && en.stream !== f.stream) continue;
      if (f.from != null && en.ts < f.from) continue;
      if (f.to != null && en.ts > f.to) continue;
      if (q && !stripAnsi(en.text).toLowerCase().includes(q)) continue;
      idxs.push(i);
    }
    postMessage({ id: m.id, idxs });
    return;
  }
  const htmls = (m.lines || []).map(l => l ? renderWithHighlight(l.text, l.q, l.regex) : '');
  postMessage({ id: m.id, htmls });
};
