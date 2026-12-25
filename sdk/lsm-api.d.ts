/** 由 scripts/gen-api-dts.js 自动生成（源：preload.js + docs/09-parity.md），请勿手改。 */
export interface OpsDeckApi {
  /** 通道 `i18n:get`（Electron ✅） */
  getI18n(): Promise<any>;
  /** 通道 `data:get`（Electron ✅） */
  getData(): Promise<any>;
  /** 通道 `service:save`（Electron ✅） */
  saveService(svc: any): Promise<any>;
  /** 通道 `service:delete`（Electron ✅） */
  deleteService(id: any): Promise<any>;
  /** 通道 `service:archive`（Electron ✅） */
  setArchived(id: any, archived: any): Promise<any>;
  /** 通道 `settings:save`（Electron ✅） */
  saveSettings(patch: any): Promise<any>;
  /** 通道 `terminal:save`（Electron ✅） */
  saveTerminal(tm: any): Promise<any>;
  /** 通道 `terminal:delete`（Electron ✅） */
  deleteTerminal(id: any): Promise<any>;
  /** 通道 `terminal:test`（Electron ✅） */
  testTerminal(id: any): Promise<any>;
  /** 通道 `terminals:scan`（Electron ✅） */
  scanTerminals(): Promise<any>;
  /** 通道 `service:launch`（Electron ✅） */
  launchService(serviceId: any, mode: any, terminalId: any, withDeps: any): Promise<any>;
  /** 通道 `service:stop`（Electron ✅） */
  stopService(serviceId: any): Promise<any>;
  /** 通道 `service:stopCascade`（Electron ✅） */
  stopCascade(serviceId: any): Promise<any>;
  /** 通道 `service:getLogs`（Electron ✅） */
  getLogs(serviceId: any): Promise<any>;
  /** 通道 `service:clearLogs`（Electron ✅） */
  clearLogs(serviceId: any): Promise<any>;
  /** 通道 `logs:history`（Electron ✅） */
  loadLogHistory(serviceId: any): Promise<any>;
  /** 通道 `logs:saveFile`（Electron ✅） */
  saveLogFile(serviceId: any, text: any): Promise<any>;
  /** 通道 `logs:search`（Electron ✅） */
  logsSearch(p: any): Promise<any>;
  /** 通道 `pty:write`（Electron ✅） */
  ptyWrite(serviceId: any, data: any): Promise<any>;
  /** 通道 `pty:resize`（Electron ✅） */
  ptyResize(serviceId: any, cols: any, rows: any): Promise<any>;
  /** 通道 `docker:action`（Electron ✅） */
  dockerAction(serviceId: any, action: any): Promise<any>;
  /** 通道 `history:get`（Electron ✅） */
  historyGet(serviceId: any): Promise<any>;
  /** 通道 `metrics:history`（Electron ✅） */
  metricsHistory(): Promise<any>;
  /** 通道 `analysis:get`（Electron ✅） */
  analysisGet(serviceId: any): Promise<any>;
  /** 通道 `analysis:llm`（Electron ✅） */
  analysisLlm(serviceId: any, message: any): Promise<any>;
  /** 通道 `analysis:llmReset`（Electron ✅） */
  analysisLlmReset(serviceId: any): Promise<any>;
  /** 通道 `system:selfcheck`（Electron ✅） */
  selfcheck(): Promise<any>;
  /** 通道 `examples:create`（Electron ✅） */
  examplesCreate(dir: any): Promise<any>;
  /** 通道 `alerts:history`（Electron ✅） */
  alertsHistory(): Promise<any>;
  /** 通道 `alerts:historyClear`（Electron ✅） */
  alertsHistoryClear(): Promise<any>;
  /** 通道 `alerts:mute`（Electron ✅） */
  alertsMute(id: any, ms: any): Promise<any>;
  /** 通道 `audit:get`（Electron ✅） */
  auditGet(): Promise<any>;
  /** 通道 `audit:clear`（Electron ✅） */
  auditClear(): Promise<any>;
  /** 通道 `api:regen`（Electron ✅） */
  apiRegen(): Promise<any>;
  /** 通道 `plugins:install`（Electron ✅） */
  pluginsInstall(url: any, consent: any): Promise<any>;
  /** 通道 `profile:save`（Electron ✅） */
  saveProfile(p: any): Promise<any>;
  /** 通道 `profile:delete`（Electron ✅） */
  deleteProfile(id: any): Promise<any>;
  /** 通道 `profile:apply`（Electron ✅） */
  applyProfile(id: any, stopOthers: any): Promise<any>;
  /** 通道 `workspace:save`（Electron ✅） */
  saveWorkspace(w: any): Promise<any>;
  /** 通道 `workspace:delete`（Electron ✅） */
  deleteWorkspace(id: any): Promise<any>;
  /** 通道 `workspace:newWindow`（Electron ✅） */
  newWindow(wsId: any): Promise<any>;
  /** 通道 `vault:setup`（Electron ✅） */
  vaultSetup(password: any): Promise<any>;
  /** 通道 `vault:unlock`（Electron ✅） */
  vaultUnlock(password: any): Promise<any>;
  /** 通道 `vault:lock`（Electron ✅） */
  vaultLock(): Promise<any>;
  /** 通道 `vault:setSecret`（Electron ✅） */
  vaultSetSecret(name: any, value: any): Promise<any>;
  /** 通道 `vault:deleteSecret`（Electron ✅） */
  vaultDeleteSecret(name: any): Promise<any>;
  /** 通道 `vault:migrateCredentials`（Electron ✅） */
  vaultMigrateCredentials(): Promise<any>;
  /** 通道 `sync:push`（Electron ✅） */
  syncPush(): Promise<any>;
  /** 通道 `sync:pull`（Electron ✅） */
  syncPull(): Promise<any>;
  /** 通道 `config:preview`（Electron ✅） */
  configPreview(): Promise<any>;
  /** 通道 `config:applySet`（Electron ✅） */
  configApplySet(p: any): Promise<any>;
  /** 通道 `config:rollback`（Electron ✅） */
  configRollback(): Promise<any>;
  /** 通道 `config:push`（Electron ✅） */
  configPush(pr: any): Promise<any>;
  /** 通道 `config:prlist`（Electron ✅） */
  configPrList(): Promise<any>;
  /** 通道 `plugins:rescan`（Electron ✅） */
  pluginsRescan(): Promise<any>;
  /** 通道 `system:openPlugins`（Electron ✅） */
  openPluginsDir(): Promise<any>;
  /** 通道 `notify:test`（Electron ✅） */
  notifyTest(): Promise<any>;
  /** 通道 `system:selectDirectory`（Electron ✅） */
  selectDirectory(): Promise<any>;
  /** 通道 `system:pickExecutable`（Electron ✅） */
  pickExecutable(): Promise<any>;
  /** 通道 `system:pickIcon`（Electron ✅） */
  pickIcon(): Promise<any>;
  /** 通道 `dir:analyze`（Electron ✅） */
  analyzeDir(p: any): Promise<any>;
  /** 通道 `system:openPath`（Electron ✅） */
  openPath(p: any): Promise<any>;
  /** 通道 `system:openUrl`（Electron ✅） */
  openUrl(u: any): Promise<any>;
  /** 通道 `system:openUserData`（Electron ✅） */
  openUserData(): Promise<any>;
  /** 通道 `system:openCrashes`（Electron ✅） */
  openCrashes(): Promise<any>;
  /** 通道 `data:export`（Electron ✅） */
  exportData(): Promise<any>;
  /** 通道 `data:import`（Electron ✅） */
  importData(): Promise<any>;
  /** 通道 `lan:qr`（Electron ✅） */
  lanQr(): Promise<any>;
  /** 通道 `lan:generateRecoveryCodes`（Electron ✅） */
  lanGenerateRecoveryCodes(): Promise<any>;
  /** 通道 `lan:bioCreds`（Electron ✅） */
  lanBioCreds(p: any): Promise<any>;
  /** 通道 `lan:regen`（Electron ✅） */
  lanRegen(): Promise<any>;
  /** 通道 `update:check`（Electron ✅） */
  checkUpdate(): Promise<any>;
  /** 通道 `update:ghCheck`（Electron ✅） */
  ghCheckUpdate(): Promise<any>;
  /** 通道 `update:ghDownload`（Electron ✅） */
  ghDownloadUpdate(): Promise<any>;
  /** 通道 `update:install`（Electron ✅） */
  installUpdate(): Promise<any>;
  /** 通道 `alerts:parse`（Electron ✅） */
  alertsParse(src: any): Promise<any>;
  /** 通道 `cfgsvc:test`（Electron ✅） */
  cfgsvcTest(): Promise<any>;
  /** 通道 `cfgsvc:preview`（Electron ✅） */
  cfgsvcPreview(): Promise<any>;
  /** 通道 `cfgsvc:push`（Electron ✅） */
  cfgsvcPush(): Promise<any>;
  /** 通道 `fed:peers`（Electron ✅） */
  fedPeers(): Promise<any>;
  /** 通道 `fed:add`（Electron ✅） */
  fedAdd(p: any): Promise<any>;
  /** 通道 `fed:remove`（Electron ✅） */
  fedRemove(url: any): Promise<any>;
  /** 通道 `fed:refresh`（Electron ✅） */
  fedRefresh(): Promise<any>;
  /** 通道 `market:check`（Electron ✅） */
  marketCheck(): Promise<any>;
  /** 通道 `market:mirrorCheck`（Electron ✅） */
  marketMirrorCheck(): Promise<any>;
  /** 通道 `market:quarantine`（Electron ✅） */
  marketQuarantine(p: any): Promise<any>;
  /** 通道 `system:saveFile`（Electron ✅） */
  systemSaveFile(p: any): Promise<any>;
  /** 通道 `agent:decide`（Electron ✅） */
  agentDecide(p: any): Promise<any>;
  /** 通道 `agent:proposals`（Electron ✅） */
  agentProposals(): Promise<any>;
  /** 通道 `agent:rollback`（Electron ✅） */
  agentRollback(p: any): Promise<any>;
  /** 通道 `fed:overview`（Electron ✅） */
  fedOverview(): Promise<any>;
  /** 通道 `sync:retryNow`（Electron ✅） */
  syncRetryNow(): Promise<any>;
  /** 通道 `sync:queueStatus`（Electron ✅） */
  syncQueueStatus(): Promise<any>;
  /** 通道 `migrate:scan`（Electron ✅） */
  migrateScan(p: any): Promise<any>;
  /** 通道 `migrate:import`（Electron ✅） */
  migrateImport(p: any): Promise<any>;
  /** 通道 `e2e:seed`（Electron ✅） */
  e2eSeed(p: any): Promise<any>;
  /** 通道 `fed:profileSnapshot`（Electron ✅） */
  fedProfileSnapshot(): Promise<any>;
  /** 通道 `fed:applyProfile`（Electron ✅） */
  fedApplyProfile(p: any): Promise<any>;
  /** 通道 `fed:deleteProfile`（Electron ✅） */
  fedDeleteProfile(id: any): Promise<any>;
  /** 通道 `fed:guardCheck`（Electron ✅） */
  fedGuardCheck(name: any): Promise<any>;
  /** 通道 `cfgsvc:propose`（Electron ✅） */
  cfgsvcPropose(p: any): Promise<any>;
  /** 通道 `cfgsvc:proposals`（Electron ✅） */
  cfgsvcProposals(): Promise<any>;
  /** 通道 `cfgsvc:decide`（Electron ✅） */
  cfgsvcDecide(p: any): Promise<any>;
  /** 通道 `cfgsvc:history`（Electron ✅） */
  cfgsvcHistory(): Promise<any>;
  /** 通道 `cfgsvc:pullAt`（Electron ✅） */
  cfgsvcPullAt(ts: any): Promise<any>;
  /** 通道 `lan:SetPin`（Electron ✅） */
  lanSetPin(pin: any): Promise<any>;
  /** 通道 `market:verifyChain`（Electron ✅） */
  marketVerifyChain(): Promise<any>;
  /** 通道 `slo:get`（Electron ✅） */
  sloGet(): Promise<any>;
  /** 通道 `agent:restoreLogs`（Electron ✅） */
  agentRestoreLogs(serviceId: any): Promise<any>;
  /** 通道 `fts:fedSearch`（Electron ✅） */
  ftsFedSearch(p: any): Promise<any>;
  /** 通道 `market:list`（Electron ✅） */
  marketList(): Promise<any>;
  /** 通道 `plugins:installFromLock`（Electron ✅） */
  pluginsInstallFromLock(p: any): Promise<any>;
  /** 通道 `market:ownersSave`（Electron ✅） */
  marketOwnersSave(p: any): Promise<any>;
  /** 通道 `cal:month`（Electron ✅） */
  calMonth(p: any): Promise<any>;
  /** 通道 `quorum:review`（Electron ✅） */
  quorumReview(): Promise<any>;
  /** 通道 `cfgsvc:proposalDetail`（Electron ✅） */
  cfgsvcProposalDetail(id: any): Promise<any>;
  /** 通道 `cfgsvc:comment`（Electron ✅） */
  cfgsvcComment(p: any): Promise<any>;
  /** 通道 `cfgsvc:commentEdit`（Electron ✅） */
  cfgsvcCommentEdit(p: any): Promise<any>;
  /** 通道 `cfgsvc:commentDelete`（Electron ✅） */
  cfgsvcCommentDelete(p: any): Promise<any>;
  /** 通道 `e2e:seedProposals`（Electron ✅） */
  e2eSeedProposals(p: any): Promise<any>;
  /** 通道 `e2e:benchLogs`（Electron ⛔） */
  e2eBenchLogs(p: any): Promise<any>;
  /** 事件 `cred:events`（返回取消订阅函数） */
  onCredEvents(cb: (data: any) => void): () => void;
  /** 事件 `logs:invalidated`（返回取消订阅函数） */
  onLogsInvalidated(cb: (data: any) => void): () => void;
  /** 事件 `service:logBatch`（返回取消订阅函数） */
  onLogBatch(cb: (data: any) => void): () => void;
  /** 事件 `service:status`（返回取消订阅函数） */
  onStatus(cb: (data: any) => void): () => void;
  /** 事件 `service:url`（返回取消订阅函数） */
  onUrl(cb: (data: any) => void): () => void;
  /** 事件 `service:health`（返回取消订阅函数） */
  onHealth(cb: (data: any) => void): () => void;
  /** 事件 `service:metrics`（返回取消订阅函数） */
  onMetrics(cb: (data: any) => void): () => void;
  /** 事件 `pty:data`（返回取消订阅函数） */
  onPtyData(cb: (data: any) => void): () => void;
  /** 事件 `update:status`（返回取消订阅函数） */
  onUpdate(cb: (data: any) => void): () => void;
  /** 事件 `fts:status`（返回取消订阅函数） */
  onFtsStatus(cb: (data: any) => void): () => void;
  /** 事件 `llm:chunk`（返回取消订阅函数） */
  onLlmChunk(cb: (data: any) => void): () => void;
  /** 事件 `fed:peers`（返回取消订阅函数） */
  onFedPeers(cb: (data: any) => void): () => void;
  /** 事件 `fed:result`（返回取消订阅函数） */
  onFedResult(cb: (data: any) => void): () => void;
  /** 事件 `sync:queue`（返回取消订阅函数） */
  onSyncQueue(cb: (data: any) => void): () => void;
  /** 事件 `agent:proposals`（返回取消订阅函数） */
  onAgentProposals(cb: (data: any) => void): () => void;
}

declare global {
  interface Window {
    api: OpsDeckApi;
  }
}
