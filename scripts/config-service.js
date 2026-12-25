/** [N45] Git 配置变更流 / 配置服务客户端领域服务（自 main.js 迁出）：
 *  Git 远端/预览/应用/回滚/推送/PR 列表、PR 摘要、schema 版本、冲突检测、配置服务 HTTP 客户端与提案/评论转发。
 *  状态与主进程能力经 deps 注入：getDb()、saveDb()、uuid()、hasCycle()、t()、auditLog()、
 *  outboundOk()、resolveEnvValue()、maskedDb()、gitDir()、rollbackFile()、runCapture()、whichSync()、vault；
 *  可选 fetchFn/spawnFn/homedir 供单测。IPC 注册仍留 main.js（P3 迁移）。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { sanitizeDeep, readBodyCapped, writeJsonAtomic } = require('./util-lib.js');
const { normalizeService, normalizeProfile, isValidServiceId } = require('./normalize-lib.js');
const { serviceDiff, detectConflicts: detectConflictsLib, pathSet, pathGet, normalizeBaseArray } = require('./config-diff-lib.js');
const { validateRemoteServices: validateRemoteServicesLib, secretWarnings: secretWarningsLib, buildPushSummary } = require('./config-service-lib.js');   /* [N65] 纯函数单源 */
const { SUPPORTED_SCHEMA, schemaNoteKey } = require('./config-schema-lib.js');   /* [N112 R116] 独立 schema 文件单一来源 */
const { computeImpact } = require('./impact-lib.js');   /* [N113 R274] 提案影响提示（dependents/健康缺失） */

/* [N25] 配置服务响应体上限（2MB；服务端均为小 JSON，/api/config 可能较大） */
const CFG_SVC_MAX_BYTES = 2 * 1024 * 1024;

function createConfigService(deps) {
  const {
    getDb, saveDb, uuid, hasCycle, t, auditLog, outboundOk, resolveEnvValue,
    maskedDb, gitDir, rollbackFile, runCapture, whichSync, vault,
    fetchFn = (...a) => fetch(...a),
    spawnFn = spawn,
    homedir = () => os.homedir(),
  } = deps;

  function runGit(args, cwd) {
    return new Promise(resolve => {
      let out = '', err = '';
      try {
        const c = spawnFn('git', args, { cwd, windowsHide: true });
        c.stdout.on('data', d => { out += d; });
        c.stderr.on('data', d => { err += d; });
        c.on('error', e => resolve({ code: -1, out, err: err + e.message }));
        c.on('close', code => resolve({ code, out, err }));
      } catch (e) { resolve({ code: -1, out, err: String(e.message) }); }
    });
  }
  function gitRemoteUrl() {
    const db = getDb();
    const c = db.settings.configRepo || {};
    let url = String(c.url || '').trim();
    if (!url) return null;
    if (c.token && /^https:\/\//i.test(url)) url = url.replace(/^https:\/\//i, `https://x-access-token:${resolveEnvValue(c.token)}@`);   /* [S-11 深化] */
    return url;
  }
  async function gitEnsureRemote() {
    const db = getDb();
    const url = gitRemoteUrl();
    if (!url) return { ok: false, error: t('cf.errUrl') };
    const branch = (db.settings.configRepo.branch || 'main').trim();
    const dir = gitDir();
    if (!fs.existsSync(path.join(dir, '.git'))) {
      fs.rmSync(dir, { recursive: true, force: true });
      const r = await runGit([ '-c', 'protocol.ext.allow=never', 'clone', '--depth', '1', '-b', branch, url, dir], homedir());
      if (r.code !== 0) return { ok: false, error: (r.err || r.out).trim().slice(0, 300) };
    } else {
      const r = await runGit(['fetch', 'origin', branch], dir);
      if (r.code !== 0) return { ok: false, error: (r.err || r.out).trim().slice(0, 300) };
    }
    return { ok: true, branch, dir };
  }
  async function gitShowFile(dir, branch, file) {
    const r = await runGit(['show', `origin/${branch}:${file}`], dir);
    if (r.code !== 0) return null;
    try { return JSON.parse(r.out); } catch { return null; }
  }
  async function gitListTemplates(dir, branch) {
    const r = await runGit(['ls-tree', '--name-only', `origin/${branch}`, 'templates/'], dir);
    if (r.code !== 0) return [];
    const out = [];
    for (const f of r.out.split('\n').map(s => s.trim()).filter(x => x.endsWith('.json'))) {
      const c = await runGit(['show', `origin/${branch}:${f}`], dir);
      if (c.code === 0) { try { out.push(JSON.parse(c.out)); } catch {} }
    }
    return out;
  }
  function validateRemoteServices(remotes) { return validateRemoteServicesLib(remotes, t); }
  function secretWarnings(remotes) { return secretWarningsLib(remotes, vault, t); }
  function detectConflicts(local, remote, extBase) {
    const db = getDb();
    return detectConflictsLib(local, remote, extBase, db.configBase && db.configBase.services);
  }
  function buildPreview(remoteData, extBase) {
    const db = getDb();
    const remotes = (remoteData.services || []).map(s => normalizeService(Object.assign({}, s)));
    const rProf = (remoteData.profiles || []).map(normalizeProfile);
    const rt = remoteData.templates || [];
    const byId = new Map(db.services.map(s => [s.id, s]));
    const services = [];
    for (const r of remotes) {
      const l = byId.get(r.id);
      if (!l) services.push({ op: 'add', id: r.id, name: r.name, fields: [] });
      else {
        const fields = [];
        serviceDiff(l, r, fields);
        const conflict = detectConflicts(l, r, extBase);
        if (fields.length) services.push({ op: 'modify', id: r.id, name: r.name, fields, conflict });
      }
    }
    for (const [id, l] of byId) if (!remotes.some(r => r.id === id)) services.push({ op: 'remove', id, name: l.name, fields: [] });
    const profiles = [];
    const rpm = new Map(rProf.map(p => [p.id, p]));
    for (const p of rProf) if (!db.profiles.some(x => x.id === p.id)) profiles.push({ op: 'add', id: p.id, name: p.name });
    for (const p of db.profiles) if (!rpm.has(p.id)) profiles.push({ op: 'remove', id: p.id, name: p.name });
    const templates = [];
    for (const tp of rt) { if (!tp || !tp.name) continue; if (!(db.templates || []).some(x => x.id === (tp.id || tp.name))) templates.push({ op: 'add', id: tp.id || tp.name, name: tp.name }); }
    const sv = Number(remoteData.schemaVersion) || 1;
    const note = schemaNoteKey(sv, SUPPORTED_SCHEMA);
    return { ok: true, services, profiles, templates, schemaVersion: sv,
      schemaNote: note ? t(note.key, note.params) : null,
      issues: validateRemoteServices(remotes), secretWarnings: secretWarnings(remotes),
      impact: computeImpact(db.services, remotes),
      remote: { services: remotes, profiles: rProf, templates: rt } };
  }
  async function configPreview() {
    const g = await gitEnsureRemote();
    if (!g.ok) return g;
    const rs = await gitShowFile(g.dir, g.branch, 'services.json');
    const rp = await gitShowFile(g.dir, g.branch, 'profiles.json');
    const rt = await gitListTemplates(g.dir, g.branch);
    const schema = await gitShowFile(g.dir, g.branch, 'lsm-schema.json');
    const out = buildPreview({
      services: (rs && Array.isArray(rs.services) ? rs.services : (Array.isArray(rs) ? rs : [])),
      profiles: (Array.isArray(rp) ? rp : (rs && Array.isArray(rs.profiles) ? rs.profiles : [])),
      templates: rt,
      schemaVersion: schema && schema.version,
    });
    return out;
  }
  function cfgSvcBase() { const db = getDb(); return String((db.settings.configService || {}).url || '').trim().replace(/\/+$/, ''); }
  function cfgSvcHeaders() { const db = getDb(); const tk = resolveEnvValue((db.settings.configService || {}).token || ''); return tk ? { Authorization: 'Bearer ' + tk } : {}; }   /* [S-11 深化] */
  /* 配置服务请求统一出口：与其余外呼一致先过 outboundOk；禁止自动跟随重定向（每跳不校验）；
     统一超时/调用方合并 Authorization 头。注意 outboundOk 仅校验协议/凭据，不拦局域网/回环（见 docs/07）。 */
  async function cfgSvcFetch(pathname, opts = {}) {
    const base = cfgSvcBase();
    if (!base || !outboundOk(base)) throw new Error(t('cfgsv.errUrl'));
    const { timeout = 10000, headers, ...init } = opts;
    const res = await fetchFn(base + pathname, Object.assign({ redirect: 'error', signal: AbortSignal.timeout(timeout) }, init,
      { headers: Object.assign({}, cfgSvcHeaders(), headers || {}) }));
    let text;
    try { text = await readBodyCapped(res, CFG_SVC_MAX_BYTES); }
    catch (e) { if (e && e.code === 'BODY_TOO_LARGE') throw new Error(t('cfgsv.errLarge')); throw e; }
    const h = new globalThis.Headers(res.headers); h.delete('content-encoding'); h.delete('content-length'); h.delete('transfer-encoding');
    return new globalThis.Response([204, 205, 304].includes(res.status) ? null : text, { status: res.status, statusText: res.statusText, headers: h });
  }
  async function cfgSvcTest() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch('/api/me', { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      return { ok: true, user: j.user, role: j.role };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcPreview() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    let j;
    try {
      const r = await cfgSvcFetch('/api/config', { timeout: 10000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      j = await r.json();
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    if (!j || !j.config) return { ok: false, error: t('cf.vNoPath') };
    let extBase = null;
    try {
      const br = await cfgSvcFetch('/api/base', { timeout: 6000 });
      if (br.ok) {
        const bj = await br.json();
        extBase = bj.base ? normalizeBaseArray(bj.base.services) : null;   /* 【D4】数组→map，否则 detectConflicts 恒取不到 */
      }
    } catch (e2) { console.warn('[LSM] cfgsvc base 拉取失败:', (e2 && e2.message) || e2); }
    const out = buildPreview(j.config, extBase);
    out.source = 'svc';
    return out;
  }
  async function cfgsvcPushNow() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    const masked = maskedDb();
    const body = JSON.stringify({ schemaVersion: SUPPORTED_SCHEMA, services: masked.services, terminals: masked.terminals, profiles: masked.profiles, templates: masked.templates });
    try {
      const r = await cfgSvcFetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, timeout: 15000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      auditLog('cfgsvc.push', `services=${masked.services.length}`);
      snapshotConfigBase();
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcPropose(pRaw) {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    const pt = sanitizeDeep(pRaw) || {};
    const tags = (Array.isArray(pt.tags) ? pt.tags : String(pt.tags || '').split(',')).map(x => String(x).trim()).filter(Boolean).slice(0, 5);
    const masked = maskedDb();
    const body = JSON.stringify(Object.assign({ schemaVersion: SUPPORTED_SCHEMA, services: masked.services, terminals: masked.terminals, profiles: masked.profiles, templates: masked.templates }, tags.length ? { tags } : {}));
    try {
      const r = await cfgSvcFetch('/api/proposal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, timeout: 15000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      auditLog('cfgsvc.propose', `#${j.id}`);
      return { ok: true, id: j.id };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcProposals() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch('/api/proposals', { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      return { ok: true, proposals: (await r.json()).proposals || [] };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcDecide(pRaw) {
    const p = sanitizeDeep(pRaw) || {};
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(String(p.id || ''))}/${p.approve ? 'approve' : 'reject'}`, { method: 'POST', timeout: 10000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      auditLog('cfgsvc.decide', `#${p.id} ${p.approve ? 'approve' : 'reject'}`);
      return { ok: true };
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcHistory() {
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch('/api/history', { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      return { ok: true, history: (await r.json()).history || [] };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  async function cfgSvcProposalDetail(pRaw) {
    const id = String((sanitizeDeep(pRaw) || {}).id || '');
    if (!cfgSvcBase() || !id) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(id)}`, { timeout: 8000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      return { ok: true, proposal: (j && j.proposal) ? j.proposal : j };   /* [N113] 解包服务端 {ok,proposal}，兼容裸对象 */
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcComment(pRaw) {
    const p = sanitizeDeep(pRaw) || {};
    const id = String(p.id || '');
    if (!cfgSvcBase() || !id) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(id)}/comment`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: String(p.text || '').slice(0, 500), replyTo: p.replyTo == null ? null : +p.replyTo }), timeout: 8000 });
      return await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcCommentEdit(pRaw) {     /* [v14.3] 评论编辑（own-only 由服务端裁决） */
    const p = sanitizeDeep(pRaw) || {};
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(String(p.id || ''))}/comment/${+p.idx}/edit`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: String(p.text || '').slice(0, 500) }), timeout: 8000 });
      return await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcCommentDelete(pRaw) {   /* [v14.3] 评论删除 */
    const p = sanitizeDeep(pRaw) || {};
    if (!cfgSvcBase()) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/proposals/${encodeURIComponent(String(p.id || ''))}/comment/${+p.idx}`,
        { method: 'DELETE', timeout: 8000 });
      return await r.json();
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  async function cfgSvcPullAt(pRaw) {    /* 历史回放：拉取某时点配置做预览 */
    const ts = (sanitizeDeep(pRaw) || {}).ts;
    if (!cfgSvcBase() || !ts) return { ok: false, error: t('cfgsv.errUrl') };
    try {
      const r = await cfgSvcFetch(`/api/config?at=${encodeURIComponent(ts)}`, { timeout: 10000 });
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
      const j = await r.json();
      if (!j || !j.config) return { ok: false, error: t('cf.vNoPath') };
      let extBase = null;
      try {
        const br = await cfgSvcFetch('/api/base', { timeout: 6000 });
        if (br.ok) { const bj = await br.json(); extBase = normalizeBaseArray(bj && bj.base && bj.base.services); }
      } catch (e3) { console.warn('[LSM] cfgsvc base 拉取失败:', (e3 && e3.message) || e3); }
      const out = buildPreview(j.config, extBase);
      out.source = 'svc';
      return out;
    } catch (e2) { return { ok: false, error: String(e2.message || e2) }; }
  }
  function snapshotConfigBase() {
    const db = getDb();
    db.configBase = {
      ts: Date.now(),
      services: Object.fromEntries(db.services.map(s => [s.id, JSON.parse(JSON.stringify(s))])),
      profiles: Object.fromEntries(db.profiles.map(x => [x.id, JSON.parse(JSON.stringify(x))])),
    };
    saveDb();
  }
  async function configApplySet(p) {
    const db = getDb();
    const source = (p || {}).source || 'git';
    let g = null;
    if (source !== 'svc') {
      g = await gitEnsureRemote();
      if (!g.ok) return g;
    }
    const preview = (p || {}).preview || {};
    const selRaw = (p || {}).selected;
    const sel = new Set(Array.isArray(selRaw) ? selRaw : []);
    const hasSel = Array.isArray(selRaw);
    const rs = (preview.remote && preview.remote.services) || [];
    const rp = (preview.remote && preview.remote.profiles) || [];
    const rt = (preview.remote && preview.remote.templates) || [];
    const blocked = new Set(validateRemoteServices(rs).filter(x => x.blocking).map(x => { const s = rs.find(v => v.name === x.service || v.id === x.service); return s ? s.id : x.service; }));
    const snap = { ts: Date.now(), services: { added: [], modified: {}, removed: [] }, profiles: { added: [], modified: {}, removed: [] }, templates: { added: [] } };
    const applyOp = (kind, ch) => {
      if (hasSel && !sel.has(kind + ':' + ch.id)) return;
      if (ch.op === 'add' && blocked.has(ch.id)) return;
      if (ch.op === 'add') {
        const r = rs.find(x => x.id === ch.id) || rp.find(x => x.id === ch.id);
        if (r) {
          /* [O-A1] 远端服务 add 入库前 id 规整（与 applyImportedData [F-01] 同语义）：validateRemoteServices
             只查 id 存在性，非法 id（如 ..\..\pwn）可过校验 → 落库后日志 sink 路径逃逸 */
          if (kind === 's' && (!r.id || !isValidServiceId(r.id))) r.id = uuid();
          /* [R3-A-05] 远端 profile 经 normalizeProfile 入库（id 非 UUID 形态重生成，name/serviceIds 收敛） */
          (kind === 's' ? db.services : db.profiles).push(kind === 's' ? r : normalizeProfile(r));
          snap[kind === 's' ? 'services' : 'profiles'].added.push(r.id);   /* [O-A1] 记入库后实际 id（重生成时异于 ch.id，保证 cycle 回滚可寻址） */
        }
      }
      else if (ch.op === 'modify') {
        const arr = kind === 's' ? db.services : db.profiles;
        const i = arr.findIndex(s => s.id === ch.id);
        const r = (kind === 's' ? rs : rp).find(x => x.id === ch.id);
        if (i >= 0 && r) {
          const o = arr[i];
          const res = ((p || {}).resolutions || {})[ch.id] || {};
          let final = JSON.parse(JSON.stringify(r));
          if (kind !== 's') final = normalizeProfile(final);   /* [R3-A-05] 远端 profile 同样归一 */
          if (res && Object.keys(res).length) {
            for (const [f, side] of Object.entries(res))
              if (side === 'local') pathSet(final, f, pathGet(o, f));
          }
          arr[i] = final;
          snap[kind === 's' ? 'services' : 'profiles'].modified[ch.id] = o;
        }
      }
      else if (ch.op === 'remove') { const arr = kind === 's' ? db.services : db.profiles; const i = arr.findIndex(s => s.id === ch.id); if (i >= 0) { const o = arr[i]; arr.splice(i, 1); snap[kind === 's' ? 'services' : 'profiles'].removed.push(o); } }
    };
    for (const ch of (preview.services || [])) applyOp('s', ch);
    for (const ch of (preview.profiles || [])) applyOp('p', ch);
    for (const ch of (preview.templates || [])) {
      if (hasSel && !sel.has('t:' + ch.id)) continue;
      const r = rt.find(x => (x.id || x.name) === ch.id);
      /* [FC-1] 远端模板 id 与服务 id 同语义校验：非法/缺失一律 uuid 重生成（同 O-A1 svc 分支），防 tpl-<id>.json 路径逃逸 */
      if (r && !(db.templates || []).some(x => x.id === (r.id || r.name))) {
        const tid = (r.id && isValidServiceId(r.id)) ? r.id : uuid();
        db.templates.push(Object.assign({}, r, { id: tid }));
        snap.templates.added.push(ch.id);
      }
    }
    if (hasCycle()) {
      for (const id of snap.services.added) db.services = db.services.filter(s => s.id !== id);
      for (const [id, old] of Object.entries(snap.services.modified)) { const i = db.services.findIndex(s => s.id === id); if (i >= 0) db.services[i] = old; }
      for (const old of snap.services.removed) if (!db.services.some(s => s.id === old.id)) db.services.push(old);
      return { ok: false, error: t('err.cycle') };
    }
    await writeJsonAtomic(rollbackFile(), JSON.stringify(snap));   /* [F-16] 原子写（回滚快照损坏=不可回滚） */
    saveDb(true);
    db.settings.configSchemaVersion = SUPPORTED_SCHEMA;
    if (g) await runGit(['reset', '--hard', `origin/${g.branch}`], g.dir);
    /* 成功后写合并 base（方向3）： */
    snapshotConfigBase();
    auditLog('config.apply', `svc=${snap.services.added.length + Object.keys(snap.services.modified).length + snap.services.removed.length}`);
    return { ok: true,
      counts: { services: snap.services.added.length + Object.keys(snap.services.modified).length + snap.services.removed.length, profiles: snap.profiles.added.length + Object.keys(snap.profiles.modified).length + snap.profiles.removed.length, templates: snap.templates.added.length },
      skipped: [...blocked] };
  }
  async function configRollback() {
    const db = getDb();
    let snap;
    try { snap = JSON.parse(await fsp.readFile(rollbackFile(), 'utf8')); } catch { return { ok: false, error: t('cf.noRollback') }; }
    for (const id of snap.services.added) db.services = db.services.filter(s => s.id !== id);
    for (const [id, old] of Object.entries(snap.services.modified)) { const i = db.services.findIndex(s => s.id === id); if (i >= 0) db.services[i] = old; }
    for (const old of snap.services.removed) if (!db.services.some(s => s.id === old.id)) db.services.push(old);
    for (const id of snap.profiles.added) db.profiles = db.profiles.filter(s => s.id !== id);
    for (const [id, old] of Object.entries(snap.profiles.modified)) { const i = db.profiles.findIndex(s => s.id === id); if (i >= 0) db.profiles[i] = old; }
    for (const old of snap.profiles.removed) if (!db.profiles.some(s => s.id === old.id)) db.profiles.push(old);
    for (const id of snap.templates.added) db.templates = (db.templates || []).filter(s => s.id !== id);
    saveDb(true);
    await fsp.unlink(rollbackFile()).catch(() => {});
    auditLog('config.rollback', '');
    return { ok: true };
  }
  async function configPushNow(wantPR) {
    const db = getDb();
    const url = gitRemoteUrl();
    if (!url) return { ok: false, error: t('cf.errUrl') };
    const branch = (db.settings.configRepo.branch || 'main').trim();
    const dir = gitDir();
    if (!fs.existsSync(path.join(dir, '.git'))) return { ok: false, error: t('cf.needClone') };
    await fsp.mkdir(path.join(dir, 'templates'), { recursive: true });
    let oldServices = null;
    try { oldServices = JSON.parse(await fsp.readFile(path.join(dir, 'services.json'), 'utf8')); } catch {}
    const masked = maskedDb();
    await fsp.writeFile(path.join(dir, 'services.json'), JSON.stringify({ services: masked.services, terminals: masked.terminals, profiles: masked.profiles }, null, 2), 'utf8');
    await fsp.writeFile(path.join(dir, 'profiles.json'), JSON.stringify(masked.profiles || [], null, 2), 'utf8');
    await fsp.writeFile(path.join(dir, 'lsm-schema.json'), JSON.stringify({ version: SUPPORTED_SCHEMA }, null, 2), 'utf8');
    for (const f of fs.readdirSync(path.join(dir, 'templates')).filter(x => x.endsWith('.json'))) fs.rmSync(path.join(dir, 'templates', f));
    for (const tp of (db.templates || [])) await fsp.writeFile(path.join(dir, 'templates', `tpl-${tp.id && isValidServiceId(tp.id) ? tp.id : uuid()}.json`), JSON.stringify(tp, null, 2), 'utf8');   /* [FC-1] sink 纵深防御：非法 id 不入文件名 */
    await fsp.writeFile(path.join(dir, 'lsm-change-summary.md'),
      buildPushSummary(oldServices && oldServices.services, masked.services, masked.profiles || [], db.templates || []), 'utf8');
    await runGit(['config', 'protocol.ext.allow', 'never'], dir);
    let r = await runGit(['add', '-A'], dir);
    if (r.code !== 0) return { ok: false, error: t('sy.err', { msg: r.err.slice(0, 300) }) };
    r = await runGit(['commit', '-m', `LSM config sync ${new Date().toISOString()}`], dir);
    if (r.code !== 0 && !/nothing to commit|no changes added/i.test(r.out + r.err))
      return { ok: false, error: t('sy.err', { msg: (r.err || r.out).slice(0, 300) }) };
    if (/nothing to commit|no changes added/i.test(r.out + r.err)) return { ok: true, upToDate: true };
    const pushBranch = wantPR ? `lsm-sync-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)}` : branch;
    r = await runGit(['push', 'origin', `HEAD:${pushBranch}`], dir);
    if (r.code !== 0) return { ok: false, error: t('sy.err', { msg: (r.err || r.out).slice(0, 300) }) };
    let prUrl = null;
    if (wantPR) {
      const gh = whichSync('gh');
      if (gh) {
        const gr = await runCapture(gh, ['pr', 'create', '--title', `LSM config sync ${new Date().toISOString().slice(0, 16)}`,
          '--body-file', path.join(dir, 'lsm-change-summary.md'), '--base', branch, '--head', pushBranch], dir);
        const m = /https:\/\/\S+\/pull\/\d+/.exec(String(gr || ''));
        if (m) prUrl = m[0];
      }
      if (!prUrl) {
        const m = /^https:\/\/[^\/]+\/([^\/]+)\/([^\/]+?)(?:\.git)?$/.exec(String(db.settings.configRepo.url || '').trim());
        if (m) prUrl = `https://github.com/${m[1]}/${m[2]}/compare/${branch}...${pushBranch}`;
      }
    }
    auditLog('config.push', `${pushBranch}${prUrl ? ' +PR' : ''}`);
    snapshotConfigBase();
    return { ok: true, prUrl, branch: pushBranch };
  }
  async function configPrList() {
    const dir = gitDir();
    if (!fs.existsSync(path.join(dir, '.git'))) return { ok: false, error: t('cf.needClone') };
    const gh = whichSync('gh');
    if (!gh) return { ok: false, gh: false };
    const out = await runCapture(gh, ['pr', 'list', '--json', 'number,title,url', '--state', 'open', '--limit', '20'], dir);
    try { return { ok: true, prs: JSON.parse(String(out || '[]')) }; }
    catch { return { ok: false, error: 'gh parse' }; }
  }

  function registerIpc(ipcHandle) {     /* [N56] IPC 注册迁出 main.js */
    ipcHandle('config:preview', () => configPreview());
    ipcHandle('cfgsvc:test', () => cfgSvcTest());
    ipcHandle('cfgsvc:preview', () => cfgSvcPreview());
    ipcHandle('cfgsvc:push', () => cfgsvcPushNow());
    ipcHandle('cfgsvc:propose', (e, pRaw) => cfgSvcPropose(pRaw));
    ipcHandle('cfgsvc:proposals', () => cfgSvcProposals());
    ipcHandle('cfgsvc:decide', (e, pRaw) => cfgSvcDecide(pRaw));
    ipcHandle('cfgsvc:history', () => cfgSvcHistory());
    ipcHandle('cfgsvc:proposalDetail', (e, pRaw) => cfgSvcProposalDetail(pRaw));
    ipcHandle('cfgsvc:comment', (e, pRaw) => cfgSvcComment(pRaw));
    ipcHandle('cfgsvc:commentEdit', (e, pRaw) => cfgSvcCommentEdit(pRaw));     /* [v14.3] 评论编辑（own-only 由服务端裁决） */
    ipcHandle('cfgsvc:commentDelete', (e, pRaw) => cfgSvcCommentDelete(pRaw));   /* [v14.3] 评论删除 */
    ipcHandle('cfgsvc:pullAt', (e, pRaw) => cfgSvcPullAt(pRaw));    /* 历史回放：拉取某时点配置做预览 */
    ipcHandle('config:applySet', (e, p) => configApplySet(p));
    ipcHandle('config:rollback', () => configRollback());
    ipcHandle('config:push', (e, p) => configPushNow(!!(p && p.pr)));
    ipcHandle('config:prlist', () => configPrList());
  }

  return {
    SUPPORTED_SCHEMA, runGit, gitRemoteUrl, gitEnsureRemote, gitShowFile, gitListTemplates,
    validateRemoteServices, secretWarnings, detectConflicts, buildPreview, configPreview,
    cfgSvcBase, cfgSvcHeaders, cfgSvcFetch, cfgSvcTest, cfgSvcPreview, cfgsvcPushNow,
    cfgSvcPropose, cfgSvcProposals, cfgSvcDecide, cfgSvcHistory, cfgSvcProposalDetail,
    cfgSvcComment, cfgSvcCommentEdit, cfgSvcCommentDelete, cfgSvcPullAt,
    snapshotConfigBase, configApplySet, configRollback, buildPushSummary, configPushNow, configPrList,
    registerIpc,
  };
}

module.exports = { createConfigService, SUPPORTED_SCHEMA };
