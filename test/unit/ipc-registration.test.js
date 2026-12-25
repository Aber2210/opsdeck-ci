/** [N55/N56] P3 批次一/二：领域服务 registerIpc 通道注册完整性（迁出自 main.js） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalService } = require('../../scripts/terminal-service.js');
const { createSettingsService } = require('../../scripts/settings-service.js');
const { createUpdateService } = require('../../scripts/update-service.js');
const { createAnalyzeService } = require('../../scripts/analyze-service.js');
const { createCollabService } = require('../../scripts/collab-service.js');
const { createDataSyncService } = require('../../scripts/data-sync-service.js');
const { createAgentService } = require('../../scripts/agent-service.js');
const { createRestService } = require('../../scripts/rest-service.js');
const { createProcessService } = require('../../scripts/process-service.js');
const { createMetricsService } = require('../../scripts/metrics-service.js');
const { createLanService } = require('../../scripts/lan-service.js');
const { createFedService } = require('../../scripts/fed-service.js');
const { createDataService } = require('../../scripts/data-service.js');
const { createConfigService } = require('../../scripts/config-service.js');
const { createLogService } = require('../../scripts/log-service.js');
const { createAnalysisService } = require('../../scripts/analysis-service.js');
const { createHistoryService } = require('../../scripts/history-service.js');
const { createPluginService } = require('../../scripts/plugin-service.js');
const { createAlertService } = require('../../scripts/alert-service.js');
const { createMarketService } = require('../../scripts/market-service.js');
const { createVaultService } = require('../../scripts/vault-service.js');

function channelsOf(svc) {
  const map = new Map();
  svc.registerIpc((ch, fn) => { map.set(ch, fn); });
  for (const fn of map.values()) assert.equal(typeof fn, 'function');
  return [...map.keys()];
}

test('registerIpc：批次三 5 服务通道名与 main.js 既有迁移一一对应（log/analysis/history/plugin/alert）', () => {
  const cases = [
    [createLogService({}), ['logs:history', 'logs:saveFile', 'logs:search']],
    [createAnalysisService({}), ['analysis:get', 'analysis:llm', 'analysis:llmReset']],
    [createHistoryService({}), ['history:get']],
    [createPluginService({}), ['plugins:rescan', 'system:openPlugins']],
    [createAlertService({}), ['slo:get', 'alerts:parse', 'alerts:history', 'alerts:historyClear', 'alerts:mute']],
  ];
  for (const [svc, expected] of cases) assert.deepEqual(channelsOf(svc), expected);
});

test('registerIpc：批次二 6 服务通道名与 main.js 既有迁移一一对应（process/metrics/lan/fed/data/config）', () => {
  const cases = [
    [createProcessService({}), ['service:launch', 'service:stop', 'service:stopCascade', 'pty:write', 'pty:resize', 'docker:action']],
    [createMetricsService({}), ['metrics:history']],
    [createLanService({}), ['lan:generateRecoveryCodes', 'lan:bioCreds', 'lan:qr', 'lan:regen', 'lan:SetPin']],
    [createFedService({}), ['fed:peers', 'fed:add', 'fed:remove', 'fed:refresh', 'fed:overview', 'fed:profileSnapshot',
      'fed:applyProfile', 'fed:deleteProfile', 'fed:guardCheck', 'fts:fedSearch']],
    [createDataService({}), ['system:selfcheck', 'examples:create', 'data:get', 'service:save', 'service:archive', 'service:delete',
      'service:getLogs', 'service:clearLogs', 'profile:save', 'profile:delete', 'profile:apply',
      'workspace:save', 'workspace:delete', 'audit:get', 'audit:clear', 'i18n:get', 'workspace:newWindow', 'migrate:scan', 'migrate:import']],
    [createConfigService({}), ['config:preview', 'cfgsvc:test', 'cfgsvc:preview', 'cfgsvc:push', 'cfgsvc:propose',
      'cfgsvc:proposals', 'cfgsvc:decide', 'cfgsvc:history', 'cfgsvc:proposalDetail', 'cfgsvc:comment',
      'cfgsvc:commentEdit', 'cfgsvc:commentDelete', 'cfgsvc:pullAt', 'config:applySet', 'config:rollback',
      'config:push', 'config:prlist']],
  ];
  for (const [svc, expected] of cases) assert.deepEqual(channelsOf(svc), expected);
});

test('registerIpc：批次一 8 服务通道名与 main.js 既有迁移一一对应', () => {
  const cases = [
    [createTerminalService({}), ['terminals:scan', 'terminal:save', 'terminal:delete', 'terminal:test']],
    [createSettingsService({}), ['settings:save', 'system:selectDirectory', 'system:pickExecutable', 'system:pickIcon',
      'system:openPath', 'system:openUrl', 'system:openUserData', 'system:openCrashes', 'system:saveFile']],
    [createUpdateService({}), ['update:ghCheck', 'update:ghDownload', 'update:check', 'update:install']],
    [createAnalyzeService({}), ['dir:analyze']],
    [createCollabService({}), ['cal:month', 'quorum:review', 'market:ownersSave']],
    [createDataSyncService({}), ['data:export', 'data:import', 'sync:push', 'sync:retryNow', 'sync:queueStatus', 'sync:pull']],
    [createAgentService({}), ['agent:decide', 'agent:proposals', 'agent:restoreLogs', 'agent:rollback']],
    [createRestService({}), ['notify:test', 'api:regen']],
  ];
  for (const [svc, expected] of cases) assert.deepEqual(channelsOf(svc), expected);
});

test('registerIpc：N58/N59/N63 核心域服务通道名（vault/market）', () => {
  const cases = [
    [createVaultService({}), ['vault:migrateCredentials', 'vault:setup', 'vault:unlock', 'vault:lock', 'vault:setSecret', 'vault:deleteSecret']],
    [createMarketService({}), ['plugins:install', 'plugins:installFromLock', 'market:list', 'market:check', 'market:verifyChain', 'market:mirrorCheck', 'market:quarantine']],
  ];
  for (const [svc, expected] of cases) assert.deepEqual(channelsOf(svc), expected);
});

test('registerIpc：N60 e2e 通道仅在 e2e 标记下追加注册', () => {
  assert.deepEqual(channelsOf(createDataService({ e2e: true })).slice(-3), ['e2e:seed', 'e2e:seedProposals', 'e2e:benchLogs']);
  assert.deepEqual(channelsOf(createDataService({})).includes('e2e:seed'), false);
  assert.deepEqual(channelsOf(createDataService({})).includes('e2e:benchLogs'), false);
});
