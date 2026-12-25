import { api, esc, toast, uuid, TYPE_META, typeLabel, cmdTypes, EMOJIS, COLORS, iconHtml, sniffCmdType, debounce, confirmDialog } from '../ui.js';
import { t } from '../i18n.js';
import { state, reload, isRunning } from '../store.js';
let editing = null;
let analysis = null;
let saving = false;
export function openEditor(svc, prefillPath) {
  editing = svc
    ? JSON.parse(JSON.stringify(svc))
    : { id: '', name: '', path: '', note: '', icon: { type: 'letter', value: '' }, color: '', type: 'generic',
        commands: [], pinned: false, archived: false, tags: [], openUrl: '' };
  editing.dependsOn = Array.isArray(editing.dependsOn) ? [...editing.dependsOn] : [];
  editing.health = Object.assign({ type: 'none', port: '', path: '/', interval: 5, timeout: 120, pluginName: '' }, editing.health || {});
  editing.autoRestart = Object.assign({ enabled: false, maxRetries: 3, backoffSec: 5 }, editing.autoRestart || {});
  editing.env = Array.isArray(editing.env) ? editing.env.map(x => ({ key: x.key || '', value: x.value ?? '' })) : [];
  editing.host = editing.host || 'local';
  editing.remote = Object.assign({ sshUser: '', sshHost: '', sshPort: 22, path: '' }, editing.remote || {});
  editing.graph = editing.graph || null;
  analysis = null;
  document.getElementById('drawerLayer').classList.add('open');
  renderDrawer();
  if (prefillPath) setDrawerPath(prefillPath);
}
export function closeDrawer() {
  const layer = document.getElementById('drawerLayer');
  layer.classList.remove('open'); layer.innerHTML = '';
  editing = null; analysis = null;
}
export function isDrawerOpen() { return !!editing; }
export async function setDrawerPath(p, presetAnalysis) {
  if (!editing) return;
  editing.path = p;
  renderDrawer();
  const info = presetAnalysis || await api.analyzeDir(p);
  if (editing && editing.path === p) {
    analysis = info;
    if (info.ok) {
      if (!editing.name.trim()) editing.name = info.name;
      editing.type = info.type;
    }
    renderDrawer();
  }
}
export function initEditor() {
  const layer = document.getElementById('drawerLayer');
  layer.addEventListener('click', onDrawerClick);
  layer.addEventListener('input', onDrawerInput);
  layer.addEventListener('change', onDrawerInput);
  layer.addEventListener('keydown', e => {
    const ti = e.target.closest?.('[data-role=tag-input]');
    if (ti && e.key === 'Enter') {
      e.preventDefault();
      const v = ti.value.trim();
      if (v && editing && !editing.tags.includes(v)) { editing.tags.push(v); renderDrawer(); }
      else if (v && editing) ti.value = '';
    }
  });
  layer.addEventListener('dragover', e => {
    if (hasFiles(e)) { e.preventDefault(); layer.querySelector('.dropzone')?.classList.add('dragover'); }
  });
  layer.addEventListener('dragleave', () => layer.querySelector('.dropzone')?.classList.remove('dragover'));
  layer.addEventListener('drop', async e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    layer.querySelector('.dropzone')?.classList.remove('dragover');
    const f = e.dataTransfer.files[0];
    if (!f) return;
    const p = api.getPathForFile(f);
    if (p) await setDrawerPath(p);
  });
}
const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
function allTags() { return [...new Set(state.services.flatMap(s => s.tags || []))].filter(x => !editing?.tags?.includes(x)); }
export function renderDrawer() {
  if (!editing) return;
  const layer = document.getElementById('drawerLayer');
  const isEdit = !!editing.id && state.services.some(s => s.id === editing.id);
  const runWarn = editing.id && isRunning(editing.id);
  const others = state.services.filter(s => s.id !== editing.id);
  layer.innerHTML = `
  <div class="drawer">
    <div class="drawer-head">
      <h3>${esc(isEdit ? t('ed.edit') : t('ed.add'))}</h3>
      <div class="dh-actions">
        <button class="btn primary" data-dact="save">${t('common.save')}</button>
        <button class="btn ghost" data-dact="close">${t('common.close')}</button>
      </div>
    </div>
    <div class="drawer-body">
      ${runWarn ? `<div class="banner warn">⚠ ${esc(t('ed.runningWarn'))}</div>` : ''}
      ${!isEdit && state.templates.length ? `
      <div>
        <label class="form-label">${esc(t('tpl.pick'))}</label>
        <select class="select" id="tplPick">
          <option value="">${esc(t('tpl.blank'))}</option>
          ${state.templates.map(tp => `<option value="${esc(tp.id)}">${esc(tp.name)}</option>`).join('')}
        </select>
        <p class="hint">${esc(t('tpl.hint'))}</p>
      </div>` : ''}
      <div>
        <label class="form-label">${esc(t('ed.path'))} <span class="req">*</span></label>
        <div class="dropzone" data-dact="pick-dir" title="drag / click">
          <div class="dz-ic">📂</div>
          <div class="dz-main">
            <div class="dz-title">${esc(t('ed.dropTitle'))}</div>
            <div class="dz-sub">${esc(t('ed.dropHint'))}</div>
          </div>
          <div class="dz-path mono">${editing.path ? esc(editing.path) : esc(t('ed.noPath'))}</div>
        </div>
        ${analysisBoxHtml()}
      </div>
      <div class="form-grid2">
        <div><label class="form-label">${esc(t('ed.name'))} <span class="req">*</span></label>
          <input class="input" data-field="name" value="${esc(editing.name)}" /></div>
        <div><label class="form-label">${esc(t('ed.type'))}</label>
          <select class="select" data-field="type">
            ${Object.keys(TYPE_META).map(v => `<option value="${v}" ${editing.type === v ? 'selected' : ''}>${esc(typeLabel(v))}</option>`).join('')}
          </select></div>
      </div>
      <div>
        <label class="form-label">${esc(t('ed.note'))}</label>
        <textarea class="textarea" data-field="note" rows="2" placeholder="${esc(t('ed.notePh'))}">${esc(editing.note || '')}</textarea>
      </div>
      <div>
        <label class="form-label">${esc(t('ed.tags'))}</label>
        <div class="tag-editor">
          <div class="tag-chips-edit">
            ${(editing.tags || []).map(tg => `<span class="tag-chip-edit">${esc(tg)}<button data-tagrm="${esc(tg)}" title="✕">✕</button></span>`).join('')}
          </div>
          <input class="input sm" data-role="tag-input" list="tagSuggest" placeholder="${esc(t('ed.tagsPh'))}" />
          <datalist id="tagSuggest">${allTags().map(tg => `<option value="${esc(tg)}" />`).join('')}</datalist>
        </div>
      </div>
      <div>
        <label class="form-label">${esc(t('ed.openUrl'))}</label>
        <input class="input mono" data-field="openUrl" value="${esc(editing.openUrl || '')}" placeholder="http://localhost:3000" />
        <p class="hint">${esc(t('ed.openUrlHint'))}</p>
      </div>
      <div>
        <label class="form-label">${esc(t('deps.title'))}</label>
        ${others.length ? `<div class="deps-list">${others.map(o => `
          <label class="deps-item"><input type="checkbox" data-dep="${o.id}" ${editing.dependsOn.includes(o.id) ? 'checked' : ''} /> ${esc(o.name)}</label>`).join('')}</div>
          <p class="hint">${esc(t('deps.hint'))}</p>` : `<p class="hint">${esc(t('deps.none'))}</p>`}
      </div>
      <div>
        <label class="form-label">${esc(t('health.title'))}</label>
        <div class="health-grid">
          <select class="select" data-field="health.type" style="width:150px">
            <option value="none" ${editing.health.type === 'none' ? 'selected' : ''}>${t('health.typeNone')}</option>
            <option value="http" ${editing.health.type === 'http' ? 'selected' : ''}>${t('health.typeHttp')}</option>
            <option value="tcp" ${editing.health.type === 'tcp' ? 'selected' : ''}>${t('health.typeTcp')}</option>
            ${state.plugins.length ? `<option value="plugin" ${editing.health.type === 'plugin' ? 'selected' : ''}>${t('health.typePlugin')}</option>` : ''}
          </select>
          ${editing.health.type === 'http' || editing.health.type === 'tcp' ? `<input class="input sm mono" data-field="health.port" placeholder="${t('health.port')}" value="${esc(editing.health.port)}" />` : ''}
          ${editing.health.type === 'http' ? `<input class="input sm mono" data-field="health.path" placeholder="${t('health.path')} /api/health" value="${esc(editing.health.path)}" />` : ''}
          ${editing.health.type === 'plugin' ? `<select class="select" data-field="health.pluginName">
            <option value="">${t('health.pluginNone')}</option>
            ${state.plugins.map(p => `<option value="${esc(p.name)}" ${editing.health.pluginName === p.name ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>` : ''}
          <input class="input sm" data-field="health.interval" placeholder="${t('health.interval')}" value="${esc(editing.health.interval)}" />
          <input class="input sm" data-field="health.timeout" placeholder="${t('health.timeout')}" value="${esc(editing.health.timeout)}" />
        </div>
        <p class="hint">${esc(t('health.hint'))}</p>
      </div>
      <div>
        <label class="form-label">${esc(t('ar.title2'))}</label>
        <div class="health-grid">
          <label class="switch"><input type="checkbox" data-field="autoRestart.enabled" ${editing.autoRestart.enabled ? 'checked' : ''} /><span></span></label>
          <input class="input sm" data-field="autoRestart.maxRetries" placeholder="${t('ar.max')}" value="${esc(editing.autoRestart.maxRetries)}" />
          <input class="input sm" data-field="autoRestart.backoffSec" placeholder="${t('ar.backoff')}" value="${esc(editing.autoRestart.backoffSec)}" />
        </div>
        <p class="hint">${esc(t('ar.hint'))}</p>
      </div>
      <div>
        <label class="form-label">${esc(t('env.title'))}</label>
        <div class="cmds" id="envList">${envHtml()}</div>
        <div style="margin-top:8px"><button class="btn sm ghost" data-dact="env-add">${t('env.add')}</button></div>
        <p class="hint">${esc(t('env.secretHint'))}</p>
      </div>
      <div>
        <label class="form-label">${esc(t('remote.title'))}</label>
        <select class="select" data-field="host" style="width:180px">
          <option value="local" ${editing.host === 'local' ? 'selected' : ''}>${t('remote.local')}</option>
          <option value="wsl" ${editing.host === 'wsl' ? 'selected' : ''}>${t('remote.wsl')}</option>
          <option value="ssh" ${editing.host === 'ssh' ? 'selected' : ''}>${t('remote.ssh')}</option>
        </select>
        ${editing.host === 'ssh' ? `
          <div class="form-grid2" style="margin-top:10px">
            <div><input class="input sm" data-field="remote.sshUser" placeholder="${t('remote.sshUser')} root" value="${esc(editing.remote.sshUser)}" /></div>
            <div><input class="input sm mono" data-field="remote.sshHost" placeholder="${t('remote.sshHost')} 192.168.1.10" value="${esc(editing.remote.sshHost)}" /></div>
            <div><input class="input sm mono" data-field="remote.sshPort" placeholder="${t('remote.sshPort')} 22" value="${esc(editing.remote.sshPort)}" /></div>
            <div><input class="input sm mono" data-field="remote.path" placeholder="${t('remote.path')} /srv/app" value="${esc(editing.remote.path)}" /></div>
          </div>
          <p class="hint">${esc(t('remote.sshHint'))}</p>` : ''}
        ${editing.host === 'wsl' ? `
          <div class="form-grid2" style="margin-top:10px">
            <div><input class="input sm mono" data-field="remote.path" placeholder="${t('remote.path')}（可选，默认自动转换）" value="${esc(editing.remote.path)}" /></div>
          </div>
          <p class="hint">${esc(t('remote.wslHint'))}</p>` : ''}
      </div>
      <div>
        <label class="form-label">${esc(t('ed.icon'))}</label>
        <div class="icon-row">
          <div class="icon-preview">${iconHtml(editing, 46)}</div>
          <div class="icon-controls">
            <div class="emoji-grid">
              ${EMOJIS.map(e => `<button class="emoji-item ${editing.icon?.type === 'emoji' && editing.icon.value === e ? 'active' : ''}" data-emoji="${e}">${e}</button>`).join('')}
            </div>
            <div class="icon-ops">
              <button class="btn sm ghost" data-dact="pick-icon">${t('ed.uploadIcon')}</button>
              <button class="btn sm ghost" data-dact="icon-letter">${t('ed.letterIcon')}</button>
              <div class="color-swatches">
                ${COLORS.map(c => `<button class="swatch ${editing.color === c ? 'active' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`).join('')}
              </div>
            </div>
          </div>
        </div>
      </div>
      <div>
        <div class="cmds-head">
          <label class="form-label" style="margin:0">${esc(t('ed.cmds'))}</label>
          <button class="btn sm ghost" data-dact="cmd-add">${t('ed.addCmd')}</button>
        </div>
        <div class="cmds" id="cmdList">${cmdsHtml()}</div>
        <div class="exec-hint">${esc(t('ed.execHint'))}</div>
        <div id="suggestArea">${suggestHtml()}</div>
      </div>
    </div>
  </div>`;
}
function envHtml() {
  if (!editing.env.length) return `<div class="cmd-empty">${esc(t('va.noSecrets'))}</div>`;
  return editing.env.map((ev, i) => `
    <div class="cmd-item" data-env="${i}">
      <div class="cmd-item-head">
        <input class="input sm mono" data-envkey placeholder="${esc(t('env.key'))} API_KEY" value="${esc(ev.key)}" style="flex:0 0 170px" />
        <input class="input sm mono" data-envval placeholder="${esc(t('env.value'))} \${SECRET:NAME}" value="${esc(ev.value)}" />
        <div class="cmd-ops"><button class="icon-btn sm danger" data-envop="del" title="✕">✕</button></div>
      </div>
    </div>`).join('');
}
function cmdsHtml() {
  if (!editing.commands.length) return `<div class="cmd-empty">${esc(t('ed.cmdEmpty'))}</div>`;
  const types = cmdTypes();
  return editing.commands.map((c, i) => `
    <div class="cmd-item ${c.enabled === false ? 'disabled' : ''}" data-idx="${i}">
      <div class="cmd-item-head">
        <label class="switch sm"><input type="checkbox" data-cmdfield="enabled" ${c.enabled !== false ? 'checked' : ''} /><span></span></label>
        <input class="input sm cmd-name" data-cmdfield="name" placeholder="${esc(t('ed.cmdNamePh'))}" value="${esc(c.name || '')}" />
        <div class="cmd-ops">
          <button class="icon-btn sm" data-cmdop="up" ${i === 0 ? 'disabled' : ''} title="↑">↑</button>
          <button class="icon-btn sm" data-cmdop="down" ${i === editing.commands.length - 1 ? 'disabled' : ''} title="↓">↓</button>
          <button class="icon-btn sm danger" data-cmdop="del" title="✕">✕</button>
        </div>
      </div>
      <div class="cmd-grid">
        <input class="input mono" data-cmdfield="cmd" placeholder="${esc(t('ed.cmdPh'))}" value="${esc(c.cmd || '')}" />
        <select class="select" data-cmdfield="cmdType" title="${esc(t('ed.cmdTypeTitle'))}">
          ${types.map(x => `<option value="${x.value}" ${c.cmdType === x.value ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}
        </select>
        <select class="select" data-cmdfield="exec" title="${esc(t('ed.execTitle'))}">
          <option value="and" ${(c.exec || 'and') === 'and' ? 'selected' : ''}>${t('ed.execAnd')}</option>
          <option value="any" ${c.exec === 'any' ? 'selected' : ''}>${t('ed.execAny')}</option>
          <option value="parallel" ${c.exec === 'parallel' ? 'selected' : ''}>${t('ed.execParallel')}</option>
        </select>
        <select class="select" data-cmdfield="terminalId" title="${esc(t('ed.termAuto'))}">
          <option value="">${t('ed.termAuto')}</option>
          ${state.terminals.map(x => `<option value="${x.id}" ${c.terminalId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
        </select>
      </div>
    </div>`).join('');
}
function analysisBoxHtml() {
  if (!analysis) return '';
  if (!analysis.ok) return `<div class="analysis-box error">⚠ ${esc(analysis.message || t('an.noAccess'))}</div>`;
  const meta = TYPE_META[analysis.type] || TYPE_META.generic;
  const bits = [`${t('an.type')}：<b style="color:${meta.color}">${esc(typeLabel(analysis.type))}</b>`];
  if (analysis.pkgName) bits.push(`${t('ed.pkgName')}：<span class="mono">${esc(analysis.pkgName)}</span>`);
  if (analysis.hasGit) bits.push(t('an.git'));
  bits.push(analysis.nodeModules ? t('an.depsOk') : t('an.depsMissing'));
  return `<div class="analysis-box ok">✓ ${bits.join(' · ')}</div>`;
}
function suggestHtml() {
  if (!analysis || !analysis.ok) return '';
  const parts = [];
  if (analysis.scripts && analysis.scripts.length) {
    parts.push(`<div class="suggest-block"><div class="sb-title">${esc(t('ed.suggestScripts'))}</div>
      <div class="script-chips">${analysis.scripts.slice(0, 12).map(s =>
        `<button class="script-chip" data-addscript="${esc(s)}">▸ ${esc(s)}</button>`).join('')}</div></div>`);
  }
  if (analysis.suggestedCommands?.length && !editing.commands.length) {
    parts.push(`<div class="suggest-block"><div class="sb-title">${esc(t('ed.suggestCmds'))}</div>
      <div class="script-chips">${analysis.suggestedCommands.map(c =>
        `<button class="script-chip" data-addsug="${esc(c.name)}@@${esc(c.cmd)}@@${c.cmdType}">＋ ${esc(c.name)} <span class="mono">${esc(c.cmd)}</span></button>`).join('')}</div></div>`);
  }
  return parts.join('');
}
function renderCmdArea() {
  if (!editing) return;
  const list = document.getElementById('cmdList');
  if (list) list.innerHTML = cmdsHtml();
  const env = document.getElementById('envList');
  if (env) env.innerHTML = envHtml();
  const sg = document.getElementById('suggestArea');
  if (sg) sg.innerHTML = suggestHtml();
}
function applyTemplate(tplId) {
  const tp = state.templates.find(x => x.id === tplId);
  if (!tp || !editing) return;
  editing.type = tp.type || editing.type;
  if (tp.note && !editing.note) editing.note = tp.note;
  if (Array.isArray(tp.commands) && tp.commands.length && !editing.commands.length)
    editing.commands = tp.commands.map(c => ({ id: uuid(), name: c.name || '', cmd: c.cmd || '', cmdType: c.cmdType || 'generic', terminalId: '', enabled: true, exec: 'and' }));
  if (tp.health && editing.health.type === 'none')
    editing.health = Object.assign({}, editing.health, tp.health);
  renderDrawer();
}
async function onDrawerClick(e) {
  if (!editing) return;
  const rmTag = e.target.closest('[data-tagrm]');
  if (rmTag) { editing.tags = editing.tags.filter(x => x !== rmTag.dataset.tagrm); return renderDrawer(); }
  const envOp = e.target.closest('[data-envop]');
  if (envOp) { editing.env.splice(+envOp.closest('[data-env]').dataset.env, 1); return renderCmdArea(); }
  const emojiBtn = e.target.closest('[data-emoji]');
  const colorBtn = e.target.closest('[data-color]');
  const addScript = e.target.closest('[data-addscript]');
  const addSug = e.target.closest('[data-addsug]');
  const cmdOp = e.target.closest('[data-cmdop]');
  if (cmdOp) return handleCmdOp(cmdOp.dataset.cmdop, +cmdOp.closest('.cmd-item').dataset.idx);
  if (emojiBtn) { editing.icon = { type: 'emoji', value: emojiBtn.dataset.emoji }; return renderDrawer(); }
  if (colorBtn) {
    editing.color = colorBtn.dataset.color;
    if (editing.icon?.type === 'file') editing.icon = { type: 'letter', value: '' };
    return renderDrawer();
  }
  if (addScript) {
    const s = addScript.dataset.addscript;
    editing.commands.push({ id: uuid(), name: `npm run ${s}`, cmd: `npm run ${s}`, cmdType: 'npm', terminalId: '', enabled: true, exec: 'and' });
    renderCmdArea(); return;
  }
  if (addSug) {
    const [name, cmd, cmdType] = addSug.dataset.addsug.split('@@');
    editing.commands.push({ id: uuid(), name, cmd, cmdType: cmdType || 'generic', terminalId: '', enabled: true, exec: 'and' });
    renderCmdArea(); return;
  }
  const act = e.target.closest('[data-dact]')?.dataset.dact;
  if (act === 'close') closeDrawer();
  if (act === 'save') doSave();
  if (act === 'pick-dir') {
    const p = await api.selectDirectory();
    if (p) await setDrawerPath(p);
  }
  if (act === 'pick-icon') {
    const p = await api.pickIcon();
    if (p) { editing.icon = { type: 'file', value: p }; renderDrawer(); }
  }
  if (act === 'icon-letter') { editing.icon = { type: 'letter', value: '' }; renderDrawer(); }
  if (act === 'env-add') { editing.env.push({ key: '', value: '' }); renderCmdArea(); }
  if (act === 'cmd-add') {
    editing.commands.push({ id: uuid(), name: '', cmd: '', cmdType: 'generic', terminalId: '', enabled: true, exec: 'and' });
    renderCmdArea();
    const inputs = document.querySelectorAll('#cmdList .cmd-item:last-child [data-cmdfield=cmd]');
    if (inputs.length) inputs[0].focus();
  }
}
function handleCmdOp(op, idx) {
  const arr = editing.commands;
  if (op === 'del') arr.splice(idx, 1);
  if (op === 'up' && idx > 0) [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
  if (op === 'down' && idx < arr.length - 1) [arr[idx + 1], arr[idx]] = [arr[idx], arr[idx + 1]];
  renderCmdArea();
}
const debouncedSniff = debounce((idx, inputEl) => {
  const c = editing?.commands[idx];
  if (!c || c._manualType) return;
  c.cmdType = sniffCmdType(c.cmd);
  const sel = inputEl.closest('.cmd-item')?.querySelector('[data-cmdfield=cmdType]');
  if (sel) sel.value = c.cmdType;
}, 400);
function setDeepField(path, value) {
  const parts = path.split('.');
  let o = editing;
  for (let i = 0; i < parts.length - 1; i++) { if (o[parts[i]] == null || typeof o[parts[i]] !== 'object') o[parts[i]] = {}; o = o[parts[i]]; }
  o[parts[parts.length - 1]] = value;
}
function onDrawerInput(e) {
  if (!editing) return;
  if (e.target.id === 'tplPick') { if (e.target.value) applyTemplate(e.target.value); return; }
  const dep = e.target.dataset?.dep;
  if (dep) {
    editing.dependsOn = e.target.checked ? [...editing.dependsOn, dep] : editing.dependsOn.filter(x => x !== dep);
    return;
  }
  const envk = e.target.dataset?.envkey ?? e.target.dataset?.envval;
  if (envk != null && e.target.closest('[data-env]')) {
    const i = +e.target.closest('[data-env]').dataset.env;
    if (editing.env[i]) editing.env[i][e.target.dataset.envkey ? 'key' : 'value'] = e.target.value;
    return;
  }
  const field = e.target.dataset.field;
  if (field) {
    const val = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    setDeepField(field, val);
    if (field === 'health.type' || field === 'host') renderDrawer();
    return;
  }
  const cf = e.target.dataset.cmdfield;
  if (!cf) return;
  const item = e.target.closest('.cmd-item');
  const c = editing.commands[+item.dataset.idx];
  if (!c) return;
  if (cf === 'enabled') { c.enabled = e.target.checked; item.classList.toggle('disabled', !c.enabled); return; }
  if (cf === 'cmdType') { c.cmdType = e.target.value; c._manualType = true; return; }
  c[cf] = e.target.value;
  if (cf === 'cmd') debouncedSniff(+item.dataset.idx, e.target);
}
async function doSave() {
  if (saving || !editing) return;
  editing.name = editing.name.trim();
  editing.path = (editing.path || '').trim();
  editing.dependsOn = editing.dependsOn.filter(x => state.services.some(s => s.id === x));
  if (!editing.name) return toast(t('ed.errName'), 'err');
  if (!editing.path) return toast(t('ed.errPath'), 'err');
  if (!editing.commands.length) {
    const go = await confirmDialog({ title: t('ed.noCmdTitle'), message: t('ed.noCmdMsg'), okText: t('common.save'), cancelText: t('common.cancel') });
    if (!go) return;
  }
  for (const c of editing.commands) delete c._manualType;
  saving = true;
  const r = await api.saveService(JSON.parse(JSON.stringify(editing)));
  saving = false;
  if (!r.ok) return toast(r.error || t('toast.saveFail'), 'err');
  await reload();
  closeDrawer();
  toast(t('toast.saved'), 'ok');
}
