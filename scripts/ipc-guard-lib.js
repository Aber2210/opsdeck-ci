/** [N103] IPC 来源校验纯函数：仅允许主窗口加载的应用页（file://<app>/src/index.html，忽略 query/hash）调用 IPC。
 *  子 frame、外部 http(s)/data/about URL、缺失 senderFrame（已销毁/非窗口来源）一律拒绝。 */
const path = require('path');
const { pathToFileURL } = require('url');

function normalizeFilePage(u) {
  try {
    const url = new URL(String(u || ''));
    if (url.protocol !== 'file:') return null;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch { return null; }
}

function allowedPageUrl(baseDir) {
  return pathToFileURL(path.join(baseDir, 'src', 'index.html')).href;
}

function isTrustedSender(event, allowedUrl) {
  try {
    const sender = event && event.sender;
    const frame = event && event.senderFrame;
    if (!sender || !frame) return false;
    if (sender.mainFrame && frame !== sender.mainFrame) return false;
    const want = normalizeFilePage(allowedUrl);
    if (!want) return false;
    return normalizeFilePage(frame.url) === want;
  } catch { return false; }
}

module.exports = { normalizeFilePage, allowedPageUrl, isTrustedSender };
