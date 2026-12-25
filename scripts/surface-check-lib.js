/* [N125] 通道注册完整性自检（自 main.js surfaceCheck 归位：变化原因=启动自检判定与副作用文件；依赖经 deps 注入便于单测） */
const SURFACE_REQUIRED = [
  'plugins:installFromLock', 'market:ownersSave',
  'cfgsvc:proposalDetail', 'cfgsvc:comment', 'cfgsvc:commentEdit', 'cfgsvc:commentDelete',
  'cal:month', 'quorum:review',
];
const SURFACE_E2E_REQUIRED = ['e2e:seed', 'e2e:seedProposals', 'e2e:benchLogs'];   /* [N113 R291][N118 R296] E2E 通道入表 */

/** [N125] 自检判定并写副作用文件 userData/surface-check.ok；缺失且非 E2E 时 exit(1) */
function surfaceCheck(deps = {}) {
  const handlers = deps.handlers;
  const e2e = !!deps.e2e;
  const need = [...SURFACE_REQUIRED, ...(e2e ? SURFACE_E2E_REQUIRED : [])];
  const miss = need.filter(ch => !handlers.has(ch));
  const logger = deps.console || console;
  if (miss.length) logger.error('[LSM-SURFACE] 通道缺失：' + miss.join(','));
  try {                                                   /* [N113 R291] 副作用文件：冒烟断言防线自身存在性 */
    const dir = deps.userDataDir();
    deps.fs.mkdirSync(dir, { recursive: true });
    deps.fs.writeFileSync(deps.path.join(dir, 'surface-check.ok'), JSON.stringify({
      ok: !miss.length, missing: miss, required: need.length, handlers: handlers.size, ts: deps.now ? deps.now() : Date.now(),
    }));
  } catch (e) { logger.error('[LSM-SURFACE] 写副作用文件失败：', e.message); }
  if (miss.length && !e2e && deps.exit) deps.exit(1);
  return { ok: !miss.length, missing: miss };
}

module.exports = { surfaceCheck, SURFACE_REQUIRED, SURFACE_E2E_REQUIRED };
