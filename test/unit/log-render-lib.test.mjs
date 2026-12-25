/** [N66] 日志渲染/过滤库单测：src/js/components/log-render-lib.js */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogRenderLib } from '../../src/js/components/log-render-lib.js';

const ESC = String.fromCharCode(27);

function setup(overrides = {}) {
  const filter = Object.assign({ q: '', regex: false, stream: 'all', from: null, to: null }, overrides.filter || {});
  const panes = overrides.panes || [
    { tab: 'a', mode: 'log', lastKey: '', replay: null },
    { tab: 'b', mode: 'log', lastKey: '', replay: null },
  ];
  const foldOpen = new WeakMap();
  let focusPane = overrides.focusPane || 0;
  const lib = createLogRenderLib({
    stripAnsi: s => String(s).replace(new RegExp(ESC + '\\[[0-9;]*m', 'g'), ''),
    escapeRe: s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    fmtTime: ts => `@${ts}`,
    ansiToHtml: (text, opts) => {
      let out = String(text).replace(/</g, '&lt;').replace(/>/g, '&gt;');
      if (opts && opts.highlight) out = out.replace(opts.highlight, m => `<mark>${m}</mark>`);
      return out;
    },
    esc: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    t: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k,
    filter, foldOpen, panes, getFocusPane: () => focusPane,
  });
  return { lib, filter, panes, foldOpen, setFocus: v => { focusPane = v; } };
}

test('filterEntry/logLow: 时间窗/流/搜索/重放与焦点面板', () => {
  const { lib, filter, panes, setFocus } = setup();
  const e = { ts: 100, stream: 'stdout', text: 'Hello' };
  assert.equal(lib.filterEntry(e), true);
  filter.from = 101;
  assert.equal(lib.filterEntry(e), false);
  filter.from = null;
  filter.to = 99;
  assert.equal(lib.filterEntry(e), false);
  filter.to = null;
  filter.stream = 'stderr';
  assert.equal(lib.filterEntry(e), false);
  filter.stream = 'all';
  filter.q = 'hello';
  assert.equal(lib.filterEntry(e), true);
  filter.q = 'HELLO';
  assert.equal(lib.filterEntry(e), true);
  const colored = { ts: 100, stream: 'stdout', text: ESC + '[31mERR' + ESC + '[0m' };
  filter.q = 'err';
  assert.equal(lib.filterEntry(colored), true);
  assert.equal(lib.logLow(colored), 'err');

  filter.q = '';
  panes[0].replay = 100;
  assert.equal(lib.filterEntry(e), true);
  assert.equal(lib.filterEntry({ ts: 101, stream: 'stdout', text: 'x' }), false);
  setFocus(1);
  panes[1].replay = 50;
  assert.equal(lib.filterEntry(e), false);
  setFocus(0);
  assert.equal(lib.filterEntry(e), true);
});

test('buildItems/itemHtml/hlRegex: stderr 折叠、展开与高亮/转义', () => {
  const { lib, filter, foldOpen } = setup();
  const errs = [1, 2, 3, 4].map(ts => ({ ts, stream: 'stderr', text: 'e' + ts }));
  const seq = [{ ts: 0, stream: 'stdout', text: 'out' }, { ts: 5, stream: 'stdout', text: 'out2' }, ...errs, { ts: 9, stream: 'stdout', text: 'end' }];
  let items = lib.buildItems(seq, true);
  assert.equal(items.length, 4);
  assert.equal(items[2].fold.length, 4);
  const foldHtml = lib.itemHtml(items[2]);
  assert.ok(foldHtml.includes('class="fold-head" data-fold="1"'));
  assert.ok(foldHtml.includes('⚠ log.foldedN:{&quot;n&quot;:4}'));
  foldOpen.set(errs[0], true);
  items = lib.buildItems(seq, true);
  assert.equal(items.length, 7);
  assert.equal(items.some(x => x.fold), false);
  assert.equal(lib.buildItems(seq, false).some(x => x.fold), false);

  assert.ok(lib.itemHtml({ e: errs[0] }).includes('class="log-line err"'));
  assert.ok(lib.itemHtml({ e: errs[0] }).includes('<span class="log-ts">@1</span>'));
  assert.ok(lib.itemHtml({ e: { ts: 1, stream: 'system', text: 'sys' } }).includes('class="log-line sys"'));
  assert.ok(lib.itemHtml({ e: { ts: 1, stream: 'stdout', text: '<x>' } }).includes('&lt;x&gt;'));

  filter.q = 'e3';
  assert.equal(lib.hlRegex().source, 'e3');
  assert.ok(lib.itemHtml({ e: { ts: 3, stream: 'stderr', text: 'E3 ok' } }).includes('<mark>E3</mark>'));
  filter.q = '[';
  filter.regex = true;
  assert.equal(lib.hlRegex(), null);
  filter.q = 'a.b';
  filter.regex = false;
  assert.equal(lib.hlRegex().source, 'a\\.b');
});

test('pageKeyOf/noFilterNow: 内容锚点与过滤状态', () => {
  const { lib, filter, panes } = setup();
  assert.equal(lib.pageKeyOf(0, 'svc', [{ e: { ts: 123 } }]), '0|svc|123|');
  assert.equal(lib.pageKeyOf(1, 'svc', [{ fold: [{ ts: 77 }] }]), '1|svc|77|');
  assert.equal(lib.pageKeyOf(0, 'svc', []), '0|svc|0|');
  assert.equal(lib.noFilterNow(0), true);
  filter.q = 'x';
  assert.equal(lib.noFilterNow(0), false);
  filter.q = '';
  filter.stream = 'stderr';
  assert.equal(lib.noFilterNow(0), false);
  filter.stream = 'all';
  filter.from = 1;
  assert.equal(lib.noFilterNow(0), false);
  filter.from = null;
  filter.to = 2;
  assert.equal(lib.noFilterNow(0), false);
  filter.to = null;
  panes[0].replay = 5;
  assert.equal(lib.noFilterNow(0), false);
  panes[0].replay = null;
  assert.equal(lib.noFilterNow(0), true);
});

test('filterIdxsOffload/pageHtmls: 无 Worker 环境回退主线程', async () => {
  const { lib } = setup();
  const entries = Array.from({ length: 5 }, (_, i) => ({ ts: i, stream: 'stdout', text: 'line' + i }));
  assert.equal(lib.filterIdxsOffload(entries), null);
  const htmls = await lib.pageHtmls([{ e: entries[0] }, { fold: entries.slice(0, 4) }]);
  assert.equal(htmls.length, 2);
  assert.ok(htmls[0].includes('line0'));
  assert.ok(htmls[1].includes('fold-head'));
});
