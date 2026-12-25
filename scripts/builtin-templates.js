/** [N67] 内置服务模板（自 main.js 外移，供模板库/从模板新建使用，数据原样不变） */
const BUILTIN_TEMPLATES = [
  { id: 'tpl-node', name: 'Node.js 开发服务', type: 'node',
    commands: [{ name: '安装依赖', cmd: 'npm install', cmdType: 'npm' }, { name: '开发', cmd: 'npm run dev', cmdType: 'npm' }],
    health: { type: 'http', port: 3000, path: '/' }, note: 'package.json scripts: dev' },
  { id: 'tpl-fastapi', name: 'Python FastAPI', type: 'python',
    commands: [{ name: '安装依赖', cmd: 'pip install fastapi uvicorn', cmdType: 'python' }, { name: '启动', cmd: 'uvicorn main:app --reload --port 8000', cmdType: 'python' }],
    health: { type: 'http', port: 8000, path: '/docs' }, note: '入口 main:app' },
  { id: 'tpl-flask', name: 'Python Flask', type: 'python',
    commands: [{ name: '启动', cmd: 'python app.py', cmdType: 'python' }],
    health: { type: 'http', port: 5000, path: '/' }, note: 'app.py 内含 app.run()' },
  { id: 'tpl-django', name: 'Python Django', type: 'python',
    commands: [{ name: '启动', cmd: 'python manage.py runserver', cmdType: 'python' }],
    health: { type: 'http', port: 8000, path: '/' }, note: '' },
  { id: 'tpl-go', name: 'Go 服务', type: 'go',
    commands: [{ name: '运行', cmd: 'go run .', cmdType: 'generic' }],
    health: { type: 'tcp', port: 8080, path: '/' }, note: '监听端口需与代码一致' },
  { id: 'tpl-docker', name: 'Docker Compose', type: 'docker',
    commands: [{ name: '启动', cmd: 'docker compose up', cmdType: 'docker' }],
    health: { type: 'none' }, note: 'compose.yaml 项目' },
];

module.exports = { BUILTIN_TEMPLATES };
