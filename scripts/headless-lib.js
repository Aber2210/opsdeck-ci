/** [N113][R264] headless 旗标统一（SMOKE/BENCH/E2E【D2】）：单一解析入口，主进程与单测共用。
 *  优先显式环境变量/命令行；tag 用于 userData 隔离目录与日志前缀（E2E > SMOKE > BENCH）。 */
function resolveHeadlessFlags(env = process.env, argv = []) {
  const e = env || {};
  const args = Array.isArray(argv) ? argv : [];
  const e2e = e.LSM_E2E === '1' || args.includes('--e2e');
  const smoke = !!e.LSM_SMOKE || args.includes('--smoke');
  const bench = !!e.LSM_BENCH || args.includes('--bench');
  const headless = e2e || smoke || bench;
  const tag = e2e ? 'E2E' : smoke ? 'SMOKE' : bench ? 'BENCH' : null;
  return { e2e, smoke, bench, headless, tag, userDataPrefix: tag ? `lsm-${tag.toLowerCase()}-data-` : null };
}
module.exports = { resolveHeadlessFlags };
