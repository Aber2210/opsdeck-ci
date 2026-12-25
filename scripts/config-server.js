#!/usr/bin/env node
/** [v8] 自托管配置服务：账号/角色/令牌/成员/审计/配置存取。零依赖（scrypt 走 node:crypto）。
 *  用法：PORT=9310 ROOT=./cfg-store node scripts/config-server.js
 *  首次启动生成 admin 一次性密码并打印（或 ADMIN_USER/ADMIN_PASSWORD 环境变量）。 */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { writeJsonAtomic } = require('./util-lib.js');          /* [SYS-P2-1] 状态文件原子写单源。[N-1/确认席] 上移至顶部：write 闭包首启即用，原 :27 解构晚于 :20 调用 → 全新部署 TDZ 必崩（Cannot access 'writeJsonAtomic' before initialization） */
const { SUPPORTED_SCHEMA, SCHEMA } = require('./config-schema-lib.js');   /* [N112 R116] 独立 schema 文件单一来源 */
const PORT = +process.env.PORT || 9310;
const ROOT = path.resolve(process.env.ROOT || './cfg-store');
fs.mkdirSync(ROOT, { recursive: true });
const F = { users: path.join(ROOT, 'users.json'), cfg: path.join(ROOT, 'config.json'), audit: path.join(ROOT, 'audit.json') };
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
/* [SYS-P2-1] base.json/cfg/proposals 承担崩溃恢复/合并参考系职责，损坏静默回落会让参考系无声退化
   → 统一走 writeJsonAtomic（tmp+rename+per-target 单飞）；异步落盘，错误记日志不中断请求处理 */
const write = (f, v) => { writeJsonAtomic(f, JSON.stringify(v, null, 2)).catch(e => console.error('[config-server] write', path.basename(f), e.message)); };
let tmpSeq = 0;
const atomicWriteSync = (f, data) => {   /* 快照需要写后立即可读：同步 tmp+rename，避免崩溃半截文件与异步读竞态 */
  const tmp = `${f}.tmp-${process.pid}-${++tmpSeq}`;
  try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); }
  catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
};
const fileMtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const tokenHashOf = tk => crypto.createHash('sha256').update(String(tk ?? '')).digest('hex');   /* 令牌只存摘要，不落明文 */
let users = read(F.users, null);
if (!users) {
  const user = process.env.ADMIN_USER || 'admin';
  const pass = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  const salt = crypto.randomBytes(16);
  const rawToken = crypto.randomBytes(16).toString('hex');
  users = { list: [{ user, salt: salt.toString('base64'), hash: crypto.scryptSync(pass, salt, 32).toString('base64'), role: 'admin', tokenHash: tokenHashOf(rawToken) }] };
  write(F.users, users);
  console.log(`[config-server] 初始管理员：${user} / ${pass}（token=${rawToken}，仅本次打印，服务端只存摘要）`);
}
/* 旧 users.json 明文 token 自动迁移为 tokenHash */
let usersMigrated = false;
for (const x of (users && Array.isArray(users.list) ? users.list : [])) {
  if (x && x.token) {
    if (!x.tokenHash) x.tokenHash = tokenHashOf(x.token);
    delete x.token;
    usersMigrated = true;
  }
}
if (usersMigrated) write(F.users, users);
let cfg = read(F.cfg, { schemaVersion: SUPPORTED_SCHEMA, services: [], terminals: [], profiles: [], templates: [] });
let audit = read(F.audit, []);
const { can, allowedTagsFor, canAccessService, filterVisibleServices } = require('./rbac-lib.js');   /* [N127 R215] 服务级 ACL */
const { resolveApproval } = require('./config-merge-lib.js');   /* [F-07] 审批 CRDT 三方合并 + 策略校验单源 */
/* [F-07] 策略即代码：ROOT/policy.json（{forbiddenEnvKeys,requiredHealthTags}），缺省宽松（无规则） */
const policy = (() => { const p = read(path.join(ROOT, 'policy.json'), null); return p && typeof p === 'object' && !Array.isArray(p) ? p : undefined; })();
const { computeImpact } = require('./impact-lib.js');   /* [N113 R274] 提案详情影响提示 */
const { approvalStats, isStale, parseSlaMs, quorumInfo, countApprovals, recordApproval, resolveApprovalVoter } = require('./approval-lib.js');   /* [N113 R255/R256][N114 R233][N115 R254] SLA/统计/会签/委托 */
const SLA_MS = parseSlaMs(process.env, policy);
const APPROVAL_NOTIFY_URL = String((policy && policy.approvalNotifyUrl) || process.env.LSM_APPROVAL_NOTIFY_URL || '').trim();
/* [warning 分诊] dgram/autoMergeProposal/validatePolicy/POLICY/SYSLOG/SIEM_OTLP
   等声明未接线时曾被删除以杜绝"声明即实现"；[N129 R213] OIDC 已按真实实现回归（scripts/oidc-lib.js + oidc-service.js） */
const TRUST = process.env.LSM_TRUST_PROXY_USER === '1';
let history = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'history.json'), 'utf8')); } catch { return []; } })();
let proposals = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'proposals.json'), 'utf8')); } catch { return []; } })();
let base = read(path.join(ROOT, 'base.json'), null);
const saveAll = () => { write(F.cfg, cfg); write(path.join(ROOT, 'history.json'), history); write(path.join(ROOT, 'proposals.json'), proposals); if (base) write(path.join(ROOT, 'base.json'), base); };
/* [N101] 标签归一（≤5、去空去重、单标签 ≤40 字）与提案体节段白名单归一 */
const cleanTags = raw => {
  const arr = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(',');
  const out = [];
  for (const x of arr) {
    if (typeof x !== 'string' && typeof x !== 'number') continue;
    const t = String(x).trim().slice(0, 40);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 5) break;
  }
  return out;
};
const cleanConfig = b => ({
  schemaVersion: b.schemaVersion || SUPPORTED_SCHEMA,
  services: b.services,
  terminals: Array.isArray(b.terminals) ? b.terminals : [],
  profiles: Array.isArray(b.profiles) ? b.profiles : [],
  templates: Array.isArray(b.templates) ? b.templates : [],
});
const createProposal = (b, by) => {
  if (!b || !Array.isArray(b.services)) return null;
  const id = crypto.randomBytes(4).toString('hex');
  proposals.unshift({ id, ts: Date.now(), by, status: 'pending', config: cleanConfig(b), summary: `services=${b.services.length}`, tags: cleanTags(b.tags), comments: [], approvals: [] });
  proposals.length = Math.min(proposals.length, 50);
  write(path.join(ROOT, 'proposals.json'), proposals);
  logAudit(by, 'propose', `#${id} services=${b.services.length}`);
  return id;
};
const proposalsOf = pr => (Array.isArray(pr.comments) ? pr.comments : (pr.comments = []));
/* applyConfig 落全量快照（回放支撑）：base 必须是**刚应用的配置 b**（= 上一次批准态），
   而非批准前的 cfg——[F-07] 接线后 base 是三方合并参考系，快照旧值会让后续
   「提案删除已批准项」出伪 409 冲突（回归席 note-3）。 */
const applyConfigFull = (b, by) => {
  base = JSON.parse(JSON.stringify(b));
  cfg = { schemaVersion: b.schemaVersion || SUPPORTED_SCHEMA, services: b.services, terminals: b.terminals || [], profiles: b.profiles || [], templates: b.templates || [] };
  const ts = Date.now();
  atomicWriteSync(path.join(ROOT, `snap-${ts}.json`), JSON.stringify(cfg));
  history.unshift({ ts, by, services: b.services.length });
  history.length = Math.min(history.length, 200);
  saveAll();
  const snaps = fs.readdirSync(ROOT).filter(f => /^snap-[0-9]+[.]json$/.test(f)).sort().reverse();
  for (const f of snaps.slice(30)) fs.unlinkSync(path.join(ROOT, f));
};
const cfgAtTs = ts => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, `snap-${ts}.json`), 'utf8')); } catch { return null; } };
const logAudit = (user, action, detail) => {
  audit.unshift({ ts: Date.now(), user, action, detail: String(detail ?? '').slice(0, 200) });
  audit.length = Math.min(audit.length, 1000);
  write(F.audit, audit);
};
/* [N127 R215] 服务级 ACL 读掩码：仅对不含 admin 的配置副本过滤 services（未配置 allowTagsPerUser 时原样返回） */
const visibleConfig = (config, u) => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config;
  if (!Array.isArray(config.services)) return config;
  return Object.assign({}, config, { services: filterVisibleServices(u.user, u.role, config.services, policy) });
};
const deniedServices = (user, role, services) => {
  if (!Array.isArray(services)) return [];
  return services.filter(svc => !canAccessService(user, role, svc, policy))
    .map(svc => (svc && (svc.id || svc.name)) || '(unnamed)').slice(0, 20);
};
/* [N113 R255] SLA 超时巡检：首次 stale 时按 notifyUrl 升级通知（每个提案仅一次），并审计 */
function escalateStale() {
  const now = Date.now();
  let changed = false;
  for (const pr of proposals) {
    if (!isStale(pr, now, SLA_MS) || pr.staleNotifiedAt) continue;
    pr.staleNotifiedAt = now;
    changed = true;
    logAudit('system', 'proposal.staleEscalated', `#${pr.id}`);
    if (APPROVAL_NOTIFY_URL) {
      try {
        Promise.resolve(fetch(APPROVAL_NOTIFY_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'approval.stale', id: pr.id, by: pr.by, ts: pr.ts, summary: pr.summary, slaMs: SLA_MS, notifiedAt: now }),
          signal: AbortSignal.timeout(5000),
        })).catch(() => {});
      } catch {}
    }
  }
  if (changed) write(path.join(ROOT, 'proposals.json'), proposals);
}
function ssoUser(req) {
  if (!TRUST) return null;
  const name = String(req.headers['x-forwarded-user'] || '').trim();
  if (!name || !/^[A-Za-z0-9._@-]{1,64}$/.test(name)) return null;
  let u2 = users.list.find(x => x.user === name);
  if (!u2) {
    const role = name === (process.env.LSM_ADMIN_BOOTSTRAP_USER || '') ? 'admin'
      : (['viewer', 'operator', 'approver', 'admin'].includes(process.env.LSM_SSO_DEFAULT_ROLE) ? process.env.LSM_SSO_DEFAULT_ROLE : 'viewer');
    u2 = { user: name, sso: true, role, tokenHash: tokenHashOf(crypto.randomBytes(16).toString('hex')) };
    users.list.push(u2); write(F.users, users);
    logAudit(name, 'sso.provision', role);
  }
  return u2;
}
const { createOidcService } = require('./oidc-service.js');   /* [N129 R213] OIDC 重定向流（policy.oidc / LSM_OIDC_*） */
const oidc = createOidcService({
  policy, env: process.env,
  getUsers: () => users, saveUsers: () => write(F.users, users), logAudit,
});
const eqSha = (a, b) => crypto.timingSafeEqual(                       /* [O-6] 摘要化常时比较：长度前置比较泄漏令牌长度 */
  crypto.createHash('sha256').update(String(a ?? '')).digest(),
  crypto.createHash('sha256').update(String(b ?? '')).digest());
const auth = req => {
  const sess = oidc.sessionUser(req);                      /* [N129 R213] OIDC 会话 Cookie 优先 */
  if (sess) return sess;
  const h = String(req.headers.authorization || '');
  let tk = h.startsWith('Bearer ') ? h.slice(7) : '';
  /* [O-5] 兑现 deprecations.json：?token= 默认拒绝（与 main.js [S-10] 同语义+同逃生口），防反代/访问日志泄漏 */
  const qtk = new URL(req.url, 'http://x').searchParams.get('token');
  if (qtk) {
    if (process.env.LSM_ALLOW_QUERY_TOKEN === '1') { tk = qtk; console.warn('[CFG-DEPRECATED] ?token= 经 LSM_ALLOW_QUERY_TOKEN=1 临时放行——尽快改用 Authorization: Bearer'); }
    else { console.warn('[CFG-DEPRECATED] ?token= 已按 deprecations.json 移除，本次请求拒绝——改用 Authorization: Bearer 头（紧急兼容：LSM_ALLOW_QUERY_TOKEN=1）'); return null; }
  }
  for (const x of users.list) {
    if (x.tokenHash && tk && eqSha(x.tokenHash, tokenHashOf(tk))) return x;
  }
  return ssoUser(req);                                     /* [v12] SSO 头模式兜底（v15.0.1 修复：原 return null 使兜底不可达） */
};
const body = req => new Promise(r => {
  let b = '';
  req.on('data', d => { b += d; if (b.length > 5e6) req.destroy(); });
  req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r(null); } });
});
http.createServer(async (req, res) => {
  const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
    /* [v15 security fix] CORS preflight removed — desktop client uses same-origin IPC */
  let m;                                                   /* [v15.0.1] 路由正则捕获（原为隐式全局） */
  const u = auth(req);
  const p = req.url.split('?')[0];
  const q = new URL(req.url, 'http://x').searchParams;
  if (p.startsWith('/api/auth/')) { await oidc.handle(req, res, p, q); return; }   /* [N129 R213] OIDC login/callback/logout */
  if (req.method === 'GET' && p === '/api/me') return u ? json(200, { ok: true, user: u.user, role: u.role, allowedTags: allowedTagsFor(u.user, policy) }) : json(403, { ok: false });
  if (!u) return json(403, { ok: false, error: 'forbidden' });
  if (req.method === 'GET' && (p === '/api/schema' || p === '/api/schema/')) return json(200, { ok: true, schema: SCHEMA.raw, supported: SUPPORTED_SCHEMA });   /* [N112 R116] 独立 schema 文件外露 */
  if (req.method === 'GET' && (p === '/api/approval-stats' || p === '/api/approval-stats/')) {
    escalateStale();
    return json(200, { ok: true, slaMs: SLA_MS, stats: approvalStats(proposals, Date.now(), SLA_MS) });   /* [N113 R256] 审批统计报表 */
  }
  if (req.method === 'GET' && (p === '/api/config' || p === '/api/config/')) {
    /* [v15.0.1 修复] ?at= 回放原被下方无条件 return 短路（死路由），并入此处 */
    const at = new URL(req.url, 'http://x').searchParams.get('at');
    if (at) {
      if (!history.some(h => String(h.ts) === at)) return json(404, { ok: false });
      const snap = cfgAtTs(+at);
      if (!snap) return json(404, { ok: false });
      return json(200, { ok: true, config: visibleConfig(snap, u), replay: true });
    }
    return json(200, { ok: true, config: visibleConfig(cfg, u), updated: fileMtime(F.cfg) });
  }
  if ((req.method === 'PUT' && (p === '/api/config' || p === '/api/config/')) ||
      (req.method === 'POST' && (p === '/api/proposal' || p === '/api/proposal/'))) {   /* [N101] 客户端 propose 走 POST /api/proposal；保留 PUT /api/config 兼容 */
    if (!can(u.role, 'propose')) return json(403, { ok: false, error: 'forbidden' });   /* [N101] RBAC：viewer 只读，operator 及以上可提案/推送 */
    const b = await body(req);
    if (b && Array.isArray(b.services)) {   /* [N127 R215] 越权标签服务不可写入提案/配置 */
      const denied = deniedServices(u.user, u.role, b.services);
      if (denied.length) {
        logAudit(u.user, 'acl.deny', `propose ${denied.join(',')}`);
        return json(403, { ok: false, error: 'acl.denied', services: denied });
      }
    }
    const id = createProposal(b, u.user);
    if (!id) return json(400, { ok: false, error: 'invalid config' });
    return json(200, { ok: true, id });
  }
/* 新路由： */
  if (req.method === 'GET' && (p === '/api/proposals' || p === '/api/proposals/')) {
    escalateStale();
    const now = Date.now();
    const statusF = q.get('status'), tagF = q.get('tag');
    let list = proposals;
    if (statusF) list = list.filter(x => x.status === statusF);
    if (tagF) list = list.filter(x => (Array.isArray(x.tags) ? x.tags : []).includes(tagF));
    if (u.role !== 'admin' && allowedTagsFor(u.user, policy) !== null) {   /* [N127 R215] 读掩码：隐藏含越权标签服务的提案 */
      list = list.filter(x => {
        const ss = x.config && Array.isArray(x.config.services) ? x.config.services : [];
        return ss.every(svc => canAccessService(u.user, u.role, svc, policy));
      });
    }
    const qi = quorumInfo(users.list, policy, process.env);
    return json(200, { ok: true, proposals: list.map(x => ({
      id: x.id, ts: x.ts, by: x.by, status: x.status, summary: x.summary,
      tags: Array.isArray(x.tags) ? x.tags : [], decidedBy: x.decidedBy, decidedAt: x.decidedAt,
      stale: isStale(x, now, SLA_MS),
      approvalsCount: countApprovals(x.approvals), quorumRequired: qi.required,   /* [N114 R233/R288] 会签进度 */
      commentCount: Array.isArray(x.comments) ? x.comments.length : 0,
    })) });
  }
  if (req.method === 'GET' && (m = /^\/api\/proposals\/([^\/]+)$/.exec(p))) {   /* [N101] 提案详情：配置 + 评论线程 */
    const pr = proposals.find(x => x.id === m[1]);
    if (!pr) return json(404, { ok: false, error: 'not found' });
    const pv = visibleConfig(pr.config, u);   /* [N127 R215] 读掩码：提案配置按用户 ACL 过滤 */
    return json(200, { ok: true, proposal: Object.assign({}, pr, {
      config: pv,
      tags: Array.isArray(pr.tags) ? pr.tags : [],
      comments: Array.isArray(pr.comments) ? pr.comments : [],
      stale: isStale(pr, Date.now(), SLA_MS),
      approvals: Array.isArray(pr.approvals) ? pr.approvals : [],   /* [N114 R233] 审批链（去重记票） */
      approvalCount: countApprovals(pr.approvals),
      quorum: quorumInfo(users.list, policy, process.env),
      impact: computeImpact(visibleConfig(cfg, u).services || [], (pv && pv.services) || []),   /* [N113 R274] */
    }) });
  }
  if (req.method === 'POST' && (m = /^\/api\/proposals\/([^\/]+)\/comment$/.exec(p))) {   /* [N101] 评论（任意已认证角色） */
    const pr = proposals.find(x => x.id === m[1]);
    if (!pr) return json(404, { ok: false, error: 'not found' });
    const b = await body(req);
    const text = String((b && typeof b.text === 'string') ? b.text : '').trim();
    if (!text || text.length > 500) return json(400, { ok: false, error: 'invalid text' });
    const comments = proposalsOf(pr);
    let replyTo = null;
    if (b && b.replyTo != null && b.replyTo !== '') {
      const r = Number(b.replyTo);
      if (!Number.isInteger(r) || r < 0 || r >= comments.length) return json(400, { ok: false, error: 'invalid replyTo' });
      replyTo = r;
    }
    comments.push({ by: u.user, text, ts: Date.now(), replyTo });
    write(path.join(ROOT, 'proposals.json'), proposals);
    const mentions = [...new Set([...text.matchAll(/(?:^|\s)@([A-Za-z0-9._-]{1,32})/g)].map(x => x[1]))].slice(0, 10);
    logAudit(u.user, 'proposal.comment', `#${pr.id}${mentions.length ? ' ' + mentions.map(x => '@' + x).join(' ') : ''}`);
    return json(200, { ok: true, idx: comments.length - 1 });
  }
  if (req.method === 'POST' && (m = /^\/api\/proposals\/([^\/]+)\/comment\/(\d+)\/edit$/.exec(p))) {   /* [N101] 评论编辑：作者本人或 admin */
    const pr = proposals.find(x => x.id === m[1]);
    const comments = pr ? proposalsOf(pr) : [];
    const c = comments[+m[2]];
    if (!c) return json(404, { ok: false, error: 'not found' });
    if (c.by !== u.user && u.role !== 'admin') return json(403, { ok: false, error: 'forbidden' });
    const b = await body(req);
    const text = String((b && typeof b.text === 'string') ? b.text : '').trim();
    if (!text || text.length > 500) return json(400, { ok: false, error: 'invalid text' });
    c.text = text; c.editedAt = Date.now();
    write(path.join(ROOT, 'proposals.json'), proposals);
    logAudit(u.user, 'proposal.comment.edit', `#${pr.id} #${m[2]}`);
    return json(200, { ok: true, edited: true });
  }
  if (req.method === 'DELETE' && (m = /^\/api\/proposals\/([^\/]+)\/comment\/(\d+)$/.exec(p))) {   /* [N101] 评论删除：作者本人或 admin，replyTo 索引重排 */
    const pr = proposals.find(x => x.id === m[1]);
    const comments = pr ? proposalsOf(pr) : [];
    const idx = +m[2];
    const c = comments[idx];
    if (!c) return json(404, { ok: false, error: 'not found' });
    if (c.by !== u.user && u.role !== 'admin') return json(403, { ok: false, error: 'forbidden' });
    comments.splice(idx, 1);
    for (const cm of comments) {
      if (cm.replyTo == null) continue;
      if (cm.replyTo === idx) cm.replyTo = null;
      else if (cm.replyTo > idx) cm.replyTo--;
    }
    write(path.join(ROOT, 'proposals.json'), proposals);
    logAudit(u.user, 'proposal.comment.delete', `#${pr.id} #${idx}`);
    return json(200, { ok: true, deleted: true });
  }
  /* [v15.0.1 修复] 审批路由块曾被整段嵌套复制：外层先把 status 改为非 pending，
     内层重复块再判 pending 必然 404，applyConfigFull 与持久化永不执行。现去重为单块。
     [F-07] approve 接线 CRDT 三方合并 + 策略校验：以当前 cfg 为 current、base.json 为 base 对提案
     resolveApproval——冲突/策略违规 → 409 + 清单（提案保持 pending）；通过 → applyConfigFull(merged)
     （内部刷新 base=merged 并落 base.json）。原实现整体替换，并发双改静默互相覆盖。 */
  if (req.method === 'POST' && (m = /^\/api\/proposals\/([^\/]+)\/(approve|reject)$/.exec(p))) {
    if (!can(u.role, 'approve')) return json(403, { ok: false, error: 'admin or approver only' });   /* [N101] 对齐 RBAC：approver 可裁决 */
    const pr = proposals.find(x => x.id === m[1]);
    if (!pr || pr.status !== 'pending') return json(404, { ok: false });
    const qi = quorumInfo(users.list, policy, process.env);   /* [N114 R233] N-of-M 会签（policy.approvalQuorum + approvalApprovers） */
    const vi = resolveApprovalVoter(u.user, policy, Date.now(), qi.eligible);   /* [N115 R254] 委托按目标用户计票 */
    if (!vi.allowed) return json(403, { ok: false, error: 'not eligible approver' });
    if (m[2] === 'approve') {
      const denied = deniedServices(u.user, u.role, pr.config && pr.config.services);   /* [N127 R215] 不可审批含越权标签服务的提案 */
      if (denied.length) {
        logAudit(u.user, 'acl.deny', `approve #${pr.id} ${denied.join(',')}`);
        return json(403, { ok: false, error: 'acl.denied', services: denied });
      }
      const prevApprovals = Array.isArray(pr.approvals) ? pr.approvals.slice() : [];
      const rec = recordApproval(prevApprovals, u.user, Date.now(), 'approve', vi.voter);   /* 同目标用户重复投票不计票 */
      pr.approvals = rec.approvals;
      if (rec.duplicate) {
        logAudit(u.user, 'proposal.vote.duplicate', `#${pr.id} ${vi.delegated ? u.user + '->' + vi.voter : u.user} ${rec.count}/${qi.required}`);
        return json(200, { ok: true, pending: true, duplicate: true, approvals: rec.count, required: qi.required, voter: vi.voter, delegated: vi.delegated });
      }
      if (rec.count < qi.required) {
        write(path.join(ROOT, 'proposals.json'), proposals);
        logAudit(u.user, 'proposal.vote', `#${pr.id} ${vi.delegated ? u.user + '->' + vi.voter : u.user} ${rec.count}/${qi.required}`);
        return json(200, { ok: true, pending: true, approvals: rec.count, required: qi.required, voter: vi.voter, delegated: vi.delegated });
      }
      const r = resolveApproval(cfg, base, pr.config, policy);   /* 达标才走 CRDT 合并 + 策略校验 */
      if (!r.ok && r.error) {
        pr.approvals = prevApprovals; write(path.join(ROOT, 'proposals.json'), proposals);
        logAudit(u.user, 'proposal.approve', `#${pr.id} ${r.error}`); return json(400, { ok: false, error: r.error });
      }
      if (!r.ok) {
        pr.approvals = prevApprovals; write(path.join(ROOT, 'proposals.json'), proposals);
        logAudit(u.user, 'proposal.approve', `#${pr.id} violations=${r.violations.length}`); return json(409, { ok: false, error: 'merge/policy violations', violations: r.violations });
      }
      pr.status = 'approved'; pr.decidedBy = u.user; pr.decidedAt = Date.now();
      applyConfigFull(r.merged, u.user);   /* D2：统一走快照版 */
      write(path.join(ROOT, 'proposals.json'), proposals);
      logAudit(u.user, 'proposal.approve', `#${pr.id} ${vi.delegated ? u.user + '->' + vi.voter : u.user} ${rec.count}/${qi.required}`);
      return json(200, { ok: true, pending: false, status: 'approved', approvals: rec.count, required: qi.required, voter: vi.voter, delegated: vi.delegated });
    }
    pr.status = 'rejected'; pr.decidedBy = u.user; pr.decidedAt = Date.now();
    write(path.join(ROOT, 'proposals.json'), proposals);
    logAudit(u.user, 'proposal.reject', `#${pr.id}`);
    return json(200, { ok: true, pending: false, status: 'rejected', required: qi.required });
  }
  if (req.method === 'GET' && (p === '/api/history' || p === '/api/history/')) return json(200, { ok: true, history: history.slice(0, 100) });
  if (req.method === 'GET' && (p === '/api/base' || p === '/api/base/')) return json(200, { ok: true, base: base ? visibleConfig(base, u) : null });
  if (req.method === 'POST' && p === '/api/members') {
    if (u.role !== 'admin') return json(403, { ok: false });
    const b = await body(req);
    if (!b || !b.user || !b.password) return json(400, { ok: false });
    if (users.list.some(x => x.user === b.user)) return json(409, { ok: false, error: 'exists' });
/* [v15.0.1 修复] 角色白名单校验（原注释声称已校验但实际缺失） */
    if (!['viewer', 'operator', 'approver', 'admin'].includes(b.role)) return json(400, { ok: false, error: 'bad role' });
    const salt = crypto.randomBytes(16);
    const token = crypto.randomBytes(16).toString('hex');
    users.list.push({ user: b.user, salt: salt.toString('base64'), hash: crypto.scryptSync(b.password, salt, 32).toString('base64'), role: b.role, tokenHash: tokenHashOf(token) });
    write(F.users, users);
    logAudit(u.user, 'member.add', b.user);
    return json(200, { ok: true, token });
  }
  if (req.method === 'GET' && p === '/api/members') {
    if (u.role !== 'admin') return json(403, { ok: false });
    return json(200, { ok: true, members: users.list.map(x => ({ user: x.user, role: x.role })) });
  }
  if (req.method === 'GET' && p === '/api/audit') { if (u.role !== 'admin') return json(403, { ok: false }); return json(200, { ok: true, audit: audit.slice(0, 300) }); }
/* 新路由（/api/audit 之后）： */
  if (req.method === 'GET' && p === '/api/audit/export') {
    if (!can(u.role, 'admin')) return json(403, { ok: false, error: 'admin only' });
    const fmt = new URL(req.url, 'http://x').searchParams.get('format') === 'csv' ? 'csv' : 'json';
    logAudit(u.user, 'audit.export', fmt);
    if (fmt === 'csv') {
      const body = '\ufeff' + 'ts,user,action,detail\n' + audit.map(a =>
        [new Date(a.ts).toISOString(), a.user, a.action, a.detail].map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'X-LSM-Export-Sha256': crypto.createHash('sha256').update(body).digest('hex') });
      return res.end(body);
    }
    const body = JSON.stringify({ exportedAt: new Date().toISOString(), by: u.user, rows: audit }, null, 2);
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-LSM-Export-Sha256': crypto.createHash('sha256').update(body).digest('hex') });
    return res.end(body);
  }
  if (req.method === 'GET' && p === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>LSM Config</title></head><body style="font-family:monospace;background:#0b0d13;color:#e8ebf4;padding:20px"><h2>⚡ LSM 配置服务</h2><p>服务 ${(cfg.services || []).length} · 审计 ${audit.length} 条 · 成员 ${users.list.length}</p></body></html>`);
  }
  json(404, { ok: false });
}).listen(PORT, '127.0.0.1', () => console.log(`[config-server] http://localhost:${PORT}  root=${ROOT}`));
