#!/usr/bin/env node
/** [N106] 文档站断链门禁：校验 .vitepress 导航、站内 markdown 链接与仓库文档引用目标存在。 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SITE = path.join(ROOT, 'docs-site');

function extractNavLinks(configSrc) {
  return [...new Set([...String(configSrc || '').matchAll(/link:\s*'([^']+)'/g)].map(m => m[1]))];
}

function resolveTarget(link, fromFile, siteDir) {
  const clean = String(link || '').split(/[?#]/)[0].trim();
  if (!clean || /^(?:[a-z]+:)?\/\//i.test(clean) || /^mailto:/i.test(clean)) return { external: true };
  let p;
  if (clean.startsWith('/')) p = path.join(siteDir, clean);
  else p = path.resolve(path.dirname(fromFile), clean);
  try {
    let st = fs.statSync(p);
    if (st.isDirectory()) {
      const idx = path.join(p, 'index.md');
      if (fs.existsSync(idx)) return { path: idx, external: false };
      return { path: p, missing: true };
    }
    return { path: p, external: false };
  } catch {
    if (!path.extname(p) && fs.existsSync(p + '.md')) return { path: p + '.md', external: false };
    return { path: p, missing: true };
  }
}

function listMarkdown(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.vitepress') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listMarkdown(p, out);
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

function checkSite(siteDir = SITE) {
  const errors = [];
  /* [N121 R304] lsmctl 契约页与 COMMANDS 同源校验（仅站点根校验时执行，避免临时站点误报） */
  if (path.resolve(siteDir) === path.resolve(SITE)) {
    try {
      const { checkLsmctlDoc } = require('./gen-lsmctl-doc.js');
      const lr = checkLsmctlDoc(ROOT);
      if (!lr.ok) for (const x of lr.issues) errors.push('lsmctl 契约页不一致：' + x);
    } catch (e) { errors.push('lsmctl 契约页校验异常：' + e.message); }
  }
  const configFile = path.join(siteDir, '.vitepress', 'config.js');
  let links = 0;
  if (fs.existsSync(configFile)) {
    const nav = extractNavLinks(fs.readFileSync(configFile, 'utf8'));
    if (!nav.length) errors.push('config.js 无导航链接');
    for (const l of nav) {
      links++;
      const r = resolveTarget(l, configFile, siteDir);
      if (r.missing) errors.push(`导航断链 ${l}`);
    }
  } else errors.push('缺少 .vitepress/config.js');
  const files = fs.existsSync(siteDir) ? listMarkdown(siteDir) : [];
  if (!files.length) errors.push('docs-site 无 markdown 页面');
  for (const f of files) {
    const rel = path.relative(siteDir, f).replace(/\\/g, '/');
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    let inFence = false;
    for (const line of lines) {
      if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
      if (inFence || /^\s*<!--/.test(line)) continue;
      for (const m of line.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
        const target = m[1].trim();
        if (!target || target.startsWith('#')) continue;
        links++;
        const r = resolveTarget(target, f, siteDir);
        if (r.missing) errors.push(`断链 ${rel} → ${target}`);
      }
    }
  }
  return { files: files.length, links, errors };
}

if (require.main === module) {
  const { files, links, errors } = checkSite(SITE);
  for (const e of errors) console.error(`[docs-site] ${e}`);
  console.log(`[docs-site] 页面 ${files}；链接 ${links}；问题 ${errors.length}${errors.length ? ' ✗' : ' ✓'}`);
  if (errors.length) process.exit(1);
}

module.exports = { extractNavLinks, resolveTarget, checkSite };
