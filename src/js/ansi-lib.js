/** [Q-07] ANSI 渲染/剥离单源（渲染端 + module worker 共用；Node 侧见 scripts/stripansi-lib.js，
 *  两侧输出由 test/unit/ansi.test.mjs 奇偶校验锁定）。修改解析语义须同步 Rust 侧无对应物（终端由 pty 原样透传）。 */
export const BASIC_FG = { 30:'#4a5568',31:'#e06c75',32:'#56b665',33:'#d8a657',34:'#61afef',35:'#c678dd',36:'#56b6c2',37:'#d0d7e0',90:'#8a94a6',91:'#ff7b86',92:'#7ce38b',93:'#f5d787',94:'#8ecbff',95:'#f2a4f7',96:'#89e7e7',97:'#ffffff' };
export const BASIC_BG = { 40:'#20242e',41:'#7a2c33',42:'#2c5233',43:'#52422a',44:'#2a4260',45:'#4c2c60',46:'#2a5050',47:'#3a4150',100:'#4a5568',101:'#9c3d46',102:'#3f6b47',103:'#6b5637',104:'#3b557a',105:'#5f3b7a',106:'#3b6666',107:'#5a6272' };
export function c256(n) {
  n = Number(n) & 255;
  if (n < 8) return ['#20242e','#e06c75','#56b665','#d8a657','#61afef','#c678dd','#56b6c2','#d0d7e0'][n];
  if (n < 16) return ['#8a94a6','#ff7b86','#7ce38b','#f5d787','#8ecbff','#f2a4f7','#89e7e7','#ffffff'][n - 8];
  if (n < 232) {
    const i = n - 16, step = [0, 95, 135, 175, 215, 255];
    const h = v => v.toString(16).padStart(2, '0');
    return '#' + h(step[(i / 36 | 0) % 6]) + h(step[(i / 6 | 0) % 6]) + h(step[i % 6]);
  }
  const v = ((n - 232) * 10 + 8).toString(16).padStart(2, '0');
  return '#' + v + v + v;
}
export function stripAnsi(s) {
  return String(s ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\r(?!\n)/g, '\n');
}
export function ansiToHtml(text, opts = {}) {
  let s = String(text ?? '');
  /* [存量 bug 修复] 原控制字符段 \x0e-\x1f 含 \x1b——SGR 的 ESC 被预清洗剥掉，SGR 解析永远空转（着色从未生效）。
     现排除 \x1b，SGR/CSI/OSC 先行解析，残留杂散 ESC 在末尾清除 */
  s = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
       .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
       .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, '')
       .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, '');
  const escHtml = (x) => x.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hl = opts.highlight || null;
  const styles = { fg: null, bg: null, bold: false, italic: false, underline: false };
  let open = false, out = '';
  const styleStr = () => {
    const p = [];
    if (styles.fg) p.push('color:' + styles.fg);
    if (styles.bg) p.push('background:' + styles.bg + ';border-radius:2px');
    if (styles.bold) p.push('font-weight:600');
    if (styles.italic) p.push('font-style:italic');
    if (styles.underline) p.push('text-decoration:underline');
    return p.join(';');
  };
  const close = () => { if (open) { out += '</span>'; open = false; } };
  const emit = (raw) => {
    if (!raw) return;
    let html = escHtml(raw);
    if (hl) { try { html = html.replace(hl, m => `<mark>${m}</mark>`); } catch {} }
    const st = styleStr();
    if (!st) { close(); out += html; return; }
    if (!open) { out += `<span style="${st}">`; open = true; }
    out += html;
  };
  const re = /\x1b\[([0-9;]*)m/g;
  let idx = 0, m;
  while ((m = re.exec(s))) {
    emit(s.slice(idx, m.index));
    idx = m.index + m[0].length;
    close();
    const codes = (m[1] || '0').split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) { styles.fg = null; styles.bg = null; styles.bold = styles.italic = styles.underline = false; }
      else if (c === 1) styles.bold = true;
      else if (c === 3) styles.italic = true;
      else if (c === 4) styles.underline = true;
      else if (c === 22) styles.bold = false;
      else if (c === 23) styles.italic = false;
      else if (c === 24) styles.underline = false;
      else if (BASIC_FG[c]) styles.fg = BASIC_FG[c];
      else if (BASIC_BG[c]) styles.bg = BASIC_BG[c];
      else if (c === 39) styles.fg = null;
      else if (c === 49) styles.bg = null;
      else if (c === 38 || c === 48) {
        if (codes[i + 1] === 5) { const col = c256(codes[i + 2]); i += 2; if (c === 38) styles.fg = col; else styles.bg = col; }
        else if (codes[i + 1] === 2) { const col = `rgb(${codes[i + 2] | 0},${codes[i + 3] | 0},${codes[i + 4] | 0})`; i += 4; if (c === 38) styles.fg = col; else styles.bg = col; }
      }
    }
  }
  emit(s.slice(idx));
  close();
  return out.replace(/\x1b/g, '');   /* 残留杂散 ESC（未识别序列）清除 */
}
