/** [N113][R255/R256] 审批 SLA/统计纯函数单测：scripts/approval-lib.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SLA_MS, parseSlaMs, isStale, approvalStats, parseQuorum, quorumInfo, countApprovals, recordApproval, parseDelegates, resolveApprovalVoter } = require('../../scripts/approval-lib.js');

test('parseSlaMs: 环境变量优先、policy 回退、默认 24h 与非法值', () => {
  assert.equal(parseSlaMs({}, {}), DEFAULT_SLA_MS);
  assert.equal(parseSlaMs({ LSM_APPROVAL_SLA_MS: '1000' }, { approvalSlaMs: 50 }), 1000);
  assert.equal(parseSlaMs({}, { approvalSlaMs: 50 }), 50);
  assert.equal(parseSlaMs({}, { slaMs: 0 }), 0);
  assert.equal(parseSlaMs({}, { approvalSlaMs: -5 }), DEFAULT_SLA_MS);
  assert.equal(parseSlaMs({}, { approvalSlaMs: 'abc' }), DEFAULT_SLA_MS);
});

test('isStale: 仅 pending 超 SLA 为 stale', () => {
  const now = 10000;
  assert.equal(isStale({ status: 'pending', ts: 1000 }, now, 1000), true);
  assert.equal(isStale({ status: 'pending', ts: 9000 }, now, 1000), false);
  assert.equal(isStale({ status: 'pending', ts: 9000 }, now, 1000), false);
  assert.equal(isStale({ status: 'pending', ts: 8000 }, now, 1000), true);
  assert.equal(isStale({ status: 'approved', ts: 1000 }, now, 1000), false);
  assert.equal(isStale(null, now, 1000), false);
});

test('approvalStats: 计数、均时、pending/stale 与按提案人/裁决人分桶', () => {
  const base = 100000;
  const rows = [
    { id: 'p1', by: 'alice', status: 'approved', ts: base, decidedAt: base + 60000, decidedBy: 'bob' },
    { id: 'p2', by: 'alice', status: 'rejected', ts: base, decidedAt: base + 120000, decidedBy: 'bob' },
    { id: 'p3', by: 'alice', status: 'pending', ts: base },
    { id: 'p4', by: 'carol', status: 'pending', ts: base + 20000 },
  ];
  const s = approvalStats(rows, base + 70000, 60000);
  assert.equal(s.total, 4);
  assert.equal(s.approved, 1);
  assert.equal(s.rejected, 1);
  assert.equal(s.pending, 2);
  assert.equal(s.stale, 1);
  assert.equal(s.decided, 2);
  assert.equal(s.avgDecideMs, 90000);
  assert.equal(s.slaMs, 60000);
  assert.deepEqual(s.byUser.alice, { propose: 3, approve: 1, reject: 1, pending: 1, stale: 1, avgDecideMs: 90000 });
  assert.deepEqual(s.byUser.carol, { propose: 1, approve: 0, reject: 0, pending: 1, stale: 0, avgDecideMs: null });
  assert.deepEqual(s.byDecider.bob, { approve: 1, reject: 1 });
  const empty = approvalStats(null, base, 60000);
  assert.equal(empty.total, 0);
  assert.equal(empty.avgDecideMs, null);
});

test('parseQuorum/quorumInfo: 环境优先、缺省 1、合格审批人过滤与票数不超过人数', () => {
  assert.equal(parseQuorum({}, {}), 1);
  assert.equal(parseQuorum({ LSM_APPROVAL_QUORUM: '2' }, { approvalQuorum: 3 }), 2);
  assert.equal(parseQuorum({}, { approvalQuorum: 3 }), 3);
  assert.equal(parseQuorum({}, { quorum: 4 }), 4);
  assert.equal(parseQuorum({}, { approvalQuorum: 0 }), 1);
  assert.equal(parseQuorum({}, { approvalQuorum: 'abc' }), 1);
  const users = [
    { user: 'admin', role: 'admin' }, { user: 'alice', role: 'approver' },
    { user: 'bob', role: 'approver' }, { user: 'vera', role: 'viewer' },
  ];
  const q = quorumInfo(users, { approvalQuorum: 2, approvalApprovers: ['admin', 'alice', 'bob', 'vera'] });
  assert.deepEqual(q.eligible, ['admin', 'alice', 'bob']);
  assert.equal(q.total, 3);
  assert.equal(q.required, 2);
  const capped = quorumInfo(users, { approvalQuorum: 5 });
  assert.equal(capped.requested, 5);
  assert.equal(capped.required, 3);
  assert.deepEqual(quorumInfo([], { approvalQuorum: 2 }, {}).eligible, []);
});

test('recordApproval/countApprovals: 按用户去重记票且忽略非 approve 记录', () => {
  let r = recordApproval([], 'alice', 100);
  assert.equal(r.added, true);
  assert.equal(r.duplicate, false);
  assert.equal(r.count, 1);
  r = recordApproval(r.approvals, 'alice', 200);
  assert.equal(r.added, false);
  assert.equal(r.duplicate, true);
  assert.equal(r.count, 1);
  assert.equal(r.approvals.length, 1);
  r = recordApproval(r.approvals, 'bob', 300);
  assert.equal(r.count, 2);
  assert.deepEqual(r.approvals.map(x => x.user), ['alice', 'bob']);
  assert.equal(recordApproval([], '', 1).added, false);
  assert.equal(countApprovals([{ user: 'a', action: 'approve' }, { user: 'a', action: 'approve' }, { user: 'b', action: 'reject' }]), 1);
  assert.equal(countApprovals(null), 0);
});

test('parseDelegates/resolveApprovalVoter: 过期/自委托/非法忽略，链式解析且非合格目标不生效', () => {
  const now = 100000;
  const policy = {
    approvalDelegates: [
      { from: 'alice', to: 'bob', expiresAt: now + 1000 },
      { from: 'bob', to: 'carol', expiresAt: new Date(now + 2000).toISOString() },
      { from: 'dave', to: 'carol', expiresAt: now - 1 },
      { from: 'eve', to: 'eve', expiresAt: now + 1000 },
      { from: 'frank', to: 'carol', expiresAt: now + 1000 },
      null,
      { from: 'x', to: 'y', expiresAt: 'bad' },
    ],
  };
  const ds = parseDelegates(policy, now);
  assert.deepEqual(ds.map(x => [x.from, x.to]), [['alice', 'bob'], ['bob', 'carol'], ['frank', 'carol']]);
  const eligible = ['admin', 'alice', 'bob', 'carol', 'dave', 'eve', 'frank'];
  const chained = resolveApprovalVoter('alice', policy, now, eligible);
  assert.equal(chained.allowed, true);
  assert.equal(chained.voter, 'carol');
  assert.equal(chained.delegated, true);
  assert.equal(resolveApprovalVoter('dave', policy, now, eligible).voter, 'dave');
  assert.equal(resolveApprovalVoter('eve', policy, now, eligible).delegated, false);
  assert.equal(resolveApprovalVoter('carol', policy, now, eligible).voter, 'carol');
  assert.equal(resolveApprovalVoter('bob', policy, now, ['admin', 'bob']).voter, 'bob');
  const denied = resolveApprovalVoter('viewer', policy, now, eligible);
  assert.equal(denied.allowed, false);
  assert.equal(denied.voter, 'viewer');
});

test('recordApproval: 委托按目标用户去重（操作者与本人先后批准只计一票）', () => {
  let r = recordApproval([], 'alice', 100, 'approve', 'bob');
  assert.equal(r.count, 1);
  assert.equal(r.approvals[0].user, 'alice');
  assert.equal(r.approvals[0].voter, 'bob');
  r = recordApproval(r.approvals, 'bob', 200, 'approve', 'bob');
  assert.equal(r.duplicate, true);
  assert.equal(r.count, 1);
  assert.equal(r.approvals.length, 1);
  r = recordApproval(r.approvals, 'carol', 300, 'approve', 'carol');
  assert.equal(r.count, 2);
  assert.equal(r.approvals[1].voter, undefined);
  assert.equal(countApprovals([{ user: 'alice', voter: 'bob', action: 'approve' }, { user: 'bob', action: 'approve' }]), 1);
});
