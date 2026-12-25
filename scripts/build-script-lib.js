/** [N30] 命令编排脚本生成（自 main.js 迁出）：bash/cmd/ps5/ps7 串联与并行语义，纯函数。
 *  opts.keepAlive 尾并行块追加 wait；opts.platform 可注入平台（默认 process.platform，供单测覆盖） */
function buildScript(cmds, kind, opts = {}) {
  const platform = opts.platform || process.platform;
  const items = cmds.filter(c => c && c.cmd && c.cmd.trim() && c.enabled !== false);
  if (!items.length) return '';
  if (kind === 'ps5' || kind === 'ps7') {
    const parts = [];
    let par = [];
    const flushPar = () => {
      if (!par.length) return;
      const file = platform === 'win32' ? 'cmd' : 'bash';
      const flag = platform === 'win32' ? '/c' : '-c';
      const vars = par.map((c, i) =>
        `$lsmp${i} = Start-Process -NoNewWindow -PassThru -FilePath "${file}" -ArgumentList '${flag}', '${c.replace(/'/g, "''")}'`).join('; ');
      parts.push(`${vars}; Wait-Process -Id ${par.map((_, i) => `$lsmp${i}.Id`).join(',')}`);
      par = [];
    };
    for (const c of items) { if (c.exec === 'parallel') par.push(c.cmd); else { flushPar(); parts.push(c.cmd); } }
    flushPar();
    const join = kind === 'ps7' ? (a, b) => `${a} && ${b}` : (a, b) => `${a}; ${b}`;
    return parts.reduce(join);
  }
  const wrap = c => kind === 'cmd' ? `start "" /b cmd /c "${c.replace(/"/g, '""')}"` : `(${c}) &`;
  let out = '';
  items.forEach((c, i) => {
    const piece = c.exec === 'parallel' ? wrap(c.cmd) : c.cmd;
    if (i === 0) { out = piece; return; }
    const prev = items[i - 1];
    /* [R3-A-03/B-02] 并行块后接串行的分隔：原空格把串行命令并入后台列表/首块 cmd /c 参数。
       bash：串行接并行块先 wait 等后台任务（成功后=wait 状态 &&；无论结果=wait; ）；
       并行接并行保持并发启动（bash 空格延续后台，[F2-04 邻接] 不引入序列化）。
       cmd：start /b 立即返回，无跨进程 wait，用独立 & 分隔各块（结构性修复，时序语义受限于 cmd）。 */
    const sep = prev.exec === 'parallel'
      ? (c.exec === 'parallel'
          ? (kind === 'cmd' ? ' & ' : ' ')
          : (kind === 'cmd' ? ' & ' : (c.exec === 'any' ? ' wait; ' : ' wait && ')))
      : prev.exec === 'any' ? (kind === 'cmd' ? ' & ' : '; ') : ' && ';
    out += sep + piece;
  });
  if (opts.keepAlive && items[items.length - 1].exec === 'parallel' && kind !== 'cmd') out += ' wait';
  return out;
}
module.exports = { buildScript };
