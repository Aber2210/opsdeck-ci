/** [N121 R304] lsmctl 契约页同源生成与校验（含 Windows CRLF 归一）。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { renderContract, checkLsmctlDoc, contractTargets, COMMANDS } = require('../../scripts/gen-lsmctl-doc.js');

test('renderContract 覆盖 COMMANDS 全部命令并含稳定性/安全承诺', () => {
  const md = renderContract();
  assert.equal(COMMANDS.length, 9);
  for (const c of COMMANDS) assert.ok(md.includes('`lsmctl ' + c.name), '缺少命令 ' + c.name);
  assert.match(md, /输出稳定性承诺/);
  assert.match(md, /安全模型/);
});

test('checkLsmctlDoc：缺失/过期报错，CRLF 工作区视为一致', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-lsmctl-doc-'));
  for (const f of contractTargets(root)) fs.mkdirSync(path.dirname(f), { recursive: true });
  assert.equal(checkLsmctlDoc(root).ok, false, '缺文件应报错');
  const md = renderContract();
  for (const f of contractTargets(root)) fs.writeFileSync(f, md.replace(/\n/g, '\r\n'));
  assert.equal(checkLsmctlDoc(root).ok, true, 'CRLF 等价');
  fs.writeFileSync(contractTargets(root)[0], md + '\n手动改坏');
  const r = checkLsmctlDoc(root);
  assert.equal(r.ok, false);
  assert.match(r.issues[0], /过期/);
});
