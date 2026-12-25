/** [N101] config-server 子进程集成：提案创建/标签/详情/评论增删改/审批角色/策略 409/审计导出 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function startServer(tmp, port, extraEnv) {
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'scripts', 'config-server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ROOT: tmp, ADMIN_USER: 'admin', ADMIN_PASSWORD: 'admin-pass', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let out = '', token = null, listening = false, done = false;
    const timer = setTimeout(() => finish(new Error('config-server 启动超时：' + out.slice(-300))), 8000);
    const finish = err => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onErr);
      child.off('exit', onExit);
      if (err) { try { child.kill(); } catch {} reject(err); }
    };
    const check = () => {
      if (!done && token && listening) { done = true; clearTimeout(timer); resolve({ child, token }); }
    };
    const onData = d => {
      out += String(d);
      const m = /token=([0-9a-f]{32})/.exec(out);
      if (m) token = m[1];
      if (out.includes('[config-server] http://localhost:')) listening = true;
      check();
    };
    const onErr = d => { out += String(d); };
    const onExit = code => finish(new Error(`config-server 提前退出 code=${code}：${out.slice(-300)}`));
    child.stdout.on('data', onData);
    child.stderr.on('data', onErr);
    child.on('exit', onExit);
  });
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise(r => { child.once('exit', r); setTimeout(r, 1500); });
}

async function makeEnv(policy, extraEnv) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-cfg-http-'));
  if (policy) fs.writeFileSync(path.join(tmp, 'policy.json'), JSON.stringify(policy));
  const port = await freePort();
  const { child, token } = await startServer(tmp, port, extraEnv);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, pathname, { body, token: tk, headers } = {}) => fetch(base + pathname, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(tk ? { Authorization: 'Bearer ' + tk } : {}), ...(headers || {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  return { tmp, port, base, child, token, call };
}

test('config-server: 提案/标签/详情/评论线程/审批角色/审计导出', async () => {
  const h = await makeEnv();
  const svc = (id, name) => ({ id, name, path: '/' + name });
  try {
    /* 鉴权：无令牌 403；?token= 默认拒绝 */
    let r = await h.call('GET', '/api/me');
    assert.equal(r.status, 403);
    r = await h.call('GET', '/api/me?token=' + h.token);
    assert.equal(r.status, 403);
    r = await h.call('GET', '/api/me', { token: h.token });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).role, 'admin');
    /* [N112 R116] 独立 schema 路由需鉴权，返回 lsm-schema.json 与支持版本 */
    r = await h.call('GET', '/api/schema');
    assert.equal(r.status, 403);
    r = await h.call('GET', '/api/schema', { token: h.token });
    assert.equal(r.status, 200);
    const sj = await r.json();
    assert.equal(sj.ok, true);
    assert.equal(sj.supported, 2);
    assert.equal(sj.schema.version, 2);
    assert.equal(sj.schema.properties.services.type, 'array');

    /* 创建成员：approver / viewer */
    r = await h.call('POST', '/api/members', { token: h.token, body: { user: 'alice', password: 'pw2', role: 'approver' } });
    assert.equal(r.status, 200);
    const aliceTok = (await r.json()).token;
    r = await h.call('POST', '/api/members', { token: h.token, body: { user: 'bob', password: 'pw3', role: 'viewer' } });
    assert.equal(r.status, 200);
    const bobTok = (await r.json()).token;

    /* viewer 不可提案；非法配置 400 */
    r = await h.call('POST', '/api/proposal', { token: bobTok, body: { services: [] } });
    assert.equal(r.status, 403);
    r = await h.call('POST', '/api/proposal', { token: h.token, body: { tags: ['x'] } });
    assert.equal(r.status, 400);
    r = await h.call('PUT', '/api/config', { token: h.token, body: { services: 'bad' } });
    assert.equal(r.status, 400);

    /* POST /api/proposal：标签归一 ≤5、去空去重；保留 PUT /api/config 兼容 */
    r = await h.call('POST', '/api/proposal', { token: h.token, body: { schemaVersion: 2, services: [svc('s1', 'A'), svc('s2', 'B')], tags: [' db ', 'db', '', 'a', 'b', 'c', 'd'] } });
    assert.equal(r.status, 200);
    const p1 = await r.json();
    assert.equal(p1.ok, true);
    assert.match(p1.id, /^[0-9a-f]{8}$/);
    r = await h.call('PUT', '/api/config', { token: h.token, body: { schemaVersion: 2, services: [svc('s3', 'C')], tags: 'ops' } });
    assert.equal(r.status, 200);
    const p2 = await r.json();

    /* 列表：tags/decided 字段 + status/tag 过滤 */
    r = await h.call('GET', '/api/proposals', { token: bobTok });
    let list = (await r.json()).proposals;
    assert.equal(list.length, 2);
    const row1 = list.find(x => x.id === p1.id);
    assert.deepEqual(row1.tags, ['db', 'a', 'b', 'c', 'd']);
    assert.equal(row1.commentCount, 0);
    r = await h.call('GET', '/api/proposals?tag=db', { token: bobTok });
    assert.deepEqual((await r.json()).proposals.map(x => x.id), [p1.id]);
    r = await h.call('GET', '/api/proposals?tag=missing', { token: bobTok });
    assert.deepEqual((await r.json()).proposals, []);
    r = await h.call('GET', '/api/proposals?status=pending', { token: bobTok });
    assert.equal((await r.json()).proposals.length, 2);
    r = await h.call('GET', '/api/proposals?status=approved', { token: bobTok });
    assert.deepEqual((await r.json()).proposals, []);

    /* 详情：配置不含 tags 元数据；未知 404 */
    r = await h.call('GET', '/api/proposals/' + p1.id, { token: bobTok });
    assert.equal(r.status, 200);
    const detail1 = (await r.json()).proposal;
    assert.equal(detail1.config.services.length, 2);
    assert.equal('tags' in detail1.config, false);
    assert.deepEqual(detail1.comments, []);
    r = await h.call('GET', '/api/proposals/nope', { token: bobTok });
    assert.equal(r.status, 404);

    /* 评论：校验/回复线程/@提及审计（任意可读角色可评） */
    r = await h.call('POST', `/api/proposals/${p1.id}/comment`, { token: bobTok, body: { text: '   ' } });
    assert.equal(r.status, 400);
    r = await h.call('POST', `/api/proposals/${p1.id}/comment`, { token: bobTok, body: { text: 'x'.repeat(501) } });
    assert.equal(r.status, 400);
    r = await h.call('POST', `/api/proposals/${p1.id}/comment`, { token: bobTok, body: { text: '  first @alice  ' } });
    assert.equal(r.status, 200);
    r = await h.call('POST', `/api/proposals/${p1.id}/comment`, { token: h.token, body: { text: 'reply', replyTo: 0 } });
    assert.equal(r.status, 200);
    r = await h.call('POST', `/api/proposals/${p1.id}/comment`, { token: h.token, body: { text: 'bad reply', replyTo: 9 } });
    assert.equal(r.status, 400);
    r = await h.call('GET', '/api/proposals/' + p1.id, { token: bobTok });
    let comments = (await r.json()).proposal.comments;
    assert.equal(comments.length, 2);
    assert.equal(comments[0].text, 'first @alice');
    assert.equal(comments[0].by, 'bob');
    assert.equal(comments[1].replyTo, 0);
    assert.equal(comments[1].by, 'admin');

    /* 评论编辑/删除：own-only 或 admin */
    r = await h.call('POST', `/api/proposals/${p1.id}/comment/0/edit`, { token: h.token, body: { text: 'admin edit' } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).edited, true);
    r = await h.call('POST', `/api/proposals/${p1.id}/comment/1/edit`, { token: aliceTok, body: { text: 'nope' } });
    assert.equal(r.status, 403);
    r = await h.call('POST', `/api/proposals/${p1.id}/comment/1/edit`, { token: h.token, body: { text: '  admin reply edited  ' } });
    assert.equal((await r.json()).edited, true);
    r = await h.call('POST', `/api/proposals/${p1.id}/comment/0/edit`, { token: bobTok, body: { text: '' } });
    assert.equal(r.status, 400);
    r = await h.call('DELETE', `/api/proposals/${p1.id}/comment/1`, { token: bobTok });
    assert.equal(r.status, 403);
    r = await h.call('DELETE', `/api/proposals/${p1.id}/comment/0`, { token: bobTok });   /* 删首条后 replyTo 重排 0→null */
    assert.equal(r.status, 200);
    assert.equal((await r.json()).deleted, true);
    r = await h.call('GET', '/api/proposals/' + p1.id, { token: bobTok });
    comments = (await r.json()).proposal.comments;
    assert.equal(comments.length, 1);
    assert.equal(comments[0].text, 'admin reply edited');
    assert.equal(comments[0].editedAt > 0, true);
    assert.equal(comments[0].replyTo, null);

    /* 审批权限：approver 可批准；viewer 403；非 pending 404 */
    r = await h.call('POST', `/api/proposals/${p1.id}/approve`, { token: bobTok });
    assert.equal(r.status, 403);
    r = await h.call('POST', `/api/proposals/${p1.id}/approve`, { token: aliceTok });
    assert.equal(r.status, 200);
    r = await h.call('GET', '/api/config', { token: bobTok });
    const applied = (await r.json()).config;
    assert.deepEqual(applied.services.map(x => x.id), ['s1', 's2']);
    r = await h.call('GET', '/api/base', { token: bobTok });
    assert.deepEqual((await r.json()).base.services.map(x => x.id), ['s1', 's2']);
    r = await h.call('GET', '/api/proposals', { token: bobTok });
    const decidedRow = (await r.json()).proposals.find(x => x.id === p1.id);
    assert.equal(decidedRow.status, 'approved');
    assert.equal(decidedRow.decidedBy, 'alice');
    assert.equal(typeof decidedRow.decidedAt, 'number');
    r = await h.call('POST', `/api/proposals/${p1.id}/approve`, { token: aliceTok });
    assert.equal(r.status, 404);

    /* 驳回流程 */
    r = await h.call('POST', `/api/proposals/${p2.id}/reject`, { token: aliceTok });
    assert.equal(r.status, 200);
    r = await h.call('GET', '/api/proposals/' + p2.id, { token: bobTok });
    assert.equal((await r.json()).proposal.status, 'rejected');

    /* 审计导出：CSV + 哈希头；非 admin 403；落盘文件包含状态 */
    r = await h.call('GET', '/api/audit/export?format=csv', { token: aliceTok });
    assert.equal(r.status, 403);
    r = await h.call('GET', '/api/audit/export?format=csv', { token: h.token });
    assert.equal(r.status, 200);
    const csvBuf = Buffer.from(await r.arrayBuffer());
    const csv = csvBuf.toString('utf8');
    assert.ok(csv.includes('proposal.comment'));
    assert.ok(csv.includes('@alice'));
    assert.ok(csv.includes('proposal.approve'));
    assert.equal(r.headers.get('x-lsm-export-sha256'), crypto.createHash('sha256').update(csvBuf).digest('hex'));
    let saved = null;
    for (let i = 0; i < 20 && !saved; i++) {
      await new Promise(res => setTimeout(res, 50));
      try {
        const arr = JSON.parse(fs.readFileSync(path.join(h.tmp, 'proposals.json'), 'utf8'));
        saved = arr.find(x => x.id === p1.id && x.status === 'approved');
      } catch {}
    }
    assert.ok(saved, 'proposals.json 未持久化审批结果');
  } finally {
    await stopServer(h.child);
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test('config-server: 策略即代码违规返回 409 并保持 pending', async () => {
  const h = await makeEnv({ requiredHealthTags: ['db'] });
  try {
    let r = await h.call('POST', '/api/proposal', { token: h.token, body: { services: [{ id: 's1', name: 'DB', path: '/db', tags: ['db'] }] } });
    assert.equal(r.status, 200);
    const { id } = await r.json();
    r = await h.call('POST', `/api/proposals/${id}/approve`, { token: h.token });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.ok(Array.isArray(j.violations) && j.violations.length >= 1);
    r = await h.call('GET', '/api/proposals/' + id, { token: h.token });
    assert.equal((await r.json()).proposal.status, 'pending');
  } finally {
    await stopServer(h.child);
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});

test('[N113 R255/R256/R274] 审批 SLA stale/升级通知、统计报表与提案详情影响提示', async () => {
  /* 本地通知接收端：验证 notifyUrl 升级在首个 stale 时仅发一次 */
  const notes = [];
  const notifySrv = http.createServer((req, res) => {
    let b = '';
    req.on('data', d => { b += d; });
    req.on('end', () => {
      try { notes.push(JSON.parse(b)); } catch { notes.push({ raw: b }); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve, reject) => { notifySrv.once('error', reject); notifySrv.listen(0, '127.0.0.1', resolve); });
  const nport = notifySrv.address().port;
  const h = await makeEnv({ approvalSlaMs: 5, approvalNotifyUrl: `http://127.0.0.1:${nport}/notify` });
  try {
    const a = { id: 'a', name: 'A', path: '/a', health: { type: 'tcp', port: 80 } };
    const b = { id: 'b', name: 'B', path: '/b', dependsOn: ['a'], health: { type: 'tcp', port: 81 } };
    let r = await h.call('POST', '/api/proposal', { token: h.token, body: { services: [a, b] } });
    assert.equal(r.status, 200);
    const p1 = (await r.json()).id;
    await new Promise(res => setTimeout(res, 40));

    /* GET /api/proposals 触发 stale 标记与首次升级通知 */
    r = await h.call('GET', '/api/proposals', { token: h.token });
    assert.equal(r.status, 200);
    let row = (await r.json()).proposals.find(x => x.id === p1);
    assert.equal(row.stale, true);
    for (let i = 0; i < 20 && !notes.length; i++) await new Promise(res => setTimeout(res, 20));
    assert.equal(notes.length, 1);
    assert.equal(notes[0].event, 'approval.stale');
    assert.equal(notes[0].id, p1);
    assert.equal(notes[0].slaMs, 5);

    /* 统计报表：pending=1、stale=1、按提案人分桶 */
    r = await h.call('GET', '/api/approval-stats', { token: h.token });
    assert.equal(r.status, 200);
    const sj = await r.json();
    assert.equal(sj.ok, true);
    assert.equal(sj.slaMs, 5);
    assert.equal(sj.stats.total, 1);
    assert.equal(sj.stats.pending, 1);
    assert.equal(sj.stats.stale, 1);
    assert.equal(sj.stats.avgDecideMs, null);
    assert.equal(sj.stats.byUser.admin.propose, 1);
    assert.equal(sj.stats.byUser.admin.stale, 1);

    /* 重复查询不重复通知（staleNotifiedAt 去重） */
    await h.call('GET', '/api/approval-stats', { token: h.token });
    await h.call('GET', '/api/proposals', { token: h.token });
    await new Promise(res => setTimeout(res, 30));
    assert.equal(notes.length, 1);

    /* 审批通过后统计更新，审批人分桶计入 */
    r = await h.call('POST', `/api/proposals/${p1}/approve`, { token: h.token });
    assert.equal(r.status, 200);
    r = await h.call('GET', '/api/approval-stats', { token: h.token });
    const sj2 = (await r.json()).stats;
    assert.equal(sj2.pending, 0);
    assert.equal(sj2.stale, 0);
    assert.equal(sj2.approved, 1);
    assert.equal(typeof sj2.avgDecideMs, 'number');
    assert.equal(sj2.byDecider.admin.approve, 1);

    /* 提案详情影响提示：删除 a 时 b 依赖受影响；缺少健康检查/悬空依赖亦可识别 */
    r = await h.call('POST', '/api/proposal', { token: h.token, body: { services: [{ id: 'b', name: 'B', path: '/b', dependsOn: ['a', 'ghost'], health: { type: 'none' } }] } });
    assert.equal(r.status, 200);
    const p2 = (await r.json()).id;
    r = await h.call('GET', '/api/proposals/' + p2, { token: h.token });
    const detail = (await r.json()).proposal;
    assert.equal(detail.id, p2);
    assert.equal(detail.impact.dependents.length, 1);
    assert.equal(detail.impact.dependents[0].service, 'B');
    assert.equal(detail.impact.dependents[0].dependsOn, 'a');
    assert.equal(detail.impact.dependents[0].removed, true);
    assert.ok(detail.impact.brokenDeps.some(x => x.missing === 'ghost'));
    assert.ok(detail.impact.missingHealth.some(x => x.serviceId === 'b'));

    /* 审计记录升级事件 */
    r = await h.call('GET', '/api/audit', { token: h.token });
    const actions = (await r.json()).audit.map(x => x.action);
    assert.ok(actions.includes('proposal.staleEscalated'));
  } finally {
    await stopServer(h.child);
    try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {}
    await new Promise(resolve => notifySrv.close(resolve));
  }
});

test('[N114 R233/R288] 审批会签 N-of-M：去重记票、达标生效、驳回与策略失败回滚', async () => {
  const h = await makeEnv({ approvalQuorum: 2, approvalApprovers: ['admin', 'alice', 'bob'], requiredHealthTags: ['prod'] });
  try {
    const mkMember = async (user, role) => {
      const r = await h.call('POST', '/api/members', { token: h.token, body: { user, password: 'pw-' + user, role } });
      assert.equal(r.status, 200);
      return (await r.json()).token;
    };
    const aliceTok = await mkMember('alice', 'approver');
    const bobTok = await mkMember('bob', 'approver');
    const mkProp = async services => {
      const r = await h.call('POST', '/api/proposal', { token: h.token, body: { services } });
      assert.equal(r.status, 200);
      return (await r.json()).id;
    };

    const p1 = await mkProp([{ id: 'q1', name: 'Q1', path: '/q1' }]);
    let r = await h.call('POST', '/api/proposals/' + p1 + '/approve', { token: h.token });
    assert.equal(r.status, 200);
    let j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.pending, true);
    assert.equal(j.approvals, 1);
    assert.equal(j.required, 2);
    r = await h.call('GET', '/api/config', { token: h.token });
    assert.deepEqual((await r.json()).config.services, []);
    r = await h.call('GET', '/api/proposals', { token: h.token });
    const row = (await r.json()).proposals.find(x => x.id === p1);
    assert.equal(row.status, 'pending');
    assert.equal(row.approvalsCount, 1);
    assert.equal(row.quorumRequired, 2);

    /* 同用户重复 approve 不计票 */
    r = await h.call('POST', '/api/proposals/' + p1 + '/approve', { token: h.token });
    j = await r.json();
    assert.equal(j.duplicate, true);
    assert.equal(j.approvals, 1);
    r = await h.call('GET', '/api/proposals/' + p1, { token: h.token });
    let d = (await r.json()).proposal;
    assert.equal(d.approvals.length, 1);
    assert.equal(d.quorum.required, 2);
    assert.deepEqual(d.quorum.eligible, ['admin', 'alice', 'bob']);

    /* 第二票达标 → 合并生效 */
    r = await h.call('POST', '/api/proposals/' + p1 + '/approve', { token: bobTok });
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.pending, false);
    assert.equal(j.status, 'approved');
    assert.equal(j.approvals, 2);
    assert.equal(j.required, 2);
    r = await h.call('GET', '/api/config', { token: h.token });
    assert.deepEqual((await r.json()).config.services.map(s => s.id), ['q1']);
    r = await h.call('GET', '/api/proposals/' + p1, { token: h.token });
    d = (await r.json()).proposal;
    assert.equal(d.status, 'approved');
    assert.equal(d.decidedBy, 'bob');
    assert.deepEqual(d.approvals.map(x => x.user), ['admin', 'bob']);
    assert.equal(d.approvalCount, 2);
    r = await h.call('GET', '/api/audit', { token: h.token });
    const acts = (await r.json()).audit.map(x => x.action);
    assert.ok(acts.includes('proposal.vote'));
    assert.ok(acts.includes('proposal.vote.duplicate'));

    /* 任一合格审批人驳回即 rejected */
    const p2 = await mkProp([{ id: 'q2', name: 'Q2', path: '/q2' }]);
    r = await h.call('POST', '/api/proposals/' + p2 + '/approve', { token: aliceTok });
    assert.equal((await r.json()).pending, true);
    r = await h.call('POST', '/api/proposals/' + p2 + '/reject', { token: h.token });
    assert.equal(r.status, 200);
    r = await h.call('GET', '/api/proposals/' + p2, { token: h.token });
    d = (await r.json()).proposal;
    assert.equal(d.status, 'rejected');
    assert.equal(d.decidedBy, 'admin');

    /* 达标时策略违规 409：回滚该票（保留此前票），提案保持 pending、配置不变 */
    const p3 = await mkProp([{ id: 'q3', name: 'Q3', path: '/q3', tags: ['prod'] }]);
    r = await h.call('POST', '/api/proposals/' + p3 + '/approve', { token: h.token });
    assert.equal((await r.json()).pending, true);
    r = await h.call('POST', '/api/proposals/' + p3 + '/approve', { token: aliceTok });
    assert.equal(r.status, 409);
    r = await h.call('GET', '/api/proposals/' + p3, { token: h.token });
    d = (await r.json()).proposal;
    assert.equal(d.status, 'pending');
    assert.equal(d.approvals.length, 1);
    assert.equal(d.approvals[0].user, 'admin');
    r = await h.call('GET', '/api/config', { token: h.token });
    assert.deepEqual((await r.json()).config.services.map(s => s.id), ['q1']);
  } finally {
    await stopServer(h.child);
    try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {}
  }
});

test('[N115 R254] 审批委托：按目标用户去重、达标生效、过期委托不生效', async () => {
  const future = Date.now() + 60000;
  const h = await makeEnv({
    approvalQuorum: 2,
    approvalApprovers: ['admin', 'alice', 'bob', 'carol'],
    approvalDelegates: [
      { from: 'alice', to: 'bob', expiresAt: future },
      { from: 'carol', to: 'admin', expiresAt: Date.now() - 1000 },
    ],
  });
  try {
    const mkMember = async (user, role) => {
      const r = await h.call('POST', '/api/members', { token: h.token, body: { user, password: 'pw-' + user, role } });
      assert.equal(r.status, 200);
      return (await r.json()).token;
    };
    const aliceTok = await mkMember('alice', 'approver');
    const bobTok = await mkMember('bob', 'approver');
    const carolTok = await mkMember('carol', 'approver');
    const mkProp = async id => {
      const r = await h.call('POST', '/api/proposal', { token: h.token, body: { services: [{ id, name: id.toUpperCase(), path: '/' + id }] } });
      assert.equal(r.status, 200);
      return (await r.json()).id;
    };

    /* alice→bob 有效委托：alice 的票记在目标 bob 名下 */
    const p1 = await mkProp('d1');
    let r = await h.call('POST', '/api/proposals/' + p1 + '/approve', { token: aliceTok });
    assert.equal(r.status, 200);
    let j = await r.json();
    assert.equal(j.pending, true);
    assert.equal(j.approvals, 1);
    assert.equal(j.voter, 'bob');
    assert.equal(j.delegated, true);
    r = await h.call('GET', '/api/proposals/' + p1, { token: h.token });
    let d = (await r.json()).proposal;
    assert.equal(d.approvals.length, 1);
    assert.equal(d.approvals[0].user, 'alice');
    assert.equal(d.approvals[0].voter, 'bob');
    assert.equal(d.approvalCount, 1);

    /* bob 本人再批准：同一目标去重不计票（防刷票） */
    r = await h.call('POST', '/api/proposals/' + p1 + '/approve', { token: bobTok });
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.duplicate, true);
    assert.equal(j.approvals, 1);

    /* carol 的委托已过期：本人直投记在自己名下并达标生效 */
    r = await h.call('POST', '/api/proposals/' + p1 + '/approve', { token: carolTok });
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.pending, false);
    assert.equal(j.status, 'approved');
    assert.equal(j.voter, 'carol');
    assert.equal(j.delegated, false);
    r = await h.call('GET', '/api/proposals/' + p1, { token: h.token });
    d = (await r.json()).proposal;
    assert.equal(d.status, 'approved');
    assert.equal(d.decidedBy, 'carol');
    assert.deepEqual(d.approvals.map(x => x.user), ['alice', 'carol']);
    r = await h.call('GET', '/api/config', { token: h.token });
    assert.deepEqual((await r.json()).config.services.map(x => x.id), ['d1']);

    /* 过期委托在另一提案上直接按本人计票 */
    const p2 = await mkProp('d2');
    r = await h.call('POST', '/api/proposals/' + p2 + '/approve', { token: carolTok });
    j = await r.json();
    assert.equal(j.pending, true);
    assert.equal(j.voter, 'carol');
    assert.equal(j.delegated, false);
    r = await h.call('GET', '/api/proposals/' + p2, { token: h.token });
    d = (await r.json()).proposal;
    assert.equal(d.approvals[0].user, 'carol');
    assert.equal(d.approvals[0].voter, undefined);
  } finally {
    await stopServer(h.child);
    try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {}
  }
});

test('config-server [N127 R215]: allowTagsPerUser 读掩码 + 越权写入/审批拒绝与审计', async () => {
  const h = await makeEnv({ allowTagsPerUser: { bob: ['web'], alice: [], carol: ['web'] } });
  const svc = (id, tags) => ({ id, name: id.toUpperCase(), path: '/' + id, tags });
  try {
    const addMember = async (user, role) => {
      const r = await h.call('POST', '/api/members', { token: h.token, body: { user, password: 'pw-' + user, role } });
      assert.equal(r.status, 200);
      return (await r.json()).token;
    };
    const bobTok = await addMember('bob', 'viewer');
    const carolTok = await addMember('carol', 'operator');
    const aliceTok = await addMember('alice', 'approver');

    /* /api/me 暴露 allowedTags：受限用户命中策略，admin/未列用户为 null */
    let r = await h.call('GET', '/api/me', { token: bobTok });
    assert.deepEqual((await r.json()).allowedTags, ['web']);
    r = await h.call('GET', '/api/me', { token: h.token });
    assert.equal((await r.json()).allowedTags, null);
    r = await h.call('GET', '/api/me', { token: carolTok });
    assert.deepEqual((await r.json()).allowedTags, ['web']);

    /* admin 批准含 web/db/untagged 的配置 */
    const p0 = (await (await h.call('POST', '/api/proposal', { token: h.token, body: { services: [svc('w', ['web']), svc('d', ['db']), svc('u')] } })).json()).id;
    r = await h.call('POST', '/api/proposals/' + p0 + '/approve', { token: h.token });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).status, 'approved');

    /* GET /api/config：admin 全量；bob 只见 web；alice（空标签集）不可见任何服务 */
    r = await h.call('GET', '/api/config', { token: h.token });
    assert.deepEqual((await r.json()).config.services.map(x => x.id), ['w', 'd', 'u']);
    r = await h.call('GET', '/api/config', { token: bobTok });
    assert.deepEqual((await r.json()).config.services.map(x => x.id), ['w']);
    r = await h.call('GET', '/api/config', { token: aliceTok });
    assert.deepEqual((await r.json()).config.services, []);
    r = await h.call('GET', '/api/base', { token: bobTok });
    assert.deepEqual((await r.json()).base.services.map(x => x.id), ['w']);

    /* ?at= 回放同样走读掩码 */
    r = await h.call('GET', '/api/history', { token: h.token });
    const ts = (await r.json()).history[0].ts;
    r = await h.call('GET', '/api/config?at=' + ts, { token: bobTok });
    assert.deepEqual((await r.json()).config.services.map(x => x.id), ['w']);

    /* 越权写入被拒 403 acl.denied 并记审计；仅含可见标签的提案允许 */
    r = await h.call('POST', '/api/proposal', { token: carolTok, body: { services: [svc('w2', ['web']), svc('d2', ['db'])] } });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, 'acl.denied');
    r = await h.call('PUT', '/api/config', { token: carolTok, body: { services: [svc('d3', ['db'])] } });
    assert.equal(r.status, 403);
    r = await h.call('GET', '/api/audit', { token: h.token });
    const deniedAudit = (await r.json()).audit.filter(a => a.action === 'acl.deny');
    assert.ok(deniedAudit.length >= 2);
    assert.equal(deniedAudit[0].user, 'carol');
    const pc = (await (await h.call('POST', '/api/proposal', { token: carolTok, body: { services: [svc('w2', ['web'])] } })).json()).id;
    /* 提案读掩码：bob 列表隐藏含越权服务的提案（p0 含 db），可见纯 web 提案（pc）；详情配置过滤 */
    r = await h.call('GET', '/api/proposals', { token: bobTok });
    const bobList = (await r.json()).proposals.map(x => x.id);
    assert.ok(!bobList.includes(p0));
    assert.ok(bobList.includes(pc));
    r = await h.call('GET', '/api/proposals/' + p0, { token: bobTok });
    let d = (await r.json()).proposal;
    assert.deepEqual(d.config.services.map(x => x.id), ['w']);
    r = await h.call('GET', '/api/proposals/' + p0, { token: h.token });
    d = (await r.json()).proposal;
    assert.equal(d.config.services.length, 3);

    /* 受限 approver（alice 空集）不可审批含服务提案：403 acl.denied；admin 仍可 */
    r = await h.call('POST', '/api/proposals/' + pc + '/approve', { token: aliceTok });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, 'acl.denied');
    r = await h.call('GET', '/api/audit', { token: h.token });
    assert.ok((await r.json()).audit.some(a => a.action === 'acl.deny' && a.detail.includes('approve')));
  } finally {
    await stopServer(h.child);
    try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {}
  }
});

test('[N129 R213] OIDC 重定向流：discovery+PKCE S256+state cookie+JWKS 验签+userinfo 组→角色+会话', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const codes = new Map();
  const tokenReqs = [];
  let issuer = '';
  const sign = payload => {
    const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const input = b64({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' }) + '.' + b64(payload);
    return input + '.' + crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  };
  const idp = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, obj, extra = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && u.pathname === '/.well-known/openid-configuration') {
      return send(200, {
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks', userinfo_endpoint: issuer + '/userinfo',
        response_types_supported: ['code'], subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
      });
    }
    if (req.method === 'GET' && u.pathname === '/authorize') {
      const sp = u.searchParams;
      const code = 'code-' + codes.size;
      codes.set(code, {
        challenge: sp.get('code_challenge'), nonce: sp.get('nonce'), state: sp.get('state'),
        redirectUri: sp.get('redirect_uri'), clientId: sp.get('client_id'),
      });
      const to = new URL(sp.get('redirect_uri'));
      to.searchParams.set('code', code);
      to.searchParams.set('state', sp.get('state') || '');
      res.writeHead(302, { Location: to.toString() });
      return res.end();
    }
    if (req.method === 'POST' && u.pathname === '/token') {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        const form = new URLSearchParams(raw);
        tokenReqs.push({ headers: req.headers, form: Object.fromEntries(form.entries()) });
        const ctx = codes.get(form.get('code'));
        if (!ctx) return send(400, { error: 'invalid_grant' });
        const auth = String(req.headers.authorization || '');
        const expectBasic = 'Basic ' + Buffer.from('lsm-oidc:sec-ret').toString('base64');
        const verifierOk = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url') === ctx.challenge;
        if (auth !== expectBasic || form.get('grant_type') !== 'authorization_code' ||
            form.get('redirect_uri') !== ctx.redirectUri || form.get('client_id') !== ctx.clientId || !verifierOk) {
          return send(400, { error: 'invalid_grant' });
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = sign({
          iss: issuer, sub: 'sub-alice', aud: 'lsm-oidc', exp: nowSec + 300, iat: nowSec,
          nonce: ctx.nonce, groups: ['ignored-here'],
        });
        return send(200, { access_token: 'at-' + form.get('code'), id_token: idToken, token_type: 'Bearer', expires_in: 300 });
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/jwks') {
      return send(200, { keys: [{ ...pubJwk, kid: 'kid-1', alg: 'RS256', use: 'sig' }] });
    }
    if (req.method === 'GET' && u.pathname === '/userinfo') {
      if (String(req.headers.authorization || '').startsWith('Bearer at-')) {
        return send(200, { sub: 'sub-alice', preferred_username: 'alice-oidc', groups: ['lsm-approvers'] });
      }
      return send(401, { error: 'unauthorized' });
    }
    return send(404, { error: 'not_found' });
  });
  await new Promise((resolve, reject) => { idp.once('error', reject); idp.listen(0, '127.0.0.1', resolve); });
  issuer = `http://127.0.0.1:${idp.address().port}`;
  const h = await makeEnv({
    oidc: {
      issuer, clientId: 'lsm-oidc', clientSecret: 'sec-ret',
      groupRoleMap: { 'lsm-approvers': 'approver', 'lsm-admins': 'admin' },
      defaultRole: 'viewer', sessionTtlMs: 120000,
    },
    allowTagsPerUser: { 'alice-oidc': ['web'] },
  });
  const getCookies = res => (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')]).filter(Boolean);
  const cookieKv = raw => { const c = raw.find(x => x.startsWith('lsm_session=')); return c ? c.split(';')[0] : ''; };
  try {
    /* 登录入口：302 到授权端点，下发 state cookie（HttpOnly/Lax/受限 Path） */
    let r = await fetch(h.base + '/api/auth/login', { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    assert.equal(r.status, 302);
    const authUrl = new URL(r.headers.get('location'));
    assert.equal(authUrl.origin, issuer);
    assert.equal(authUrl.pathname, '/authorize');
    assert.equal(authUrl.searchParams.get('response_type'), 'code');
    assert.equal(authUrl.searchParams.get('client_id'), 'lsm-oidc');
    assert.match(authUrl.searchParams.get('scope'), /\bopenid\b/);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('code_challenge').length, 43);
    assert.equal(authUrl.searchParams.get('redirect_uri'), `http://127.0.0.1:${h.port}/api/auth/callback`);
    const state = authUrl.searchParams.get('state');
    assert.ok(state && authUrl.searchParams.get('nonce'));
    const setState = getCookies(r).find(x => x.startsWith('lsm_oidc_state='));
    assert.ok(setState, '缺少 state cookie');
    assert.match(setState, /HttpOnly/);
    assert.match(setState, /SameSite=Lax/);
    assert.match(setState, /Path=\/api\/auth/);
    assert.equal(decodeURIComponent(setState.split(';')[0].split('=')[1]), state);

    /* 非法 state（伪造/缺失 cookie）拒绝且不泄露会话 */
    r = await fetch(h.base + '/api/auth/callback?code=x&state=bogus', {
      headers: { Cookie: setState.split(';')[0] }, redirect: 'manual', signal: AbortSignal.timeout(8000),
    });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, 'invalid state');

    /* 模拟浏览器访问授权端点 → 回调带 code+state */
    const authRes = await fetch(authUrl.toString(), { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    assert.equal(authRes.status, 302);
    const cb = new URL(authRes.headers.get('location'));
    assert.equal(cb.origin, h.base);
    assert.equal(cb.pathname, '/api/auth/callback');
    assert.equal(cb.searchParams.get('state'), state);

    /* 回调：PKCE 交换 + ID Token 验签 + userinfo 组映射 → 302 / + 会话 cookie */
    r = await fetch(cb.toString(), {
      headers: { Cookie: setState.split(';')[0] }, redirect: 'manual', signal: AbortSignal.timeout(8000),
    });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/');
    const setSession = getCookies(r).find(x => x.startsWith('lsm_session='));
    assert.ok(setSession, '缺少会话 cookie');
    assert.match(setSession, /HttpOnly/);
    assert.match(setSession, /SameSite=Lax/);
    assert.match(setSession, /Path=\//);
    assert.match(setSession, /Max-Age=120/);
    assert.ok(getCookies(r).some(x => x.startsWith('lsm_oidc_state=') && /Max-Age=0/.test(x)), 'state cookie 未清除');
    assert.equal(tokenReqs.length, 1);
    assert.equal(tokenReqs[0].form.code_verifier.length >= 43, true);
    assert.equal(tokenReqs[0].form.code, cb.searchParams.get('code'));

    /* 会话 Cookie 认证：用户自动建档，userinfo groups 映射为 approver，并受 ACL 约束 */
    const sessionCookie = cookieKv(getCookies(r));
    r = await fetch(h.base + '/api/me', { headers: { Cookie: sessionCookie }, signal: AbortSignal.timeout(8000) });
    assert.equal(r.status, 200);
    const me = await r.json();
    assert.equal(me.user, 'alice-oidc');
    assert.equal(me.role, 'approver');
    assert.deepEqual(me.allowedTags, ['web']);
    let created = null;
    for (let i = 0; i < 20 && !created; i++) {
      await new Promise(res => setTimeout(res, 50));
      try {
        const savedUsers = JSON.parse(fs.readFileSync(path.join(h.tmp, 'users.json'), 'utf8'));
        created = savedUsers.list.find(x => x.user === 'alice-oidc') || null;
      } catch {}
    }
    assert.ok(created && created.oidc === true && created.oidcSub === 'sub-alice' && created.role === 'approver');
    assert.equal(created.tokenHash, undefined);

    /* 成员表展示 + 审计（provision/login/fail） */
    r = await h.call('GET', '/api/members', { token: h.token });
    assert.ok((await r.json()).members.some(x => x.user === 'alice-oidc' && x.role === 'approver'));
    r = await h.call('GET', '/api/audit', { token: h.token });
    const audits = (await r.json()).audit;
    assert.ok(audits.some(a => a.action === 'oidc.login' && a.user === 'alice-oidc' && a.detail.includes('role=approver')));
    assert.ok(audits.some(a => a.action === 'oidc.provision' && a.user === 'alice-oidc'));
    assert.ok(audits.some(a => a.action === 'oidc.login.fail' && a.detail.includes('invalid state')));

    /* state 一次性：重放同一回调 403 */
    r = await fetch(cb.toString(), {
      headers: { Cookie: setState.split(';')[0] }, redirect: 'manual', signal: AbortSignal.timeout(8000),
    });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, 'invalid state');

    /* 登出：删除会话并使 Cookie 失效 */
    r = await fetch(h.base + '/api/auth/logout', {
      method: 'POST', headers: { Cookie: sessionCookie }, signal: AbortSignal.timeout(8000),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
    r = await fetch(h.base + '/api/me', { headers: { Cookie: sessionCookie }, signal: AbortSignal.timeout(8000) });
    assert.equal(r.status, 403);
    r = await h.call('GET', '/api/audit', { token: h.token });
    assert.ok((await r.json()).audit.some(a => a.action === 'oidc.logout' && a.user === 'alice-oidc'));

    /* 未配置 OIDC 时路由 404 */
    const h2 = await makeEnv();
    try {
      r = await fetch(h2.base + '/api/auth/login', { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      assert.equal(r.status, 404);
      assert.equal((await r.json()).error, 'oidc not configured');
    } finally {
      await stopServer(h2.child);
      try { fs.rmSync(h2.tmp, { recursive: true, force: true }); } catch {}
    }
  } finally {
    await stopServer(h.child);
    try { fs.rmSync(h.tmp, { recursive: true, force: true }); } catch {}
    await new Promise(resolve => idp.close(resolve));
  }
});
