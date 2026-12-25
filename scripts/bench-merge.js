#!/usr/bin/env node
/** [v15] bench 历史合并（CI artifact 链消费：多份 jsonl → 去重合并 merged.jsonl） */
const fs = require('fs');
const files = process.argv.slice(2).filter(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
const lines = files.flatMap(f => fs.readFileSync(f, 'utf8').split('\n')).filter(Boolean);
const uniq = [...new Set(lines)];                        /* 同 ts+results 的完全重复行去除 */
fs.writeFileSync('merged.jsonl', uniq.join('\n') + '\n');
console.log(`[bench-merge] ${lines.length} 行 → ${uniq.length} 行（去重 ${lines.length - uniq.length}）`);
