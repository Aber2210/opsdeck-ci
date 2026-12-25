/** [Q-07] ANSI 单源单测（node --test）：渲染端 ESM 库与 Node 侧剥离库奇偶校验 + 存量着色 bug 回归锁
 *  （原 ui.js/worker 控制字符预清洗含 \x1b，SGR 的 ESC 被先剥——着色从未生效）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ansiToHtml, stripAnsi, c256 } from '../../src/js/ansi-lib.js';
import { stripAnsi as stripNode } from '../../scripts/stripansi-lib.js';

const esc = String.fromCharCode(27);
const st = String.fromCharCode(92);

test('ansiToHtml: 256 色 + 粗体（着色 bug 回归锁）', () => {
  const html = ansiToHtml(esc + '[1;38;5;196mBoldRed' + esc + '[0m ok');
  assert.equal(html, '<span style="color:#ff0000;font-weight:600">BoldRed</span> ok');
});

test('ansiToHtml: RGB 24bit 与背景色', () => {
  const html = ansiToHtml(esc + '[38;2;12;34;56;48;2;255;0;0mX' + esc + '[0m');
  assert.ok(html.includes('color:rgb(12,34,56)'));
  assert.ok(html.includes('background:rgb(255,0,0)'));
});

test('ansiToHtml: 搜索高亮（作用于转义后文本，与既有调用语义一致）+ HTML 转义', () => {
  const html = ansiToHtml('a <b> c', { highlight: /b/g });
  assert.ok(html.includes('<mark>b</mark>'));
  assert.ok(html.includes('&lt;') && html.includes('&gt;'));   /* 原文尖括号仍被转义 */
});

test('ansiToHtml: 杂散 ESC 清除、OSC(BEL/ST) 剥离、CR 归一', () => {
  assert.equal(ansiToHtml(esc + ']0;title' + esc + st + 'ok'), 'ok');
  assert.equal(ansiToHtml('a' + esc + 'b'), 'ab');
  assert.equal(ansiToHtml('a\rb\nc'), 'a\nb\nc');
});

test('c256: 基本色/立方/灰阶', () => {
  assert.equal(c256(1), '#e06c75');
  assert.equal(c256(16), '#000000');
  assert.equal(c256(231), '#ffffff');
  assert.equal(c256(255), '#eeeeee');
});

test('奇偶校验: 渲染端与 Node 侧 stripAnsi 输出一致（语料）', () => {
  const corpus = [
    esc + '[31merr' + esc + '[0m: boom',
    esc + ']0;window title' + esc + st + 'text',
    esc + ']0;bell' + esc + 'text',
    esc + '[1mB' + esc + '[22mN' + esc + '[K',
    'plain\r\nCRLF\rLoneCR',
    '',
    null,
  ];
  for (const s of corpus) assert.equal(stripAnsi(s), stripNode(s));
});
