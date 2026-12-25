/** [N103] IPC 来源校验单测：应用页 file URL（含 ws 查询）放行，其余来源/子 frame 拒绝 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const { normalizeFilePage, allowedPageUrl, isTrustedSender } = require('../../scripts/ipc-guard-lib.js');

const BASE = path.join(__dirname, '..', '..');
const PAGE = pathToFileURL(path.join(BASE, 'src', 'index.html')).href;
const OTHER = pathToFileURL(path.join(BASE, 'src', 'other.html')).href;

test('normalizeFilePage/allowedPageUrl: 仅 file: 页面并剥离 query/hash', () => {
  const allowed = allowedPageUrl(BASE);
  assert.equal(allowed, PAGE);
  assert.equal(normalizeFilePage(PAGE + '?ws=w%201#x'), PAGE);
  assert.equal(normalizeFilePage('https://example.com/'), null);
  assert.equal(normalizeFilePage('data:text/html,x'), null);
  assert.equal(normalizeFilePage('about:blank'), null);
  assert.equal(normalizeFilePage('not a url'), null);
  assert.equal(normalizeFilePage(''), null);
});

test('isTrustedSender: 主 frame 应用页放行；其余一律拒绝', () => {
  const allowed = allowedPageUrl(BASE);
  const mainFrame = { url: PAGE + '?ws=abc' };
  const sender = { mainFrame };
  const ev = (over = {}) => Object.assign({ sender, senderFrame: mainFrame }, over);
  assert.equal(isTrustedSender(ev(), allowed), true);
  assert.equal(isTrustedSender(ev({ senderFrame: { url: PAGE } }), allowed), false);   /* 子 frame */
  assert.equal(isTrustedSender(ev({ senderFrame: { url: 'https://evil.example/' } }), allowed), false);
  assert.equal(isTrustedSender(ev({ senderFrame: { url: OTHER } }), allowed), false);
  assert.equal(isTrustedSender(ev({ senderFrame: null }), allowed), false);
  assert.equal(isTrustedSender(ev({ sender: null }), allowed), false);
  assert.equal(isTrustedSender(null, allowed), false);
  assert.equal(isTrustedSender(ev(), 'https://example.com/'), false);
  assert.equal(isTrustedSender(ev(), ''), false);
  const noMain = { sender: {}, senderFrame: mainFrame };
  assert.equal(isTrustedSender(noMain, allowed), true);
});
