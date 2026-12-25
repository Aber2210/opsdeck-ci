/** [N131 R273] 双运行时 E2E 选择（LSM_RUNTIME=electron|tauri）纯函数模块。
 *  - 未设置 LSM_RUNTIME：默认 electron（既有 LSM_E2E/Playwright Electron 门禁不变）；
 *  - 显式 LSM_RUNTIME=electron|tauri：按值选择；非法值 invalid 非空（调用方应快速失败/跳过）；
 *  - 兼容旧门控 LSM_TAURI_E2E=1 / LSM_TAURI_CDP_E2E=1：仅当未显式给 LSM_RUNTIME 时生效。
 *  E2E 本体仅由 GitHub Actions/显式触发运行；本机不执行。 */
const RUNTIMES = ['electron', 'tauri'];

function normalizeRuntime(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return RUNTIMES.includes(s) ? s : '';
}

function runtimeFromEnv(env) {
  const e = env || {};
  const raw = e.LSM_RUNTIME == null ? '' : String(e.LSM_RUNTIME).trim();
  if (raw) {
    const rt = normalizeRuntime(raw);
    return rt ? { runtime: rt, source: 'LSM_RUNTIME', invalid: '' }
      : { runtime: 'electron', source: 'LSM_RUNTIME', invalid: raw };
  }
  if (e.LSM_TAURI_E2E === '1' || e.LSM_TAURI_CDP_E2E === '1') return { runtime: 'tauri', source: 'legacy', invalid: '' };
  return { runtime: 'electron', source: 'default', invalid: '' };
}

/** kind: 'tauri-driver'（tauri.spec.js WebDriver） | 'tauri-cdp'（tauri-runtime-cdp.test.js） */
function specActive(env, kind) {
  const r = runtimeFromEnv(env);
  if (r.invalid || r.runtime !== 'tauri') return false;
  if (r.source === 'LSM_RUNTIME') return true;
  return kind === 'tauri-cdp' ? env.LSM_TAURI_CDP_E2E === '1' : env.LSM_TAURI_E2E === '1';
}

function specSkipReason(env, kind) {
  const r = runtimeFromEnv(env);
  if (r.invalid) return 'LSM_RUNTIME 非法：' + r.invalid + '（仅支持 electron|tauri）';
  if (r.runtime !== 'tauri') return 'LSM_RUNTIME=' + r.runtime + '：跳过 Tauri 运行时用例';
  if (!specActive(env, kind)) return kind === 'tauri-cdp' ? '需 LSM_TAURI_CDP_E2E=1（或 LSM_RUNTIME=tauri）' : '需 LSM_TAURI_E2E=1（或 LSM_RUNTIME=tauri）';
  return '';
}

function runtimeSpec(env) {
  const r = runtimeFromEnv(env);
  const tauri = r.runtime === 'tauri';
  return {
    runtime: r.runtime,
    source: r.source,
    invalid: r.invalid,
    runner: tauri ? 'node:test/tauri-driver' : 'playwright-electron',
    specs: tauri ? ['test/e2e/tauri.spec.js', 'test/e2e/tauri-runtime-cdp.test.js'] : ['test/e2e/electron.spec.js'],
  };
}

module.exports = { RUNTIMES, normalizeRuntime, runtimeFromEnv, specActive, specSkipReason, runtimeSpec };
