/** [N123 R172/R251/R252] 插件供应链元数据（audit/sbom/provenance）清单校验单源：
 *  - 缺失字段不阻塞安装；出现即严格校验（字段白名单、长度、URL 安全、SBOM 子集）
 *  - 仅透传与展示，不参与透明日志链字段（链零变更）
 *  - 纯函数，供 market-service / market-server / plugin-service 与单测共用。 */
const MAX_URL = 2048;

function isSafeHttpUrl(raw, opts = {}) {
  const s = String(raw || '').trim();
  if (!s || s.length > MAX_URL) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (typeof opts.outboundOk === 'function' && !opts.outboundOk(s)) return false;
  return true;
}

function textValue(v, max, label) {
  if (typeof v !== 'string') return { ok: false, error: `${label} 必须为字符串` };
  const s = v.trim();
  if (!s || s.length > max) return { ok: false, error: `${label} 长度需在 1..${max}` };
  if (/[\u0000-\u001f\u007f]/.test(s)) return { ok: false, error: `${label} 含控制字符` };
  return { ok: true, value: s };
}

function normalizeAudit(raw, opts = {}) {
  if (raw == null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'audit 必须为对象' };
  for (const k of Object.keys(raw)) if (!['url', 'sha256', 'ts'].includes(k)) return { ok: false, error: `audit 未知字段：${k}` };
  const url = String(raw.url || '').trim();
  if (!isSafeHttpUrl(url, opts)) return { ok: false, error: 'audit.url 非法（仅允许 http/https、无 userinfo、≤2048）' };
  const out = { url };
  if (raw.sha256 != null) {
    if (!/^[0-9a-f]{64}$/.test(String(raw.sha256))) return { ok: false, error: 'audit.sha256 需 64 位小写 hex' };
    out.sha256 = String(raw.sha256);
  }
  if (raw.ts != null) {
    if (typeof raw.ts === 'number') {
      if (!Number.isFinite(raw.ts) || raw.ts < 0) return { ok: false, error: 'audit.ts 数值非法' };
      out.ts = raw.ts;
    } else {
      const r = textValue(raw.ts, 40, 'audit.ts');
      if (!r.ok) return r;
      out.ts = r.value;
    }
  }
  return { ok: true, value: out };
}

function sbomSummary(sbom) {
  if (!sbom) return null;
  const set = new Set();
  for (const c of sbom.components || []) {
    if (c.license) set.add(c.license);
    for (const l of c.licenses || []) if (l) set.add(l);
  }
  return { format: sbom.bomFormat, specVersion: sbom.specVersion, componentCount: (sbom.components || []).length, licenses: [...set].slice(0, 20) };
}

function normalizeSbom(raw) {
  if (raw == null) return { ok: true, value: null, summary: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'sbom 必须为对象' };
  const fmtRaw = String(raw.bomFormat || '');
  if (!/^(cyclonedx|spdx)$/i.test(fmtRaw)) return { ok: false, error: 'sbom.bomFormat 仅支持 CycloneDX/SPDX' };
  const bomFormat = /^spdx$/i.test(fmtRaw) ? 'SPDX' : 'CycloneDX';
  const specR = textValue(raw.specVersion, 20, 'sbom.specVersion');
  if (!specR.ok) return specR;
  if (!Array.isArray(raw.components)) return { ok: false, error: 'sbom.components 必须为数组' };
  if (raw.components.length > 500) return { ok: false, error: 'sbom.components 超过 500 项' };
  const components = [];
  for (const c of raw.components) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, error: 'sbom.components 项必须为对象' };
    const nr = textValue(c.name, 100, 'sbom.component.name');
    if (!nr.ok) return nr;
    const comp = { name: nr.value };
    if (c.version != null) { const vr = textValue(String(c.version), 50, 'sbom.component.version'); if (!vr.ok) return vr; comp.version = vr.value; }
    if (c.license != null) { const lr = textValue(c.license, 80, 'sbom.component.license'); if (!lr.ok) return lr; comp.license = lr.value; }
    if (c.licenses != null) {
      if (!Array.isArray(c.licenses) || c.licenses.length > 20) return { ok: false, error: 'sbom.component.licenses 最多 20 项' };
      const ls = [];
      for (const l of c.licenses) { const lr = textValue(l, 80, 'sbom.component.licenses[]'); if (!lr.ok) return lr; ls.push(lr.value); }
      comp.licenses = ls;
    }
    if (c.hash != null) { const hr = textValue(c.hash, 128, 'sbom.component.hash'); if (!hr.ok) return hr; comp.hash = hr.value; }
    components.push(comp);
  }
  const value = { bomFormat, specVersion: specR.value, components };
  return { ok: true, value, summary: sbomSummary(value) };
}

function normalizeProvenance(raw) {
  if (raw == null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'provenance 必须为对象' };
  const allowed = ['builder', 'sourceRepo', 'commit', 'builtAt', 'signatureRef'];
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) return { ok: false, error: `provenance 未知字段：${k}` };
  const out = {};
  if (raw.builder != null) { const r = textValue(raw.builder, 120, 'provenance.builder'); if (!r.ok) return r; out.builder = r.value; }
  if (raw.sourceRepo != null) {
    if (!isSafeHttpUrl(raw.sourceRepo)) return { ok: false, error: 'provenance.sourceRepo 非法（仅允许 http/https、无 userinfo、≤2048）' };
    out.sourceRepo = String(raw.sourceRepo).trim();
  }
  if (raw.commit != null) {
    if (!/^[0-9a-f]{7,40}$/i.test(String(raw.commit))) return { ok: false, error: 'provenance.commit 需 7..40 位 hex' };
    out.commit = String(raw.commit).toLowerCase();
  }
  if (raw.builtAt != null) {
    if (typeof raw.builtAt === 'number') { if (!Number.isFinite(raw.builtAt) || raw.builtAt < 0) return { ok: false, error: 'provenance.builtAt 数值非法' }; out.builtAt = raw.builtAt; }
    else { const r = textValue(raw.builtAt, 40, 'provenance.builtAt'); if (!r.ok) return r; out.builtAt = r.value; }
  }
  if (raw.signatureRef != null) { const r = textValue(raw.signatureRef, 200, 'provenance.signatureRef'); if (!r.ok) return r; out.signatureRef = r.value; }
  return { ok: true, value: out };
}

function normalizePluginMeta(man, opts = {}) {
  const src = man && typeof man === 'object' ? man : {};
  const errors = [];
  const audit = normalizeAudit(src.audit, opts);
  if (!audit.ok) errors.push(audit.error);
  const sbom = normalizeSbom(src.sbom);
  if (!sbom.ok) errors.push(sbom.error);
  const prov = normalizeProvenance(src.provenance);
  if (!prov.ok) errors.push(prov.error);
  return {
    ok: errors.length === 0, errors,
    audit: audit.ok ? audit.value : null,
    sbom: sbom.ok ? sbom.value : null,
    sbomSummary: sbom.ok ? sbom.summary : null,
    provenance: prov.ok ? prov.value : null,
  };
}

/** 清单落盘/索引透传字段：仅包含存在且合法的字段（审计链条目不增字段） */
function metaFieldsOf(man, opts = {}) {
  const r = normalizePluginMeta(man, opts);
  const out = {};
  if (r.audit) out.audit = r.audit;
  if (r.sbom) out.sbom = r.sbom;
  if (r.provenance) out.provenance = r.provenance;
  return out;
}

/** UI/扫描展示用宽松版本：非法字段隐藏，其余合法字段仍展示 */
function pluginUiMeta(man, opts = {}) {
  const r = normalizePluginMeta(man, opts);
  const out = {};
  if (r.audit) out.audit = r.audit;
  if (r.sbomSummary) out.sbom = r.sbomSummary;
  if (r.provenance) out.provenance = r.provenance;
  return out;
}

module.exports = { isSafeHttpUrl, normalizeAudit, normalizeSbom, sbomSummary, normalizeProvenance, normalizePluginMeta, metaFieldsOf, pluginUiMeta };
