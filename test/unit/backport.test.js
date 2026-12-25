/** [N123 R305] backport v2：纯函数 + 临时仓库 fixture（clean/conflict/already-applied） */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseLogOutput, classifyApply, buildShellPlan } = require('../../scripts/backport-lib.js');

const SCRIPT = path.join(__dirname, '../../scripts/backport.js');

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r;
}

test('backport-lib：日志解析、apply 分类、计划脚本', () => {
  assert.deepEqual(parseLogOutput('abc\tfix: one\n\ndef\tsecurity: two\n'), [
    { sha: 'abc', subject: 'fix: one' }, { sha: 'def', subject: 'security: two' },
  ]);
  assert.equal(classifyApply(0, 1), 'clean');
  assert.equal(classifyApply(1, 0), 'already-applied');
  assert.equal(classifyApply(1, 1), 'conflict');
  const sh = buildShellPlan('release/13.x', [
    { sha: 'aaa', subject: 'fix: one', status: 'clean' },
    { sha: 'bbb', subject: 'fix: skip', status: 'already-applied' },
    { sha: 'ccc', subject: 'security: clash', status: 'conflict' },
  ]);
  assert.ok(sh.includes('git checkout release/13.x'));
  assert.ok(sh.includes('git cherry-pick aaa'));
  assert.ok(sh.includes('# already-applied: bbb'));
  assert.ok(sh.includes('# conflict: ccc'));
});

test('backport v2 干跑：clean / conflict / already-applied 三类 fixture', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-bp-repo-'));
  const out = path.join(repo, 'out');
  try {
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base-a\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'base-b\n');
    fs.writeFileSync(path.join(repo, 'c.txt'), 'base-c\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'init']);
    git(repo, ['tag', 'v1']);

    fs.writeFileSync(path.join(repo, 'a.txt'), 'base-a\nfix1\n');
    git(repo, ['add', '-A']); git(repo, ['commit', '-q', '-m', 'fix: clean change']);
    const c1 = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    fs.writeFileSync(path.join(repo, 'b.txt'), 'base-b\nmain-fix2\n');
    git(repo, ['add', '-A']); git(repo, ['commit', '-q', '-m', 'security: conflicting change']);
    const c2 = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    fs.writeFileSync(path.join(repo, 'c.txt'), 'base-c\nfix3\n');
    git(repo, ['add', '-A']); git(repo, ['commit', '-q', '-m', 'fix: already applied change']);
    const c3 = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    git(repo, ['checkout', '-q', '-b', 'release/13.x', 'v1']);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'base-b\nrelease-only\n');
    git(repo, ['add', '-A']); git(repo, ['commit', '-q', '-m', 'chore: release divergence']);
    git(repo, ['cherry-pick', c3]);
    git(repo, ['checkout', '-q', '-']);

    const r = spawnSync(process.execPath, [SCRIPT, '--target', 'release/13.x', '--since', 'v1', '--out', out, '--json'], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const report = JSON.parse(r.stdout);
    assert.equal(report.version, 2);
    assert.equal(report.target, 'release/13.x');
    assert.equal(report.since, 'v1');
    assert.deepEqual(report.summary, { total: 3, clean: 1, alreadyApplied: 1, conflict: 1 });
    assert.deepEqual(report.commits.map(x => [x.sha, x.status]), [
      [c1, 'clean'], [c2, 'conflict'], [c3, 'already-applied'],
    ]);
    assert.ok(report.commits[1].detail.length > 0);
    assert.equal(fs.existsSync(path.join(out, 'backport-plan.json')), true);
    const sh = fs.readFileSync(path.join(out, 'backport-plan.sh'), 'utf8');
    assert.ok(sh.includes('git checkout release/13.x'));
    assert.ok(sh.includes('git cherry-pick ' + c1));
    assert.ok(sh.includes('# already-applied: ' + c3));
    assert.ok(sh.includes('# conflict: ' + c2));
  } finally {
    try { fs.rmSync(repo, { recursive: true, force: true }); } catch {}
  }
});
