/** [N113][R255/R256] 审批 SLA 与统计纯函数（config-server 与单测共用，无副作用）：
 *  - parseSlaMs：从环境变量 LSM_APPROVAL_SLA_MS 或 policy.approvalSlaMs/slaMs 解析 SLA，默认 24h；
 *  - isStale：pending 提案超过 SLA 未裁决；
 *  - approvalStats：总数/通过/驳回/pending/stale/平均裁决耗时（ms）+ 按提案人/裁决人分桶。 */
const DEFAULT_SLA_MS = 24 * 3600 * 1000;

function parseSlaMs(env = {}, policy = {}) {
  const raw = env && env.LSM_APPROVAL_SLA_MS != null && env.LSM_APPROVAL_SLA_MS !== ''
    ? env.LSM_APPROVAL_SLA_MS
    : (policy && (policy.approvalSlaMs != null ? policy.approvalSlaMs : policy.slaMs));
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SLA_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_SLA_MS;
  return Math.floor(n);
}

function isStale(pr, now = Date.now(), slaMs = DEFAULT_SLA_MS) {
  return !!(pr && pr.status === 'pending' && (Number(now) - Number(pr.ts || 0)) > Number(slaMs));
}

function approvalStats(proposals, now = Date.now(), slaMs = DEFAULT_SLA_MS) {
  const rows = Array.isArray(proposals) ? proposals : [];
  const byUser = {}, byDecider = {};
  let total = 0, pending = 0, stale = 0, approved = 0, rejected = 0, decided = 0, decideSum = 0;
  for (const p of rows) {
    if (!p) continue;
    total++;
    const u = String(p.by || '?');
    const bu = byUser[u] || (byUser[u] = { propose: 0, approve: 0, reject: 0, pending: 0, stale: 0, _sum: 0, _n: 0 });
    bu.propose++;
    if (p.status === 'pending') {
      pending++; bu.pending++;
      if (isStale(p, now, slaMs)) { stale++; bu.stale++; }
    } else if (p.status === 'approved') {
      approved++; bu.approve++;
    } else if (p.status === 'rejected') {
      rejected++; bu.reject++;
    }
    if (p.decidedBy) {
      const d = String(p.decidedBy);
      const bd = byDecider[d] || (byDecider[d] = { approve: 0, reject: 0 });
      if (p.status === 'approved') bd.approve++;
      else if (p.status === 'rejected') bd.reject++;
    }
    if ((p.status === 'approved' || p.status === 'rejected') && p.decidedAt && p.ts) {
      const ms = Math.max(0, Number(p.decidedAt) - Number(p.ts));
      if (Number.isFinite(ms)) { decided++; decideSum += ms; bu._sum += ms; bu._n++; }
    }
  }
  for (const u of Object.keys(byUser)) {
    const b = byUser[u];
    b.avgDecideMs = b._n ? Math.round(b._sum / b._n) : null;
    delete b._sum; delete b._n;
  }
  return {
    total, pending, stale, approved, rejected, decided,
    avgDecideMs: decided ? Math.round(decideSum / decided) : null,
    slaMs,
    byUser, byDecider,
  };
}

/* [N114 R233] 审批会签 N-of-M：解析所需票数、合格审批人集合、按用户去重记票与计票 */
function parseQuorum(env = {}, policy = {}) {
  const raw = env && env.LSM_APPROVAL_QUORUM != null && env.LSM_APPROVAL_QUORUM !== ''
    ? env.LSM_APPROVAL_QUORUM
    : (policy && (policy.approvalQuorum != null ? policy.approvalQuorum : policy.quorum));
  if (raw === undefined || raw === null || raw === '') return 1;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

function eligibleApprovers(usersList, policy = {}) {
  const allow = policy && Array.isArray(policy.approvalApprovers) ? policy.approvalApprovers.map(String) : null;
  const out = [];
  for (const u of (Array.isArray(usersList) ? usersList : [])) {
    if (!u || !u.user) continue;
    if (!(u.role === 'approver' || u.role === 'admin')) continue;
    const name = String(u.user);
    if (allow && !allow.includes(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function quorumInfo(usersList, policy = {}, env = {}) {
  const requested = parseQuorum(env, policy);
  const eligible = eligibleApprovers(usersList, policy);
  const required = eligible.length ? Math.min(requested, eligible.length) : requested;
  return { requested, required: Math.max(1, required), eligible, total: eligible.length };
}

function voteKey(a) {
  if (!a) return '';
  return String(a.voter != null && a.voter !== '' ? a.voter : (a.user != null ? a.user : ''));
}

function countApprovals(approvals) {
  const seen = new Set();
  for (const a of (Array.isArray(approvals) ? approvals : [])) {
    if (!a) continue;
    const key = voteKey(a);
    if (!key) continue;
    if (String(a.action || 'approve') !== 'approve') continue;
    seen.add(key);
  }
  return seen.size;
}

function recordApproval(approvals, user, now = Date.now(), action = 'approve', voter = user) {
  const list = Array.isArray(approvals) ? approvals : [];
  const actor = String(user || '');
  const key = String(voter || actor || '');
  if (!key) return { approvals: list, added: false, duplicate: false, count: countApprovals(list) };
  if (list.some(a => voteKey(a) === key && String((a && a.action) || 'approve') === action))
    return { approvals: list, added: false, duplicate: true, count: countApprovals(list) };
  const next = list.slice();
  const entry = { user: actor || key, action, ts: Number(now) || Date.now() };
  if (key !== (actor || key)) entry.voter = key;   /* [N115 R254] 委托计票：去重/计数按目标用户，记录实际操作者 */
  next.push(entry);
  return { approvals: next, added: true, duplicate: false, count: countApprovals(next) };
}

/* [N115 R254] 审批委托：policy.approvalDelegates=[{from,to,expiresAt}]，过期/非法/自委托忽略；
   resolveApprovalVoter 沿有效链解析目标用户（环与上限保护），去重计票按目标用户。 */
function parseDelegates(policy = {}, now = Date.now()) {
  const rows = policy && Array.isArray(policy.approvalDelegates) ? policy.approvalDelegates : [];
  const nowN = Number(now);
  const out = [];
  for (const d of rows) {
    if (!d || typeof d !== 'object') continue;
    const from = String(d.from || '').trim();
    const to = String(d.to || '').trim();
    if (!from || !to || from === to) continue;
    const raw = d.expiresAt;
    const exp = typeof raw === 'number' ? raw : Date.parse(String(raw == null ? '' : raw));
    if (!Number.isFinite(exp) || exp <= nowN) continue;
    out.push({ from, to, expiresAt: exp });
  }
  return out;
}

function resolveApprovalVoter(actor, policy = {}, now = Date.now(), eligible = null) {
  const name = String(actor || '').trim();
  const list = Array.isArray(eligible) ? eligible.map(String) : null;
  const allowed = !!name && (!list || list.includes(name));
  if (!allowed) return { allowed: false, actor: name, voter: name, delegated: false };
  const ds = parseDelegates(policy, now);
  let voter = name;
  const seen = new Set([name]);
  for (let i = 0; i < 8; i++) {
    const d = ds.find(x => x.from === voter && (!list || list.includes(x.to)));
    if (!d || seen.has(d.to)) break;
    seen.add(d.to);
    voter = d.to;
  }
  return { allowed: true, actor: name, voter, delegated: voter !== name };
}

module.exports = { DEFAULT_SLA_MS, parseSlaMs, isStale, approvalStats, parseQuorum, eligibleApprovers, quorumInfo, countApprovals, recordApproval, parseDelegates, resolveApprovalVoter };
