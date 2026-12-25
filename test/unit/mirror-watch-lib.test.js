/** [N63] 镜像巡检纯函数单测：scripts/mirror-watch-lib.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { diffIndexes } = require('../../scripts/mirror-watch-lib.js');

const idx = plugins => ({ plugins });

test('diffIndexes：相同索引返回空；哈希/缺失/多余均计漂移', () => {
  const base = idx({
    a: { latest: { version: '1.0.0', distSha256: 'h1' } },
    b: { latest: { version: '2.0.0', distSha256: 'h2' } },
    c: { latest: { version: '3.0.0', distSha256: 'h3' } },
  });
  assert.deepEqual(diffIndexes(base, JSON.parse(JSON.stringify(base))), []);
  const other = idx({
    a: { latest: { version: '1.0.0', distSha256: 'h1' } },
    b: { latest: { version: '2.0.0', distSha256: 'changed' } },
    d: { latest: { version: '4.0.0', distSha256: 'h4' } },
  });
  const d = diffIndexes(base, other);
  assert.deepEqual(d.find(x => x.plugin === 'b'), { plugin: 'b', base: 'h2', there: 'changed' });
  assert.deepEqual(d.find(x => x.plugin === 'c'), { plugin: 'c', base: 'h3', there: null });
  assert.deepEqual(d.find(x => x.plugin === 'd'), { plugin: 'd', extra: true, base: null, there: 'h4' });
  assert.equal(d.length, 3);
});

test('diffIndexes：空/畸形输入容错', () => {
  assert.deepEqual(diffIndexes(null, null), []);
  assert.deepEqual(diffIndexes({}, { plugins: null }), []);
  const d = diffIndexes({ plugins: { a: {} } }, { plugins: { a: { latest: { distSha256: 'x' } } } });
  assert.deepEqual(d, [{ plugin: 'a', base: null, there: 'x' }]);
  assert.deepEqual(diffIndexes({ plugins: { a: { latest: { distSha256: 'x' } } } }, null),
    [{ plugin: 'a', base: 'x', there: null }]);
});
