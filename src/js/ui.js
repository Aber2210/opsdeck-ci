/** 公共工具 / UI 组件 / 常量（v3：+ANSI渲染 / 输入对话框） */
import { t } from './i18n.js';
export const api = window.api;
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function el(html) {
  const tmp = document.createElement('template');
  tmp.innerHTML = html.trim();
  return tmp.content.firstElementChild;
}
export { stripAnsi } from './ansi-lib.js';   /* [Q-07] 单源 */
export function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
export function fileUrl(p) {
  if (window.__lsmFileUrl) return window.__lsmFileUrl(String(p));   // Tauri 资产协议
  let u = String(p).replaceAll('\\', '/');
  if (/^[A-Za-z]:/.test(u)) u = '/' + u;
  return 'file://' + encodeURI(u).replace(/ /g, '%20');
}

export function debounce(fn, ms = 250) {
  let timer; return (...a) => { clearTimeout(timer); timer = setTimeout(() => fn(...a), ms); };
}
export function uuid() {
  if (window.crypto && crypto.randomUUID) { try { return crypto.randomUUID(); } catch {} }
  return 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
export const TYPE_META = {
  node: { color: '#539743' }, python: { color: '#3f74b8' }, java: { color: '#c0662a' },
  go: { color: '#12a5c9' }, dotnet: { color: '#9b4f96' }, docker: { color: '#2b8fd6' },
  generic: { color: '#7c869c' },
};
export function typeLabel(k) { return t('type.' + (TYPE_META[k] ? k : 'generic')); }
export function cmdTypes() {
  return [
    { value: 'npm', label: 'npm / node' }, { value: 'python', label: 'python' },
    { value: 'pwsh', label: 'pwsh' }, { value: 'powershell', label: 'powershell' },
    { value: 'bash', label: 'bash / sh' }, { value: 'docker', label: 'docker' },
    { value: 'generic', label: t('cmdtype.generic') },
  ];
}
export const EMOJIS = ['🚀','🟢','⚡','🌐','🐍','🐳','☕','⚛️','📦','🧩','🔧','🎨','📱','🔒','💾','📊','🤖','🎮','🔔','🗄️'];
export const COLORS = ['#5b8cff','#7c5bff','#34d399','#fbbf24','#f87171','#f472b6','#22d3ee','#a78bfa'];
export function sniffCmdType(cmd) {
  const c = String(cmd || '').trim();
  if (/^(npm|npx|yarn|pnpm|bun|node|deno|nvm)\b/.test(c)) return 'npm';
  if (/^(python|python3|py|pip|pip3|uv|poetry|conda)\b/.test(c)) return 'python';
  if (/^pwsh\b/.test(c)) return 'pwsh';
  if (/^powershell\b/.test(c)) return 'powershell';
  if (/^(bash|sh|zsh|git)\b/.test(c)) return 'bash';
  if (/^(docker|docker-compose|podman|kubectl)\b/.test(c)) return 'docker';
  return 'generic';
}
export function iconHtml(svc, size = 46) {
  if (svc.icon && svc.icon.type === 'file' && svc.icon.value) {
    return `<div class="svc-icon" style="width:${size}px;height:${size}px"><img src="${esc(fileUrl(svc.icon.value))}" alt="icon" /></div>`;
  }
  if (svc.icon && svc.icon.type === 'emoji' && svc.icon.value) {
    return `<div class="svc-icon emoji" style="width:${size}px;height:${size}px;font-size:${Math.round(size * .5)}px">${esc(svc.icon.value)}</div>`;
  }
  const meta = TYPE_META[svc.type] || TYPE_META.generic;
  const color = svc.color || meta.color;
  const letter = (svc.name || '?').trim().charAt(0).toUpperCase() || '?';
  return `<div class="svc-icon letter" style="width:${size}px;height:${size}px;background:${color}22;color:${color};border:1.5px solid ${color}55;font-size:${Math.round(size * .42)}px">${esc(letter)}</div>`;
}
export function toast(msg, type = 'info', ms = 2600) {
  const box = document.getElementById('toasts');
  const node = el(`<div class="toast ${type}">${esc(msg)}</div>`);
  box.appendChild(node);
  requestAnimationFrame(() => node.classList.add('show'));
  setTimeout(() => { node.classList.remove('show'); setTimeout(() => node.remove(), 300); }, ms);
}
export function confirmDialog({ title = '', message = '', okText = '', cancelText = '', danger = false }) {
  return new Promise(resolve => {
    const layer = document.getElementById('modalLayer');
    layer.innerHTML = `
      <div class="modal small">
        <div class="modal-head"><h3>${esc(title)}</h3></div>
        <div class="modal-body"><p>${esc(message)}</p></div>
        <div class="modal-foot">
          <button class="btn ghost" data-act="cancel">${esc(cancelText)}</button>
          <button class="btn ${danger ? 'danger-ghost' : 'primary'}" data-act="ok">${esc(okText)}</button>
        </div>
      </div>`;
    layer.classList.add('open');
    const done = v => { layer.classList.remove('open'); layer.innerHTML = ''; resolve(v); };
    layer.onclick = e => {
      if (e.target === layer) return done(false);
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'ok') done(true);
      if (act === 'cancel') done(false);
    };
  });
}
export function promptDialog({ title = '', message = '', placeholder = '', value = '', type = 'text', okText = '', cancelText = '' }) {
  return new Promise(resolve => {
    const layer = document.getElementById('modalLayer');
    layer.innerHTML = `
      <div class="modal small">
        <div class="modal-head"><h3>${esc(title)}</h3></div>
        <div class="modal-body">
          ${message ? `<p>${esc(message)}</p>` : ''}
          <input id="pdInput" class="input" type="${type}" placeholder="${esc(placeholder)}" value="${esc(value)}" />
        </div>
        <div class="modal-foot">
          <button class="btn ghost" data-act="cancel">${esc(cancelText)}</button>
          <button class="btn primary" data-act="ok">${esc(okText)}</button>
        </div>
      </div>`;
    layer.classList.add('open');
    const input = layer.querySelector('#pdInput');
    setTimeout(() => input.focus(), 50);
    const done = v => { layer.classList.remove('open'); layer.innerHTML = ''; resolve(v); };
    layer.onclick = e => {
      if (e.target === layer) return done(null);
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'ok') done(input.value);
      if (act === 'cancel') done(null);
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') done(input.value); });
  });
}
let menuEl = null;
function onDocDown(e) { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }
export function closeMenu() {
  if (menuEl) { menuEl.remove(); menuEl = null; document.removeEventListener('mousedown', onDocDown); }
}
export function contextMenu(x, y, items) {
  closeMenu();
  menuEl = el('<div class="popover-menu"></div>');
  for (const it of items) {
    if (it === '-') { menuEl.appendChild(el('<div class="menu-sep"></div>')); continue; }
    if (it.header) { menuEl.appendChild(el(`<div class="menu-header">${esc(it.header)}</div>`)); continue; }
    const m = el(`<button class="menu-item ${it.danger ? 'danger' : ''}">${it.icon ? `<span class="mi">${it.icon}</span>` : ''}<span>${esc(it.label)}</span></button>`);
    m.onclick = () => { closeMenu(); it.onClick && it.onClick(); };
    menuEl.appendChild(m);
  }
  document.body.appendChild(menuEl);
  const r = menuEl.getBoundingClientRect();
  menuEl.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 12)) + 'px';
  menuEl.style.top = Math.min(y, window.innerHeight - r.height - 12) + 'px';
  setTimeout(() => document.addEventListener('mousedown', onDocDown), 0);
}
export function fmtTime(ts) {
  const d = new Date(ts), p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
export { ansiToHtml, BASIC_FG, BASIC_BG, c256 } from './ansi-lib.js';   /* [Q-07] 单源（原 70 行内联解析器，着色因控制字符预清洗吞 ESC 而从未生效——详见 ansi-lib.js 修复注） */
/** [v12] 角色判定（scripts/rbac-lib.js 的渲染端镜像；未知角色保持开放以兼容旧服务端） */
const ROLE_LEVEL = { viewer: 0, operator: 1, approver: 2, admin: 3 };
const ACTION_LEVEL = { read: 0, propose: 1, approve: 2, admin: 3 };
export function roleAllows(role, action) {
  if (role === '' || role == null) return true;        /* 未配置配置服务：沿用开放 */
  const r = ROLE_LEVEL[role];
  if (r == null) return false;                         /* 【D4】未知角色 deny-by-default（与服务端 can 一致） */
  return r >= (ACTION_LEVEL[action] ?? 99);
}

/** [v14.3] 审批日历月度聚合（渲染与冒烟共用；days 下标 0=当月 1 日） */
