/** [v14.1] 私有 registry 授权与配额（服务端与冒烟共用）
 *  owners: { "<namespace>": ["<token>", ...] }；无归属 token → personal/<token前8> */
function namespaceOf(token) {
  const t = String(token || '');
  return 'personal/' + t.slice(0, 8);
}
function canPublish(namespace, owners, token) {
  if (!/^[a-z0-9][a-z0-9/_-]{0,40}$/i.test(String(namespace || ''))) return false;
  if (namespace.startsWith('personal/')) return namespace === namespaceOf(token);
  return ((owners || {})[namespace] || []).includes(String(token));
}
function quotaOk(plugins, maxPlugins, mb, maxMb) {
  return plugins <= maxPlugins && mb <= maxMb;
}
module.exports = { namespaceOf, canPublish, quotaOk };
