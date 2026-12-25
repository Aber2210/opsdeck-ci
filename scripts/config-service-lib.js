/** [N65] 配置变更流纯函数（自 scripts/config-service.js 外移，行为等价）：
 *  远端服务校验 / 密钥告警 / 推送摘要；无状态，t/vault 经参数注入。 */
function validateRemoteServices(remotes, t) {
  const issues = [];
  remotes.forEach((s, idx) => {
    const label = s.name || s.id || `#${idx}`;
    if (!s.id) issues.push({ service: label, field: 'id', blocking: true, msg: t('cf.vNoId') });
    if (!s.name) issues.push({ service: label, field: 'name', blocking: true, msg: t('cf.vNoName') });
    if (!s.path) issues.push({ service: label, field: 'path', blocking: true, msg: t('cf.vNoPath') });
    (s.commands || []).forEach((c, ci) => { if (!c || !c.cmd) issues.push({ service: label, field: `commands[${ci}]`, blocking: false, msg: t('cf.vEmptyCmd') }); });
    if (s.health && s.health.port && !/^\d+$/.test(String(s.health.port))) issues.push({ service: label, field: 'health.port', blocking: false, msg: t('cf.vPort') });
    if (s.dependsOn && !Array.isArray(s.dependsOn)) issues.push({ service: label, field: 'dependsOn', blocking: false, msg: t('cf.vArray') });
  });
  return issues;
}

function secretWarnings(remotes, vault, t) {
  const warns = [];
  const seen = new Set();
  for (const s of remotes) for (const ev of (s.env || [])) {
    for (const mm of (String(ev.value || '').match(/\$\{SECRET:([^}]+)\}/g) || [])) {
      const name = mm.slice(9, -1);
      const key = s.id + ':' + name;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!vault.key) warns.push({ service: s.name, name, msg: t('cf.sLocked') });
      else if (!(name in vault.data.secrets)) warns.push({ service: s.name, name, msg: t('cf.sMissing') });
    }
  }
  return warns;
}

function buildPushSummary(oldList, newList, profiles, templates) {
  const oldIds = new Set((oldList || []).map(s => s.id));
  const newIds = new Set((newList || []).map(s => s.id));
  const add = [...newIds].filter(x => !oldIds.has(x));
  const rem = [...oldIds].filter(x => !newIds.has(x));
  const mod = (newList || []).filter(s => oldIds.has(s.id)).length;
  return `# LSM 配置同步 ${new Date().toISOString()}
| 类型 | 数量 |
|---|---|
| 服务总数 | ${newList.length} |
| 新增 | ${add.length}${add.length ? '：' + add.map(id => (newList.find(s => s.id === id) || {}).name).join('、').slice(0, 200) : ''} |
| 删除 | ${rem.length}${rem.length ? '：' + rem.map(id => (oldList.find(s => s.id === id) || {}).name).join('、').slice(0, 200) : ''} |
| 可能修改 | ${mod} |
| 方案 | ${profiles.length} |
| 模板 | ${templates.length} |
> 由 OpsDeck 生成；推送内容不含密钥/令牌。
`;
}

module.exports = { validateRemoteServices, secretWarnings, buildPushSummary };
