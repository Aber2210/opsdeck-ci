/** [E-02] 透明链 + 密钥轮换单测（node --test）：scripts/trust-lib.js 语义锁 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appendEntry, verifyChain, rotationAllowed } = require('../../scripts/trust-lib.js');

test('appendEntry/verifyChain: 合法链通过', () => {
  const log = [];
  appendEntry(log, { ts: 1, name: 'a', version: '1', pubkey: 'k', sha256: 'h1' });
  appendEntry(log, { ts: 2, name: 'b', version: '1', pubkey: 'k', sha256: 'h2' });
  assert.equal(verifyChain(log), true);
});

test('verifyChain: 篡改检测', () => {
  const log = [];
  appendEntry(log, { ts: 1, name: 'a', version: '1', pubkey: 'k', sha256: 'h1' });
  appendEntry(log, { ts: 2, name: 'b', version: '1', pubkey: 'k', sha256: 'h2' });
  const tampered = JSON.parse(JSON.stringify(log));
  tampered[0].name = 'evil';
  assert.equal(verifyChain(tampered), false);
});

test('rotationAllowed: 仅登记的 from→to 放行', () => {
  const log = [];
  appendEntry(log, { ts: 1, name: 'a', version: '1', pubkey: 'k1', sha256: 'h1' });
  appendEntry(log, { ts: 2, name: 'a', version: '2', pubkey: 'k2', sha256: 'h2', rotate: { from: 'k1', to: 'k2' } });
  assert.equal(rotationAllowed(log, 'k1', 'k2'), true);
  assert.equal(rotationAllowed(log, 'k1', 'k3'), false);
  assert.equal(rotationAllowed(null, 'k1', 'k2'), false);
});
