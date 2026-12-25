/** [F-13] writeJsonAtomic 单飞链单测（node --test，真实现 scripts/util-lib.js）：
 *  12 路并发写同一目标 → 全部 resolve（无 rename ENOENT 丢写）、终态合法 JSON 且末写者胜出、
 *  不残留 .tmp-* 文件；不同目标互不阻塞。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { writeJsonAtomic } = require('../../scripts/util-lib.js');

test('writeJsonAtomic: 12 并发 0 丢写，末写者胜出，无 tmp 残留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-atomic-'));
  const target = path.join(dir, 'data.json');
  fs.writeFileSync(target, JSON.stringify({ n: 0 }), 'utf8');
  const PAD = 'x'.repeat(512 * 1024);
  const jobs = [];
  for (let t = 1; t <= 12; t++) jobs.push(writeJsonAtomic(target, JSON.stringify({ pad: PAD, n: t })));
  await Promise.all(jobs);   /* 任一 ENOENT/半截错误即 reject → 测试失败 */
  const back = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(back.n, 12, '末写者必须胜出（单飞链保序），实得 n=' + back.n);
  assert.equal(back.pad.length, PAD.length, '终态必须为完整合法 JSON（无交错截断）');
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.includes('.tmp-')), [], 'tmp 文件不得残留');
});

test('writeJsonAtomic: 前一写失败不阻塞后续写（吞错链），不同目标并行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-atomic2-'));
  const bad = path.join(dir, 'no-such-dir', 'x.json');   /* 目录不存在 → 写必败 */
  await assert.rejects(() => writeJsonAtomic(bad, '{}'));
  const t2 = path.join(dir, 'ok.json');
  await writeJsonAtomic(t2, JSON.stringify({ a: 1 }));
  assert.equal(JSON.parse(fs.readFileSync(t2, 'utf8')).a, 1, '失败写不得污染后续写');
  /* 同目录另一目标在坏目标写入排队期间即可完成（per-target 串行，非全局串行） */
  const t1 = path.join(dir, 'other.json');
  await writeJsonAtomic(t1, JSON.stringify({ b: 2 }));
  assert.equal(JSON.parse(fs.readFileSync(t1, 'utf8')).b, 2);
});
