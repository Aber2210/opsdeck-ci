#!/usr/bin/env node
/* [v14.0] LSM CLI（docs/24 协议）
 * [v15.0.1 修复 Q-01/X-11]：原文件把 COMMANDS/module.exports 包在 main() 体内、path 的 require 写在注释里
 * （snapshot 必抛 ReferenceError）、env 变量名与 docs/24 不一致；本版结构性修复并补齐五条基础命令。 */
const fs = require('fs');
const path = require('path');
const API = (process.env.LSM_API || process.env.LSM_API_URL || 'http://127.0.0.1:9929').replace(/\/+$/, '');
const TOKEN = process.env.LSM_TOKEN || process.env.LSM_API_TOKEN || '';
const H = TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {};
const out = s => console.log(s);
const fail = m => { console.error('✗ ' + m); process.exit(1); };
async function jreq(u, opts) {
  const res = await fetch(API + u, Object.assign({ headers: H }, opts || {}));
  const txt = await res.text();
  let j2; try { j2 = JSON.parse(txt); } catch { fail(`${res.status} 非 JSON 响应（REST API 未开启？设置 → REST API）`); }
  if (!res.ok) fail(`${res.status} ${j2.error || ''}`);
  return j2;
}
const COMMANDS = [
  { name: 'status', args: '', desc: '聚合状态' }, { name: 'services', args: '', desc: '服务列表' },
  { name: 'search', args: '<q>', desc: '全文检索' }, { name: 'start', args: '<id|name>', desc: '启动（需 LAN 操控开启）' },
  { name: 'stop', args: '<id|name>', desc: '停止（需 LAN 操控开启）' }, { name: 'profiles', args: '[apply <id>]', desc: '方案' },
  { name: 'federation', args: '', desc: '节点与租约' }, { name: 'snapshot', args: '<out.html>', desc: 'HTML 快照' },
  { name: 'completions', args: 'bash|zsh', desc: '补全脚本' }];
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help')
    return out('用法：lsmctl <command>\n环境变量：LSM_API|LSM_API_URL（默认 http://127.0.0.1:9929）、LSM_TOKEN|LSM_API_TOKEN、LSM_OPS_PIN\n\n' +
      COMMANDS.map(c => `  ${c.name.padEnd(12)} ${c.args.padEnd(12)} ${c.desc}`).join('\n'));
  if (cmd === 'status') {
    const r = await jreq('/api/v1/status');
    return out(`v${r.version} · ${r.platform} · 运行 ${r.counts.running}/${r.counts.services}`);
  }
  if (cmd === 'services') {
    const r = await jreq('/api/v1/services');
    return out(r.services.map(s => `${s.running ? '●' : '○'} ${String(s.id).slice(0, 8)}  ${s.name}  ${s.type}${s.health ? '  ' + s.health : ''}`).join('\n') || '(无服务)');
  }
  if (cmd === 'search') {
    const q = rest.join(' ').trim();
    if (!q) fail('用法：lsmctl search <q>');
    const r = await jreq('/api/v1/search?q=' + encodeURIComponent(q));
    const hits = r.hits || r.results || [];
    return out(hits.map(h => `${h.serviceId || h.service || ''}  ${String(h.snippet || h.text || h.sample || '').replace(/\s+/g, ' ').slice(0, 120)}`).join('\n') || '(无命中)');
  }
  if (cmd === 'start' || cmd === 'stop') {
    const key = rest[0];
    if (!key) fail(`用法：lsmctl ${cmd} <id|name>`);
    const svcs = await jreq('/api/v1/services');
    const svc = svcs.services.find(s => s.id === key || s.name === key);
    if (!svc) fail('未找到服务：' + key);
    const res = await fetch(API + '/api/v1/ops', { method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, H),
      body: JSON.stringify({ op: cmd, serviceId: svc.id, confirm: true, pin: process.env.LSM_OPS_PIN || '' }) });
    const j2 = await res.json().catch(() => ({}));
    if (!res.ok) {
      const hint = /ops disabled/i.test(String(j2.error || '')) ? '（需在设置 → LAN 状态页开启「允许操控」）' : '';
      fail(`${res.status} ${j2.error || ''}${hint}`);
    }
    return out(`✓ ${cmd} ${svc.name}`);
  }
  if (cmd === 'profiles') {
    const r = await jreq('/api/v1/profiles');
    if (rest[0] === 'apply') {
      const id = rest[1];
      if (!id) fail('用法：lsmctl profiles apply <id>');
      const res = await fetch(API + '/api/v1/profiles/apply', { method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, H),
        body: JSON.stringify({ id, confirm: true }) });
      const j2 = await res.json().catch(() => ({}));
      if (!res.ok) fail(`${res.status} ${j2.error || ''}`);
      return out(`✓ 已应用：+${(j2.started || []).length} 启动 / -${(j2.stopped || []).length} 停止`);
    }
    return out(r.profiles.map(p => `${p.id}  ${p.name}  (${(p.placement || []).length} 服务)`).join('\n') || '(无方案)');
  }
  if (cmd === 'federation') {
    const r = await jreq('/api/v1/federation');
    return out((r.peers || []).map(p => `${p.discovered ? '📡' : '🔗'} ${p.name}  ${p.host}  ${p.manual ? 'manual' : p.trust || 'open'}`)
      .concat((r.leases || []).map(l => `lease ${l.serviceId} → ${l.holder} (exp ${new Date(l.expiresAt).toISOString()})`))
      .join('\n') || '(联邦未启用或无节点)');
  }
  if (cmd === 'snapshot') {
    const outPath = rest[0];
    if (!outPath) fail('用法：lsmctl snapshot <out.html>');
    const r = await jreq('/api/v1/snapshot');
    const { buildSnapshotHtml } = require('./snapshot-lib.js');
    fs.writeFileSync(path.resolve(outPath), buildSnapshotHtml(r));
    return out(`✓ 快照 → ${path.resolve(outPath)}`);
  }
  if (cmd === 'completions') {
    const shell = rest[0] || 'bash';
    const cmds = COMMANDS.map(c => c.name);
    if (shell === 'zsh') return out(`#compdef lsmctl\n_lsmctl() { _values 'command' ${cmds.join(' ')}; }\ncompdef _lsmctl lsmctl`);
    return out(`_lsmctl_completions() { COMPREPLY=( $(compgen -W "${cmds.join(' ')}" -- "$2") ); }\ncomplete -F _lsmctl_completions lsmctl`);
  }
  fail(`未知命令：${cmd}（lsmctl help 查看用法）`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { COMMANDS, main };
