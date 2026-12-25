/* N76：LAN 二维码（lan:qr）纯 Rust 实现——Byte 模式 / ECC M / 版本 1..10 / 固定 mask 0。
   生成 SVG data URL（与渲染端 <img src=dataUrl> 兼容），不引入新 crate。 */
use base64::Engine;

const TOTAL_CODEWORDS: [usize; 11] = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const ECC_PER_BLOCK: [usize; 11] = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const NUM_BLOCKS: [usize; 11] = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ALIGN: [&[usize]; 11] = [
    &[], &[],
    &[6, 18], &[6, 22], &[6, 26], &[6, 30], &[6, 34],
    &[6, 22, 38], &[6, 24, 42], &[6, 26, 46], &[6, 28, 50],
];

fn gf_tables() -> ([u8; 512], [u8; 256]) {
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut x: u16 = 1;
    for i in 0..255 {
        exp[i] = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if x & 0x100 != 0 { x ^= 0x11D; }
    }
    for i in 255..512 { exp[i] = exp[i - 255]; }
    (exp, log)
}
fn gf_mul(a: u8, b: u8, exp: &[u8; 512], log: &[u8; 256]) -> u8 {
    if a == 0 || b == 0 { 0 } else { exp[log[a as usize] as usize + log[b as usize] as usize] }
}
fn gf_pow(exp: &[u8; 512], e: usize) -> u8 { exp[e % 255] }
fn rs_generator(degree: usize, exp: &[u8; 512], log: &[u8; 256]) -> Vec<u8> {
    let mut gen = vec![1u8];
    for i in 0..degree {
        let a = gf_pow(exp, i);
        let mut next = vec![0u8; gen.len() + 1];
        for j in 0..gen.len() {
            next[j] ^= gen[j];
            next[j + 1] ^= gf_mul(gen[j], a, exp, log);
        }
        gen = next;
    }
    gen
}
fn rs_remainder(data: &[u8], degree: usize) -> Vec<u8> {
    let (exp, log) = gf_tables();
    let gen = rs_generator(degree, &exp, &log);
    let mut msg = data.to_vec();
    msg.extend(std::iter::repeat(0u8).take(degree));
    for i in 0..data.len() {
        let factor = msg[i];
        if factor != 0 {
            for j in 0..gen.len() {
                msg[i + j] ^= gf_mul(gen[j], factor, &exp, &log);
            }
        }
    }
    msg[data.len()..].to_vec()
}

fn count_bits(version: usize) -> usize { if version <= 9 { 8 } else { 16 } }
fn data_capacity_bits(version: usize) -> usize {
    (TOTAL_CODEWORDS[version] - ECC_PER_BLOCK[version] * NUM_BLOCKS[version]) * 8
}
pub fn choose_version(byte_len: usize) -> Option<usize> {
    for v in 1..=10 {
        let bits = 4 + count_bits(v) + 8 * byte_len;
        if bits <= data_capacity_bits(v) { return Some(v); }
    }
    None
}

fn build_codewords(version: usize, bytes: &[u8]) -> Vec<u8> {
    let total_data = (TOTAL_CODEWORDS[version] - ECC_PER_BLOCK[version] * NUM_BLOCKS[version]) as usize;
    let total_bits = total_data * 8;
    let mut bits: Vec<u8> = Vec::with_capacity(total_bits);
    let push_bits = |bits: &mut Vec<u8>, val: u32, n: usize| {
        for i in (0..n).rev() { bits.push(((val >> i) & 1) as u8); }
    };
    push_bits(&mut bits, 0b0100, 4);
    push_bits(&mut bits, bytes.len() as u32, count_bits(version));
    for b in bytes { push_bits(&mut bits, *b as u32, 8); }
    let term = (total_bits - bits.len()).min(4);
    for _ in 0..term { bits.push(0); }
    while bits.len() % 8 != 0 { bits.push(0); }
    let mut data = Vec::with_capacity(total_data);
    for chunk in bits.chunks(8) {
        let mut b = 0u8;
        for bit in chunk { b = (b << 1) | *bit; }
        data.push(b);
    }
    let pads = [0xECu8, 0x11u8];
    let mut pi = 0;
    while data.len() < total_data { data.push(pads[pi % 2]); pi += 1; }
    let blocks = NUM_BLOCKS[version];
    let ecc_len = ECC_PER_BLOCK[version];
    let short_len = total_data / blocks;
    let num_short = blocks - total_data % blocks;
    let mut dblocks: Vec<Vec<u8>> = Vec::new();
    let mut eblocks: Vec<Vec<u8>> = Vec::new();
    let mut off = 0;
    for i in 0..blocks {
        let len = if i < num_short { short_len } else { short_len + 1 };
        let d = data[off..off + len].to_vec();
        off += len;
        let e = rs_remainder(&d, ecc_len);
        dblocks.push(d);
        eblocks.push(e);
    }
    let mut out = Vec::with_capacity(TOTAL_CODEWORDS[version]);
    let max_d = dblocks.iter().map(|b| b.len()).max().unwrap_or(0);
    for i in 0..max_d {
        for b in &dblocks { if i < b.len() { out.push(b[i]); } }
    }
    for i in 0..ecc_len {
        for b in &eblocks { if i < b.len() { out.push(b[i]); } }
    }
    out
}

struct Matrix { n: usize, m: Vec<Vec<bool>>, func: Vec<Vec<bool>> }
impl Matrix {
    fn new(n: usize) -> Self { Matrix { n, m: vec![vec![false; n]; n], func: vec![vec![false; n]; n] } }
    fn set_func(&mut self, x: usize, y: usize, dark: bool) {
        if x < self.n && y < self.n { self.m[y][x] = dark; self.func[y][x] = true; }
    }
    fn is_func(&self, x: usize, y: usize) -> bool { self.func[y][x] }
    fn set_data(&mut self, x: usize, y: usize, dark: bool) {
        if x < self.n && y < self.n && !self.func[y][x] { self.m[y][x] = dark; }
    }
}
fn draw_finder(mx: &mut Matrix, cx: usize, cy: usize) {
    /* cx/cy 为 7x7 定位图案中心；外扩 1 格写分隔符（深色条件见 QR 规范 7x7 边框/中心 3x3） */
    for dy in -4i32..=4 {
        for dx in -4i32..=4 {
            let x = cx as i32 + dx; let y = cy as i32 + dy;
            if x < 0 || y < 0 || x >= mx.n as i32 || y >= mx.n as i32 { continue; }
            let adx = dx.abs(); let ady = dy.abs();
            let dark = adx <= 3 && ady <= 3 && (adx == 3 || ady == 3 || (adx <= 1 && ady <= 1));
            mx.set_func(x as usize, y as usize, dark);
        }
    }
}
fn draw_alignment(mx: &mut Matrix, cx: usize, cy: usize) {
    for dy in -2i32..=2 {
        for dx in -2i32..=2 {
            let x = (cx as i32 + dx) as usize; let y = (cy as i32 + dy) as usize;
            let dark = dx.abs() == 2 || dy.abs() == 2 || (dx == 0 && dy == 0);
            mx.set_func(x, y, dark);
        }
    }
}
fn format_bits(ecc_m: bool, mask: u8) -> u32 {
    let data: u32 = if ecc_m { 0 } else { 1 };
    let data = (data << 3) | (mask as u32 & 7);
    let mut rem = data << 10;
    for i in (10..15).rev() {
        if (rem >> i) & 1 != 0 { rem ^= 0x537 << (i - 10); }
    }
    ((data << 10) | (rem & 0x3FF)) ^ 0x5412
}
fn draw_format(mx: &mut Matrix, bits: u32) {
    let n = mx.n;
    for i in 0..=5 { mx.set_func(8, i, ((bits >> i) & 1) != 0); }
    mx.set_func(8, 7, ((bits >> 6) & 1) != 0);
    mx.set_func(8, 8, ((bits >> 7) & 1) != 0);
    mx.set_func(7, 8, ((bits >> 8) & 1) != 0);
    for i in 9..15 { mx.set_func(14 - i, 8, ((bits >> i) & 1) != 0); }
    for i in 0..8 { mx.set_func(n - 1 - i, 8, ((bits >> i) & 1) != 0); }
    for i in 8..15 { mx.set_func(8, n - 15 + i, ((bits >> i) & 1) != 0); }
    mx.set_func(8, n - 8, true);
}
fn draw_version(mx: &mut Matrix, version: usize) {
    if version < 7 { return; }
    let mut rem = version as u32;
    for _ in 0..12 { rem = (rem << 1) ^ if (rem >> 11) & 1 != 0 { 0x1F25 } else { 0 }; }
    let bits = ((version as u32) << 12) | (rem & 0xFFF);
    let n = mx.n;
    for i in 0..18 {
        let bit = ((bits >> i) & 1) != 0;
        let a = n - 11 + i % 3;
        let b = i / 3;
        mx.set_func(a, b, bit);
        mx.set_func(b, a, bit);
    }
}

pub fn qr_matrix(text: &str) -> Option<Vec<Vec<bool>>> {
    let bytes = text.as_bytes();
    let version = choose_version(bytes.len())?;
    let n = 17 + 4 * version;
    let mut mx = Matrix::new(n);
    /* timing */
    for i in 0..n {
        mx.set_func(6, i, i % 2 == 0);
        mx.set_func(i, 6, i % 2 == 0);
    }
    draw_finder(&mut mx, 3, 3);
    draw_finder(&mut mx, n - 4, 3);
    draw_finder(&mut mx, 3, n - 4);
    let ap = ALIGN[version];
    for (i, &y) in ap.iter().enumerate() {
        for (j, &x) in ap.iter().enumerate() {
            let skip = (i == 0 && j == 0) || (i == 0 && j == ap.len() - 1) || (i == ap.len() - 1 && j == 0);
            if !skip { draw_alignment(&mut mx, x, y); }
        }
    }
    let fmt = format_bits(true, 0);
    draw_format(&mut mx, fmt);
    draw_version(&mut mx, version);
    let cw = build_codewords(version, bytes);
    /* 数据区 zigzag 放置（mask 0: (x+y)%2==0 反转） */
    let mut bit_idx = 0usize;
    let total_bits = cw.len() * 8;
    let mut col = n as i32 - 1;
    let mut upward = true;
    while col > 0 {
        if col == 6 { col -= 1; }
        for step in 0..n {
            let y = if upward { n - 1 - step } else { step };
            for dx in 0..2 {
                let x = (col - dx) as usize;
                if x >= n || mx.is_func(x, y) { continue; }
                let bit = if bit_idx < total_bits { ((cw[bit_idx / 8] >> (7 - (bit_idx % 8))) & 1) != 0 } else { false };
                bit_idx += 1;
                let mask = (x + y) % 2 == 0;
                mx.set_data(x, y, bit ^ mask);
            }
        }
        upward = !upward;
        col -= 2;
    }
    Some(mx.m)
}

pub fn qr_svg_data_url(text: &str) -> Option<String> {
    let m = qr_matrix(text)?;
    let n = m.len();
    let scale = 4usize;
    let margin = 4usize;
    let size = (n + margin * 2) * scale;
    let mut path = String::new();
    for y in 0..n {
        for x in 0..n {
            if m[y][x] {
                let px = (x + margin) * scale;
                let py = (y + margin) * scale;
                path.push_str(&format!("M{},{}h{}v{}h-{}z", px, py, scale, scale, scale));
            }
        }
    }
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="{path}" fill="#000"/></svg>"##,
        size = size, path = path);
    Some(format!("data:image/svg+xml;base64,{}", base64::engine::general_purpose::STANDARD.encode(svg.as_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn version_capacity() {
        assert_eq!(choose_version(14), Some(1));       /* 1-M 数据容量 16 字节，14 字节明文可容纳 */
        assert_eq!(choose_version(17), Some(2));       /* 4+8+136=148 bit > 128 bit → v2 */
    }
    #[test]
    fn format_m_mask0() {
        assert_eq!(format_bits(true, 0), 0x5412);
    }
    #[test]
    fn matrix_roundtrip_structure() {
        let m = qr_matrix("http://192.168.1.2:9928/t/0123456789abcdef/").unwrap();
        let n = m.len();
        assert!(n >= 21 && (n - 17) % 4 == 0);
        /* finder corners dark；top-left 8x8 格式信息区存在数据位（不能断言恒暗/恒亮） */
        assert!(m[0][0] && m[6][0] && m[0][6]);
        assert!(m[0][n - 1] && m[0][n - 7] && m[6][n - 1]);
        assert!(m[n - 1][0] && m[n - 7][0] && m[n - 1][6]);
        assert!(m[n - 8][8], "固定暗模块");
    }
    #[test]
    fn svg_data_url() {
        let u = qr_svg_data_url("https://example.com").unwrap();
        assert!(u.starts_with("data:image/svg+xml;base64,"));
    }
}
