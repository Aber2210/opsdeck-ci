#!/usr/bin/env node
/** [v9][N76] 语义扫描版 parity 门禁：preload API → Tauri 桥接显式映射 → Rust 注册命令/桩体核验。
 *  - Electron 侧：去注释后收集 invoke/handle channel、事件与 send 发射集合求差；
 *  - Tauri 侧：解析 tauri-bridge.js 的 window.api 映射（invoke/ev 显式对应 preload 方法名），
 *    对照 main.rs generate_handler! 注册表与 fn 体（stub_v\d+/todo!/unimplemented!）判定 ✅/⚠ 桩/⛔；
 *  - Electron 缺失、Tauri 未覆盖、Tauri 桩 → exit 1。产物 docs/09-parity.md */
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const stripJs = s => s.replace(/(^|[^:])\/\/[^\n]*/g, '$1').replace(/\/\*[\s\S]*?\*\//g, '');
const channels = (src, re) => [...stripJs(src).matchAll(re)].map(m => m[1]);

/* 提取从 openIndex 处的开括号起的平衡块（跳过字符串与转义） */
function extractBalanced(src, openIndex) {
  if (openIndex < 0 || !'{(['.includes(src[openIndex])) return '';
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const stack = [];
  let quote = null, esc = false;
  for (let i = openIndex; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (pairs[ch]) { stack.push(pairs[ch]); continue; }
    if (stack.length && ch === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return src.slice(openIndex + 1, i);
    }
  }
  return '';
}
/* 对象字面量顶层条目切分（考虑字符串/括号深度） */
function parseObjectEntries(body) {
  const items = [];
  let depth = 0, cur = '', quote = null, esc = false;
  for (const ch of body) {
    if (quote) {
      cur += ch;
      if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
    if ('({['.includes(ch)) depth++;
    if (')}]'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { items.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  const out = {};
  for (const it of items) {
    const m = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/.exec(it);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}
/* preload.js → { method: {kind:'invoke'|'event'|'local', channel|event} } */
function preloadMap(src) {
  const clean = stripJs(src);
  const at = clean.indexOf("exposeInMainWorld('api'");
  if (at < 0) return {};
  const brace = clean.indexOf('{', at);
  const body = extractBalanced(clean, brace);
  const entries = parseObjectEntries(body);
  const out = {};
  for (const [name, rhs] of Object.entries(entries)) {
    const inv = /ipcRenderer\.invoke\(\s*'([^']+)'/.exec(rhs);
    const on = /ipcRenderer\.on\(\s*'([^']+)'/.exec(rhs);
    if (inv) out[name] = { kind: 'invoke', channel: inv[1] };
    else if (on) out[name] = { kind: 'event', event: on[1] };
    else out[name] = { kind: 'local' };
  }
  return out;
}
/* tauri-bridge.js → { method: {kind:'invoke', command} | {kind:'event', event} | {kind:'local'} } */
function bridgeMap(src) {
  const clean = stripJs(src);
  const out = {};
  const parseRhs = (rhs) => {
    const inv = /invoke\(\s*'([^']+)'/.exec(rhs);
    if (inv) return { kind: 'invoke', command: inv[1] };
    const evm = /\bev\(\s*'([^']+)'/.exec(rhs);
    if (evm) return { kind: 'event', event: evm[1] };
    return { kind: 'local' };
  };
  const apiAt = clean.indexOf('window.api');
  if (apiAt >= 0) {
    const brace = clean.indexOf('{', apiAt);
    const body = extractBalanced(clean, brace);
    for (const [name, rhs] of Object.entries(parseObjectEntries(body))) out[name] = parseRhs(rhs);
  }
  for (const m of clean.matchAll(/\bA\.([A-Za-z_$][\w$]*)\s*=\s*([^\n;]+)/g)) {
    out[m[1]] = parseRhs(m[2]);
  }
  return out;
}
/* Rust：注册表（main.rs generate_handler!）+ 各模块 fn 体桩判定 */
function scanRust(rustDir) {
  const mainPath = path.join(rustDir, 'main.rs');
  const mainSrc = fs.existsSync(mainPath) ? fs.readFileSync(mainPath, 'utf8') : '';
  const h = mainSrc.match(/generate_handler!\[([\s\S]*?)\]\)/);
  const registered = new Map();   // fn name -> module
  if (h) {
    for (const raw of h[1].split(',')) {
      const token = raw.trim();
      const m = /^(?:(\w+)::)?(\w+)$/.exec(token);
      if (m) registered.set(m[2], m[1] || 'main');
      else {
        const m2 = /\b(?:(\w+)::)?([a-z_]\w*)\b/.exec(token);
        if (m2) registered.set(m2[2], m2[1] || 'main');
      }
    }
  }
  const sourceCache = {};
  const srcOf = (mod) => {
    if (!(mod in sourceCache)) {
      const p = path.join(rustDir, mod + '.rs');
      sourceCache[mod] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    }
    return sourceCache[mod];
  };
  const stubCache = new Map();
  const isStub = (mod, name) => {
    const key = mod + '::' + name;
    if (stubCache.has(key)) return stubCache.get(key);
    const src = srcOf(mod);
    let stub = false, found = false;
    for (const m of src.matchAll(new RegExp(`(?:pub\\s+)?(?:async\\s+)?fn\\s+${name}\\b`, 'g'))) {
      const brace = src.indexOf('{', m.index + m[0].length);
      if (brace < 0) continue;
      const body = extractBalanced(src, brace);
      found = true;
      if (/\bstub_v\d+\s*\(|\bunimplemented!\s*\(|\btodo!\s*\(/.test(body)) stub = true;
    }
    const res = found ? (stub ? 'stub' : 'ok') : 'missing';
    stubCache.set(key, res);
    return res;
  };
  const emitted = new Set();
  for (const f of fs.readdirSync(rustDir).filter(f => f.endsWith('.rs'))) {
    const s = fs.readFileSync(path.join(rustDir, f), 'utf8');
    for (const m of s.matchAll(/\.emit\(\s*"([^"]+)"/g)) emitted.add(m[1]);
    for (const m of s.matchAll(/emit_value\([^,]+,\s*"([^"]+)"/g)) emitted.add(m[1]);
    for (const m of s.matchAll(/emit_value\([^,]+,\s*&[^,]+,\s*"([^"]+)"/g)) emitted.add(m[1]);
  }
  return { registered, isStub, emitted };
}

function main() {
  const preload = read('preload.js'), mainjs = read('main.js');
  const mainSources = [mainjs, ...fs.readdirSync(path.join(root, 'scripts')).filter(f => f.endsWith('.js'))
    .map(f => read('scripts/' + f))];
  const pm = preloadMap(preload);
  const bridge = bridgeMap(read('src/js/tauri-bridge.js'));
  const rustDir = path.join(root, 'src-tauri/src');
  const rust = scanRust(rustDir);

  const invokers = channels(preload, /ipcRenderer\.invoke\(\s*'([^']+)'/g);
  const events = channels(preload, /ipcRenderer\.on\(\s*'([^']+)'/g);
  const handlers = new Set(mainSources.flatMap(src => channels(src, /ipc(?:Main\.handle|Handle)\(\s*'([^']+)'/g)));
  const emitters = new Set(mainSources.flatMap(src => channels(src, /\bsend\(\s*'([^']+)'/g)));
  const missing = [...new Set(invokers)].filter(c => !handlers.has(c));
  const uniqueEvents = [...new Set(events)];
  const orphanEvents = [...new Set(events)].filter(c => !emitters.has(c));
  /* [N77] Tauri 侧实际发射覆盖（Rust .emit / emit_value 字面量扫描），不再只核 listen 绑定 */
  const tauriEventEmitted = uniqueEvents.filter(c => rust.emitted.has(c));
  const tauriEventEmitMissing = uniqueEvents.filter(c => !rust.emitted.has(c));

  const methodOfChannel = {};
  for (const [name, info] of Object.entries(pm)) {
    if (info.kind === 'invoke' && !(info.channel in methodOfChannel)) methodOfChannel[info.channel] = name;
  }
  const tauriStatus = {};
  for (const ch of new Set(invokers)) {
    const method = methodOfChannel[ch];
    const b = method ? bridge[method] : null;
    if (!b || b.kind !== 'invoke') { tauriStatus[ch] = '⛔'; continue; }
    if (!rust.registered.has(b.command)) { tauriStatus[ch] = '⛔'; continue; }
    const mod = rust.registered.get(b.command);
    const st = rust.isStub(mod, b.command);
    tauriStatus[ch] = st === 'ok' ? '✅' : (st === 'stub' ? '⚠ 桩' : '⛔');
  }
  const tauriUncovered = [...new Set(invokers)].filter(c => tauriStatus[c] === '⛔');
  const tauriStubs = [...new Set(invokers)].filter(c => tauriStatus[c] === '⚠ 桩');

  const eventMethods = Object.entries(pm).filter(([, v]) => v.kind === 'event');
  const tauriEventCovered = eventMethods.filter(([name, info]) => {
    const b = bridge[name];
    if (!b || b.kind !== 'event' || b.event !== info.event) return false;
    return true;   // 监听已真实绑定（发射侧由孤儿事件信息级追踪）
  }).length;

  const lines = ['# API Parity 报告（语义扫描版，自动生成）', '', `生成：${new Date().toISOString()}`, '',
    `preload invoke 声明 **${[...new Set(invokers)].length}** 项；Electron 处理器覆盖 **${[...new Set(invokers)].length - missing.length}/${[...new Set(invokers)].length}**；`,
    `Tauri 桥接+Rust 覆盖 **${[...new Set(invokers)].length - tauriUncovered.length - tauriStubs.length}/${[...new Set(invokers)].length}**，未覆盖 **${tauriUncovered.length}**，桩 **${tauriStubs.length}**。`,
    `preload 事件订阅 ${uniqueEvents.length} 项；Tauri listen 覆盖 **${tauriEventCovered}/${eventMethods.length}**；Tauri 实际发射覆盖 **${tauriEventEmitted.length}/${uniqueEvents.length}**${tauriEventEmitMissing.length ? `（缺：${tauriEventEmitMissing.map(c => `\`${c}\``).join('、')}）` : ''}；Electron 未发送（孤儿）${orphanEvents.length} 项（信息级）。`, '',
    '| channel | Electron | Tauri |', '|---|---|---|'];
  for (const ch of [...new Set(invokers)]) {
    lines.push(`| \`${ch}\` | ${handlers.has(ch) ? '✅' : '⛔'} | ${tauriStatus[ch]} |`);
  }
  if (missing.length) lines.push('', '## ⛔ Electron 缺失（CI 失败）', ...missing.map(c => `- \`${c}\``));
  if (tauriUncovered.length) lines.push('', '## ⛔ Tauri 桥接/命令未覆盖（CI 失败）', ...tauriUncovered.map(c => `- \`${c}\``));
  if (tauriStubs.length) lines.push('', '## ⚠ Tauri 桩（CI 失败）', ...tauriStubs.map(c => `- \`${c}\``));
  if (tauriEventEmitMissing.length) lines.push('', '## 信息级：Tauri 事件无 Rust 发射点', ...tauriEventEmitMissing.map(c => `- \`${c}\``));
  const docsDir = path.join(root, 'docs');   /* [N128] 公开代码镜像无 docs/：跳过写盘，本地仍落 docs/09-parity.md */
  if (fs.existsSync(docsDir)) fs.writeFileSync(path.join(docsDir, '09-parity.md'), lines.join('\n') + '\n');
  else console.log('[parity] docs/ 不在当前树（公开代码镜像），跳过写入 docs/09-parity.md');
  console.log(`[parity] invoke ${[...new Set(invokers)].length}；Electron 缺失 ${missing.length}；Tauri 未覆盖 ${tauriUncovered.length}；Tauri 桩 ${tauriStubs.length}；事件 listen ${tauriEventCovered}/${eventMethods.length}；Tauri 发射 ${tauriEventEmitted.length}/${uniqueEvents.length}；孤儿事件 ${orphanEvents.length}（信息级）`);
  if (missing.length || tauriUncovered.length || tauriStubs.length) {
    if (missing.length) console.error('[parity] ✗ Electron: ' + missing.join(', '));
    if (tauriUncovered.length) console.error('[parity] ✗ Tauri 未覆盖: ' + tauriUncovered.join(', '));
    if (tauriStubs.length) console.error('[parity] ✗ Tauri 桩: ' + tauriStubs.join(', '));
    process.exit(1);
  }
}

if (require.main === module) main();
module.exports = { stripJs, extractBalanced, parseObjectEntries, preloadMap, bridgeMap, scanRust };
