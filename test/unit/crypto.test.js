/** [F-17] 凭据比较产品封装单测（node --test）：util-lib.scryptVerify = main.js checkLanPin/
 *  checkRecoveryCode 实际调用体（scrypt 派生 + 哈希长度前置比较 + timingSafeEqual 常时比较）。
 *  原本文件断言 Node stdlib 原语（scryptSync/timingSafeEqual）属伪覆盖——stdlib 行为由 Node 保证，
 *  产品边界是封装的长度前置防护与异口令拒绝语义，改测封装。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { scryptVerify, parseSecretRef } = require('../../scripts/util-lib.js');

const mkHash = pin => crypto.scryptSync(String(pin), 's1', 32).toString('base64');   /* 与 main.js lan:SetPin 同形（salt hex、hash base64、len 32） */

test('scryptVerify: 同口令恒过、异口令必拒（产品封装语义锁）', async () => {
  const h = mkHash('1234');
  assert.equal(await scryptVerify('1234', 's1', h), true);
  assert.equal(await scryptVerify('9999', 's1', h), false, '异口令必须拒绝');
  assert.equal(await scryptVerify('', 's1', h), false, '空口令必须拒绝');
});

test('scryptVerify: 哈希长度前置防护（长度≠32 拒绝且不抛——timingSafeEqual 不等长输入原会抛错）', async () => {
  const short = crypto.scryptSync('1234', 's1', 16).toString('base64');
  const garbage = Buffer.from('not-a-hash').toString('base64');
  assert.equal(await scryptVerify('1234', 's1', short), false);
  assert.equal(await scryptVerify('1234', 's1', garbage), false);
  assert.equal(await scryptVerify('1234', 's1', ''), false, '空哈希（未设置 pinHash 形状外层已拦）拒');
  assert.equal(await scryptVerify('1234', 's1', null), false);
});

test('scryptVerify: salt 为 hex 字符串（lan:SetPin 落盘形状）往返一致', async () => {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync('654321', salt, 32).toString('base64');
  assert.equal(await scryptVerify('654321', salt, h), true);
  assert.equal(await scryptVerify('654322', salt, h), false);
});

test('parseSecretRef: ${SECRET:name} 引用解析（S-11 凭据引用边界，非整串引用返回 null）', () => {
  assert.equal(parseSecretRef('${SECRET:db.pass}'), 'db.pass');
  assert.equal(parseSecretRef('${SECRET:tok-1}'), 'tok-1');
  assert.equal(parseSecretRef('plain'), null);
  assert.equal(parseSecretRef('${SECRET:}'), null);
  assert.equal(parseSecretRef('pre${SECRET:x}'), null);
});
