/** LSM 插件 SDK 类型定义 v1（docs/18）——probe 运行于沙箱子进程/主进程（Electron）或命令探针（跨运行时） */
export interface LsmHealthConfig {
  type: 'none' | 'http' | 'tcp' | 'plugin';
  port: number | string;
  path: string;
  interval: number;
  timeout: number;
  pluginName?: string;
}
/** 传给 probe 的只读服务上下文（与 data.json 中 service 字段子集；env 值已脱敏） */
export interface LsmServiceContext {
  id: string;
  name: string;
  type: 'node' | 'python' | 'java' | 'go' | 'dotnet' | 'docker' | 'generic';
  path: string;
  host: 'local' | 'wsl' | 'ssh';
  health: LsmHealthConfig;
  tags: string[];
  note?: string;
}
export type ProbeResult = boolean | Promise<boolean>;
export interface LsmPlugin {
  name: string;
  version?: string;
  /** JS 探针（Electron 沙箱轨）；返回 true=健康。必须在 5s 内返回（超时按失败并重启沙箱宿主） */
  probe?: (svc: LsmServiceContext) => ProbeResult;
  /** 命令探针（跨运行时）：退出码 0 = 健康，8s 超时 */
  probeCmd?: string;
}
export interface LsmManifestFile { path: string; sha256: string; url?: string }
export interface LsmManifest {
  name: string;                       // ^[a-zA-Z0-9_-]{1,40}$
  version: string;
  description?: string;
  main?: string;                      // 单文件 JS 插件入口（与 probeCmd 二选一）
  probeCmd?: string;
  files?: LsmManifestFile[];          // 多文件包（v9+）；packageHash = 排序聚合
  dist?: { url: string; sha256: string };
  signature?: { algo: 'ed25519'; pubkey: string; sig: string };
  /** 第三方审计报告（可选；出现即校验）：安装结果与市场浏览中展示，URL 须 http/https 且无 userinfo */
  audit?: LsmAuditMeta;
  /** SBOM 子集（CycloneDX/SPDX）；安装/详情展示组件数与许可证摘要 */
  sbom?: LsmSbomMeta;
  /** provenance 背书（白名单字段）；透传清单与索引，不进信任链 */
  provenance?: LsmProvenanceMeta;
}
export interface LsmAuditMeta {
  url: string;                        // http/https，≤2048，无 userinfo
  sha256: string;                     // 64 位小写 hex
  ts?: number | string;               // 数值 ≥0 或 ≤40 字符字符串
}
export interface LsmSbomComponent {
  name: string;                       // 必填，≤100
  version?: string;                   // ≤50
  license?: string;                   // ≤80
  licenses?: string[];                // ≤20 项
  hash?: string;                      // ≤128
}
export interface LsmSbomMeta {
  bomFormat: 'CycloneDX' | 'SPDX';
  specVersion: string;                // 非空，≤20
  components?: LsmSbomComponent[];    // ≤500
}
export interface LsmProvenanceMeta {
  builder?: string;
  sourceRepo?: string;
  commit?: string;                    // 7..40 位小写 hex
  builtAt?: number | string;
  signatureRef?: string;
}
export declare function definePlugin(p: LsmPlugin): LsmPlugin;
