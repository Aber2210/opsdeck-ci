#!/usr/bin/env node
/** [v12] 依赖安全门禁：npm audit --json → high/critical 阻断；LSM_AUDIT_ALLOW=modA,modB 显式豁免（记录在案） */
const { spawnSync } = require('child_process');
const r = spawnSync('npm', ['audit', '--json'], { encoding: 'utf8', shell: process.platform === 'win32' });
let j;
try { j = JSON.parse(r.stdout || '{}'); } catch { console.error('[audit-deps] npm audit 输出解析失败'); process.exit(1); }
const meta = (j.metadata && j.metadata.vulnerabilities) || {};
console.log(`[audit-deps] critical=${meta.critical || 0} high=${meta.high || 0} moderate=${meta.moderate || 0} low=${meta.low || 0}`);
const allow = new Set(String(process.env.LSM_AUDIT_ALLOW || '').split(',').map(s => s.trim()).filter(Boolean));
const bad = [];
for (const [name, adv] of Object.entries(j.vulnerabilities || {})) {
  if (adv.severity === 'high' || adv.severity === 'critical') {
    if (allow.has(name)) { console.log(`[audit-deps] ⚠ 豁免：${name}(${adv.severity})`); continue; }
    bad.push(`${name}(${adv.severity})`);
  }
}
if (bad.length) { console.error('[audit-deps] ✗ 高危依赖：' + bad.join(', ') + '（升级或以 LSM_AUDIT_ALLOW 显式豁免）'); process.exit(1); }
console.log('[audit-deps] ✓ 通过');
