/** [N123 R305] LTS backport v2 纯函数：日志解析、apply 结果分类、计划脚本生成（单测可注入） */
function parseLogOutput(text) {
  const p = String(text || '');
  return p.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(line => {
    const i = line.indexOf('\t');
    if (i < 0) return { sha: line.trim(), subject: '' };
    return { sha: line.slice(0, i).trim(), subject: line.slice(i + 1).trim() };
  });
}

function classifyApply(forwardCode, reverseCode) {
  if (forwardCode === 0) return 'clean';
  if (reverseCode === 0) return 'already-applied';
  return 'conflict';
}

function sanitizeSubject(s) { return String(s || '').replace(/[\r\n]+/g, ' ').slice(0, 160); }

function buildShellPlan(target, commits) {
  const lines = ['#!/bin/sh', 'set -e', `git checkout ${target}`];
  for (const c of commits || []) {
    if (c.status === 'clean') lines.push(`git cherry-pick ${c.sha}`);
    else lines.push(`# ${c.status}: ${c.sha} ${sanitizeSubject(c.subject)} (see backport-plan.json)`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { parseLogOutput, classifyApply, buildShellPlan };
