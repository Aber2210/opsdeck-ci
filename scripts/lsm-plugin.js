#!/usr/bin/env node
/** [v12] 插件 SDK CLI：
 *  node scripts/lsm-plugin.js init <name>          生成模板插件
 *  node scripts/lsm-plugin.js test <dir|file>      本地跑 probe（3 次 × 5s 超时，mock 上下文）
 *  node scripts/lsm-plugin.js sign <file> [--…]    转发 plugin-sign.js  */
const fs = require('fs'), path = require('path'), cp = require('child_process');
const [cmd, arg] = process.argv.slice(2);
const fail = m => { console.error('[lsm-plugin] ✗ ' + m); process.exit(1); };
if (cmd === 'init') {
  if (!arg || !/^[a-zA-Z0-9_-]{1,40}$/.test(arg)) fail('用法：lsm-plugin init <name>（name 限字母数字_-）');
  const dir = path.resolve(arg);
  if (fs.existsSync(dir)) fail('目录已存在：' + dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), `/** ${arg} —— LSM 探针插件（sdk/lsm-plugin.d.ts 有完整类型） */
/** @param {import('../../sdk/lsm-plugin.d.ts').LsmServiceContext} svc */
async function probe(svc) {
  // 返回 true = 健康。示例：探测服务 openUrl 或健康端口
  const port = svc.health && svc.health.port;
  if (!port) return false;
  try {
    const r = await fetch('http://localhost:' + port + '/', { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}
module.exports = { name: '${arg}', probe };
`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    name: arg, version: '0.1.0', main: 'index.js',
    description: `${arg} health probe`,
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${arg}\n\n1. 本地自测：\`node ../../scripts/lsm-plugin.js test ${arg}\`\n2. 签名发布：\`node ../../scripts/plugin-sign.js ${arg}/index.js --name ${arg}\`\n3. 规范见 docs/18-plugin-sdk.md\n`);
  console.log(`[lsm-plugin] ✓ 模板已生成：${dir}`);
  process.exit(0);
}
if (cmd === 'test') {
  (async () => {
    if (!arg || !fs.existsSync(arg)) fail('用法：lsm-plugin test <dir|file>');
    const file = fs.statSync(arg).isDirectory() ? path.join(arg, 'index.js') : path.resolve(arg);
    if (!fs.existsSync(file)) fail('未找到 ' + file);
    let mod;
    try { mod = require(path.resolve(file)); } catch (e) { fail('加载失败：' + e.message); }
    if (typeof (mod && mod.probe) !== 'function') fail('缺少 probe(svc) 导出（见 sdk/lsm-plugin.d.ts）');
    const mock = { id: 'test-svc', name: 'mock-service', type: 'node', path: process.cwd(), host: 'local',
      health: { type: 'http', port: Number(process.env.LSM_MOCK_PORT) || 1, path: '/' }, tags: [], env: [] };
    const results = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const ok = await Promise.race([
        Promise.resolve().then(() => mod.probe(mock)).then(v => !!v).catch(() => false),
        new Promise(res => setTimeout(() => res(false), 5000)),
      ]);
      results.push({ run: i + 1, ok, ms: Date.now() - t0 });
      console.log(`  run ${i + 1}: ${ok ? '✓ 健康' : '✗ 未就绪/失败'} (${results[i].ms}ms)`);
    }
    const pass = results.every(r => r.ok);
    console.log(`[lsm-plugin] ${pass ? '✓ 通过' : '✗ 未通过'}（mock 端口可用 LSM_MOCK_PORT 指定）`);
    process.exit(pass ? 0 : 1);
  })();
}

if (cmd === 'sign') {
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'plugin-sign.js'), ...process.argv.slice(3)], { stdio: 'inherit' });
  process.exit(r.status || 0);
}
fail('用法：lsm-plugin init <name> | test <dir|file> | sign <file> [--…]');
