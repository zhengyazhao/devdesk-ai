import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'server/index.mjs');

function moduleUrl(relPath) {
  return `${pathToFileURL(path.join(REPO_ROOT, relPath)).href}?t=${Date.now()}-${Math.random()}`;
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function httpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startTempServer({ port, homeDir, seedState = null, seedConfig = null }) {
  fs.mkdirSync(path.join(homeDir, 'worktrees'), { recursive: true });
  if (seedConfig) {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify(seedConfig, null, 2), { mode: 0o600 });
  }
  if (seedState) {
    fs.writeFileSync(path.join(homeDir, 'state.json'), JSON.stringify(seedState, null, 2), { mode: 0o600 });
  }
  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    env: { ...process.env, PORT: String(port), DEVDESK_HOME: homeDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let started = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await httpRequest({ port, reqPath: '/api/health' });
      if (r.status === 200) {
        started = true;
        break;
      }
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(started, 'temp server failed to start');

  const htmlRes = await httpRequest({ port, reqPath: '/' });
  const m = htmlRes.body.match(/<meta\s+name="devdesk-csrf"\s+content="([^"]+)"/);
  assert.ok(m, 'CSRF meta tag missing from index.html');
  return {
    proc,
    token: m[1],
    stop: () =>
      new Promise((resolve) => {
        proc.once('exit', () => resolve());
        proc.kill('SIGTERM');
      }),
  };
}

test('HTTP 安全边界：Host / Origin / CSRF / Content-Type / 路径穿越 / 字段白名单与去重', async () => {
  const homeDir = makeTempDir('dd-sec-');
  const port = 3911;
  const srv = await startTempServer({ port, homeDir });
  try {
    const h = await httpRequest({ port, reqPath: '/api/health' });
    assert.equal(h.status, 200);
    assert.equal(JSON.parse(h.body).port, port);

    // 非法 Host 与错误端口（含 :80）返回 403
    const badHost = await httpRequest({ port, reqPath: '/api/health', headers: { Host: 'evil.example:3911' } });
    assert.equal(badHost.status, 403);
    const badPort80 = await httpRequest({ port, reqPath: '/api/health', headers: { Host: '127.0.0.1:80' } });
    assert.equal(badPort80.status, 403);

    // 跨站 Origin 访问 GET /api/state 返回 403
    const badOriginGet = await httpRequest({
      port,
      reqPath: '/api/state',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(badOriginGet.status, 403);

    // 缺失 / 错误 CSRF Token 调写接口返回 403
    const noTok = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/sync',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noTok.status, 403);

    const wrongTok = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/sync',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': 'wrong-token' },
      body: '{}',
    });
    assert.equal(wrongTok.status, 403);

    // 非法 Content-Type（含 application/jsonfoo）返回 415
    const badCt = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/sync',
      headers: { 'Content-Type': 'application/jsonfoo', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(badCt.status, 415);

    // PUT /api/config 清洗多余字段、去重重复 repo id 并保留 testCommand
    const putCfg = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({
        repos: [
          {
            id: 'repo-1',
            name: 'demo1',
            path: homeDir,
            baseBranch: 'main',
            prPlatform: 'azure',
            testCommand: 'npm test',
            isDefault: true,
            evilField: 'should-be-dropped',
          },
          {
            id: 'repo-1',
            name: 'demo2-dup',
            path: homeDir,
            baseBranch: 'main',
            prPlatform: 'azure',
          },
          { id: 'sandbox-demo', name: 'bad', path: '/tmp', isSandbox: true },
        ],
      }),
    });
    assert.equal(putCfg.status, 200);
    const saved = JSON.parse(putCfg.body).config;
    assert.equal(saved.repos.length, 2);
    assert.notEqual(saved.repos[0].id, saved.repos[1].id);
    assert.equal(saved.repos[0].testCommand, 'npm test');
    assert.equal('evilField' in saved.repos[0], false);

    // 静态路径穿越返回 404/403
    const trav = await httpRequest({ port, reqPath: '/../package.json' });
    assert.ok(trav.status === 404 || trav.status === 403);
  } finally {
    await srv.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('授权指纹强绑定、运行中 409 互斥、空 UserID 拒绝拉全员', async () => {
  const root = makeTempDir('dd-auth-');
  const homeDir = path.join(root, 'home');
  const repoA = path.join(root, 'repoA');
  const repoB = path.join(root, 'repoB');
  const slowCli = path.join(root, 'slow-cli.sh');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  writeExecutable(slowCli, '#!/bin/sh\nsleep 5\necho "done"\n');

  const port = 3912;
  const seedConfig = {
    port,
    defaultEngine: 'codex',
    engines: { codex: slowCli, agy: slowCli },
    repos: [
      { id: 'r-a', name: 'repoA', path: repoA, baseBranch: 'main', prPlatform: 'azure', testCommand: '', isDefault: true },
      { id: 'r-b', name: 'repoB', path: repoB, baseBranch: 'main', prPlatform: 'azure', testCommand: '', isDefault: false },
    ],
    dingtalk: { clientId: 'cid', clientSecret: 'sec', processCodes: ['P1'], approverUserId: '', onlyMyPendingTask: true },
    azure: { organization: '', project: '', team: '', prMode: 'sandbox' },
  };
  const fpA = `r-a|${path.resolve(repoA)}|main|azure`;
  const seedState = {
    nextSeq: 1001,
    sprint: null,
    logs: [],
    tasks: [
      {
        id: 'T-1',
        source: 'dingtalk',
        status: 'plan_ready',
        inInbox: true,
        title: '测试同ID改路径失效',
        summary: 'desc',
        repoId: 'r-a',
        analyzedRepoId: 'r-a',
        analyzedRepoFingerprint: fpA,
        analysisReady: true,
        analysis: { headline: 'ok', facts: [] },
        plan: ['step1'],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      },
      {
        id: 'T-LIVE',
        source: 'dingtalk',
        status: 'pending_analysis',
        inInbox: true,
        title: '实时运行中互斥测试',
        summary: 'desc',
        repoId: 'r-a',
        plan: [],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      },
      {
        id: 'T-RESTART',
        source: 'dingtalk',
        status: 'running',
        activeRunId: 'run-old',
        inInbox: true,
        title: '重启中断保护测试',
        summary: 'desc',
        repoId: 'r-a',
        plan: [],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      },
    ],
  };
  const srv = await startTempServer({ port, homeDir, seedConfig, seedState });
  try {
    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };

    // 1. 保留相同 ID 但把 repoA 路径改成 repoB -> 旧指纹失效，develop 必须返回 403
    await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: hdrs,
      body: JSON.stringify({
        repos: [
          { id: 'r-a', name: 'repoA', path: repoB, baseBranch: 'main', prPlatform: 'azure', isDefault: true },
          { id: 'r-b', name: 'repoB', path: repoB, baseBranch: 'main', prPlatform: 'azure', isDefault: false },
        ],
      }),
    });
    const devStaleFp = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-1/authorize',
      headers: hdrs,
      body: JSON.stringify({ mode: 'develop', repoId: 'r-a' }),
    });
    assert.equal(devStaleFp.status, 403);

    // 2. 切换仓库 -> 旧分析及 PR/branch 全部清空
    const chRepo = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-1/repo',
      headers: hdrs,
      body: JSON.stringify({ repoId: 'r-b' }),
    });
    assert.equal(chRepo.status, 200);
    const t1 = JSON.parse(chRepo.body).task;
    assert.equal(t1.analysisReady, false);
    assert.equal(t1.analyzedRepoFingerprint, null);
    assert.equal(t1.status, 'pending_analysis');

    // 3. 重启中断保护生效
    const stRes = await httpRequest({ port, reqPath: '/api/state' });
    const tRestart = JSON.parse(stRes.body).tasks.find((x) => x.id === 'T-RESTART');
    assert.notEqual(tRestart.status, 'running');

    // 4. 真实拉起挂起任务 -> 并发调用 correct / repo 均必须返回 409 -> stop 干净退出
    const startRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-LIVE/authorize',
      headers: hdrs,
      body: JSON.stringify({ mode: 'analyze', engine: 'codex', repoId: 'r-a' }),
    });
    assert.equal(startRes.status, 200);

    const correct409 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-LIVE/correct',
      headers: hdrs,
      body: JSON.stringify({ feedback: '并发测试纠正' }),
    });
    assert.equal(correct409.status, 409);

    const repo409 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-LIVE/repo',
      headers: hdrs,
      body: JSON.stringify({ repoId: 'r-b' }),
    });
    assert.equal(repo409.status, 409);

    const stopRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-LIVE/stop',
      headers: hdrs,
      body: '{}',
    });
    assert.equal(stopRes.status, 200);

    // 5. 钉钉 onlyMyPendingTask=true 但无 approverUserId -> 拒绝拉全员单
    const dtSync = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/sync',
      headers: hdrs,
      body: '{}',
    });
    assert.equal(dtSync.status, 400);
    assert.match(JSON.parse(dtSync.body).error, /UserID/);
  } finally {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('持久化损坏保护：config.json 与 state.json 隔离备份且权限 0600', async () => {
  const homeDir = makeTempDir('dd-corrupt-');
  const prevHome = process.env.DEVDESK_HOME;
  process.env.DEVDESK_HOME = homeDir;
  try {
    fs.writeFileSync(path.join(homeDir, 'config.json'), '{bad json', 'utf8');
    fs.writeFileSync(path.join(homeDir, 'state.json'), '[broken', 'utf8');
    const store = await import(moduleUrl('server/store.mjs'));
    const cfg = store.loadConfig();
    const st = store.loadState(() => ({ nextSeq: 1, sprint: null, tasks: [], logs: [] }));
    assert.ok(cfg.port);
    assert.deepEqual(st.tasks, []);

    const files = fs.readdirSync(homeDir);
    const cfgBak = files.find((f) => f.startsWith('config.json.corrupt-') && f.endsWith('.bak'));
    const stBak = files.find((f) => f.startsWith('state.json.corrupt-') && f.endsWith('.bak'));
    assert.ok(cfgBak);
    assert.ok(stBak);
    assert.equal(fs.readFileSync(path.join(homeDir, cfgBak), 'utf8'), '{bad json');
    assert.equal(fs.readFileSync(path.join(homeDir, stBak), 'utf8'), '[broken');
    assert.equal(fs.statSync(path.join(homeDir, cfgBak)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(homeDir, stBak)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(homeDir, 'config.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(homeDir, 'state.json')).mode & 0o777, 0o600);
  } finally {
    if (prevHome === undefined) delete process.env.DEVDESK_HOME;
    else process.env.DEVDESK_HOME = prevHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('测试门禁 + 非 Azure 远端 0 Push + 失败保留 worktree + 越界清理拒绝', async () => {
  const root = makeTempDir('dd-run-');
  const homeDir = path.join(root, 'home');
  const bareDir = path.join(root, 'remote.git');
  const repoDir = path.join(root, 'repo');
  const outsideDir = path.join(root, 'outside-do-not-delete');
  const fakeCodex = path.join(root, 'fake-codex.sh');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  git(root, ['init', '--bare', bareDir]);
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Tester']);
  git(repoDir, ['config', 'user.email', 'tester@example.com']);
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n', 'utf8');
  git(repoDir, ['add', 'app.txt']);
  git(repoDir, ['commit', '-m', 'init']);
  git(repoDir, ['remote', 'add', 'origin', bareDir]);
  git(repoDir, ['push', '-u', 'origin', 'main']);

  writeExecutable(
    fakeCodex,
    `#!/bin/sh\necho "updated-by-fake-codex" >> app.txt\necho "changed app.txt"\n`
  );

  const prevHome = process.env.DEVDESK_HOME;
  process.env.DEVDESK_HOME = homeDir;
  try {
    const runner = await import(moduleUrl('server/runner.mjs'));
    const repoObj = (testCommand) => ({
      id: 'r1',
      name: 'repo',
      path: repoDir,
      baseBranch: 'main',
      prPlatform: 'azure',
      testCommand,
      isDefault: true,
    });

    const makeRun = async (taskId, testCommand, prMode) => {
      const repo = repoObj(testCommand);
      const task = {
        id: taskId,
        title: `Test ${taskId}`,
        summary: 'summary',
        repoId: 'r1',
        analyzedRepoId: 'r1',
        analyzedRepoFingerprint: runner.getRepoFingerprint(repo),
        analysisReady: true,
        plan: ['edit app.txt'],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      };
      const state = { nextSeq: 100, tasks: [task], logs: [] };
      const cfg = {
        engines: { codex: fakeCodex, agy: fakeCodex },
        repos: [repo],
        azure: { prMode },
      };
      const res = runner.startTaskRun({
        task,
        mode: 'develop',
        engine: 'codex',
        getState: () => state,
        getConfig: () => cfg,
        persist: () => {},
        emit: () => {},
      });
      assert.equal(res.ok, true);
      for (let i = 0; i < 80; i++) {
        if (task.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.notEqual(task.status, 'running');
      return { task, runner };
    };

    // 场景 A：测试失败 -> 阻断 commit/push + 保留 failedWorktreePath
    const a = await makeRun('FAIL-1', 'exit 1', 'auto');
    assert.equal(a.task.status, 'failed');
    assert.ok(a.task.failedWorktreePath && fs.existsSync(a.task.failedWorktreePath));
    assert.deepEqual(git(bareDir, ['branch', '--list']).split('\n').map((s) => s.trim()).filter(Boolean), ['* main']);
    await a.runner.cleanupTaskWorktree(a.task);
    assert.equal(a.task.failedWorktreePath, null);

    // 场景 B：即使 prMode='auto' 且 prPlatform='azure'，非 Azure origin 也绝不 push
    const b = await makeRun('NONAZ-1', 'exit 0', 'auto');
    assert.equal(b.task.status, 'pending_review');
    assert.equal(b.task.pr?.isSimulated, true);
    assert.equal(b.task.pr?.status, 'Local');
    assert.match(b.task.pr?.diff || '', /updated-by-fake-codex/);
    assert.deepEqual(git(bareDir, ['branch', '--list']).split('\n').map((s) => s.trim()).filter(Boolean), ['* main']);

    // 场景 C：cleanupTaskWorktree 拒绝删除 WORKTREES_DIR 之外的目录
    const outsideTask = { failedWorktreePath: outsideDir };
    await runner.cleanupTaskWorktree(outsideTask);
    assert.ok(fs.existsSync(outsideDir), 'outside dir must not be deleted');
  } finally {
    if (prevHome === undefined) delete process.env.DEVDESK_HOME;
    else process.env.DEVDESK_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Azure 自定义列 PATCH 失败返回 502 错误（不吞错）', async () => {
  const root = makeTempDir('dd-az-');
  const fakeBin = path.join(root, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
if [ "$1" = "devops" ] && [ "$2" = "configure" ]; then
  echo "organization = https://dev.azure.com/demo"
  echo "project = DemoProj"
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "work-item" ] && [ "$3" = "update" ]; then
  echo '{"id":123,"fields":{"System.State":"In Progress"}}'
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "invoke" ]; then
  echo "simulated PATCH failure" >&2
  exit 1
fi
exit 0
`
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  try {
    const az = await import(moduleUrl('server/azure.mjs'));
    await assert.rejects(
      () =>
        az.updateAzureWorkItemState({
          workItemId: 123,
          workItemType: 'Task',
          column: '进行中',
          team: 'Core Team',
          iterationId: 'iter-1',
        }),
      (err) => {
        assert.equal(err.statusCode, 502);
        assert.match(err.message, /自定义列移至/);
        return true;
      }
    );
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runner.mjs 不再放行危险的 command(git -C) 白名单', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/runner.mjs'), 'utf8');
  assert.equal(src.includes("'command(git -C)'"), false);
});

test('钉钉原单已办结/离岗/撤销自动归档与运行中保护', async () => {
  const { DingTalkStreamClient } = await import(moduleUrl('server/dingtalk.mjs'));

  const detailMap = {
    'inst-completed-inbox': {
      title: '张三提交的需求工单',
      processCode: 'PROC-1',
      status: 'COMPLETED',
      result: 'agree',
      formComponentValues: [{ name: '需求标题', value: '收件箱已通过工单' }],
      tasks: [],
      operationRecords: [],
    },
    'inst-left-queue': {
      title: '李四提交的需求工单',
      processCode: 'PROC-1',
      status: 'RUNNING',
      formComponentValues: [{ name: '需求标题', value: '已转交他人审批' }],
      tasks: [{ status: 'RUNNING', userId: 'other-user' }],
      operationRecords: [],
    },
    'inst-running-completed': {
      title: '王五提交的需求工单',
      processCode: 'PROC-1',
      status: 'COMPLETED',
      result: 'agree',
      formComponentValues: [{ name: '需求标题', value: 'AI正在跑的已通过工单' }],
      tasks: [],
      operationRecords: [],
    },
    'inst-review-completed': {
      title: '赵六提交的需求工单',
      processCode: 'PROC-1',
      status: 'COMPLETED',
      result: 'refuse',
      formComponentValues: [{ name: '需求标题', value: '待审PR的已拒绝工单' }],
      tasks: [],
      operationRecords: [],
    },
    'inst-term-pool': {
      title: '孙七提交的需求工单',
      processCode: 'PROC-1',
      status: 'TERMINATED',
      formComponentValues: [{ name: '需求标题', value: '池子里已撤销工单' }],
      tasks: [],
      operationRecords: [],
    },
    'inst-term-running': {
      title: '周八提交的需求工单',
      processCode: 'PROC-1',
      status: 'TERMINATED',
      formComponentValues: [{ name: '需求标题', value: '待办运行中已撤销工单' }],
      tasks: [],
      operationRecords: [],
    },
    'inst-already-archived': {
      title: '吴九提交的需求工单',
      processCode: 'PROC-1',
      status: 'TERMINATED',
      formComponentValues: [{ name: '需求标题', value: '已归档工单' }],
      tasks: [],
      operationRecords: [],
    },
    'inst-failed-completed': {
      title: '郑十提交的需求工单',
      processCode: 'PROC-1',
      status: 'COMPLETED',
      result: 'agree',
      formComponentValues: [{ name: '需求标题', value: '失败状态待复查已办结工单' }],
      tasks: [],
      operationRecords: [],
    },
  };

  const mockServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && u.pathname === '/v1.0/oauth2/accessToken') {
      res.end(JSON.stringify({ accessToken: 'fake-token', expireIn: 7200 }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1.0/workflow/processes/instanceIds/query') {
      res.end(JSON.stringify({ result: { list: [], nextToken: 0 } }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/v1.0/workflow/processInstances') {
      const id = u.searchParams.get('processInstanceId');
      const d = detailMap[id];
      if (!d) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'not found' }));
        return;
      }
      res.end(JSON.stringify({ result: d }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    let cfg = {
      dingtalk: {
        clientId: 'fake-cid',
        clientSecret: 'fake-sec',
        processCodes: ['PROC-1'],
        approverUserId: 'me-user',
        onlyMyPendingTask: true,
        lookbackDays: 30,
      },
    };
    const tasks = [
      {
        id: 'OA-1',
        externalId: 'inst-completed-inbox',
        title: '收件箱已通过工单',
        summary: '需求标题：收件箱已通过工单',
        commentFingerprint: '0:',
        status: 'pending_analysis',
        inInbox: false,
      },
      {
        id: 'OA-2',
        externalId: 'inst-left-queue',
        title: '已转交他人审批',
        summary: '需求标题：已转交他人审批',
        commentFingerprint: '0:',
        status: 'plan_ready',
        inInbox: true,
      },
      {
        id: 'OA-3',
        externalId: 'inst-running-completed',
        title: 'AI正在跑的已通过工单',
        summary: '需求标题：AI正在跑的已通过工单',
        commentFingerprint: '0:',
        status: 'running',
        inInbox: true,
      },
      {
        id: 'OA-4',
        externalId: 'inst-review-completed',
        title: '待审PR的已拒绝工单',
        summary: '需求标题：待审PR的已拒绝工单',
        commentFingerprint: '0:',
        status: 'pending_review',
        inInbox: true,
      },
      {
        id: 'OA-5',
        externalId: 'inst-term-pool',
        title: '池子里已撤销工单',
        summary: '需求标题：池子里已撤销工单',
        commentFingerprint: '0:',
        status: 'pending_analysis',
        inInbox: false,
      },
      {
        id: 'OA-6',
        externalId: 'inst-term-running',
        title: '待办运行中已撤销工单',
        summary: '需求标题：待办运行中已撤销工单',
        commentFingerprint: '0:',
        status: 'running',
        inInbox: true,
      },
      {
        id: 'OA-7',
        externalId: 'inst-already-archived',
        title: '已归档工单',
        summary: '需求标题：已归档工单',
        commentFingerprint: '0:',
        status: 'archived',
        archiveReason: '手动归档',
        inInbox: false,
      },
      {
        id: 'OA-8',
        externalId: 'inst-failed-completed',
        title: '失败状态待复查已办结工单',
        summary: '需求标题：失败状态待复查已办结工单',
        commentFingerprint: '0:',
        status: 'failed',
        inInbox: true,
      },
    ];

    const events = { notices: [], cancels: [], archives: [] };
    const client = new DingTalkStreamClient({
      apiBase: baseUrl,
      oapiBase: baseUrl,
      getConfig: () => cfg,
      saveConfig: (c) => { cfg = c; },
      getTasks: () => tasks,
      onOaTaskAutoArchived: async (extId, { reason, externalState }) => {
        const t = tasks.find((x) => x.externalId === extId);
        if (!t || t.status === 'archived') return;
        t.status = 'archived';
        t.inInbox = false;
        t.archiveReason = reason;
        t.externalState = externalState;
        t.externalNotice = null;
        events.archives.push({ extId, reason, externalState });
      },
      onOaTaskExternalNotice: async (extId, { reason, externalState }) => {
        const t = tasks.find((x) => x.externalId === extId);
        if (!t || t.status === 'archived') return;
        const notice = `${reason}（当前本地仍在处理或待验收，未自动归档，请确认后手动结束）`;
        if (t.externalNotice === notice && t.externalState === externalState) return;
        t.externalNotice = notice;
        t.externalState = externalState;
        events.notices.push({ extId, reason, externalState });
      },
      onExternalCanceled: async (extId) => {
        const t = tasks.find((x) => x.externalId === extId);
        if (!t || t.status === 'archived') return;
        t.status = 'stopped';
        t.externalState = 'terminated';
        t.stopReason = '钉钉原审批单已撤销，已停止自动处理';
        t.externalNotice = '钉钉原审批单已撤销，请确认后点「结束」归档';
        events.cancels.push(extId);
      },
    });

    // 第一轮全量同步（包含对 failed 状态的复查）
    const r1 = await client.syncAllTemplates();
    assert.equal(r1.ok, true);
    assert.equal(r1.archived, 4); // OA-1, OA-2, OA-5, OA-8
    assert.equal(r1.canceled, 1); // OA-6
    assert.equal(r1.updated, 2);  // OA-3, OA-4

    // 1. 收件箱已审批通过 -> 自动归档
    const t1 = tasks.find((x) => x.id === 'OA-1');
    assert.equal(t1.status, 'archived');
    assert.equal(t1.archiveReason, '钉钉原单已审批通过');

    // 2. 待办 plan_ready 已离开审批节点 -> 自动归档
    const t2 = tasks.find((x) => x.id === 'OA-2');
    assert.equal(t2.status, 'archived');
    assert.equal(t2.inInbox, false);
    assert.equal(t2.archiveReason, '钉钉原单已离开我的审批节点');

    // 3. running / pending_review -> 保护不归档，挂上提示
    const t3 = tasks.find((x) => x.id === 'OA-3');
    assert.equal(t3.status, 'running');
    assert.match(t3.externalNotice, /钉钉原单已审批通过/);
    const t4 = tasks.find((x) => x.id === 'OA-4');
    assert.equal(t4.status, 'pending_review');
    assert.match(t4.externalNotice, /钉钉原单已审批拒绝/);

    // 4. 不在待办已撤销 -> 自动归档
    const t5 = tasks.find((x) => x.id === 'OA-5');
    assert.equal(t5.status, 'archived');
    assert.equal(t5.archiveReason, '钉钉原审批单已撤销');

    // 5. 待办运行中已撤销 -> 中止置 stopped 并挂提示
    const t6 = tasks.find((x) => x.id === 'OA-6');
    assert.equal(t6.status, 'stopped');
    assert.equal(t6.externalState, 'terminated');
    assert.match(t6.externalNotice, /已撤销/);

    // 6. 已归档工单不被篡改
    const t7 = tasks.find((x) => x.id === 'OA-7');
    assert.equal(t7.status, 'archived');
    assert.equal(t7.archiveReason, '手动归档');

    // 7. failed 状态也被复查并自动归档
    const t8 = tasks.find((x) => x.id === 'OA-8');
    assert.equal(t8.status, 'archived');
    assert.equal(t8.archiveReason, '钉钉原单已审批通过');

    // 第二轮复查：running/pending_review/stopped 均不重复产生通知或日志
    const noticeCountBefore = events.notices.length;
    const cancelCountBefore = events.cancels.length;
    const r2_running = await client.syncInstanceById('inst-running-completed');
    const r2_term = await client.syncInstanceById('inst-term-running');
    const r2_arch = await client.syncInstanceById('inst-already-archived');
    assert.equal(r2_running.reason, 'external_resolved_protected');
    assert.equal(r2_term.reason, 'already_terminated');
    assert.equal(r2_arch.reason, 'already_archived');
    assert.equal(events.notices.length, noticeCountBefore);
    assert.equal(events.cancels.length, cancelCountBefore);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});
