/** [N124] 过度拆分治理二批静态断言：app-actions 按域表驱动 / app-events DOM 与 IPC 订阅分离 / 设置页面板归位 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const ORIGINAL_ACTION_LABELS = [
  'add-service', 'add-terminal', 'agent-approve', 'agent-reject', 'agent-restore', 'agent-rollback',
  'alert-add', 'alert-csv', 'alert-del', 'alert-edit', 'alert-mute', 'alert-png', 'alert-unmute',
  'alerts-global-mute', 'alerts-global-unmute', 'alerts-history-clear', 'analysis', 'api-regen',
  'audit-clear', 'cfg-tag', 'cfgsvc-approve', 'cfgsvc-batch-approve', 'cfgsvc-detail', 'cfgsvc-preview',
  'cfgsvc-propose', 'cfgsvc-push', 'cfgsvc-reject', 'cfgsvc-test', 'check-update', 'clear-archive',
  'config-preview', 'config-prs', 'config-push', 'config-push-pr', 'config-rollback', 'delete-forever',
  'edit', 'export-data', 'fed-add', 'fed-profile-apply', 'fed-profile-del', 'fed-profile-snapshot',
  'fed-refresh', 'fed-remove', 'gh-check', 'gh-download', 'goto-terminals', 'import-data', 'lan-qr',
  'lan-regen', 'lan-setpin', 'launch', 'launch-menu', 'llm-ollama', 'market-check', 'market-list',
  'market-mirror-check', 'market-qclear', 'market-quarantine-refresh', 'market-verify', 'mg-scan',
  'more', 'notify-test', 'open-crashes', 'open-dir', 'open-plugins', 'open-url', 'open-userdata',
  'owners-save', 'plugin-install', 'plugin-install-lock', 'plugins-rescan', 'profile-apply',
  'profile-delete', 'profile-snapshot', 'restore', 'scan-terminals', 'selfcheck', 'start-all', 'stop',
  'stop-all', 'sync-pull', 'sync-push', 'sync-retry', 'term-delete', 'term-edit', 'term-test',
  'tpl-preview', 'vault-add-secret', 'vault-del-secret', 'vault-lock', 'vault-migrate', 'vault-setup',
  'vault-unlock', 'wizard', 'ws-delete', 'ws-newwindow', 'ws-save',
];

test('app-actions：三域 handlers 表驱动并完整覆盖 98 个动作标签（无 switch 大分发）', () => {
  const rootSrc = read('src/js/app-actions.js');
  const domainFiles = ['src/js/app-actions-core.js', 'src/js/app-actions-config.js', 'src/js/app-actions-ops.js'];
  assert.match(rootSrc, /createCoreActions/);
  assert.match(rootSrc, /createConfigActions/);
  assert.match(rootSrc, /createOpsActions/);
  assert.doesNotMatch(rootSrc, /switch\s*\(/);
  assert.doesNotMatch(rootSrc, /case\s+'/);

  const keys = [];
  for (const rel of domainFiles) {
    const src = read(rel);
    assert.match(src, /export function create(?:Core|Config|Ops)Actions\(ctx = \{\}\)/, `${rel} 应导出工厂函数`);
    assert.doesNotMatch(src, /switch\s*\(/, `${rel} 不应回退为 switch 分发`);
    const ks = [...src.matchAll(/handlers\['([^']+)'\]\s*=/g)].map(m => m[1]);
    assert.ok(ks.length > 0, `${rel} 应注册 handlers`);
    keys.push(...ks);
  }
  assert.equal(keys.length, new Set(keys).size, 'handlers 键不应重复');
  assert.deepEqual([...keys].sort(), [...ORIGINAL_ACTION_LABELS].sort(), '三域 handlers 键须与原 switch 标签集合全等');
  assert.match(rootSrc, /const fn = handlers\[a\]/, 'handleAction 应查表分发');
  assert.match(rootSrc, /return fn\(\{ btn, id, tid, a \}\)/, '处理器入参按需解构');
});

test('app-events：DOM 输入绑定与主进程 IPC 订阅按变化原因分离', () => {
  const domSrc = read('src/js/app-events.js');
  const ipcSrc = read('src/js/app-subscriptions.js');
  const appSrc = read('src/js/app.js');

  assert.match(domSrc, /export function bindDomEvents\(ctx\)/);
  assert.doesNotMatch(domSrc, /api\.on[A-Z]/, 'DOM 模块不应再承担 IPC 订阅');
  assert.match(domSrc, /addEventListener\('click'/);
  assert.match(domSrc, /data-action|handleAction/);

  assert.match(ipcSrc, /export function subscribeEvents\(ctx\)/);
  for (const ev of ['onStatus', 'onLogBatch', 'onHealth', 'onUrl', 'onMetrics', 'onPtyData', 'onFedPeers', 'onFedResult', 'onAgentProposals', 'onSyncQueue', 'onUpdate']) {
    assert.ok(ipcSrc.includes(`api.${ev}`), `IPC 订阅模块应保留 ${ev}`);
  }
  assert.match(ipcSrc, /matchMedia\('\(prefers-color-scheme: light\)'\)/);
  assert.doesNotMatch(ipcSrc, /addEventListener\('click'/, 'IPC 模块不应承担 DOM 点击绑定');

  assert.match(appSrc, /import \{ bindDomEvents \} from '\.\/app-events\.js'/);
  assert.match(appSrc, /import \{ subscribeEvents \} from '\.\/app-subscriptions\.js'/);
  assert.match(appSrc, /bindDomEvents\(\{ doRender, renderContent, applyTheme, applyDensity, switchView, launch, handleAction: actions\.handleAction \}\)/);
  assert.match(appSrc, /subscribeEvents\(\{ doRender, renderContent, applyTheme \}\)/);
});

test('设置页面板：异步数据拉取归位 views/settings-panels.js，app.js 按需注入镜像刷新', () => {
  const panels = read('src/js/views/settings-panels.js');
  const settings = read('src/js/views/settings.js');
  const appSrc = read('src/js/app.js');

  assert.match(panels, /export function hydrateSettingsPanels\(deps = \{\}\)/);
  for (const call of ['api.alertsHistory()', 'api.auditGet()', 'api.cfgsvcProposals()', 'api.calMonth(', 'api.cfgsvcHistory()']) {
    assert.ok(panels.includes(call), `面板模块应保留 ${call}`);
  }
  assert.match(panels, /deps\.refreshMirrorQBox/);
  assert.doesNotMatch(settings, /hydrateSettingsPanels/, 'settings.js 保持纯同步渲染职责');
  assert.match(appSrc, /import \{ hydrateSettingsPanels \} from '\.\/views\/settings-panels\.js'/);
  assert.match(appSrc, /hydrateSettingsPanels\(\{ refreshMirrorQBox: \(\) => modals\.refreshMirrorQBox\(\) \}\)/);
  for (const leaked of ['api.alertsHistory()', 'api.auditGet()', 'api.cfgsvcProposals()', 'api.cfgsvcHistory()']) {
    assert.ok(!appSrc.includes(leaked), `app.js 不应内联 ${leaked}`);
  }
});

test('app-modals：按弹窗职责拆独立模块，app-modals.js 仅薄组合并窄注入 ctx', () => {
  const root = read('src/js/app-modals.js');
  assert.match(root, /export function createModals\(ctx = \{\}\)/);
  assert.doesNotMatch(root, /document\.getElementById/, '组合器不应内联弹窗 DOM 实现');
  assert.doesNotMatch(root, /api\./, '组合器不应直接调用 IPC');
  assert.match(root, /runWizard: \(\) => runWizard\(ctx\)/);
  assert.match(root, /alertEditor: al => alertEditor\(al, ctx\)/);

  const modals = [
    ['src/js/modals/history-modal.js', 'showHistory', 'api.historyGet'],
    ['src/js/modals/selfcheck-modal.js', 'showSelfcheck', 'api.selfcheck'],
    ['src/js/modals/proposal-detail-modal.js', 'showProposalDetail', 'api.cfgsvcProposalDetail'],
    ['src/js/modals/wizard-modal.js', 'runWizard', 'ctx.applyTheme'],
    ['src/js/modals/alert-editor-modal.js', 'alertEditor', 'api.alertsParse'],
    ['src/js/modals/config-preview-modal.js', 'showConfigPreview', 'api.configPreview'],
    ['src/js/modals/lan-qr-modal.js', 'showLanQr', 'api.lanQr'],
    ['src/js/modals/mirror-q-modal.js', 'refreshMirrorQBox', 'api.marketQuarantine'],
  ];
  for (const [rel, fn, marker] of modals) {
    const src = read(rel);
    assert.match(src, new RegExp(`export (?:async )?function ${fn}\\(`), `${rel} 应导出 ${fn}`);
    assert.ok(src.includes(marker), `${rel} 应保留其自身职责调用 ${marker}`);
  }
  const impact = read('src/js/modals/impact-html.js');
  assert.match(impact, /export function impactHtml\(imp\)/);
  assert.match(read('src/js/modals/proposal-detail-modal.js'), /import \{ impactHtml \} from '\.\/impact-html\.js'/);
  assert.match(read('src/js/modals/config-preview-modal.js'), /import \{ impactHtml \} from '\.\/impact-html\.js'/);
});

test('a11y：内容区 aria-label/MutationObserver 自 app.js doRender 归位 src/js/a11y.js', () => {
  const a11y = read('src/js/a11y.js');
  const appSrc = read('src/js/app.js');
  assert.match(a11y, /export function ensureA11yLabels\(\)/);
  assert.match(a11y, /MutationObserver/);
  assert.match(a11y, /aria-label/);
  assert.match(appSrc, /import \{ ensureA11yLabels \} from '\.\/a11y\.js'/);
  assert.match(appSrc, /ensureA11yLabels\(\);/);
  assert.doesNotMatch(appSrc, /MutationObserver/, 'app.js 不应再内联 a11y 观察器');
  assert.doesNotMatch(appSrc, /a11yBound/);
});
