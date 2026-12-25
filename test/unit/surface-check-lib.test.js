/** [N125] 通道注册完整性自检与副作用文件单测：scripts/surface-check-lib.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { surfaceCheck, SURFACE_REQUIRED, SURFACE_E2E_REQUIRED } = require('../../scripts/surface-check-lib.js');

function mkDeps(handlers, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-surface-'));
  const errors = [];
  const exited = [];
  const deps = {
    handlers,
    e2e: false,
    userDataDir: () => dir,
    fs,
    path,
    console: { error: (...a) => errors.push(a.join(' ')) },
    exit: code => exited.push(code),
    now: () => 1234567890,
    ...extra,
  };
  return { deps, dir, errors, exited };
}

test('surfaceCheck：必需通道齐全 → ok 文件 + 不退出', () => {
  const handlers = new Set([...SURFACE_REQUIRED]);
  const { deps, dir, errors, exited } = mkDeps(handlers);
  const r = surfaceCheck(deps);
  assert.deepEqual(r, { ok: true, missing: [] });
  assert.deepEqual(errors, []);
  assert.deepEqual(exited, []);
  const body = JSON.parse(fs.readFileSync(path.join(dir, 'surface-check.ok'), 'utf8'));
  assert.deepEqual(body, { ok: true, missing: [], required: SURFACE_REQUIRED.length, handlers: SURFACE_REQUIRED.length, ts: 1234567890 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('surfaceCheck：非 E2E 缺失通道 → exit(1) 并记录缺失；E2E 追加通道入表且不退出', () => {
  const handlers = new Set(SURFACE_REQUIRED.filter(x => x !== 'quorum:review'));
  const a = mkDeps(handlers);
  const ra = surfaceCheck(a.deps);
  assert.equal(ra.ok, false);
  assert.deepEqual(ra.missing, ['quorum:review']);
  assert.deepEqual(a.exited, [1]);
  assert.match(a.errors[0], /通道缺失：quorum:review/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.dir, 'surface-check.ok'), 'utf8')).ok, false);
  fs.rmSync(a.dir, { recursive: true, force: true });

  const handlersE2E = new Set([...SURFACE_REQUIRED, ...SURFACE_E2E_REQUIRED]);
  const b = mkDeps(handlersE2E, { e2e: true });
  const rb = surfaceCheck(b.deps);
  assert.deepEqual(rb, { ok: true, missing: [] });
  assert.deepEqual(b.exited, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.dir, 'surface-check.ok'), 'utf8')).required, SURFACE_REQUIRED.length + SURFACE_E2E_REQUIRED.length);
  fs.rmSync(b.dir, { recursive: true, force: true });
});

test('surfaceCheck：写副作用文件失败仅记录错误，不抛出不额外退出', () => {
  const handlers = new Set(SURFACE_REQUIRED);
  const { deps, errors, exited } = mkDeps(handlers, {
    fs: { mkdirSync() { throw new Error('disk full'); }, writeFileSync() { throw new Error('unreachable'); } },
  });
  const r = surfaceCheck(deps);
  assert.deepEqual(r, { ok: true, missing: [] });
  assert.deepEqual(exited, []);
  assert.ok(errors[0].includes('写副作用文件失败：') && errors[0].includes('disk full'));
});
