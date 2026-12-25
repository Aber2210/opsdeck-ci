/* [N125] 提案影响摘要渲染（配置预览与提案详情共用；自 app-modals.js 归位） */
import { esc } from '../ui.js';
import { t } from '../i18n.js';
/** [N113 R274] 提案影响摘要（依赖者/健康缺失/悬空依赖），配置预览与提案详情共用 */
export function impactHtml(imp) {
if (!imp) return '';
const lines = [];
if (Array.isArray(imp.dependents) && imp.dependents.length)
  lines.push(`${t('cfg.impactDeps')}：${imp.dependents.slice(0, 6).map(d => `${d.service}→${d.dependsOnName}${d.removed ? `（${t('cfg.impactRemoved')}）` : ''}`).join('、')}`);
if (Array.isArray(imp.missingHealth) && imp.missingHealth.length)
  lines.push(`${t('cfg.impactHealth')}：${imp.missingHealth.slice(0, 6).map(x => x.service).join('、')}`);
if (Array.isArray(imp.brokenDeps) && imp.brokenDeps.length)
  lines.push(`${t('cfg.impactBroken')}：${imp.brokenDeps.slice(0, 6).map(x => `${x.service}→${x.missing}`).join('、')}`);
return lines.length ? `<p class="hint" style="color:var(--warn)">⚠ ${esc(lines.join('；'))}</p>` : '';
}
