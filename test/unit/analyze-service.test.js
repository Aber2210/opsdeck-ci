/** [N48] 目录分析领域服务单测：scripts/analyze-service.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAnalyzeService } = require('../../scripts/analyze-service.js');

function mk() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-an-'));
  const svc = createAnalyzeService({ t: k => k });
  return { svc, tmp, cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
}
function dir(h, name, files = []) {
  const d = path.join(h.tmp, name);
  fs.mkdirSync(d, { recursive: true });
  for (const f of files) {
    const p = path.join(d, f.name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.content !== undefined ? f.content : '');
  }
  return d;
}

test('analyzeProject: 路径校验与不存在/非目录', async () => {
  const h = mk();
  try {
    for (const bad of [null, '', 123]) {
      const r = await h.svc.analyzeProject(bad);
      assert.equal(r.ok, false);
      assert.equal(r.message, 'an.emptyPath');
    }
    const r2 = await h.svc.analyzeProject(path.join(h.tmp, 'nope'));
    assert.equal(r2.ok, false);
    assert.equal(r2.message, 'an.noAccess');
    const file = path.join(h.tmp, 'f.txt'); fs.writeFileSync(file, 'x');
    const r3 = await h.svc.analyzeProject(file);
    assert.equal(r3.ok, false);
    assert.equal(r3.message, 'an.notDir');
  } finally { h.cleanup(); }
});

test('analyzeProject: Node 项目（安装/脚本/首脚本/坏 package.json/已装依赖）', async () => {
  const h = mk();
  try {
    let d = dir(h, 'node1', [
      { name: 'package.json', content: JSON.stringify({ name: 'app', scripts: { test: 't', dev: 'v' } }) },
      { name: '.git', content: '' },
    ]);
    let r = await h.svc.analyzeProject(d);
    assert.equal(r.ok, true);
    assert.equal(r.name, 'node1');
    assert.equal(r.type, 'node');
    assert.equal(r.pkgName, 'app');
    assert.deepEqual(r.scripts, ['test', 'dev']);
    assert.equal(r.hasGit, true);
    assert.equal(r.nodeModules, false);
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['npm install', 'npm run dev']);

    d = dir(h, 'node2', [{ name: 'package.json', content: JSON.stringify({ name: 'app', scripts: { lint: 'l', start: 's' } }) }, { name: 'node_modules', content: '' }]);
    r = await h.svc.analyzeProject(d);
    assert.equal(r.nodeModules, true);
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['npm run start']);

    d = dir(h, 'node3', [{ name: 'package.json', content: JSON.stringify({ scripts: { build: 'b', zip: 'z' } }) }]);
    r = await h.svc.analyzeProject(d);
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['npm install']);
    d = dir(h, 'node3b', [{ name: 'package.json', content: JSON.stringify({ scripts: { build: 'b', zip: 'z' } }) }, { name: 'node_modules', content: '' }]);
    r = await h.svc.analyzeProject(d);
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['npm run build']);

    d = dir(h, 'node4', [{ name: 'package.json', content: '{bad' }]);
    r = await h.svc.analyzeProject(d);
    assert.equal(r.type, 'node');
    assert.equal(r.message, 'an.pkgParseFail');
    assert.deepEqual(r.suggestedCommands, []);
  } finally { h.cleanup(); }
});

test('analyzeProject: Python/Go/Java/.NET/Docker/generic', async () => {
  const h = mk();
  try {
    let r = await h.svc.analyzeProject(dir(h, 'py1', [{ name: 'manage.py' }, { name: 'requirements.txt' }]));
    assert.equal(r.type, 'python');
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['pip install -r requirements.txt', 'python manage.py runserver']);

    r = await h.svc.analyzeProject(dir(h, 'py2', [{ name: 'app.py' }]));
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['python app.py']);
    r = await h.svc.analyzeProject(dir(h, 'py3', [{ name: 'main.py' }]));
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['python main.py']);
    r = await h.svc.analyzeProject(dir(h, 'py4', [{ name: 'tool.py' }]));
    assert.equal(r.type, 'python');
    assert.deepEqual(r.suggestedCommands, []);
    r = await h.svc.analyzeProject(dir(h, 'py5', [{ name: 'pyproject.toml' }]));
    assert.equal(r.type, 'python');

    r = await h.svc.analyzeProject(dir(h, 'go1', [{ name: 'go.mod' }]));
    assert.equal(r.type, 'go');
    assert.deepEqual(r.suggestedCommands, [{ name: 'go run .', cmd: 'go run .', cmdType: 'generic' }]);

    r = await h.svc.analyzeProject(dir(h, 'java1', [{ name: 'pom.xml' }]));
    assert.equal(r.type, 'java');
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['mvn exec:java']);
    r = await h.svc.analyzeProject(dir(h, 'java2', [{ name: 'build.gradle.kts' }]));
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['./gradlew run']);

    r = await h.svc.analyzeProject(dir(h, 'dn1', [{ name: 'App.sln' }]));
    assert.equal(r.type, 'dotnet');
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['dotnet run']);
    r = await h.svc.analyzeProject(dir(h, 'dn2', [{ name: 'X.CSPROJ' }]));
    assert.equal(r.type, 'dotnet');

    r = await h.svc.analyzeProject(dir(h, 'dk1', [{ name: 'compose.yaml' }]));
    assert.equal(r.type, 'docker');
    assert.deepEqual(r.suggestedCommands.map(c => c.cmd), ['docker compose up']);
    r = await h.svc.analyzeProject(dir(h, 'dk2', [{ name: 'Dockerfile' }]));
    assert.equal(r.type, 'docker');

    r = await h.svc.analyzeProject(dir(h, 'empty'));
    assert.equal(r.ok, true);
    assert.equal(r.type, 'generic');
    assert.deepEqual(r.suggestedCommands, []);
    assert.equal(r.name, 'empty');
  } finally { h.cleanup(); }
});
