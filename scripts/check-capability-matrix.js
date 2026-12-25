#!/usr/bin/env node
/** [N104] 需求追踪矩阵门禁：
 *  - R 行去重、状态必须以 ✅/⚠/❌ 开头、实现位置非空；
 *  - ✅ 行引用到的文件路径与 docs/NN 文档必须真实存在（杜绝虚标/断链）；
 *  - ⚠ 行若引用文件/文档，至少一个可解析（允许把缺失项写在说明里）；
 *  - 仅符号/路由描述（不含文件引用）的存量行默认放行，--strict 时视为问题。
 *  退出码 1 表示存在问题；--json 输出结构化清单。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_MATRIX = path.join(ROOT, 'docs', '01-需求文档.md');
const BASES = ['', 'src/js/', 'src/js/views/', 'src/js/components/', 'scripts/', 'src-tauri/src/', 'test/unit/', 'test/e2e/', 'docs/', 'docs/优化记录/', '.github/workflows/', 'sdk/'];
const FILE_RE = /[A-Za-z0-9_./-]+\.(?:json|mjs|js|rs|md|yml|yaml|html|css|ts)(?![A-Za-z0-9])/g;
const DOC_ID_RE = /\bdocs\/(\d{2})\b/g;
/* 公开镜像 Aber2210/opsdeck-ci 不发布私有发布工作流 build.yml；仅镜像仓库环境显式豁免。 */
const MIRROR_REPO = 'Aber2210/opsdeck-ci';
const MIRROR_EXCLUDED = new Set(['.github/workflows/build.yml']);

function extractRefs(text) {
  return [...new Set(String(text || '').match(FILE_RE) || [])].map(s => s.replace(/^\.\//, ''));
}

function extractDocIds(text) {
  return [...new Set([...String(text || '').matchAll(DOC_ID_RE)].map(m => m[1]))];
}

function resolveRef(ref, root = ROOT) {
  for (const b of BASES) {
    const p = path.join(root, b, ref);
    try { if (fs.statSync(p).isFile()) return path.relative(root, p).replace(/\\/g, '/'); } catch {}
  }
  return null;
}

function resolveDocId(id, root = ROOT) {
  const dir = path.join(root, 'docs');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const hit = names.find(n => n === id + '.md' || n.startsWith(id + '-') || n.startsWith(id + '.'));
  return hit ? 'docs/' + hit : null;
}

function parseMatrix(text) {
  const rows = [];
  for (const [i, line] of String(text || '').split(/\r?\n/).entries()) {
    if (!/^\|\s*R\d+[a-z]?\s*\|/.test(line)) continue;
    const cols = line.split('|').slice(1, -1).map(x => x.trim());
    if (cols.length < 4) continue;
    rows.push({ line: i + 1, id: cols[0], title: cols[1], status: cols[2], impl: cols.slice(3).join(' | ') });
  }
  return rows;
}

function validateMatrix(text, root = ROOT, opts = {}) {
  const rows = parseMatrix(text);
  const issues = [];
  const stats = { cited: 0, symbolOnly: 0, unimplemented: 0 };
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.id)) issues.push({ line: r.line, id: r.id, issue: '重复 R 行' });
    seen.add(r.id);
    const ok = r.status.startsWith('✅'), warn = r.status.startsWith('⚠'), no = r.status.startsWith('❌');
    if (!(ok || warn || no)) { issues.push({ line: r.line, id: r.id, issue: `非法状态：${r.status}` }); continue; }
    if (no) { stats.unimplemented++; continue; }
    if (!r.impl || r.impl === '—' || r.impl === '-') { issues.push({ line: r.line, id: r.id, issue: '实现位置为空' }); continue; }
    const refs = extractRefs(r.impl);
    const docIds = extractDocIds(r.impl);
    if (!refs.length && !docIds.length) {
      stats.symbolOnly++;
      if (opts.strictRefs && ok) issues.push({ line: r.line, id: r.id, issue: `实现位置无文件引用：${r.impl.slice(0, 60)}` });
      continue;
    }
    stats.cited++;
    let resolved = 0;
    const mirror = opts.mirror != null ? !!opts.mirror : process.env.GITHUB_REPOSITORY === MIRROR_REPO;
    for (const ref of refs) {
      if (resolveRef(ref, root)) resolved++;
      else if (mirror && MIRROR_EXCLUDED.has(ref)) resolved++;
      else if (ok) issues.push({ line: r.line, id: r.id, issue: `实现位置引用不存在：${ref}` });
    }
    for (const id of docIds) {
      if (resolveDocId(id, root)) resolved++;
      else if (ok) issues.push({ line: r.line, id: r.id, issue: `实现位置文档不存在：docs/${id}` });
    }
    if (warn && !resolved) issues.push({ line: r.line, id: r.id, issue: `⚠ 行无可解析引用：${r.impl.slice(0, 60)}` });
  }
  return { rows, issues, stats };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const fi = args.indexOf('--file');
  const text = fs.readFileSync(fi >= 0 && args[fi + 1] ? args[fi + 1] : DEFAULT_MATRIX, 'utf8');
  const { rows, issues, stats } = validateMatrix(text, ROOT, { strictRefs: args.includes('--strict') });
  if (args.includes('--json')) console.log(JSON.stringify({ rows: rows.length, stats, issues }, null, 2));
  else {
    for (const x of issues) console.error(`[matrix] line ${x.line} ${x.id}: ${x.issue}`);
    console.log(`[matrix] R 行 ${rows.length}；带引用 ${stats.cited}；仅符号 ${stats.symbolOnly}；未实现 ${stats.unimplemented}；问题 ${issues.length}${issues.length ? ' ✗' : ' ✓'}`);
  }
  if (issues.length) process.exit(1);
}

module.exports = { parseMatrix, validateMatrix, extractRefs, extractDocIds, resolveRef, resolveDocId, BASES, MIRROR_EXCLUDED, MIRROR_REPO };
