/** [v13.1] WebAuthn 断言服务端验签（纯函数）：ES256 / P-256、raw r||s→DER、counter 防重放。
 *  信任前提：注册经 PIN 门（LAN 通道），此处只验“该密钥在场且非重放”。
 *  [N127 R248] 增 residentKey 归一、注册/断言选项形状生成与可发现凭据 userHandle 校验。 */
const crypto = require('crypto');
const RK_VALUES = ['discouraged', 'preferred', 'required'];
const UV_VALUES = ['required', 'preferred', 'discouraged'];
function normalizeResidentKey(v, dflt = 'preferred') {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return RK_VALUES.includes(s) ? s : (RK_VALUES.includes(dflt) ? dflt : 'preferred');
}
function normalizeUserVerification(v, dflt = 'preferred') {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return UV_VALUES.includes(s) ? s : (UV_VALUES.includes(dflt) ? dflt : 'preferred');
}
function registrationOptions({ rpId, rpName = 'OpsDeck', challenge, userId, userName, displayName, residentKey = 'required', userVerification = 'preferred', timeout = 60000 } = {}) {
  if (!rpId || !challenge || !userId || !userName) throw new Error('registrationOptions: 缺少 rpId/challenge/userId/userName');
  const rk = normalizeResidentKey(residentKey, 'required');
  const uv = normalizeUserVerification(userVerification);
  return {
    publicKey: {
      challenge: String(challenge),
      rp: { id: String(rpId), name: String(rpName) },
      user: { id: String(userId), name: String(userName), displayName: String(displayName || userName) },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: rk, requireResidentKey: rk === 'required', userVerification: uv },
      attestation: 'none',
      timeout: Number(timeout) > 0 ? Number(timeout) : 60000,
    },
  };
}
function assertionOptions({ rpId, challenge, discoverable = true, allowCredentials = [], userVerification = 'preferred', timeout = 60000 } = {}) {
  if (!rpId || !challenge) throw new Error('assertionOptions: 缺少 rpId/challenge');
  const list = discoverable ? [] : (Array.isArray(allowCredentials) ? allowCredentials : [])
    .filter(id => typeof id === 'string' && id)
    .map(id => ({ type: 'public-key', id }));
  return {
    publicKey: {
      challenge: String(challenge),
      rpId: String(rpId),
      allowCredentials: list,
      userVerification: normalizeUserVerification(userVerification),
      timeout: Number(timeout) > 0 ? Number(timeout) : 60000,
    },
  };
}
function parseAuthData(buf) {
  if (!buf || buf.length < 37) throw new Error('authData 过短');
  return { rpIdHash: buf.subarray(0, 32).toString('hex'), flags: buf[32], signCount: buf.readUInt32BE(33) };
}
function derSigToRaw(sig) {          /* [v15] DER 容错：Node 默认 dsaEncoding='der' 的调用方也能验（真实认证器恒 raw） */
  if (sig[0] !== 0x30) return sig;
  let i = 2;
  if (sig[i++] !== 0x02) throw new Error('DER r 非整数');
  const rl = sig[i++]; const r = sig.subarray(i, i + rl); i += rl;
  if (sig[i++] !== 0x02) throw new Error('DER s 非整数');
  const sl = sig[i++]; const s = sig.subarray(i, i + sl);
  const trim = b => { let a = 0; while (a < b.length - 1 && b[a] === 0) a++; return b.subarray(a); };
  const pad = b => b.length === 32 ? Buffer.from(b) : Buffer.concat([Buffer.alloc(32 - b.length), b]);
  const out = Buffer.concat([pad(trim(r)), pad(trim(s))]);
  if (out.length !== 64) throw new Error('DER→raw 转换失败');
  return out;
}
function rawSigToDer(sig) {
  if (sig.length !== 64) throw new Error('签名长度非 64（非 ES256 raw）');
  const enc = b => { b = Buffer.from(b); return (b[0] & 0x80) ? Buffer.concat([Buffer.from([0]), b]) : b; };
  const r = enc(sig.subarray(0, 32)), s = enc(sig.subarray(32));
  return Buffer.concat([Buffer.from([0x30, r.length + s.length + 4, 0x02, r.length]), r, Buffer.from([0x02, s.length]), s]);
}
function verifyAssertion({ spkiB64, authenticatorDataB64, clientDataJSONB64, signatureB64, expectedChallenge, rpId, prevCount, userHandle, expectedUserHandle }) {
  try {
    const authData = Buffer.from(authenticatorDataB64, 'base64url');
    const parsed = parseAuthData(authData);
    if (!(parsed.flags & 0x01)) return { ok: false, error: 'user-present 标志未置位' };
    if (parsed.rpIdHash !== crypto.createHash('sha256').update(String(rpId)).digest('hex')) return { ok: false, error: 'rpIdHash 不匹配' };
    const clientRaw = Buffer.from(clientDataJSONB64, 'base64url');
    const client = JSON.parse(clientRaw.toString('utf8'));
    if (String(client.challenge) !== String(expectedChallenge)) return { ok: false, error: 'challenge 不匹配' };
    /* [N127 R248] 可发现凭据：断言携带的 userHandle 必须与凭据登记的 userHandle 一致 */
    if (expectedUserHandle && userHandle && String(expectedUserHandle) !== String(userHandle)) return { ok: false, error: 'userHandle 不匹配' };
    /* counter：恒 0 的认证器放行（无计数器，如实标注）；>0 必须严格递增 */
    if (parsed.signCount !== 0 && parsed.signCount <= (prevCount || 0)) return { ok: false, error: 'signCount 未递增（疑似重放）' };
    const key = crypto.createPublicKey({ key: Buffer.from(spkiB64, 'base64'), format: 'der', type: 'spki' });
    const clientHash = crypto.createHash('sha256').update(clientRaw).digest();
    const sig = derSigToRaw(Buffer.from(signatureB64, 'base64url'));   /* raw(64) 原样；DER 自动转 raw */
    const ok = crypto.verify('sha256', Buffer.concat([authData, clientHash]), key, rawSigToDer(sig));   /* Node 默认 dsaEncoding=der */
    return ok ? { ok: true, signCount: parsed.signCount } : { ok: false, error: '签名验证失败' };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}
module.exports = {
  parseAuthData, rawSigToDer, verifyAssertion,
  normalizeResidentKey, normalizeUserVerification, registrationOptions, assertionOptions,
};
