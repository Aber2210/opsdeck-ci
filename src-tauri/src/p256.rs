/* N77：纯 Rust ES256 / P-256 WebAuthn 断言验签（不新增依赖）：
 *  - 解析 SPKI DER（ecPublicKey + prime256v1）取未压缩点，校验在曲线上；
 *  - 签名同时接受 raw 64 字节（r||s）与 DER（与 Electron `webauthn-lib.js` 一致）；
 *  - 固定 256 位模运算（P-256 域 p 与阶 n），ECDSA verify：w=s^-1, u1=e*w, u2=r*w, R=u1*G+u2*Q, R.x mod n == r。
 *  仅用于 LAN WebAuthn 生物凭据验签（与 `scr/webauthn-lib.js` 同语义）。 */
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct U256(pub [u64; 4]); // 小端 limb：0 最低位

impl PartialOrd for U256 {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> { Some(self.cmp(other)) }
}
impl Ord for U256 {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        for i in (0..4).rev() {
            match self.0[i].cmp(&other.0[i]) {
                std::cmp::Ordering::Equal => continue,
                ord => return ord,
            }
        }
        std::cmp::Ordering::Equal
    }
}
impl U256 {
    pub const ZERO: U256 = U256([0, 0, 0, 0]);
    pub const ONE: U256 = U256([1, 0, 0, 0]);
    pub fn from_be_slice(b: &[u8]) -> U256 {
        let mut limbs = [0u64; 4];
        for i in 0..4 {
            let off = 32 - (i + 1) * 8;
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&b[off..off + 8]);
            limbs[i] = u64::from_be_bytes(arr);
        }
        U256(limbs)
    }
    pub fn is_zero(&self) -> bool { self.0 == [0, 0, 0, 0] }
    pub fn bit(&self, i: usize) -> bool {
        let limb = i / 64;
        if limb >= 4 { return false; }
        (self.0[limb] >> (i % 64)) & 1 == 1
    }
    fn add_raw(a: &U256, b: &U256) -> (U256, bool) {
        let mut out = [0u64; 4];
        let mut carry: u128 = 0;
        for i in 0..4 {
            let t = a.0[i] as u128 + b.0[i] as u128 + carry;
            out[i] = t as u64;
            carry = t >> 64;
        }
        (U256(out), carry != 0)
    }
    fn sub_raw(a: &U256, b: &U256) -> U256 {
        let mut out = [0u64; 4];
        let mut borrow: u128 = 0;
        for i in 0..4 {
            let av = a.0[i] as u128;
            let bv = b.0[i] as u128 + borrow;
            if av >= bv { out[i] = (av - bv) as u64; borrow = 0; }
            else { out[i] = ((1u128 << 64) + av - bv) as u64; borrow = 1; }
        }
        U256(out)
    }
}

pub const P: U256 = U256([0xFFFFFFFFFFFFFFFF, 0x00000000FFFFFFFF, 0x0000000000000000, 0xFFFFFFFF00000001]);
pub const N: U256 = U256([0xF3B9CAC2FC632551, 0xBCE6FAADA7179E84, 0xFFFFFFFFFFFFFFFF, 0xFFFFFFFF00000000]);
const B: U256 = U256([0x3BCE3C3E27D2604B, 0x651D06B0CC53B0F6, 0xB3EBBD55769886BC, 0x5AC635D8AA3A93E7]);
const GX: U256 = U256([0xF4A13945D898C296, 0x77037D812DEB33A0, 0xF8BCE6E563A440F2, 0x6B17D1F2E12C4247]);
const GY: U256 = U256([0xCBB6406837BF51F5, 0x2BCE33576B315ECE, 0x8EE7EB4A7C0F9E16, 0x4FE342E2FE1A7F9B]);
const A: U256 = U256([0xFFFFFFFFFFFFFFFC, 0x00000000FFFFFFFF, 0x0000000000000000, 0xFFFFFFFF00000001]);

fn add_mod(a: &U256, b: &U256, m: &U256) -> U256 {
    let (s, carry) = U256::add_raw(a, b);
    if carry || s >= *m { U256::sub_raw(&s, m) } else { s }
}
fn sub_mod(a: &U256, b: &U256, m: &U256) -> U256 {
    if a >= b { U256::sub_raw(a, b) } else { U256::sub_raw(m, &U256::sub_raw(b, a)) }
}
fn reduce_mod(prod: &[u64; 8], m: &U256) -> U256 {
    let m5 = [m.0[0], m.0[1], m.0[2], m.0[3], 0u64];
    let mut rem = [0u64; 5];
    for bit in (0..512).rev() {
        let mut carry = (prod[bit / 64] >> (bit % 64)) & 1;
        for i in 0..5 {
            let next = rem[i] >> 63;
            rem[i] = (rem[i] << 1) | carry;
            carry = next;
        }
        let mut ge = true;
        for i in (0..5).rev() {
            if rem[i] > m5[i] { ge = true; break; }
            if rem[i] < m5[i] { ge = false; break; }
        }
        if ge {
            let mut borrow: u128 = 0;
            for i in 0..5 {
                let av = rem[i] as u128;
                let bv = m5[i] as u128 + borrow;
                if av >= bv { rem[i] = (av - bv) as u64; borrow = 0; }
                else { rem[i] = ((1u128 << 64) + av - bv) as u64; borrow = 1; }
            }
        }
    }
    U256([rem[0], rem[1], rem[2], rem[3]])
}
pub fn mul_mod(a: &U256, b: &U256, m: &U256) -> U256 {
    let mut prod = [0u64; 8];
    for i in 0..4 {
        let mut carry: u128 = 0;
        for j in 0..4 {
            let t = prod[i + j] as u128 + (a.0[i] as u128) * (b.0[j] as u128) + carry;
            prod[i + j] = t as u64;
            carry = t >> 64;
        }
        let mut k = i + 4;
        while carry > 0 && k < 8 {
            let t = prod[k] as u128 + carry;
            prod[k] = t as u64;
            carry = t >> 64;
            k += 1;
        }
    }
    reduce_mod(&prod, m)
}
pub fn pow_mod(base: &U256, exp: &U256, m: &U256) -> U256 {
    let mut result = U256::ONE;
    let mut b = *base;
    for i in 0..256 {
        if exp.bit(i) { result = mul_mod(&result, &b, m); }
        b = mul_mod(&b, &b, m);
    }
    result
}
pub fn inv_mod(a: &U256, m: &U256) -> Option<U256> {
    if a.is_zero() { return None; }
    let two = U256([2, 0, 0, 0]);
    if *m <= two { return None; }
    let exp = U256::sub_raw(m, &two);
    let r = pow_mod(a, &exp, m);
    if r.is_zero() { None } else { Some(r) }
}

#[derive(Clone, Copy, Debug)]
struct Point { x: U256, y: U256, inf: bool }
const INF: Point = Point { x: U256::ZERO, y: U256::ZERO, inf: true };
fn fadd(a: &U256, b: &U256) -> U256 { add_mod(a, b, &P) }
fn fsub(a: &U256, b: &U256) -> U256 { sub_mod(a, b, &P) }
fn fmul(a: &U256, b: &U256) -> U256 { mul_mod(a, b, &P) }
fn fdouble(a: &U256) -> U256 { fadd(a, a) }
fn on_curve(p: &Point) -> bool {
    if p.inf { return true; }
    if p.x >= P || p.y >= P { return false; }
    let y2 = fmul(&p.y, &p.y);
    let x3 = fmul(&fmul(&p.x, &p.x), &p.x);
    let ax = fmul(&A, &p.x);
    let rhs = fadd(&fadd(&x3, &ax), &B);
    y2 == rhs
}

/* Jacobian 坐标 (X, Y, Z) ↔ 仿射 (X/Z², Y/Z³)：点乘/点加以乘法为主，仅末次转仿射求逆（debug 提速） */
#[derive(Clone, Copy, Debug)]
struct Jac { x: U256, y: U256, z: U256 }
const JINF: Jac = Jac { x: U256::ZERO, y: U256::ZERO, z: U256::ZERO };
fn jac_is_inf(p: &Jac) -> bool { p.z.is_zero() }
fn jac_double(p: &Jac) -> Jac {
    if jac_is_inf(p) || p.y.is_zero() { return JINF; }
    let y2 = fmul(&p.y, &p.y);
    let y4 = fmul(&y2, &y2);
    let z2 = fmul(&p.z, &p.z);
    let z4 = fmul(&z2, &z2);
    let x2 = fmul(&p.x, &p.x);
    let m = fadd(&fadd(&x2, &x2), &x2);
    let mm = fadd(&m, &fmul(&A, &z4));
    let xy2 = fmul(&p.x, &y2);
    let s = fdouble(&fdouble(&xy2));
    let x3 = fsub(&fmul(&mm, &mm), &fdouble(&s));
    let eight_y4 = fdouble(&fdouble(&fdouble(&y4)));
    let y3 = fsub(&fmul(&mm, &fsub(&s, &x3)), &eight_y4);
    let z3 = fdouble(&fmul(&p.y, &p.z));
    Jac { x: x3, y: y3, z: z3 }
}
fn jac_add(p: &Jac, q: &Jac) -> Jac {
    if jac_is_inf(p) { return *q; }
    if jac_is_inf(q) { return *p; }
    let z1z1 = fmul(&p.z, &p.z);
    let z2z2 = fmul(&q.z, &q.z);
    let u1 = fmul(&p.x, &z2z2);
    let u2 = fmul(&q.x, &z1z1);
    let s1 = fmul(&fmul(&p.y, &q.z), &z2z2);
    let s2 = fmul(&fmul(&q.y, &p.z), &z1z1);
    if u1 == u2 {
        return if s1 == s2 { jac_double(p) } else { JINF };
    }
    let h = fsub(&u2, &u1);
    let r = fsub(&s2, &s1);
    let h2 = fmul(&h, &h);
    let h3 = fmul(&h, &h2);
    let u1h2 = fmul(&u1, &h2);
    let x3 = fsub(&fsub(&fmul(&r, &r), &h3), &fdouble(&u1h2));
    let y3 = fsub(&fmul(&r, &fsub(&u1h2, &x3)), &fmul(&s1, &h3));
    let z3 = fmul(&fmul(&h, &p.z), &q.z);
    Jac { x: x3, y: y3, z: z3 }
}
fn jac_to_affine(p: &Jac) -> Option<(U256, U256)> {
    if jac_is_inf(p) { return None; }
    let zinv = inv_mod(&p.z, &P)?;
    let zinv2 = fmul(&zinv, &zinv);
    let x = fmul(&p.x, &zinv2);
    let y = fmul(&p.y, &fmul(&zinv2, &zinv));
    Some((x, y))
}
fn mul_point(k: &U256, p: &Point) -> Point {
    if p.inf || k.is_zero() { return INF; }
    let base = Jac { x: p.x, y: p.y, z: U256::ONE };
    let mut acc = JINF;
    let mut started = false;
    for i in (0..256).rev() {
        if started { acc = jac_double(&acc); }
        if k.bit(i) {
            acc = if started { jac_add(&acc, &base) } else { base };
            started = true;
        }
    }
    match jac_to_affine(&acc) {
        Some((x, y)) => Point { x, y, inf: false },
        None => INF,
    }
}
fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    let out = h.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

pub fn parse_spki_p256(der: &[u8]) -> Result<(U256, U256), String> {
    fn read_tlv<'a>(buf: &'a [u8], idx: &mut usize) -> Result<(u8, &'a [u8]), String> {
        if *idx >= buf.len() { return Err("DER 过短".into()); }
        let tag = buf[*idx]; *idx += 1;
        if *idx >= buf.len() { return Err("DER 长度缺失".into()); }
        let l0 = buf[*idx]; *idx += 1;
        let len = if l0 & 0x80 == 0 { l0 as usize } else {
            let n = (l0 & 0x7f) as usize;
            if n == 0 || n > 4 || *idx + n > buf.len() { return Err("DER 长度非法".into()); }
            let mut v = 0usize;
            for _ in 0..n { v = (v << 8) | buf[*idx] as usize; *idx += 1; }
            v
        };
        if *idx + len > buf.len() { return Err("DER 越界".into()); }
        let body = &buf[*idx..*idx + len];
        *idx += len;
        Ok((tag, body))
    }
    let mut i = 0;
    let (tag, body) = read_tlv(der, &mut i)?;
    if tag != 0x30 || i != der.len() { return Err("SPKI 非 SEQUENCE".into()); }
    let mut j = 0;
    let (alg_tag, alg) = read_tlv(body, &mut j)?;
    if alg_tag != 0x30 { return Err("AlgorithmIdentifier 非法".into()); }
    let mut k = 0;
    let (t1, oid1) = read_tlv(alg, &mut k)?;
    if t1 != 0x06 || oid1 != [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01] { return Err("非 EC 公钥".into()); }
    let (t2, oid2) = read_tlv(alg, &mut k)?;
    if t2 != 0x06 || oid2 != [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07] { return Err("非 P-256 曲线".into()); }
    let (bs_tag, bs) = read_tlv(body, &mut j)?;
    if bs_tag != 0x03 || bs.len() != 66 || bs[0] != 0 || bs[1] != 0x04 { return Err("公钥位串非法".into()); }
    if j != body.len() { return Err("SPKI 尾随数据".into()); }
    let x = U256::from_be_slice(&bs[2..34]);
    let y = U256::from_be_slice(&bs[34..66]);
    let pt = Point { x, y, inf: false };
    if !on_curve(&pt) { return Err("公钥不在曲线上".into()); }
    Ok((x, y))
}

/* 签名转 raw r||s（raw 64 原样；DER 自动转换，长度不做宽松截断） */
pub fn sig_to_raw(sig: &[u8]) -> Result<[u8; 64], String> {
    if sig.is_empty() { return Err("签名为空".into()); }
    if sig[0] != 0x30 {
        if sig.len() != 64 { return Err("签名长度非 64（非 ES256 raw）".into()); }
        let mut out = [0u8; 64];
        out.copy_from_slice(sig);
        return Ok(out);
    }
    fn read_tlv<'a>(buf: &'a [u8], idx: &mut usize) -> Result<(u8, &'a [u8]), String> {
        if *idx >= buf.len() { return Err("DER 过短".into()); }
        let tag = buf[*idx]; *idx += 1;
        if *idx >= buf.len() { return Err("DER 长度缺失".into()); }
        let l0 = buf[*idx]; *idx += 1;
        let len = if l0 & 0x80 == 0 { l0 as usize } else {
            let n = (l0 & 0x7f) as usize;
            if n == 0 || n > 4 || *idx + n > buf.len() { return Err("DER 长度非法".into()); }
            let mut v = 0usize;
            for _ in 0..n { v = (v << 8) | buf[*idx] as usize; *idx += 1; }
            v
        };
        if *idx + len > buf.len() { return Err("DER 越界".into()); }
        let body = &buf[*idx..*idx + len];
        *idx += len;
        Ok((tag, body))
    }
    fn pad32(b: &[u8]) -> Result<[u8; 32], String> {
        if b.is_empty() { return Err("DER 整数为空".into()); }
        let mut a = 0;
        while a + 1 < b.len() && b[a] == 0 { a += 1; }
        let v = &b[a..];
        if v.len() > 32 { return Err("DER 整数超长".into()); }
        let mut out = [0u8; 32];
        out[32 - v.len()..].copy_from_slice(v);
        Ok(out)
    }
    let mut i = 0;
    let (tag, body) = read_tlv(sig, &mut i)?;
    if tag != 0x30 || i != sig.len() { return Err("签名 DER 序列非法".into()); }
    let mut j = 0;
    let (t1, r_raw) = read_tlv(body, &mut j)?;
    if t1 != 0x02 { return Err("DER r 非整数".into()); }
    let (t2, s_raw) = read_tlv(body, &mut j)?;
    if t2 != 0x02 || j != body.len() { return Err("DER s 非整数".into()); }
    let r = pad32(r_raw)?;
    let s = pad32(s_raw)?;
    let mut out = [0u8; 64];
    out[..32].copy_from_slice(&r);
    out[32..].copy_from_slice(&s);
    Ok(out)
}

/* ES256 验签：消息为原始字节（authData || sha256(clientDataJSON)），内部 SHA-256 后 ECDSA */
pub fn verify_es256(spki_der: &[u8], message: &[u8], sig: &[u8]) -> Result<(), String> {
    let (qx, qy) = parse_spki_p256(spki_der)?;
    let raw = sig_to_raw(sig)?;
    let r = U256::from_be_slice(&raw[..32]);
    let s = U256::from_be_slice(&raw[32..]);
    if r.is_zero() || r >= N || s.is_zero() || s >= N { return Err("签名分量越界".into()); }
    let digest = sha256(message);
    let e = U256::from_be_slice(&digest);
    let w = inv_mod(&s, &N).ok_or("签名 s 不可逆")?;
    let u1 = mul_mod(&e, &w, &N);
    let u2 = mul_mod(&r, &w, &N);
    let g = Point { x: GX, y: GY, inf: false };
    let q = Point { x: qx, y: qy, inf: false };
    if !on_curve(&g) || !on_curve(&q) { return Err("公钥不在曲线上".into()); }
    let p1 = mul_point(&u1, &g);
    let p2 = mul_point(&u2, &q);
    let j = |p: &Point| Jac { x: p.x, y: p.y, z: if p.inf { U256::ZERO } else { U256::ONE } };
    let rp_j = jac_add(&j(&p1), &j(&p2));
    let rp = match jac_to_affine(&rp_j) { Some((x, y)) => Point { x, y, inf: false }, None => INF };
    if rp.inf { return Err("签名验证失败".into()); }
    /* R.x mod n：x < p < 2n，x >= n 时减 n */
    let v = if rp.x >= N { U256::sub_raw(&rp.x, &N) } else { rp.x };
    if v == r { Ok(()) } else { Err("签名验证失败".into()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    /* Node crypto.generateKeyPairSync('ec', {namedCurve:'P-256'}) 生成的固定测试向量 */
    const TEST_SPKI_B64: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVyRaLJbbCH7q4IuP7qJws+nPAHZntxqLmlLgBMMMVLkSe7RCArcdaHYxKBYQMqP/eaKFP9Mn+TbDL5g+ZuNpYw==";
    const TEST_SIG_DER_B64: &str = "MEUCIQCOV60cDTL52IlQOd8MzBKMGby/ZQvAJsMqOwDQqwEvhAIgHaNvAl1PAGRS3WcoMRnLTuxAqiHaBIh1iDFBIEsBxt8=";
    const TEST_MSG: &[u8] = b"lsm-webauthn-test-message";

    #[test]
    fn verify_p256_vector_and_reject_tamper() {
        let spki = base64::engine::general_purpose::STANDARD.decode(TEST_SPKI_B64).unwrap();
        let sig = base64::engine::general_purpose::STANDARD.decode(TEST_SIG_DER_B64).unwrap();
        verify_es256(&spki, TEST_MSG, &sig).expect("test vector should verify");
        assert!(verify_es256(&spki, b"tampered-message", &sig).is_err());
        let raw = sig_to_raw(&sig).unwrap();
        verify_es256(&spki, TEST_MSG, &raw).expect("raw r||s should verify");
        let mut bad = raw;
        bad[63] ^= 1;
        assert!(verify_es256(&spki, TEST_MSG, &bad).is_err());
    }

    #[test]
    fn parse_spki_rejects_garbage() {
        assert!(parse_spki_p256(b"").is_err());
        assert!(parse_spki_p256(b"not-der").is_err());
        let mut spki = base64::engine::general_purpose::STANDARD.decode(TEST_SPKI_B64).unwrap();
        let n = spki.len();
        spki[n - 1] ^= 1;
        assert!(parse_spki_p256(&spki).is_err());
    }

    #[test]
    fn sig_to_raw_rejects_bad_lengths() {
        assert!(sig_to_raw(&[1, 2, 3]).is_err());
        assert!(sig_to_raw(&[0x30, 0x01, 0x00]).is_err());
        let raw = [7u8; 64];
        assert_eq!(sig_to_raw(&raw).unwrap(), raw);
    }

    #[test]
    fn modular_arithmetic_and_double_of_g() {
        assert_eq!(mul_mod(&U256::ONE, &U256::ONE, &P), U256::ONE);
        assert_eq!(add_mod(&P, &U256::ONE, &P), U256::ONE);
        let inv3 = inv_mod(&U256([3, 0, 0, 0]), &P).unwrap();
        assert_eq!(mul_mod(&inv3, &U256([3, 0, 0, 0]), &P), U256::ONE);
        let g = Point { x: GX, y: GY, inf: false };
        assert!(on_curve(&g));
        let two = U256([2, 0, 0, 0]);
        let p2 = mul_point(&two, &g);
        let ex = U256::from_be_slice(&hex32("7CF27B188D034F7E8A52380304B51AC3C08969E277F21B35A60B48FC47669978"));
        let ey = U256::from_be_slice(&hex32("07775510DB8ED040293D9AC69F7430DBBA7DADE63CE982299E04B79D227873D1"));
        assert_eq!(p2.x, ex);
        assert_eq!(p2.y, ey);
    }
    fn hex32(s: &str) -> [u8; 32] {
        let mut out = [0u8; 32];
        for i in 0..32 { out[i] = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).unwrap(); }
        out
    }
}
