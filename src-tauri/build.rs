fn main() {
    let icon = std::path::Path::new("icons").join("icon.png");
    if !icon.exists() {
        let _ = std::fs::create_dir_all("icons");
        if write_png(&icon, 32, 32).is_ok() {
            println!("cargo:warning=generated default icon.png");
        }
    }
    let ico = std::path::Path::new("icons").join("icon.ico");
    if !ico.exists() {
        if let Ok(png) = std::fs::read(&icon) {
            let mut b: Vec<u8> = vec![0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0];
            b.extend_from_slice(&(png.len() as u32).to_le_bytes());
            b.extend_from_slice(&22u32.to_le_bytes());
            b.extend_from_slice(&png);
            let _ = std::fs::write(&ico, b);
            println!("cargo:warning=generated default icon.ico");
        }
    }
    tauri_build::build();
}
/* 手写合法 PNG：RGBA + stored(未压缩) deflate（std-only，无 zlib 依赖） */
fn write_png(p: &std::path::Path, w: u32, h: u32) -> std::io::Result<()> {
    let mut raw: Vec<u8> = Vec::new();
    for _ in 0..h {
        raw.push(0);
        for x in 0..w {
            let edge = x < 2;
            raw.extend_from_slice(if edge { &[124, 158, 255, 255] } else { &[91, 140, 255, 255] });
        }
    }
    let mut z = vec![0x78u8, 0x01];
    let mut off = 0usize;
    while off < raw.len() {
        let n = (raw.len() - off).min(65535);
        let last = off + n >= raw.len();
        z.push(if last { 1 } else { 0 });
        z.extend_from_slice(&(n as u16).to_le_bytes());
        z.extend_from_slice(&(!(n as u16)).to_le_bytes());
        z.extend_from_slice(&raw[off..off + n]);
        off += n;
    }
    let (mut a, mut b) = (1u32, 0u32);
    for byte in &raw { a = (a + *byte as u32) % 65521; b = (b + a) % 65521; }
    z.extend_from_slice(&(((b << 16) | a) as u32).to_be_bytes());
    let mut png: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&w.to_be_bytes());
    ihdr.extend_from_slice(&h.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    png.extend_from_slice(&chunk(b"IHDR", &ihdr));
    png.extend_from_slice(&chunk(b"IDAT", &z));
    png.extend_from_slice(&chunk(b"IEND", &[]));
    std::fs::write(p, png)
}
fn chunk(t: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut table = [0u32; 256];
    for i in 0..256 {
        let mut x = i as u32;
        for _ in 0..8 { x = if x & 1 == 1 { 0xEDB88320 ^ (x >> 1) } else { x >> 1 }; }
        table[i] = x;
    }
    let mut crc = 0xffffffffu32;
    for b in t.iter().chain(data.iter()) { crc = table[((crc ^ (*b as u32)) & 0xff) as usize] ^ (crc >> 8); }
    crc ^= 0xffffffff;
    let mut out = (data.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(t);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc.to_be_bytes());
    out
}
