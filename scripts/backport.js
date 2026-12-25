#!/usr/bin/env node
/** [v13.1][N123 R305] LTS backport v2：从 main 的 git log 摘取 fix:/security: 提交，
 *  在目标 LTS 分支的临时 worktree 逐 commit 干跑 `git apply --check`，
 *  区分 clean / already-applied / conflict，输出 backport-plan.json 与 backport-plan.sh。
 *  用法：node scripts/backport.js --target release/13.x --since v13.3.1 [--out dir] [--json]
 *  兼容旧用法：node scripts/backport.js lts/12.0 [sinceTag] */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseLogOutput, classifyApply, buildShellPlan } = require('./backport-lib.js');

function parseArgs(argv) {
  const o = { target: null, since: 'v13.0.0', out: process.cwd(), json: false, pos: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target') { o.target = argv[++i]; }
    else if (a === '--since') { o.since = argv[++i]; }
    else if (a === '--out') { o.out = argv[++i]; }
    else if (a === '--json') { o.json = true; }
    else o.pos.push(a);
  }
  if (!o.target && o.pos[0]) o.target = o.pos[0];
  if (o.pos[1] && o.since === 'v13.0.0') o.since = o.pos[1];
  return o;
}

function runGit(args, opts = {}) {
  return spawnSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
}

function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (!opt.target || !opt.since) {
    console.error('用法：node scripts/backport.js --target <branch> --since <tag> [--out <dir>] [--json]');
    process.exit(1);
  }
  const target = String(opt.target);
  const since = String(opt.since);
  const verify = runGit(['rev-parse', '--verify', `${target}^{commit}`]);
  if (verify.status !== 0) { console.error(`[backport] ✗ 目标分支/引用不存在：${target}`); process.exit(1); }
  const headR = runGit(['rev-parse', 'HEAD']);
  const head = (headR.stdout || '').trim();
  const logR = runGit(['log', '--format=%H%x09%s', '--grep=^fix:', '--grep=^security:', '-i', `${since}..HEAD`]);
  if (logR.status !== 0) { console.error('[backport] ✗ git log 失败：' + (logR.stderr || '').trim()); process.exit(1); }
  const commits = parseLogOutput(logR.stdout).reverse();
  if (!opt.json) console.log(`[backport] 自 ${since} 起可回移提交 ${commits.length} 个 → ${target}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-backport-'));
  const wt = path.join(tmp, 'wt');
  const results = [];
  try {
    const add = runGit(['worktree', 'add', '--detach', wt, target]);
    if (add.status !== 0) { console.error('[backport] ✗ 创建临时 worktree 失败：' + (add.stderr || '').trim()); process.exit(1); }
    for (const c of commits) {
      const patchR = runGit(['show', '--format=', '--binary', c.sha]);
      let status = 'conflict', detail = '';
      if (patchR.status !== 0) detail = (patchR.stderr || '').trim().slice(0, 500);
      else {
        const patchFile = path.join(tmp, c.sha + '.patch');
        fs.writeFileSync(patchFile, patchR.stdout || '');
        const fwd = runGit(['-C', wt, 'apply', '--check', patchFile]);
        if (fwd.status === 0) {
          const app = runGit(['-C', wt, 'apply', patchFile]);
          if (app.status === 0) status = 'clean';
          else detail = (app.stderr || '').trim().slice(0, 500);
        } else {
          const rev = runGit(['-C', wt, 'apply', '--reverse', '--check', patchFile]);
          status = classifyApply(fwd.status, rev.status);
          if (status === 'conflict') detail = (fwd.stderr || fwd.stdout || '').trim().slice(0, 500);
        }
      }
      results.push({ sha: c.sha, subject: c.subject, status, ...(detail ? { detail } : {}) });
    }
  } finally {
    try { runGit(['worktree', 'remove', '--force', wt]); } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  const summary = {
    total: results.length,
    clean: results.filter(x => x.status === 'clean').length,
    alreadyApplied: results.filter(x => x.status === 'already-applied').length,
    conflict: results.filter(x => x.status === 'conflict').length,
  };
  const report = {
    version: 2, generatedAt: new Date().toISOString(), since, target, head, summary, commits: results,
    planFile: 'backport-plan.sh', jsonFile: 'backport-plan.json',
  };
  try {
    fs.mkdirSync(opt.out, { recursive: true });
    fs.writeFileSync(path.join(opt.out, 'backport-plan.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(opt.out, 'backport-plan.sh'), buildShellPlan(target, results));
  } catch (e) { console.error('[backport] ✗ 写计划失败：' + e.message); process.exit(1); }

  if (opt.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const r of results) {
      console.log(`  ${r.status.padEnd(15)} ${r.sha.slice(0, 10)} ${r.subject}`);
      if (r.detail) console.log('    ' + r.detail.split('\n').slice(0, 3).join('\n    '));
    }
    console.log(`[backport] 计划已写 ${path.join(opt.out, 'backport-plan.sh')} / backport-plan.json（clean=${summary.clean} already-applied=${summary.alreadyApplied} conflict=${summary.conflict}）`);
  }
}

main();
