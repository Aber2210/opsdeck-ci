/** [F-02/F-06] 凭据路径单源单测（node --test）：SECRET_PATHS 完整性、maskSettings 全量置空、
 *  「merge + 取样回写」往返 12+ 凭据字段全保留（对应 inv-maskleak / inv-importwipe2 不变量） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SECRET_PATHS, SECRET_MASK, maskSettings, snapshotSecrets, restoreSecrets, mergeShallow } = require('../../scripts/util-lib.js');

const localSettings = {
  sync: { url: 'https://dav', username: 'u', password: 'REALPW' },
  configRepo: { url: 'g', branch: 'main', token: 'REALTOK' },
  lan: { enabled: true, port: 9928, token: 'REALTOKEN', pinHash: 'REALPIN', pinSalt: 'SALT' },
  api: { enabled: true, port: 9929, token: 'APITOK' },
  federation: { id: 'x', name: 'n', secret: 'REALPSK', manual: [{ url: 'https://p', token: 'PEERTOK' }] },
  llm: { endpoint: 'http://x', apiKey: 'REALKEY' },
  configService: { url: 'https://c', token: 'CSVTOK' },
  metrics: { token: 'MTOK' },
  update: { ghToken: 'github_pat_REALPAT' },
  market: { token: 'MARKETTOK' },
  notify: { webhook: { url: 'https://hook' }, ntfy: { token: 'NTFY' } },
};
/* 13 凭据字段 + lan.pinSalt + manual[].token（inv-importwipe2/inv-maskleak 的并集 + FC-3 market.token） */
const REAL = {
  'sync.password': 'REALPW', 'configRepo.token': 'REALTOK', 'lan.token': 'REALTOKEN',
  'lan.pinHash': 'REALPIN', 'lan.pinSalt': 'SALT', 'api.token': 'APITOK',
  'federation.secret': 'REALPSK', 'federation.manual[0].token': 'PEERTOK',
  'llm.apiKey': 'REALKEY', 'configService.token': 'CSVTOK', 'metrics.token': 'MTOK',
  'notify.webhook.url': 'https://hook', 'notify.ntfy.token': 'NTFY', 'update.ghToken': 'github_pat_REALPAT',
  'market.token': 'MARKETTOK',
};
const readPath = (s, k) => {
  if (k === 'federation.manual[0].token') return ((s.federation || {}).manual || [])[0]?.token;
  const seg = k.split('.');
  return seg.length === 3 ? s[seg[0]]?.[seg[1]]?.[seg[2]] : s[seg[0]]?.[seg[1]];
};

test('SECRET_PATHS: 14 条标量路径，关键字段在列（原 maskedDb 漏项回归锁 + FC-3 market.token）', () => {
  assert.ok(SECRET_PATHS.length >= 14);
  for (const k of Object.keys(REAL).filter(x => x !== 'federation.manual[0].token')) {
    const p = k.split('.');
    assert.ok(SECRET_PATHS.some(sp => sp.join('.') === k), 'SECRET_PATHS 缺 ' + k);
    assert.equal(p.length >= 2, true);
  }
});

test('maskSettings: 全量置空（默认渲染掩码 / 导出用空串），非真值不动', () => {
  const m1 = maskSettings(localSettings);
  for (const k of Object.keys(REAL)) assert.equal(readPath(m1, k), SECRET_MASK, k + ' 未置渲染掩码');
  const m2 = maskSettings(localSettings, '');   /* maskedDb 导出/上行形态 */
  for (const k of Object.keys(REAL)) assert.equal(readPath(m2, k), '', k + ' 未置空');
  assert.equal(m2.sync.url, 'https://dav');   /* 非凭据字段原样 */
  const m3 = maskSettings({ sync: { password: '' } });   /* 原值为空 → 不造掩码键 */
  assert.equal(m3.sync.password, '');
});

test('merge+取样回写往返：凭据全保留、其余字段正常合并（applyImportedData 语义镜像）', () => {
  const imported = maskSettings(localSettings, '');   /* 官方导出→导入形状 */
  imported.sync.url = 'https://newdav';               /* 导入方带来的非凭据变更应生效 */
  /* applyImportedData [F-06] 逐行镜像：merge 前取样、merge 后回写 */
  const saved = snapshotSecrets(localSettings);
  const merged = mergeShallow(localSettings, imported);
  restoreSecrets(merged, saved);
  for (const [k, v] of Object.entries(REAL)) assert.equal(readPath(merged, k), v, k + ' 被导入覆写');
  assert.equal(merged.sync.url, 'https://newdav', '非凭据字段应采纳导入值');
});

test('merge+取样回写：本机无凭据（新装）→ 导入掩码值不落地', () => {
  const fresh = { sync: { url: '', username: '', password: '' } };
  const imported = maskSettings(localSettings, '');
  const saved = snapshotSecrets(fresh);
  const merged = mergeShallow(fresh, imported);
  restoreSecrets(merged, saved);
  assert.notEqual(merged.sync.password, 'REALPW');
  assert.equal(merged.sync.password, '');   /* 新装无取样 → 掩码空值原样保留（不变成真凭据） */
});

test('restoreSecrets: manual 数组越界跳过（防稀疏洞）、容器缺失跳过', () => {
  const s = { federation: { manual: [{ url: 'https://a', token: 'x' }] }, llm: {} };
  const snap = [
    { path: ['federation', 'manual', 3, 'token'], value: 'ghost' },
    { path: ['llm', 'apiKey'], value: 'K' },
    { path: ['api', 'token'], value: 'skip-me' },   /* 容器缺失 → 不创建 */
  ];
  restoreSecrets(s, snap);
  assert.equal(s.federation.manual.length, 1);
  assert.equal(s.llm.apiKey, 'K');
  assert.equal(s.api, undefined);
});
