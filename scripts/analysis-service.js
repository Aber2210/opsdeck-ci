/** [N36] 智能分析/LLM 对话领域服务（自 main.js 迁出）：会话缓存、上下文构建（含脱敏开关）、
 *  会话持久化、LLM 流式/非流式对话与诊断建议提案、会话重置。
 *  主进程状态/回调经 deps 注入：getDb()、ensureClusters(id)、logBuf、stripAnsi(s)、redactText(s)、
 *  sanitizeDeep(obj)、isValidServiceId(id)、t(key,params)、resolveEnvValue(v)、outboundOk(url)、
 *  extractLsmAction(text)、proposeAction(source,serviceId,action,args,reason)、send(ch,payload)、
 *  writeJsonAtomic(file,text)、analysisDir()。
 *  IPC 注册（analysis:get / analysis:llm / analysis:llmReset）仍留 main.js。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

function createAnalysisService(deps) {
  const { getDb, ensureClusters, logBuf, stripAnsi, redactText, sanitizeDeep, isValidServiceId, t,
    resolveEnvValue, outboundOk, extractLsmAction, proposeAction, send, writeJsonAtomic, analysisDir,
    fetchFn = (...a) => fetch(...a) } = deps;
  const llmSessions = new Map();   // serviceId -> [{role, content}]

  function buildLlmContext(svc) {
    const db = getDb();
    const red = ((db.settings || {}).llm || {}).redact !== false;
    const m = ensureClusters(svc.id);
    const clusters = [...m.values()].sort((a, b) => b.count - a.count).slice(0, 8);
    const recentErr = ((logBuf.get(svc.id) && logBuf.get(svc.id).toArray()) || []).filter(x => x.stream === 'stderr').slice(-30).map(x => stripAnsi(x.text)).join('\n');
    const cmdStr = (svc.commands || []).filter(c => c.enabled !== false).map(c => c.cmd).join(' && ');
    const R = s => red ? redactText(s) : String(s);
    return `你是本地开发服务的运维诊断助手。请根据以下信息回答：先给最可能根因（1-3 条+置信度），再给排查步骤与修复建议。用简体中文，简洁分点，不要编造日志中不存在的信息。
服务名：${svc.name}
类型：${svc.type}
启动命令：${R(cmdStr)}
错误聚类（按频次降序）：
${clusters.map((c, i) => `${i + 1}. [x${c.count}] ${R(c.sample.slice(0, 160))}`).join('\n') || '（无聚类错误）'}
最近 stderr：
${R(recentErr.slice(0, 4000)) || '（无）'}
如需修复动作，请在回答末尾单独输出一行 JSON（可选）：{"lsm_action":"restart-service|docker-restart|npm-install|kill-port","serviceId":"...","port":1234}`;
  }
  function llmFile(id) { return path.join(analysisDir(), id + '-chat.json'); }
  function llmLoad(id) {
    if (llmSessions.has(id)) return llmSessions.get(id);
    let h = [];
    try { h = JSON.parse(fs.readFileSync(llmFile(id), 'utf8')); if (!Array.isArray(h)) h = []; } catch {}
    llmSessions.set(id, h.filter(m => m && m.role && typeof m.content === 'string').slice(-12));
    return llmSessions.get(id);
  }
  function llmSave(id) { writeJsonAtomic(llmFile(id), JSON.stringify((llmSessions.get(id) || []).slice(-12))).catch(e => console.warn('[LSM] llm 会话保存失败:', e.message)); }
  async function llmChat(p) {
    const { serviceId, message } = sanitizeDeep(p) || {};
    const db = getDb();
    const svc = db.services.find(s => s.id === serviceId);
    const cfg = (db.settings || {}).llm || {};
    if (!svc) return { ok: false, error: t('err.svcNotFound') };
    if (!cfg.endpoint) return { ok: false, error: t('llm.errEndpoint') };
    const key = resolveEnvValue(cfg.apiKey || '');
    const isLocal = /localhost|127\.0\.0\.1/.test(String(cfg.endpoint));
    if (!key && !isLocal) return { ok: false, error: t('llm.errKey') };
    let hist = llmLoad(serviceId);
    const incoming = message ? String(message).slice(0, 4000) : null;
    while (hist.length >= 12) hist.shift();
    while (hist.length && hist.reduce((a, m) => a + m.content.length, 0) + (incoming ? incoming.length : 0) > 8000) hist.shift();
    if (incoming) hist.push({ role: 'user', content: incoming });
    const messages = [{ role: 'user', content: buildLlmContext(svc) }, ...hist];
    const wantStream = cfg.stream !== false;
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    if (!outboundOk(cfg.endpoint)) return { ok: false, error: t('err.llmUrlDenied') };   /* [R309]（校验前移：拒绝时不创建悬挂定时器） */
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), wantStream ? 120000 : 30000);
    try {
      const res = await fetchFn(cfg.endpoint, {
        method: 'POST', headers,
        body: JSON.stringify({ model: cfg.model || 'gpt-4o-mini', temperature: 0.2, messages, stream: wantStream }),
        signal: ctrl.signal,
      });
      clearTimeout(to);
      if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
      const ct = String(res.headers.get('content-type') || '');
      if (wantStream && res.body && ct.includes('text/event-stream')) {
        let full = '', buf = '';
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
              const delta = ((JSON.parse(data).choices || [{}])[0].delta || {}).content || '';
              if (delta) { full += delta; send('llm:chunk', { serviceId, delta }); }
            } catch {}
          }
        }
        if (!full) return { ok: false, error: t('llm.errResp') };
        hist.push({ role: 'assistant', content: full });
        llmSessions.set(serviceId, hist); llmSave(serviceId);
        const sug = extractLsmAction(full);
        if (sug) proposeAction('llm', sug.serviceId || serviceId, sug.action, { port: sug.port }, 'LLM 诊断建议').catch(() => {});
        return { ok: true, text: full, streamed: true };
      }
      const j = await res.json();
      const text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      if (!text) return { ok: false, error: t('llm.errResp') };
      hist.push({ role: 'assistant', content: String(text) });
      llmSessions.set(serviceId, hist); llmSave(serviceId);
      const sug = extractLsmAction(text);
      if (sug) proposeAction('llm', sug.serviceId || serviceId, sug.action, { port: sug.port }, 'LLM 诊断建议').catch(() => {});
      return { ok: true, text: String(text), streamed: false };
    } catch (e2) {
      clearTimeout(to);
      return { ok: false, error: e2.name === 'AbortError' ? t('llm.errTimeout') : e2.message };
    }
  }
  function llmReset(serviceId) {
    const id = String(serviceId || '');
    llmSessions.delete(id);
    /* [R3-A-02] id 守卫：llmFile 按 id 裸拼 analysis/<id>-chat.json，非法 id 可 ..\ 逃逸删 */
    if (isValidServiceId(id)) fsp.unlink(llmFile(id)).catch(() => {});
    return { ok: true };
  }

  function getClusters(serviceId) {     /* [N57] 聚类查询 IPC 迁出 main.js（含 [R3-A-02] id 守卫） */
    if (!isValidServiceId(serviceId)) return { ok: true, clusters: [] };
    const m = ensureClusters(String(serviceId));
    const clusters = [...m.values()].sort((a, b) => b.count - a.count).slice(0, 20);
    return { ok: true, clusters };
  }
  function registerIpc(ipcHandle) {     /* [N57] IPC 注册迁出 main.js */
    ipcHandle('analysis:get', (e, serviceId) => getClusters(serviceId));
    ipcHandle('analysis:llm', (e, p) => llmChat(p));
    ipcHandle('analysis:llmReset', (e, { serviceId }) => llmReset(serviceId));
  }

  return { llmSessions, buildLlmContext, llmFile, llmLoad, llmSave, llmChat, llmReset, getClusters, registerIpc };
}

module.exports = { createAnalysisService };
