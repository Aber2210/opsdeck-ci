const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateMatrix, extractRefs, extractDocIds, resolveRef, resolveDocId, parseMatrix } = require('../../scripts/check-capability-matrix.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-matrix-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'scripts', 'real.js'), '// ok');
  fs.writeFileSync(path.join(root, 'docs', '01-matrix.md'), '#');
  fs.writeFileSync(path.join(root, 'docs', '12-notes.md'), '#');
  return root;
}

test('提取文件引用与 docs 编号：json 不被 js 误吞', () => {
  assert.deepStrictEqual(extractRefs('src/js/i18n-strings.json + src/js/i18n.js'), ['src/js/i18n-strings.json', 'src/js/i18n.js']);
  assert.deepStrictEqual(extractDocIds('见 docs/12 与 docs/01-需求文档.md'), ['12', '01']);
});

test('解析文件与 docs 编号', () => {
  const root = fixture();
  assert.strictEqual(resolveRef('real.js', root), 'scripts/real.js');
  assert.strictEqual(resolveRef('missing.js', root), null);
  assert.strictEqual(resolveDocId('12', root), 'docs/12-notes.md');
  assert.strictEqual(resolveDocId('33', root), null);
});

test('镜像仓库豁免私有 build.yml，源仓库仍报错', () => {
  const root = fixture();
  const text = '| R1 | release | ✅ | .github/workflows/build.yml + real.js |\n';
  const src = validateMatrix(text, root, { mirror: false });
  assert.match(src.issues.map(x => x.issue).join('\n'), /build\.yml/);
  assert.deepStrictEqual(validateMatrix(text, root, { mirror: true }).issues, []);
});

test('✅ 虚标/断链报错，⚠ 允许部分引用，❌ 跳过', () => {
  const root = fixture();
  const ok = '| R1 | ok | ✅ | real.js |\n| R2 | warn | ⚠ | real.js + missing.rs（未实现） |\n| R3 | no | ❌ | —（docs/33 缺失） |\n| R4 | sym | ✅ | service:launch 符号描述 |\n';
  const r1 = validateMatrix(ok, root);
  assert.deepStrictEqual(r1.issues, []);
  assert.deepStrictEqual(r1.stats, { cited: 2, symbolOnly: 1, unimplemented: 1 });

  const bad = '| R1 | broken | ✅ | missing.js |\n| R2 | missingdoc | ✅ | scripts/real.js + docs/33 |\n| R3 | empty | ✅ | — |\n| R4 | invalid | 🚧 | real.js |\n| R1 | dup | ✅ | real.js |\n';
  const r2 = validateMatrix(bad, root);
  const msgs = r2.issues.map(x => x.id + ':' + x.issue).join('\n');
  assert.match(msgs, /R1:实现位置引用不存在：missing\.js/);
  assert.match(msgs, /R2:实现位置文档不存在：docs\/33/);
  assert.match(msgs, /R3:实现位置为空/);
  assert.match(msgs, /R4:非法状态：🚧/);
  assert.match(msgs, /R1:重复 R 行/);
});

test('--strict 要求 ✅ 行必须带文件/文档引用', () => {
  const root = fixture();
  const text = '| R1 | sym | ✅ | service:launch 符号描述 |\n| R2 | warnSym | ⚠ | 仅符号 |\n';
  assert.deepStrictEqual(validateMatrix(text, root).issues, []);
  const strict = validateMatrix(text, root, { strictRefs: true });
  assert.strictEqual(strict.issues.length, 1);
  assert.strictEqual(strict.issues[0].id, 'R1');
  assert.match(strict.issues[0].issue, /实现位置无文件引用/);
});

test('parseMatrix 支持 R269b 后缀且忽略非 R 行', () => {
  const rows = parseMatrix('# t\n| R269b | x | ✅ | real.js |\n| 非R | y | ✅ | z |\n');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, 'R269b');
});
