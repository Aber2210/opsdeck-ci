/** [N67] 内置模板数据单测：scripts/builtin-templates.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BUILTIN_TEMPLATES } = require('../../scripts/builtin-templates.js');

test('BUILTIN_TEMPLATES: 6 个内置模板 id/命令/健康检查完整且顺序稳定', () => {
  assert.deepEqual(BUILTIN_TEMPLATES.map(t => t.id), ['tpl-node', 'tpl-fastapi', 'tpl-flask', 'tpl-django', 'tpl-go', 'tpl-docker']);
  for (const tpl of BUILTIN_TEMPLATES) {
    assert.equal(typeof tpl.name, 'string');
    assert.ok(tpl.name.length > 0);
    assert.ok(Array.isArray(tpl.commands) && tpl.commands.length > 0);
    assert.ok(tpl.health && typeof tpl.health.type === 'string');
    assert.ok(tpl.commands.every(c => c.name && c.cmd && c.cmdType));
  }
  assert.equal(BUILTIN_TEMPLATES[0].health.port, 3000);
  assert.equal(BUILTIN_TEMPLATES[5].health.type, 'none');
});
