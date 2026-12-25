#!/usr/bin/env node
/** [v14.3] 密钥轮换端到端演练（纯链构造，不起服务）：建链 → rotate 登记 → 老 pin 升级 → 伪造换钥拒绝 */
const { appendEntry, verifyChain, rotationAllowed } = require('./trust-lib.js');
const log = [];
appendEntry(log, { ts: 1, name: 'probe-x', version: '1.0.0', pubkey: 'KEY_OLD', sha256: 'h1' });
appendEntry(log, { ts: 2, name: 'probe-x', version: '1.1.0', pubkey: 'KEY_NEW', sha256: 'h2', rotate: { from: 'KEY_OLD', to: 'KEY_NEW' } });
if (!verifyChain(log)) { console.error('[rotate-drill] ✗ 链校验失败'); process.exit(1); }
if (!rotationAllowed(log, 'KEY_OLD', 'KEY_NEW')) { console.error('[rotate-drill] ✗ 合法轮换被拒'); process.exit(1); }
if (rotationAllowed(log, 'KEY_OLD', 'KEY_EVIL')) { console.error('[rotate-drill] ✗ 伪造换钥被接受'); process.exit(1); }
if (rotationAllowed(log, 'KEY_EVIL', 'KEY_NEW')) { console.error('[rotate-drill] ✗ 反向伪造被接受'); process.exit(1); }
console.log('[rotate-drill] ✓ 合法轮换升级通过 / 伪造换钥双向拒绝 / 链完整');
