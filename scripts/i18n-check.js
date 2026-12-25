#!/usr/bin/env node
/** [v10] i18n 完整性门禁：zh-CN 与 en 键集求差，缺失 exit 1 */
const fs = require('fs'), path = require('path');
const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'js', 'i18n-strings.json'), 'utf8'));
const zh = new Set(Object.keys(d['zh-CN'] || {}));
const en = new Set(Object.keys(d.en || {}));
const missEn = [...zh].filter(k => !en.has(k));
const missZh = [...en].filter(k => !zh.has(k));
for (const k of missEn) console.error('[i18n] en 缺失：' + k);
for (const k of missZh) console.error('[i18n] zh-CN 缺失：' + k);
let bad = 0;
console.log(`[i18n] zh ${zh.size} 键 / en ${en.size} 键；缺失 en ${missEn.length}、zh ${missZh.length}`);
if (missEn.length || missZh.length) process.exit(1);
const ph = s => [...String(s).matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(',');
for (const [k, zh] of Object.entries(d['zh-CN'] || {})) {
  const en = (d.en || {})[k];
  if (en == null) continue;
  if (ph(zh) !== ph(en)) { console.error(`[i18n] 占位符不一致 ${k}: zh(${ph(zh)}) en(${ph(en)})`); bad++; }
}
/* [R3-C-06] 重复键检测（JSON.parse last-wins 静默吞文案，键集门禁抓不到）：逐行扫 zh-CN/en 块内重复键 */
{
  const raw = fs.readFileSync(path.join(__dirname, '..', 'src', 'js', 'i18n-strings.json'), 'utf8');
  const seen = new Map(); let block = null; let dup = 0;
  for (const [i, line] of raw.split('\n').entries()) {
    if (/"zh-CN"\s*:/.test(line)) block = 'zh-CN';
    else if (/"en"\s*:/.test(line)) block = 'en';
    const km = line.match(/^\s{4}"((?:[^"\\]|\\.)+)"\s*:/);
    if (!km || !block) continue;
    const key = block + '::' + km[1];
    if (seen.has(key)) { console.error(`[i18n] 重复键 ${block}:${km[1]}（line ${seen.get(key)} 与 ${i + 1}，后者被 last-wins 吞掉）`); dup++; }
    else seen.set(key, i + 1);
  }
  if (dup) { console.error(`[i18n] 重复键 ${dup} 组`); bad += dup; }
}

if (bad) process.exit(1);
