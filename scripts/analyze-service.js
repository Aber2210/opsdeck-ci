/** [N48] 目录分析领域服务（自 main.js 迁出）：
 *  根据目录内容识别项目类型（node/python/go/java/dotnet/docker）并给出建议命令。
 *  依赖注入：t()。IPC 注册仍留 main.js（P3 迁移）。 */
const fsp = require('fs/promises');
const path = require('path');

function createAnalyzeService(deps) {
  const { t } = deps;
  async function analyzeProject(dirPath) {
    const r = { ok: false, path: dirPath, name: '', type: 'generic', suggestedCommands: [], scripts: [], hasGit: false, nodeModules: false, message: '' };
    if (!dirPath || typeof dirPath !== 'string') { r.message = t('an.emptyPath'); return r; }
    let stat; try { stat = await fsp.stat(dirPath); } catch { r.message = t('an.noAccess'); return r; }
    if (!stat.isDirectory()) { r.message = t('an.notDir'); return r; }
    r.ok = true;
    r.name = path.basename(dirPath) || dirPath;
    let files = []; try { files = await fsp.readdir(dirPath); } catch {}
    const has = f => files.includes(f);
    const hasExt = ext => files.some(f => f.toLowerCase().endsWith(ext));
    r.hasGit = has('.git'); r.nodeModules = has('node_modules');
    if (has('package.json')) {
      r.type = 'node';
      try {
        const pkg = JSON.parse(await fsp.readFile(path.join(dirPath, 'package.json'), 'utf-8'));
        r.scripts = Object.keys(pkg.scripts || {}); r.pkgName = pkg.name || '';
        if (!r.nodeModules) r.suggestedCommands.push({ name: 'npm install', cmd: 'npm install', cmdType: 'npm' });
        for (const k of ['dev', 'start', 'serve', 'debug'])
          if (r.scripts.includes(k)) r.suggestedCommands.push({ name: `npm run ${k}`, cmd: `npm run ${k}`, cmdType: 'npm' });
        if (!r.suggestedCommands.length && r.scripts.length)
          r.suggestedCommands.push({ name: `npm run ${r.scripts[0]}`, cmd: `npm run ${r.scripts[0]}`, cmdType: 'npm' });
      } catch { r.message = t('an.pkgParseFail'); }
    } else if (has('requirements.txt') || has('pyproject.toml') || has('main.py') || has('app.py') || has('manage.py') || hasExt('.py')) {
      r.type = 'python';
      if (has('requirements.txt')) r.suggestedCommands.push({ name: 'pip install -r requirements.txt', cmd: 'pip install -r requirements.txt', cmdType: 'python' });
      if (has('manage.py')) r.suggestedCommands.push({ name: 'python manage.py runserver', cmd: 'python manage.py runserver', cmdType: 'python' });
      else if (has('app.py')) r.suggestedCommands.push({ name: 'python app.py', cmd: 'python app.py', cmdType: 'python' });
      else if (has('main.py')) r.suggestedCommands.push({ name: 'python main.py', cmd: 'python main.py', cmdType: 'python' });
    } else if (has('go.mod')) { r.type = 'go'; r.suggestedCommands.push({ name: 'go run .', cmd: 'go run .', cmdType: 'generic' }); }
    else if (has('pom.xml') || has('build.gradle') || has('build.gradle.kts')) {
      r.type = 'java'; const c = has('pom.xml') ? 'mvn exec:java' : './gradlew run';
      r.suggestedCommands.push({ name: c, cmd: c, cmdType: 'generic' });
    } else if (hasExt('.csproj') || hasExt('.sln')) { r.type = 'dotnet'; r.suggestedCommands.push({ name: 'dotnet run', cmd: 'dotnet run', cmdType: 'generic' }); }   /* [R3-B-04] .sln 走扩展名匹配 */
    else if (has('Dockerfile') || has('docker-compose.yml') || has('docker-compose.yaml') || has('compose.yaml')) {
      r.type = 'docker'; r.suggestedCommands.push({ name: 'docker compose up', cmd: 'docker compose up', cmdType: 'docker' });
    }
    return r;
  }
  function registerIpc(ipcHandle) {     /* [N55] IPC 注册迁出 main.js */
    ipcHandle('dir:analyze', (e, dirPath) => analyzeProject(dirPath));
  }
  return { analyzeProject, registerIpc };
}

module.exports = { createAnalyzeService };
