// test/e2e/electron.spec.js —— Playwright Electron 驱动（LSM_E2E=1）
/* [v15.0.1 修复] test/expect 仅由 @playwright/test 导出——原从 playwright 包解构恒为 undefined，
   e2e 此前一次都没有真正跑起来过（TypeError: test is not a function → No tests found） */
const { test, expect, _electron } = require('@playwright/test');
const path = require('path'), os = require('os'), fs = require('fs');
const net = require('net');
const { waitSwControl } = require('./pwa-helpers.js');   /* [N127 R272/R276] PWA SW 控制等待 */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
/* E2E 每次启动都是全新临时 userData → 空库首启向导必弹，先跳过再继续交互 */
async function dismissWizard(win) {
  const skipBtn = win.locator('#modalLayer [data-wact="skip"]');
  await expect(skipBtn).toBeVisible();
  await skipBtn.click();
  await expect(win.locator('#modalLayer.open')).toHaveCount(0);
}
/* [N113 R271] Web API 前置断言推广：安全上下文在 Electron 渲染进程必须是 true（file:// 安全源） */
async function assertSecureContext(win) {
  const ok = await win.evaluate(() => typeof window.isSecureContext === 'boolean' && window.isSecureContext);
  expect(ok).toBe(true);
}
test('应用启动、导航与命令面板', async () => {
  const app = await _electron.launch({ args: [path.join(__dirname, '..', '..'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1' } });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await assertSecureContext(win);
  await expect(win.locator('.brand-name')).toBeVisible();
  /* [v15.0.1] 首启向导是真实用户路径：空库启动必然弹出，先跳过再导航 */
  await dismissWizard(win);
  for (const view of ['dashboard', 'depgraph', 'fed', 'terminals', 'settings', 'services']) {
    await win.click(`.nav-item[data-view="${view}"]`);
    await expect(win.locator(`.nav-item[data-view="${view}"]`)).toHaveClass(/active/);
  }
  /* [N121 R290/E-06] 渲染 DOM 基准：3 次采样各 100 次全量渲染取 p50，断言 ≤ render-budget.json，并归档样本供 calibrate / gen-perf-report 使用 */
  const budgetFile = path.join(__dirname, '..', '..', 'test', 'e2e', 'render-budget.json');
  let renderBudget = 200;
  try { renderBudget = Number(JSON.parse(fs.readFileSync(budgetFile, 'utf8')).budget) || 200; } catch {}
  const renderSamples = [];
  for (let s = 0; s < 3; s++) {
    renderSamples.push(await win.evaluate(async () => {
      const t0 = globalThis.performance.now();
      for (let i = 0; i < 100; i++) window.__lsmRender();   /* 均摊：100 次全量渲染取均值（页面计时器 100µs 步进，单次会塌缩为 0） */
      return (globalThis.performance.now() - t0) / 100;
    }));
  }
  const renderMs = [...renderSamples].sort((a, b) => a - b)[1];
  expect(renderMs).toBeLessThanOrEqual(renderBudget);
  fs.mkdirSync(path.join(__dirname, '..', '..', 'test-results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', '..', 'test-results', 'render-last.json'),
    JSON.stringify({ ms: renderMs, samples: renderSamples, budget: renderBudget, ts: Date.now(), sample: 'services render p50' }));
  await win.keyboard.press('Control+k');
  await expect(win.locator('#palette')).toBeVisible();
  await win.keyboard.press('Escape');
  await app.close();
});
test('e2e 种子创建服务并出现在卡片', async () => {
  const app = await _electron.launch({ args: [path.join(__dirname, '..', '..', 'main.js'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1' } });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  await assertSecureContext(win);
  await dismissWizard(win);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-'));
  await win.evaluate(async ({ dir }) => {
    const r = await window.api.e2eSeed({ name: 'e2e-svc', path: dir });
    if (!r.ok) throw new Error(r.error);
    await window.__lsmReload();
  }, { dir });
  await win.click('.nav-item[data-view="services"]');
  await expect(win.locator('.card', { hasText: 'e2e-svc' })).toBeVisible();
  /* 编辑器抽屉 */
  await win.locator('.card', { hasText: 'e2e-svc' }).locator('[data-action="edit"]').click();
  await expect(win.locator('.drawer')).toBeVisible();
  await win.locator('.drawer [data-dact="close"]').click();
  /* 自检弹窗（设置页）：标题随 system 语言（zh-CN/en）变化，CI runner 常见 en-US */
  await win.click('.nav-item[data-view="settings"]');
  /* [N74] 模板闭合回归：所有 settings-section 必须是 .settings-page 直接子节点且不被 .settings-row 吞并 */
  const settingsTree = await win.evaluate(() => {
    const page = document.querySelector('.settings-page');
    if (!page) return null;
    const sections = [...document.querySelectorAll('.settings-section')];
    return { total: sections.length, direct: sections.filter(s => s.parentElement === page).length, nestedInRow: sections.filter(s => s.closest('.settings-row')).length };
  });
  expect(settingsTree).not.toBeNull();
  expect(settingsTree.total).toBeGreaterThan(0);
  expect(settingsTree.direct).toBe(settingsTree.total);
  expect(settingsTree.nestedInRow).toBe(0);
  /* [N63 R268/R280] 镜像巡检 UI 可见（选择器与文案语言无关） */
  await expect(win.locator('[data-settings="market.mirrors"]')).toBeVisible();
  await expect(win.locator('label.switch:has([data-settings="market.watch"])')).toBeVisible();
  await expect(win.locator('[data-action="market-mirror-check"]')).toBeVisible();
  await expect(win.locator('[data-action="market-quarantine-refresh"]')).toBeVisible();
  await win.click('[data-action="selfcheck"]');
  await expect(win.locator('.modal', { hasText: /环境自检|Environment Self-check/ })).toBeVisible();
  await app.close();
});

/* [N127 R272/R276] PWA 离线队列端到端 + 批量审批（headless CI 兼容）：
   主 Electron 应用起 LAN 服务（固定 hex token/PIN/ops），第二个最小 Electron 壳加载 PWA 页
   （复用 Electron 自带 Chromium，不依赖 Playwright 额外浏览器安装）：
   停用 LAN 服务模拟断网 POST api/agent → SW 入队 202 + IndexedDB lsm-ops-queue 条目 → 恢复在线 drain 清空且服务端置 rejected；
   再验证单条两击确认与“全部批准”批量批准（prune-logs 安全动作）。 */
test('PWA 离线队列与 headless 批量审批', async () => {
  test.setTimeout(150000);
  const port = await getFreePort();
  const token = 'e2e0abc12345';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-e2e-pwa-'));
  const app = await _electron.launch({ args: [path.join(__dirname, '..', '..'), '--e2e'],
    env: { ...process.env, LSM_E2E: '1' } });
  let pwaApp;
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState('domcontentloaded');
    const seeded = await win.evaluate(async ({ port, token, dir }) => {
      const settings = await window.api.saveSettings({ lan: { enabled: true, port, token, ops: true, https: false, rpIdMode: 'ip' } });
      const pin = await window.api.lanSetPin('1234');
      const svc = await window.api.e2eSeed({ name: 'pwa-svc', path: dir });
      const props = await window.api.e2eSeedProposals({ n: 6, action: 'prune-logs' });
      const list = await window.api.agentProposals();
      return { settingsOk: !!(settings && settings.ok), pin, svc, props,
        pending: (Array.isArray(list) ? list : []).filter(p => p.status === 'pending').map(p => p.id) };
    }, { port, token, dir });
    expect(seeded.settingsOk).toBe(true);
    expect(seeded.pin.ok).toBe(true);
    expect(seeded.svc.ok).toBe(true);
    expect(seeded.props.n).toBe(6);
    expect(seeded.pending.length).toBe(6);
    const base = `http://127.0.0.1:${port}/t/${token}/`;
    await expect.poll(async () => {
      try { const r = await fetch(base + 'api/status'); return r.status; } catch { return 0; }
    }, { timeout: 15000 }).toBe(200);

    pwaApp = await _electron.launch({ args: [path.join(__dirname, 'pwa-window-main.js')],
      env: { ...process.env, LSM_E2E: '1', LSM_E2E_PWA_URL: base, LSM_E2E_PWA_DATA: path.join(dir, 'pwa-userdata') } });
    const page = await pwaApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    const sw = await waitSwControl(page);
    expect(sw.ok).toBe(true);
    await page.waitForFunction(() => Array.isArray(window.PENDING_IDS) && window.PENDING_IDS.length === 6);

    const queueItems = () => page.evaluate(() => new Promise((res, rej) => {
      const r = globalThis.indexedDB.open('lsm-ops-queue', 1);
      r.onupgradeneeded = () => { try { r.result.createObjectStore('ops', { autoIncrement: true }); } catch { /* 已存在 */ } };
      r.onsuccess = () => {
        try {
          const db = r.result;
          const g = db.transaction('ops', 'readonly').objectStore('ops').getAll();
          g.onsuccess = () => res(g.result || []);
          g.onerror = () => rej(g.error);
        } catch (e) { rej(e); }
      };
      r.onerror = () => rej(r.error);
    }));

    /* 离线（LAN 服务停用模拟网络不可达）：POST api/agent 由 SW 入队（202 queued + IndexedDB 条目） */
    const lanUp = async () => {
      try { const r = await fetch(base + 'api/status'); return r.status; } catch { return 0; }
    };
    await win.evaluate(() => window.api.saveSettings({ lan: { enabled: false } }));
    await expect.poll(lanUp, { timeout: 10000 }).toBe(0);
    const targetId = seeded.pending[0];
    const offRes = await page.evaluate(async (id) => {
      const r = await fetch('api/agent', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, approve: false, confirm: true, pin: '1234' }) });
      return { status: r.status, body: await r.json() };
    }, targetId);
    expect(offRes.status).toBe(202);
    expect(offRes.body).toEqual({ ok: false, queued: true });
    await expect.poll(async () => (await queueItems()).length, { timeout: 10000 }).toBe(1);
    const queued = (await queueItems())[0];
    expect(queued.url).toBe('api/agent');
    expect(queued.body.id).toBe(targetId);

    /* 恢复在线 + drain：队列清空，服务端拒绝该提案（状态 rejected，待审批不再包含） */
    await win.evaluate(({ port, token }) => window.api.saveSettings({ lan: { enabled: true, port, token, ops: true } }), { port, token });
    await expect.poll(lanUp, { timeout: 15000 }).toBe(200);
    await page.evaluate(() => { const c = globalThis.navigator.serviceWorker.controller; if (c) c.postMessage({ type: 'drain' }); });
    await expect.poll(async () => (await queueItems()).length, { timeout: 15000 }).toBe(0);
    await expect.poll(async () => win.evaluate(async (id) => {
      const list = await window.api.agentProposals();
      const it = (Array.isArray(list) ? list : []).find(p => p.id === id);
      return it ? it.status : 'gone';
    }, targetId), { timeout: 15000 }).toBe('rejected');
    await expect.poll(() => page.evaluate(() => window.PENDING_IDS.length), { timeout: 10000 }).toBe(5);

    /* 单条两击确认（arm → confirm）→ 待审批 5→4；随后“全部批准”两击清空 */
    await page.fill('#lanPin', '1234');
    const firstBtn = page.locator('#props [data-pa="ok"]').first();
    await expect(firstBtn).toBeVisible();
    await firstBtn.click();
    await firstBtn.click();
    await expect.poll(() => page.evaluate(() => window.PENDING_IDS.length), { timeout: 10000 }).toBe(4);
    const batchBtn = page.locator('#approveAllBtn');
    await expect(batchBtn).toBeVisible();
    await batchBtn.click();
    await batchBtn.click();
    await expect.poll(() => page.evaluate(() => window.PENDING_IDS.length), { timeout: 15000 }).toBe(0);
    await expect.poll(async () => win.evaluate(async () => {
      const list = await window.api.agentProposals();
      return (Array.isArray(list) ? list : []).filter(p => p.status === 'pending').length;
    }), { timeout: 10000 }).toBe(0);
  } finally {
    try { if (pwaApp) await pwaApp.close(); } catch {}
    try { await app.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
