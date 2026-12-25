/* [N124] 设置页异步面板填充（自 app.js doRender 归位：变化原因=设置页专属异步数据拉取与 DOM 更新） */
import { api, esc, fmtTime, roleAllows } from '../ui.js';
import { state } from '../store.js';
import { t } from '../i18n.js';
import { hourlyAlertCounts, cfgProposalStats } from '../app-lib.js';

/** [N124] 设置页异步面板渲染（自 app.js doRender 归位：变化原因=设置页专属 DOM 填充）：
 *  告警历史图表/审计记录/配置服务提案统计与审批日历/配置历史；镜像隔离源刷新经 deps 注入。 */
export function hydrateSettingsPanels(deps = {}) {
  api.alertsHistory().then(h => {
    const box = document.getElementById('alertHistBox');
    if (!box) return;
    if (!h || !h.length) { box.innerHTML = `<div class="s-sub">${t('al.none')}</div>`; return; }
    const hours = hourlyAlertCounts(h);
    const max = Math.max(1, ...hours);
    box.innerHTML = `<div class="al-chart">${hours.map((c, i) =>
      `<div class="al-bar" style="height:${Math.max(c ? 8 : 2, Math.round(c / max * 100))}%" title="${i}:00 × ${c}"></div>`).join('')}</div>` +
      `<table class="hist-table">${h.slice(0, 50).map(x => `
        <tr><td class="mono">${fmtTime(x.ts)}</td><td><span class="diff-op ${x.kind === 'fire' ? 'remove' : 'add'}">${x.kind === 'fire' ? '🔥' : '✅'}</span> ${esc(x.name)}</td>
        <td>${esc(x.services)}</td><td class="mono">${esc(x.cond)}</td></tr>`).join('')}</table>`;
  });
  api.auditGet().then(list => {
    const box = document.getElementById('auditBox');
    if (!box) return;
    box.innerHTML = (list && list.length) ? `<table class="hist-table">${list.slice(0, 50).map(x => `
      <tr><td class="mono">${fmtTime(x.ts)}</td><td>${esc(x.action)}</td><td class="mono">${esc(x.detail)}</td></tr>`).join('')}</table>` : `<div class="s-sub">${t('al.none')}</div>`;
  });
  if (typeof deps.refreshMirrorQBox === 'function') deps.refreshMirrorQBox();
  /* ……v9 的 alertsHistory/auditGet 保持…… */
  if ((state.settings.configService || {}).url) {
    api.cfgsvcProposals().then(async r => {
      const box = document.getElementById('cfgPropsBox');
      if (!box) return;
      if (!r.ok) { box.innerHTML = `<div class="s-sub">⚠ ${esc(r.error)}</div>`; return; }
      state.cfgProps = r.proposals || [];                    /* [v15] chips/统计/日历共用数据源 */
      /* 统计聚合（渲染端从提案计算——无新 IPC）：by 用户 propose/approve/reject + 平均裁决分钟 */
      state.cfgStats = cfgProposalStats(state.cfgProps);
      const stats = state.cfgStats;
      const arr = Object.entries(stats).slice(0, 12);
      const maxP = Math.max(1, ...arr.map(([, s]) => s.propose || 0));
      const props = state.cfgTag ? state.cfgProps.filter(p2 => (p2.tags || []).includes(state.cfgTag)) : state.cfgProps;
      const tagsAll = [...new Set(state.cfgProps.flatMap(p2 => p2.tags || []))];
      const staleProps = props.filter(p2 => p2.stale);
      box.innerHTML = `
      ${tagsAll.length ? `<div class="chips">${tagsAll.map(tg =>
        `<button class="chip ${state.cfgTag === tg ? 'on' : ''}" data-action="cfg-tag" data-tag="${esc(tg)}">${esc(tg)}</button>`).join('')}
        <button class="chip ${!state.cfgTag ? 'on' : ''}" data-action="cfg-tag" data-tag="">${esc(t('cfg.tagAll'))}</button></div>` : ''}
      ${roleAllows(state.cfgRole, 'approve') && state.cfgProps.some(p2 => p2.status === 'pending') ? `<div class="settings-row"><button class="btn ghost" data-action="cfgsvc-batch-approve">${t('cfgsv.batch')}</button></div>` : ''}
      ${arr.length ? `<div id="cfgStatsBox">${arr.map(([u2, s]) => `
        <div class="bar-row"><span class="bar-name">${esc(u2)}</span>
          <div class="bar" style="width:${Math.max(3, (s.propose || 0) / maxP * 100).toFixed(0)}%"></div>
          <span class="bar-val">${s.propose || 0}/${s.approve || 0}/${s.reject || 0} · ${s.avgDecideMin ?? '—'}min</span></div>`).join('')}</div>` : ''}
      ${staleProps.length ? `<div class="s-sub" style="color:var(--warn)">⚠ ${esc(t('cfg.staleN', { n: staleProps.length }))}：${staleProps.slice(0, 8).map(x => `#${esc(x.id)}`).join('、')}</div>` : ''}
      ${props.length ? `<table class="hist-table">${props.slice(0, 10).map(x => `
        <tr><td class="mono">${new Date(x.ts).toLocaleString()}</td><td>#${esc(x.id)}</td><td>${esc(x.by)}</td>
        <td>${esc(x.summary)}${(x.tags || []).length ? ' <span class="s-sub">· ' + x.tags.map(esc).join(' / ') + '</span>' : ''}${x.status === 'pending' && (+x.quorumRequired || 1) > 1 ? ` <span class="diff-op modify" style="margin-left:6px">${esc(t('cfg.quorum', { n: x.approvalsCount || 0, m: x.quorumRequired }))}</span>` : ''}${x.stale ? ` <span class="diff-op modify" style="margin-left:6px">⚠ ${esc(t('cfg.stale'))}</span>` : ''}</td><td><span class="diff-op ${x.status === 'approved' ? 'add' : x.status === 'rejected' ? 'remove' : 'modify'}">${esc(x.status)}</span></td>
        ${x.status === 'pending' ? `<td>${roleAllows(state.cfgRole, 'approve')
        ? `<button class="btn sm ghost" data-action="cfgsvc-approve" data-prop="${x.id}">✔</button> <button class="btn sm danger-ghost" data-action="cfgsvc-reject" data-prop="${x.id}">✕</button>`
        : `<span class="s-sub">${t('cfgsv.noPerm')}</span>`} <button class="btn sm ghost" data-action="cfgsvc-detail" data-prop="${x.id}">🕒</button></td>` : `<td><button class="btn sm ghost" data-action="cfgsvc-detail" data-prop="${x.id}">🕒</button></td>`}
</tr>`).join('')}</table>` : `<div class="s-sub">${t('al.none')}</div>`}
      <div id="cfgCalBox" class="s-sub">…</div>`;
      /* 审批日历（主进程单源聚合经 api.calMonth——D1 消灭 ES/CJS 双写） */
      try {
        const cal = await api.calMonth({ props: state.cfgProps });
        const cb = document.getElementById('cfgCalBox');
        if (cb && cal && Array.isArray(cal.days)) cb.innerHTML =
          `<div class="s-title">${esc(t('cal.title'))} ${esc(cal.month || '')}</div><div class="cal-grid">${cal.days.map((d, i) =>
            `<span class="cal-day" title="${i + 1}">${i + 1}${d.p ? '<i class="dot p"></i>' : ''}${d.a ? '<i class="dot a"></i>' : ''}${d.r ? '<i class="dot r"></i>' : ''}</span>`).join('')}</div>`;
      } catch {}
    }).catch(() => {});
    api.cfgsvcHistory().then(r => {
      const box = document.getElementById('cfgHistBox');
      if (box && r.ok) box.innerHTML = r.history.length ? `<div class="s-sub mono">${r.history.slice(0, 8).map(h => `${new Date(h.ts).toLocaleString()} · ${h.by} · ${h.services} services`).join('<br>')}</div>` : '';
    }).catch(() => {});
  }
}
