/* [N68/N125] app.js 拆分：核心弹窗薄组合器 —— 各弹窗按变化原因归位 src/js/modals/*，显式依赖经 ctx 窄注入 */
import { showHistory } from './modals/history-modal.js';
import { showSelfcheck } from './modals/selfcheck-modal.js';
import { showProposalDetail } from './modals/proposal-detail-modal.js';
import { runWizard } from './modals/wizard-modal.js';
import { alertEditor } from './modals/alert-editor-modal.js';
import { showConfigPreview } from './modals/config-preview-modal.js';
import { showLanQr } from './modals/lan-qr-modal.js';
import { refreshMirrorQBox } from './modals/mirror-q-modal.js';

export function createModals(ctx = {}) {
  return {
    showHistory,
    showSelfcheck,
    showProposalDetail,
    runWizard: () => runWizard(ctx),
    alertEditor: al => alertEditor(al, ctx),
    showConfigPreview,
    showLanQr,
    refreshMirrorQBox,
  };
}
