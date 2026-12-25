/** [v10] 迁移解析纯函数库（migrate-parse 薄包装 + 冒烟单测共用） */
function parseIni(text) {
  const out = {}; let sec = null;
  for (const line of text.split(/\r?\n/)) {
    const s = /^\[([^\]]+)\]\s*$/.exec(line);
    if (s) { sec = s[1]; out[sec] = out[sec] || {}; continue; }
    if (!sec) continue;
    const m = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (m) out[sec][m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}
/* 【D5 修复】cur 游标：块内键值归属唯一确定 */
function parseComposeText(text, dir) {
  const services = {}; let cur = null, curKey = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '');
    if (/^services:\s*$/.test(line)) continue;
    const m = /^  ([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (m) { cur = { name: m[1], port: null, cwd: null, container: null }; services[m[1]] = cur; curKey = null; continue; }
    if (cur && /^[A-Za-z]/.test(line)) { cur = null; continue; }        /* 顶级其他键 → 块结束 */
    if (!cur) continue;
    let kv = /^    ([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      curKey = kv[1];
      const v = kv[2].trim().replace(/^['"]|['"]$/g, '');
      if (!v) continue;
      if (curKey === 'container_name') cur.container = v;
      if (curKey === 'working_dir') cur.cwd = v;
      continue;
    }
    const li = /^      -\s+(.*)$/.exec(line);
    if (li && curKey === 'ports') { const pm = /^"?(\d+):/.exec(li[1].trim()); if (pm) cur.port = +pm[1]; }
  }
  return Object.values(services).map(s => ({ name: s.container || s.name, cwd: s.cwd || dir, port: s.port }));
}
function parseK8sText(text, dir) {                    /* 诚实：导入为占位服务 + kubectl 提示命令 */
  const items = [];
  for (const doc of text.split(/^---\s*$/m)) {
    if (!/kind:\s*(Deployment|Pod|Job)\b/.test(doc)) continue;
    const name = (/name:\s*([A-Za-z0-9_.-]+)/.exec(doc) || [])[1] || 'k8s';
    const image = (/image:\s*(\S+)/.exec(doc) || [])[1] || '';
    const port = (/containerPort:\s*(\d+)/.exec(doc) || [])[1];
    items.push({ name, cwd: dir, port: port ? +port : null, cmd: `kubectl apply -f <manifest>（镜像 ${image}，需集群）` });
  }
  return items;
}
function parseLaunchd(text) {
  const get = k => { const m = new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`).exec(text); return m ? m[1] : null; };
  const argvBlock = (text.match(/<key>ProgramArguments<\/key>[\s\S]*?<array>([\s\S]*?)<\/array>/) || [])[1] || '';
  const argv = [...argvBlock.matchAll(/<string>([^<]*)<\/string>/g)].map(m => m[1]);
  return { name: get('Label') || 'launchd', cwd: get('WorkingDirectory'), cmd: argv.join(' ') };
}
function parseScQc(text) {
  const name = (/SERVICE_NAME:\s*(.+)/.exec(text) || [])[1]?.trim();
  const path = (/BINARY_PATH_NAME\s*:\s*(.+)/.exec(text) || [])[1]?.trim();
  return name && path ? { name, cmd: path, cwd: null } : null;
}
function parseNomad(obj, dir) {
  const out = [];
  for (const tg of (obj && obj.TaskGroups) || []) for (const t of (tg.Tasks || [])) {
    const cfg = t.Config || {};
    const cmd = [cfg.command, ...(cfg.args || [])].filter(Boolean).join(' ');
    if (cmd) out.push({ name: t.Name || tg.Name || 'nomad', cwd: dir, cmd, port: null });
  }
  return out;
}
module.exports = { parseIni, parseComposeText, parseK8sText, parseLaunchd, parseScQc, parseNomad };
