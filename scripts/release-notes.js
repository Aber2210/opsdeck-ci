#!/usr/bin/env node
/** [v9] 从 docs/01 矩阵与 docs/04 迭代标题生成 CHANGELOG.md */
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const ver = 'v' + pkg.version;
const req = fs.readFileSync(path.join(root, 'docs/01-需求文档.md'), 'utf8');
const iter = fs.readFileSync(path.join(root, 'docs/04-迭代记录.md'), 'utf8');
const rows = [...req.matchAll(/^\| (R\d+) \| ([^|]+) \| ✅[^|]*\|/gm)].map(m => `- ${m[1]} ${m[2].trim()}`);
const heads = [...iter.matchAll(/^## 迭代 \d+ · [^\n]*/gm)].map(m => m[0]);
const starts = heads.map(h => iter.indexOf(h));
const sections = heads.map((h, i) => `### ${h.replace(/^## /, '')}\n` + iter.slice(starts[i] + h.length, starts[i + 1] ?? iter.length)
  .split('\n').filter(l => l.trim() && !l.startsWith('## ')).slice(0, 4).join('\n').trim()).filter(s => s.length > 20);
const out = [`# Changelog`, '', `## ${ver} · ${new Date().toISOString().slice(0, 10)}`, '',
  `本版本需求矩阵新增（全部 ✅）：`, '', rows.slice(-20).join('\n') || '（见 docs/01）', '',
  ...sections.slice(-8), '', '> 完整文档见 docs/ 目录（随包交付）。', ''].join('\n');
fs.writeFileSync(path.join(root, 'CHANGELOG.md'), out);
console.log(`[release-notes] CHANGELOG.md 生成（${ver}，${rows.length} 条需求记录）`);
