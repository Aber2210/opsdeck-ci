/* [N124] app-actions 按变化原因重新划分：动作表由三域处理器组合，按需注入窄依赖（原 97 标签 90+ case 单 switch 拆解） */
import { createCoreActions } from './app-actions-core.js';
import { createConfigActions } from './app-actions-config.js';
import { createOpsActions } from './app-actions-ops.js';

export function createActions(ctx) {
  const handlers = Object.assign({},
    createCoreActions({ launch: ctx.launch, stop: ctx.stop, startAll: ctx.startAll, stopAll: ctx.stopAll, launchMenu: ctx.launchMenu, serviceMenu: ctx.serviceMenu, switchView: ctx.switchView }),
    createConfigActions({ renderContent: ctx.renderContent, doRender: ctx.doRender, modals: ctx.modals }),
    createOpsActions({ renderContent: ctx.renderContent, doRender: ctx.doRender, modals: ctx.modals }),
  );

  async function handleAction(btn) {
    const a = btn.dataset.action;
    const id = btn.dataset.id || btn.closest('[data-id]')?.dataset.id;
    const tid = btn.dataset.tid;
    const fn = handlers[a];
    if (!fn) return;
    return fn({ btn, id, tid, a });
  }

  return { handleAction };
}
