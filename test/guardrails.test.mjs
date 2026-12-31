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

function writeEngine(file, script) {
  const data = ['gpt-6.3-astra','gpt-6.1-sol','gpt-6.1-terra'].map(model => ({
    model, supportedReasoningEfforts: ['low','medium','high','xhigh'].map(reasoningEffort => ({ reasoningEffort })),
    defaultReasoningEffort: 'high',
  }));
  data.push({ model: 'secret-hidden', hidden: true });
  const probe = `if [ "$1" = "models" ]; then
  printf '%s\\n' 'gemini-4-carbon-high  High' 'gemini-4-carbon-medium  Medium' 'gemini-4-carbon-low  Low' 'claude-sonnet-5-5-medium  Claude'
  exit
fi
if [ "$1" = "app-server" ]; then
  read -r init
  echo '{"id":1,"result":{}}'
  read -r initialized
  read -r account
  echo '{"id":2,"result":{"account":{"type":"chatgpt"}}}'
  read -r models
  echo '${JSON.stringify({ id: 3, result: { data } })}'
  exit
fi
`;
  writeExecutable(file, script.replace('\n', '\n' + probe));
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

async function startTempServer({ port, homeDir, seedState = null, seedConfig = null, extraEnv = {} }) {
  fs.mkdirSync(path.join(homeDir, 'worktrees'), { recursive: true });
  if (seedConfig) {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify(seedConfig, null, 2), { mode: 0o600 });
  }
  if (seedState) {
    fs.writeFileSync(path.join(homeDir, 'state.json'), JSON.stringify(seedState, null, 2), { mode: 0o600 });
  }
  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    env: { ...process.env, PORT: String(port), DEVDESK_HOME: homeDir, ...extraEnv },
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
  writeEngine(slowCli, '#!/bin/sh\nsleep 5\necho "done"\n');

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

  git(root, ['init', '--bare', '-b', 'main', bareDir]);
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Tester']);
  git(repoDir, ['config', 'user.email', 'tester@example.com']);
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n', 'utf8');
  git(repoDir, ['add', 'app.txt']);
  git(repoDir, ['commit', '-m', 'init']);
  git(repoDir, ['remote', 'add', 'origin', bareDir]);
  git(repoDir, ['push', '-u', 'origin', 'main']);

  writeEngine(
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
    const retained = a.task.failedWorktreePath;
    await a.runner.cleanupTaskWorktree(a.task);
    assert.ok(fs.existsSync(retained));
    await a.runner.cleanupTaskWorktree(a.task, retained);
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

test('models.mjs：模型 ID 注入校验、mock AGY spinner 解析与 Codex 实时目录读取', async () => {
  const root = makeTempDir('dd-models-');
  const fakeAgy = path.join(root, 'fake-agy');
  const fakeCodex = path.join(root, 'codex');
  writeEngine(fakeCodex, '#!/bin/sh\nexit 1\n');
  writeExecutable(
    fakeAgy,
    `#!/bin/sh
printf "\\r\\033[36m⠋ Fetching available models...\\033[0m\\rgemini-4-carbon-high    Gemini Carbon (High)\\ngemini-4-carbon-medium  Gemini Carbon (Medium)\\n--bad-flag              Bad Flag\\nclaude-sonnet-5-5-high  Claude Sonnet 5.5 (High)\\n"
`
  );
  try {
    const modelsMod = await import(moduleUrl('server/models.mjs'));
    assert.equal(modelsMod.isValidModelId('gpt-6.1-sol'), true);
    assert.equal(modelsMod.isValidModelId('gemini-4-carbon-high'), true);
    assert.equal(modelsMod.isValidModelId('--dangerously-skip-permissions'), false);
    assert.equal(modelsMod.isValidModelId('gpt 6.1; rm -rf /'), false);
    assert.equal(modelsMod.isValidModelId(''), false);

    const all = await modelsMod.listAllEngineModels(
      { engines: { agy: fakeAgy, codex: fakeCodex }, defaultModels: { agy: 'claude-sonnet-5-5-high', codex: 'invalid flag' } },
      { force: true }
    );
    assert.equal(all.agy.source, 'cli');
    assert.equal(all.agy.defaultModel, 'claude-sonnet-5-5-high');
    assert.deepEqual(
      all.agy.models.map((m) => m.id),
      ['gemini-4-carbon-high', 'gemini-4-carbon-medium', 'claude-sonnet-5-5-high']
    );
    assert.equal(all.codex.source, 'cli');
    assert.equal(all.codex.defaultModel, '');
    assert.deepEqual(
      all.codex.models.map((m) => m.id),
      ['gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-6.1-terra']
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('钉钉团队配置导出/导入（剥离个人 UserID、不覆盖接收方 UserID、坏串 400）', async () => {
  const homeDir = makeTempDir('dd-dt-bundle-');
  const port = 3915;
  const seedConfig = {
    port,
    defaultEngine: 'agy',
    engines: { agy: 'agy', codex: 'codex' },
    repos: [],
    dingtalk: {
      clientId: 'demo-app-key',
      clientSecret: 'demo-secret-value-123',
      syncMode: 'polling',
      processCodes: ['PROC-A', 'PROC-B'],
      approverUserId: 'sender-personal-uid',
      onlyMyPendingTask: true,
      pollIntervalSec: 60,
      lookbackDays: 14,
      autoConnect: false,
    },
    azure: { organization: '', project: '', team: '', prMode: 'sandbox' },
  };
  const srv = await startTempServer({ port, homeDir, seedConfig });
  try {
    const dtMod = await import(moduleUrl('server/dingtalk.mjs'));
    const exp = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/export-bundle',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(exp.status, 200);
    const { bundle } = JSON.parse(exp.body);
    assert.ok(bundle.startsWith('DEVDESK-DT1:'));
    const decoded = dtMod.decodeTeamBundle(bundle);
    assert.equal(decoded.clientId, 'demo-app-key');
    assert.equal(decoded.clientSecret, 'demo-secret-value-123');
    assert.equal('approverUserId' in decoded, false);

    // 接收方先设自己的 UserID，再导入另一个配置串
    const anotherBundle = dtMod.encodeTeamBundle({
      clientId: 'team-new-key',
      clientSecret: 'team-new-secret-999',
      syncMode: 'polling',
      processCodes: ['PROC-NEW'],
      approverUserId: 'should-not-leak',
      pollIntervalSec: 10, // 应被钳位到 >=30
      lookbackDays: 999,   // 应被钳位到 <=120
    });
    const imp = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/import-bundle',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ bundle: anotherBundle }),
    });
    assert.equal(imp.status, 200);
    const impJson = JSON.parse(imp.body);
    assert.equal(impJson.hasApproverUserId, true);
    assert.equal(impJson.config.dingtalk.clientId, 'team-new-key');
    assert.equal(impJson.config.dingtalk.approverUserId, 'sender-personal-uid');
    assert.equal(impJson.config.dingtalk.pollIntervalSec, 30);
    assert.equal(impJson.config.dingtalk.lookbackDays, 120);

    // 非法串返回 400
    const bad = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/import-bundle',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ bundle: 'NOT-VALID-BUNDLE' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await srv.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('Azure configure URL 校验与 az devops defaults 写回（无 PAT）', async () => {
  const root = makeTempDir('dd-az-cfg-');
  const homeDir = path.join(root, 'home');
  const fakeBin = path.join(root, 'bin');
  const logFile = path.join(root, 'az-calls.log');
  fs.mkdirSync(fakeBin, { recursive: true });
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
echo "$@" >> "${logFile}"
if [ "$1" = "devops" ] && [ "$2" = "configure" ] && [ "$3" = "-l" ]; then
  echo "organization = https://dev.azure.com/demo-org"
  echo "project = DemoProj"
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "show" ]; then
  echo '{"user":{"name":"dev@example.com"}}'
  exit 0
fi
exit 0
`
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  const port = 3916;
  const srv = await startTempServer({ port, homeDir });
  try {
    // 非法域名被 400 拒绝
    const badUrl = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/configure',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ organization: 'https://evil.example/org', project: 'DemoProj' }),
    });
    assert.equal(badUrl.status, 400);

    // 合法 URL 写回 az devops configure --defaults
    const okCfg = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/configure',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({
        organization: 'https://dev.azure.com/demo-org',
        project: 'DemoProj',
        team: 'Core Team',
      }),
    });
    assert.equal(okCfg.status, 200);
    const data = JSON.parse(okCfg.body);
    assert.equal(data.status.loggedIn, true);
    assert.equal(data.status.configured, true);
    assert.equal(data.config.azure.team, 'Core Team');
    assert.equal('pat' in data.config.azure, false);
    const calls = fs.readFileSync(logFile, 'utf8');
    assert.match(calls, /devops configure --defaults organization=https:\/\/dev\.azure\.com\/demo-org project=DemoProj/);
  } finally {
    await srv.stop();
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Runner 并发上限排队/取消排队/自动接力、模型透传与 AGY --no-server 安全白名单', async () => {
  const root = makeTempDir('dd-queue-');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const argsLog = path.join(root, 'engine-args.log');
  const fakeCli = path.join(root, 'fake-cli.sh');
  fs.mkdirSync(repoDir, { recursive: true });
  writeEngine(
    fakeCli,
    `#!/bin/sh
echo "$@" >> "${argsLog}"
sleep 0.45
echo "【核心结论】已完成排查"
echo "【代码位置】"
echo "- index.js:1 测试行"
echo "【建议方案】"
echo "1. 保持现状"
`
  );
  const prevHome = process.env.DEVDESK_HOME;
  process.env.DEVDESK_HOME = homeDir;
  try {
    const runner = await import(moduleUrl('server/runner.mjs'));
    const src = fs.readFileSync(path.join(REPO_ROOT, 'server/runner.mjs'), 'utf8');
    assert.equal(src.includes("'command(git -C)'"), false);
    assert.equal(src.includes("'--no-server'"), true);
    assert.equal(/['"]command\([^)]*\*\)['"]/.test(src), false);

    const cfg = {
      defaultEngine: 'agy',
      defaultModels: { agy: 'gemini-4-carbon-medium', codex: 'gpt-6.1-sol' },
      maxConcurrentRuns: 1,
      engines: { agy: fakeCli, codex: fakeCli },
      repos: [{ id: 'r1', name: 'demo', path: repoDir, baseBranch: 'main', prPlatform: '' }],
      azure: { prMode: 'sandbox' },
    };
    const mkTask = (id) => ({
      id,
      title: `任务 ${id}`,
      summary: 'desc',
      repoId: 'r1',
      status: 'pending_analysis',
      inInbox: true,
      plan: [],
      correctionHistory: [],
      revisionHistory: [],
      authorizations: [],
    });
    const state = { nextSeq: 1, logs: [], tasks: [mkTask('Q-1'), mkTask('Q-2'), mkTask('Q-3')] };
    const persist = () => {};
    const emit = () => {};

    const r1 = runner.startTaskRun({ task: state.tasks[0], mode: 'analyze', engine: 'agy', model: 'claude-sonnet-5-5-medium', getState: () => state, getConfig: () => cfg, persist, emit });
    const r2 = runner.startTaskRun({ task: state.tasks[1], mode: 'analyze', engine: 'codex', model: 'gpt-6.1-terra', getState: () => state, getConfig: () => cfg, persist, emit });
    const r3 = runner.startTaskRun({ task: state.tasks[2], mode: 'analyze', engine: 'agy', automatic: true, getState: () => state, getConfig: () => cfg, persist, emit });

    assert.equal(r1.queued, false);
    assert.equal(r2.queued, true);
    assert.equal(r2.queuePosition, 1);
    assert.equal(r3.queued, true);
    assert.equal(r3.queuePosition, 2);
    assert.equal(state.tasks[0].status, 'running');
    assert.equal(state.tasks[1].status, 'queued');
    assert.equal(state.tasks[2].status, 'queued');
    assert.equal(runner.getRunnerConcurrencyState().queuedCount, 2);

    // 取消 Q-2 排队，不影响 Q-1 运行和 Q-3 排队
    const cancelRes = await runner.stopTaskRun('Q-2', () => state, persist, emit, () => cfg);
    assert.equal(cancelRes.canceledQueue, true);
    assert.equal(state.tasks[1].status, 'pending_analysis');
    assert.equal(runner.getRunnerConcurrencyState().queuedCount, 1);

    // 等待 Q-1 完成后 Q-3 自动接力完成
    for (let i = 0; i < 40; i++) {
      if (state.tasks[0].status === 'plan_ready' && state.tasks[2].status === 'plan_ready') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(state.tasks[0].status, 'plan_ready');
    assert.equal(state.tasks[2].status, 'plan_ready');
    assert.equal(state.tasks[0].model, 'claude-sonnet-5-5-medium');
    assert.equal(state.tasks[2].model, null);

    // 验证 AGY 传了 --model 和 --no-server，且并发归零
    const logText = fs.readFileSync(argsLog, 'utf8');
    assert.match(logText, /--model claude-sonnet-5-5-medium/);
    assert.match(logText, /--no-server/);
    assert.equal(logText.match(/--model/g)?.length, 1);
    assert.equal(runner.getRunnerConcurrencyState().activeCount, 0);
    assert.equal(runner.getRunnerConcurrencyState().queuedCount, 0);

    // 验证只读白名单已移除可写/可执行命令前缀
    for (const forbidden of ["'command(git branch)'", "'command(awk)'", "'command(sed)'", "'command(find)'"]) {
      assert.equal(src.includes(forbidden), false, `readonly allowlist must not include ${forbidden}`);
    }

    // 排队期间变高风险 & 仓库被移除，出队时均必须拦截
    const g1 = mkTask('G-1');
    const gRisk = mkTask('G-RISK');
    const gNoRepo = mkTask('G-NOREPO');
    state.tasks.push(g1, gRisk, gNoRepo);
    const gr1 = runner.startTaskRun({ task: g1, mode: 'analyze', engine: 'agy', getState: () => state, getConfig: () => cfg, persist, emit });
    const gr2 = runner.startTaskRun({ task: gRisk, mode: 'analyze', engine: 'agy', getState: () => state, getConfig: () => cfg, persist, emit });
    const gr3 = runner.startTaskRun({ task: gNoRepo, mode: 'analyze', engine: 'agy', getState: () => state, getConfig: () => cfg, persist, emit });
    assert.equal(gr1.queued, false);
    assert.equal(gr2.queued, true);
    assert.equal(gr3.queued, true);
    gRisk.highRisk = true;
    gNoRepo.repoId = 'removed-repo-id';
    for (let i = 0; i < 40; i++) {
      if (g1.status === 'plan_ready' && gRisk.status !== 'queued' && gNoRepo.status !== 'queued') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(g1.status, 'plan_ready');
    assert.equal(gRisk.status, 'pending_analysis');
    assert.equal(gRisk.activeRunId, null);
    assert.match(gRisk.stopReason || '', /高风险/);
    assert.equal(gNoRepo.status, 'pending_analysis');
    assert.equal(gNoRepo.activeRunId, null);
    assert.match(gNoRepo.stopReason || '', /目标仓库已被移除/);

    // 单独跑一次 Codex 验证 -m 透传
    const codexTask = mkTask('Q-CODEX');
    state.tasks.push(codexTask);
    const rc = runner.startTaskRun({ task: codexTask, mode: 'analyze', engine: 'codex', model: 'gpt-6.1-sol', getState: () => state, getConfig: () => cfg, persist, emit });
    assert.equal(rc.queued, false);
    for (let i = 0; i < 30; i++) {
      if (codexTask.status === 'plan_ready') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(codexTask.status, 'plan_ready');
    assert.match(fs.readFileSync(argsLog, 'utf8'), /exec -m gpt-6\.1-sol -s read-only/);
  } finally {
    if (prevHome === undefined) delete process.env.DEVDESK_HOME;
    else process.env.DEVDESK_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('跨引擎显式传参、PUT /api/config 原子校验、钉钉换应用清旧密钥、Azure 切组织防误改', async () => {
  const root = makeTempDir('dd-fixes-');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const fakeCli = path.join(root, 'fake-cli.sh');
  const fakeBin = path.join(root, 'bin');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  writeEngine(fakeCli, '#!/bin/sh\necho "【核心结论】ok"\n');
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
if [ "$1" = "devops" ] && [ "$2" = "configure" ] && [ "$3" = "-l" ]; then
  echo "organization = https://dev.azure.com/new-org"
  echo "project = NewProj"
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "show" ]; then
  echo '{"user":{"name":"dev@example.com"}}'
  exit 0
fi
exit 0
`
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  const port = 3917;
  const seedConfig = {
    port,
    defaultEngine: 'codex',
    defaultModels: { agy: 'gemini-4-carbon-medium', codex: 'gpt-6.1-sol' },
    maxConcurrentRuns: 2,
    engines: { agy: fakeCli, codex: fakeCli },
    repos: [{ id: 'r1', name: 'demo', path: repoDir, baseBranch: 'main', prPlatform: '' }],
    dingtalk: {
      clientId: 'old-app',
      clientSecret: 'old-secret',
      syncMode: 'polling',
      processCodes: ['P1'],
      approverUserId: 'uid-keep',
    },
    azure: { organization: 'https://dev.azure.com/new-org', project: 'NewProj', team: 'Team', prMode: 'sandbox' },
  };
  const seedState = {
    nextSeq: 1,
    logs: [],
    sprint: { id: 'iter-1', team: 'Team', columns: [] },
    tasks: [
      {
        id: 'E-AGY',
        source: 'dingtalk',
        status: 'pending_analysis',
        inInbox: true,
        title: '测试显式选择 AGY',
        summary: 'desc',
        repoId: 'r1',
        engine: 'codex',
        plan: [],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      },
      {
        id: 'AZ-OLD-ORG',
        source: 'azure',
        azureWorkItemId: 999,
        workItemType: 'Task',
        organization: 'https://dev.azure.com/old-org',
        status: 'not_started',
        title: '旧组织卡片',
        summary: 'desc',
      },
    ],
  };
  const srv = await startTempServer({ port, homeDir, seedConfig, seedState });
  try {
    // 1. defaultEngine 为 codex 时，显式传 engine:'agy' 不得被回退为 codex
    const authRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/E-AGY/authorize',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ mode: 'analyze', engine: 'agy', model: 'gemini-4-carbon-high' }),
    });
    assert.equal(authRes.status, 200);
    const authData = JSON.parse(authRes.body);
    assert.equal(authData.task.engine, 'agy');
    assert.equal(authData.task.model, 'gemini-4-carbon-high');

    // 2. PUT /api/config 含非法 codex 模型时返回 400 且不污染原 defaultEngine
    const badCfg = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({
        defaultEngine: 'agy',
        defaultModels: { agy: 'gemini-4-carbon-high', codex: '--evil-flag' },
      }),
    });
    assert.equal(badCfg.status, 400);
    const curState = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    assert.equal(curState.config.defaultEngine, 'codex');
    assert.equal(curState.config.defaultModels.agy, 'gemini-4-carbon-medium');

    // 3. 钉钉导入不同 clientId 且无 clientSecret 时，不得沿用旧应用 Secret
    const dtMod = await import(moduleUrl('server/dingtalk.mjs'));
    const noSecretBundle = dtMod.encodeTeamBundle({ clientId: 'new-app-id', clientSecret: '', processCodes: ['P2'] });
    const imp = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/import-bundle',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ bundle: noSecretBundle }),
    });
    assert.equal(imp.status, 200);
    const impData = JSON.parse(imp.body);
    assert.equal(impData.config.dingtalk.clientId, 'new-app-id');
    assert.equal(impData.config.dingtalk.hasSecret, false);
    assert.equal(impData.config.dingtalk.approverUserId, 'uid-keep');

    // 4. 切换 Azure 组织后拒绝改旧组织同号卡片（返回 409）
    const azRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/work-items/AZ-OLD-ORG/state',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ state: 'In Progress' }),
    });
    assert.equal(azRes.status, 409);
  } finally {
    await srv.stop();
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('三级模型 families、reasoningEffort 透传与校验、Azure 登出与过期识别、钉钉 60011 友好报错', async () => {
  const root = makeTempDir('dd-round3-');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const fakeBin = path.join(root, 'bin');
  const fakeCli = path.join(root, 'fake-cli.sh');
  const argsLog = path.join(root, 'cli-args.log');
  const azLog = path.join(root, 'az.log');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  writeEngine(
    fakeCli,
    `#!/bin/sh
echo "$@" >> "${argsLog}"
echo "【核心结论】ok"
`
  );
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
echo "$@" >> "${azLog}"
if [ "$1" = "account" ] && [ "$2" = "get-access-token" ]; then
  echo "ERROR: AADSTS700082: The refresh token has expired due to inactivity." >&2
  exit 1
fi
if [ "$1" = "devops" ] && [ "$2" = "configure" ] && [ "$3" = "-l" ]; then
  printf "[defaults]\nlocation = eastasia\norganization = \nproject = \nUse git alias = No\n"
  exit 0
fi
exit 0
`
  );

  // mock 钉钉 60011 权限不足接口
  const mockDt = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/v1.0/oauth2/accessToken') {
      res.end(JSON.stringify({ accessToken: 'fake-tok', expireIn: 7200 }));
      return;
    }
    if (u.pathname === '/topapi/v2/user/getbymobile') {
      res.end(JSON.stringify({
        errcode: 60011,
        errmsg: 'subcode=60011,submsg=应用尚未开通所需的权限：[qyapi_get_member_by_mobile], https://open-dev.dingtalk.com/appscope/apply?content=SECRET_CLIENT_ID%23qyapi_get_member_by_mobile',
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => mockDt.listen(0, '127.0.0.1', resolve));
  const dtUrl = `http://127.0.0.1:${mockDt.address().port}`;

  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  const port = 3918;
  const seedConfig = {
    port,
    defaultEngine: 'codex',
    engines: { agy: fakeCli, codex: fakeCli },
    repos: [{ id: 'r1', name: 'demo', path: repoDir, baseBranch: 'main', prPlatform: '' }],
    dingtalk: { clientId: 'SECRET_CLIENT_ID', clientSecret: 'fake-sec' },
    azure: { organization: 'https://dev.azure.com/demo', project: 'Demo', team: 'Team', prMode: 'sandbox' },
  };
  const seedState = {
    nextSeq: 1,
    logs: [],
    tasks: [
      {
        id: 'EFF-1',
        source: 'dingtalk',
        status: 'pending_analysis',
        inInbox: true,
        title: '测试思考强度透传',
        summary: 'desc',
        repoId: 'r1',
        plan: [],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      },
    ],
  };
  const srv = await startTempServer({ port, homeDir, seedConfig, seedState });
  try {
    // 1. models.mjs 三级 families + isValidReasoningEffort
    const modelsMod = await import(moduleUrl('server/models.mjs'));
    assert.equal(modelsMod.isValidReasoningEffort('high'), true);
    assert.equal(modelsMod.isValidReasoningEffort('low'), true);
    assert.equal(modelsMod.isValidReasoningEffort('ultra'), false);
    assert.equal(modelsMod.isValidReasoningEffort('high; rm -rf /'), false);

    const agyFams = modelsMod.buildAgyFamilies([
      { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
      { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
      { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    ]);
    const carbon = agyFams.find((f) => f.id === 'gemini-4-carbon');
    assert.ok(carbon);
    assert.deepEqual(carbon.levels.map((l) => l.level), ['low', 'medium', 'high']);
    assert.equal(carbon.defaultLevel, 'medium');
    assert.equal(agyFams.find((f) => f.id === 'gemini-pro-orchestrator-neon')?.defaultLevel, 'default');

    const codexRes = await modelsMod.inspectEngine('codex', fakeCli);
    assert.equal(codexRes.families[0].defaultLevel, 'high');
    assert.deepEqual(codexRes.families[0].levels.map((l) => l.level), ['low', 'medium', 'high', 'xhigh']);

    // 2. 非法 reasoningEffort 被 400 拒绝，合法 high 透传 -c model_reasoning_effort="high"
    const badEff = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/EFF-1/authorize',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ mode: 'analyze', engine: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'hacked' }),
    });
    assert.equal(badEff.status, 400);

    const okEff = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/EFF-1/authorize',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ mode: 'analyze', engine: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }),
    });
    assert.equal(okEff.status, 200);
    assert.equal(JSON.parse(okEff.body).task.reasoningEffort, 'high');
    for (let i = 0; i < 30; i++) {
      if (fs.existsSync(argsLog)) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.match(fs.readFileSync(argsLog, 'utf8'), /exec -m gpt-6\.1-sol -c model_reasoning_effort="high"/);

    // 3. Azure token 过期识别、空默认值不跨换行误解析、不含 accessToken、无 CSRF 403、logout 清空配置
    const azStatus = JSON.parse((await httpRequest({ port, reqPath: '/api/azure/status' })).body);
    assert.equal(azStatus.loggedIn, false);
    assert.equal(azStatus.tokenExpired, true);
    assert.equal(azStatus.organization, '');
    assert.equal(azStatus.project, '');
    assert.equal(azStatus.configured, false);
    assert.equal('accessToken' in azStatus, false);
    const outNoCsrf = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/logout',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(outNoCsrf.status, 403);
    const outRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/logout',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(outRes.status, 200);
    const outJson = JSON.parse(outRes.body);
    assert.equal('accessToken' in outJson.status, false);
    assert.equal(outJson.config.azure.organization, '');
    assert.equal(outJson.config.azure.project, '');
    assert.equal(outJson.config.azure.team, '');
    assert.match(fs.readFileSync(azLog, 'utf8'), /logout/);

    // 4. 钉钉 60011 报错返回 403 清晰中文且不泄露 clientId
    const { DingTalkStreamClient } = await import(moduleUrl('server/dingtalk.mjs'));
    const dtClient = new DingTalkStreamClient({
      apiBase: dtUrl,
      oapiBase: dtUrl,
      getConfig: () => seedConfig,
      saveConfig: () => {},
    });
    await assert.rejects(
      () => dtClient.lookupUserIdByMobile('13800000000'),
      (err) => {
        assert.equal(err.statusCode, 403);
        assert.match(err.message, /qyapi_get_member_by_mobile/);
        assert.equal(err.message.includes('SECRET_CLIENT_ID'), false);
        assert.equal(err.message.includes('subcode='), false);
        return true;
      }
    );
  } finally {
    await srv.stop();
    await new Promise((resolve) => mockDt.close(resolve));
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('轻量按任务对话记录（jsonl 0600、截断防膨胀、路径防穿越、纠正串联）与去掉回复草稿提示词', async () => {
  const root = makeTempDir('dd-conv-');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const fakeCli = path.join(root, 'fake-cli.sh');
  fs.mkdirSync(repoDir, { recursive: true });
  writeEngine(
    fakeCli,
    `#!/bin/sh
echo "【核心结论】已完成轻量分析"
echo "【代码位置】"
echo "- app.js:10 入口"
echo "【建议方案】"
echo "1. 调整逻辑"
`
  );

  // 1. 排查提示词不再要求【回复草稿】
  const runnerSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/runner.mjs'), 'utf8');
  assert.equal(runnerSrc.includes('【回复草稿】\\n'), false);

  const prevHome = process.env.DEVDESK_HOME;
  process.env.DEVDESK_HOME = homeDir;
  const port = 3919;
  const seedConfig = {
    port,
    defaultEngine: 'agy',
    engines: { agy: fakeCli, codex: fakeCli },
    repos: [{ id: 'r1', name: 'demo', path: repoDir, baseBranch: 'main', prPlatform: '' }],
    dingtalk: {},
    azure: { prMode: 'sandbox' },
  };
  const seedState = {
    nextSeq: 1,
    logs: [],
    tasks: [
      {
        id: 'CONV-1',
        source: 'dingtalk',
        status: 'pending_analysis',
        inInbox: true,
        title: '测试对话记录留存',
        summary: 'desc',
        repoId: 'r1',
        plan: [],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      },
    ],
  };
  const srv = await startTempServer({ port, homeDir, seedConfig, seedState });
  try {
    // 2. 直接测 store 路径防穿越、0600 权限与超长截断/120 行滚动保留
    const storeMod = await import(moduleUrl('server/store.mjs'));
    storeMod.appendTaskConversation('../evil/path', {
      role: 'user',
      kind: 'test',
      summary: 'A'.repeat(500),
      details: Array.from({ length: 12 }, (_, i) => `${i}-${'B'.repeat(200)}`),
    });
    const travItems = storeMod.readTaskConversation('../evil/path');
    assert.equal(travItems.length, 1);
    assert.equal(travItems[0].summary.length, 300);
    assert.equal(travItems[0].details.length, 8);
    assert.equal(travItems[0].details[0].length, 120);
    const convFiles = fs.readdirSync(path.join(homeDir, 'conversations'));
    assert.ok(convFiles.length === 1 && !convFiles[0].includes('..'));
    const mode = fs.statSync(path.join(homeDir, 'conversations', convFiles[0])).mode & 0o777;
    assert.equal(mode, 0o600);

    // 超过 120 行自动滚动截断保留最近 100 行
    for (let i = 0; i < 125; i += 1) {
      storeMod.appendTaskConversation('ROLL-1', { role: 'system', kind: 'roll', summary: `msg-${i}` });
    }
    const rolled = storeMod.readTaskConversation('ROLL-1', { limit: 200 });
    assert.ok(rolled.length >= 100 && rolled.length <= 120);
    assert.equal(rolled[rolled.length - 1].summary, 'msg-124');

    // 3. 端到端串联：authorize -> 完成 -> correct -> 完成 -> GET /api/tasks/CONV-1/conversation
    const a1 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/CONV-1/authorize',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ mode: 'analyze', engine: 'agy', constraintNote: '先看首页逻辑' }),
    });
    assert.equal(a1.status, 200);
    for (let i = 0; i < 40; i += 1) {
      const s = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
      if (s.tasks.find((t) => t.id === 'CONV-1')?.status === 'plan_ready') break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const c1 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/CONV-1/correct',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ feedback: '应该看订单模块而不是首页', engine: 'agy' }),
    });
    assert.equal(c1.status, 200);
    for (let i = 0; i < 40; i += 1) {
      const s = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
      if (s.tasks.find((t) => t.id === 'CONV-1')?.status === 'plan_ready') break;
      await new Promise((r) => setTimeout(r, 80));
    }

    const convRes = await httpRequest({ port, reqPath: '/api/tasks/CONV-1/conversation' });
    assert.equal(convRes.status, 200);
    const convJson = JSON.parse(convRes.body);
    assert.deepEqual(
      convJson.items.map((x) => x.kind),
      ['analyze_request', 'analysis_result', 'correction', 'analyze_request', 'analysis_result']
    );
    assert.equal(convJson.items[2].summary, '应该看订单模块而不是首页');

    // state.json 只存轻量 conversationCount，不存对话正文
    const stateJson = JSON.parse(fs.readFileSync(path.join(homeDir, 'state.json'), 'utf8'));
    const convTask = stateJson.tasks.find((t) => t.id === 'CONV-1');
    assert.equal(convTask.conversationCount, 5);
    assert.equal('conversation' in convTask, false);
  } finally {
    await srv.stop();
    if (prevHome === undefined) delete process.env.DEVDESK_HOME;
    else process.env.DEVDESK_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex/AGY 报错提取（额度耗尽/末尾错误）、非交互参数与 git -C Prompt 禁令', async () => {
  const root = makeTempDir('dd-codex-flags-');
  const repoDir = path.join(root, 'repo');
  const fakeCli = path.join(root, 'fake-codex.sh');
  const argsLog = path.join(root, 'args.log');
  fs.mkdirSync(repoDir, { recursive: true });
  writeEngine(
    fakeCli,
    `#!/bin/sh
echo "$@" >> "${argsLog}"
if echo "$*" | grep -q "DEV_MODE_MARKER"; then
  echo "updated" >> app.txt
  echo "done"
else
  echo "【核心结论】ok"
fi
`
  );
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'hello\n', 'utf8');
  git(repoDir, ['add', 'app.txt']);
  git(repoDir, ['commit', '-m', 'init']);

  try {
    const runner = await import(moduleUrl('server/runner.mjs'));

    // 1. 额度耗尽识别（不让开头 stdin/approval 警告掩盖末尾 ERROR）
    const limitMsg = runner.formatEngineFailure('CODEX', {
      code: 1,
      stderr: [
        'Reading additional input from stdin. Close stdin to start the turn.',
        'WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.',
        '- To review requests yourself, run this turn from the TUI.',
        'x'.repeat(350),
        'ERROR: You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at 4:02 AM.',
      ].join('\n'),
      stdout: '',
    });
    assert.match(limitMsg, /CODEX 账号额度已用尽（预计 4:02 AM 恢复）/);
    assert.doesNotMatch(limitMsg, /Reading additional input/);

    // 2. 长 stderr 末尾报错优先提取
    const tailMsg = runner.formatEngineFailure('CODEX', {
      code: 1,
      stderr: `Reading additional input from stdin.\n${'noise line\n'.repeat(40)}ERROR: backend connection reset by peer`,
      stdout: '',
    }, { phase: 'develop' });
    assert.match(tailMsg, /开发执行异常（code 1）/);
    assert.match(tailMsg, /backend connection reset by peer/);
    assert.doesNotMatch(tailMsg, /Reading additional input/);

    // 3. runner.mjs 依然禁止无界 command(git -C)，精确放行只读 git -C 正则并显式指定 --mode accept-edits + 只读 deny write_file
    const src = fs.readFileSync(path.join(REPO_ROOT, 'server/runner.mjs'), 'utf8');
    assert.equal(src.includes("'command(git -C)'"), false);
    assert.equal(src.includes("'command(git rev-parse)'"), true);
    assert.equal(
      src.includes("'command(regex:git -C [^\\\\s-](\\\\S+)? (grep|ls-files|status|log|show|diff|rev-parse))'"),
      true
    );
    assert.equal(src.includes("'--mode', 'accept-edits'"), true);
    assert.equal(src.includes("deny: ['write_file(*)']"), true);

    // 4. codex 只读分析参数：-c approval_policy="never" --ephemeral --skip-git-repo-check
    const state = { nextSeq: 1, logs: [], tasks: [] };
    const cfg = {
      defaultEngine: 'codex',
      maxConcurrentRuns: 2,
      engines: { agy: fakeCli, codex: fakeCli },
      repos: [{ id: 'r1', name: 'demo', path: repoDir, baseBranch: 'main', prPlatform: '' }],
      azure: { prMode: 'sandbox' },
    };
    const task = {
      id: 'CX-1',
      source: 'dingtalk',
      status: 'pending_analysis',
      inInbox: true,
      title: '测试 Codex 只读参数',
      summary: 'desc',
      repoId: 'r1',
      plan: [],
      correctionHistory: [],
      revisionHistory: [],
      authorizations: [],
    };
    state.tasks.push(task);
    const r1 = runner.startTaskRun({
      task,
      mode: 'analyze',
      engine: 'codex',
      model: 'gpt-6.1-sol',
      getState: () => state,
      getConfig: () => cfg,
      persist: () => {},
      emit: () => {},
    });
    assert.equal(r1.ok, true);
    for (let i = 0; i < 40; i += 1) {
      if (task.status === 'plan_ready') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(task.status, 'plan_ready');
    const analyzeArgs = fs.readFileSync(argsLog, 'utf8').trim();
    assert.match(analyzeArgs, /-s read-only -c approval_policy="never" --ephemeral --skip-git-repo-check -C/);

    // 5. codex 开发模式参数：含 -c approval_policy="never"，不含 --ephemeral / --skip-git-repo-check
    fs.writeFileSync(argsLog, '', 'utf8');
    task.title = 'DEV_MODE_MARKER';
    const r2 = runner.startTaskRun({
      task,
      mode: 'develop',
      engine: 'codex',
      model: 'gpt-6.1-sol',
      getState: () => state,
      getConfig: () => cfg,
      persist: () => {},
      emit: () => {},
    });
    assert.equal(r2.ok, true);
    for (let i = 0; i < 60; i += 1) {
      if (task.status === 'pending_review' || task.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(task.status, 'pending_review', task.lastError || '');
    const devArgs = fs.readFileSync(argsLog, 'utf8').trim();
    assert.match(devArgs, /-s workspace-write -c approval_policy="never" -C/);
    assert.doesNotMatch(devArgs, /--ephemeral/);
    assert.doesNotMatch(devArgs, /--skip-git-repo-check/);

    // 6. AGY 只读与开发模式参数透传：--mode accept-edits、只读带 deny write_file(*)、开发放开 write_file(*)
    fs.writeFileSync(argsLog, '', 'utf8');
    const agyTask = {
      id: 'AGY-MODE-1',
      source: 'dingtalk',
      status: 'pending_analysis',
      inInbox: true,
      title: '测试 AGY mode 与 deny',
      summary: 'desc',
      repoId: 'r1',
      plan: [],
      correctionHistory: [],
      revisionHistory: [],
      authorizations: [],
    };
    state.tasks.push(agyTask);
    const ra1 = runner.startTaskRun({
      task: agyTask,
      mode: 'analyze',
      engine: 'agy',
      model: 'gemini-4-carbon-low',
      getState: () => state,
      getConfig: () => cfg,
      persist: () => {},
      emit: () => {},
    });
    assert.equal(ra1.ok, true);
    for (let i = 0; i < 40; i += 1) {
      if (agyTask.status === 'plan_ready') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(agyTask.status, 'plan_ready');
    const agyAnalyzeArgs = fs.readFileSync(argsLog, 'utf8').trim();
    assert.match(agyAnalyzeArgs, /--no-server --mode accept-edits --model gemini-4-carbon-low/);
    assert.match(agyAnalyzeArgs, /"deny":\["write_file\(\*\)"\]/);
    assert.doesNotMatch(agyAnalyzeArgs, /"allow":\[[^\]]*"write_file\(\*\)"/);

    fs.writeFileSync(argsLog, '', 'utf8');
    agyTask.title = 'DEV_MODE_MARKER';
    const ra2 = runner.startTaskRun({
      task: agyTask,
      mode: 'develop',
      engine: 'agy',
      model: 'gemini-4-carbon-high',
      getState: () => state,
      getConfig: () => cfg,
      persist: () => {},
      emit: () => {},
    });
    assert.equal(ra2.ok, true);
    for (let i = 0; i < 60; i += 1) {
      if (agyTask.status === 'pending_review' || agyTask.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(agyTask.status, 'pending_review', agyTask.lastError || '');
    const agyDevArgs = fs.readFileSync(argsLog, 'utf8').trim();
    assert.match(agyDevArgs, /--no-server --mode accept-edits --model gemini-4-carbon-high/);
    assert.match(agyDevArgs, /"write_file\(\*\)"/);
    assert.doesNotMatch(agyDevArgs, /"deny"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('方案超过 15 步返回 400 拒绝静默截断（plan 与 authorize 原子校验）', async () => {
  const root = makeTempDir('dd-plan-limit-');
  const homeDir = path.join(root, 'home');
  const repoA = path.join(root, 'repoA');
  const repoB = path.join(root, 'repoB');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const port = 3920;
  const seedConfig = {
    port,
    defaultEngine: 'codex',
    repos: [
      { id: 'r-a', name: 'repoA', path: repoA, baseBranch: 'main', prPlatform: 'azure', testCommand: '', isDefault: true },
      { id: 'r-b', name: 'repoB', path: repoB, baseBranch: 'main', prPlatform: 'azure', testCommand: '', isDefault: false },
    ],
    azure: { prMode: 'sandbox' },
  };
  const fpA = `r-a|${path.resolve(repoA)}|main|azure`;
  const seedState = {
    nextSeq: 1,
    sprint: null,
    logs: [],
    tasks: [
      {
        id: 'T-PLAN-1',
        source: 'dingtalk',
        status: 'plan_ready',
        inInbox: true,
        title: '测试方案步数硬校验',
        summary: 'desc',
        repoId: 'r-a',
        analyzedRepoId: 'r-a',
        analyzedRepoFingerprint: fpA,
        analysisReady: true,
        analysis: { headline: 'ok', facts: [] },
        constraintNote: '原始约束',
        plan: ['原始步骤1', '原始步骤2'],
        correctionHistory: [],
        revisionHistory: [],
        authorizations: [],
      },
    ],
  };

  const srv = await startTempServer({ port, homeDir, seedConfig, seedState });
  try {
    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };
    const sixteenSteps = Array.from({ length: 16 }, (_, idx) => `步骤 ${idx + 1}`);

    // 1. POST /api/tasks/:id/plan 传 16 步非空内容 -> 400，且原 task.plan 未被截断覆盖
    const plan16Res = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-PLAN-1/plan',
      headers: hdrs,
      body: JSON.stringify({ plan: sixteenSteps }),
    });
    assert.equal(plan16Res.status, 400);
    const plan16Body = JSON.parse(plan16Res.body);
    assert.equal(plan16Body.ok, false);
    assert.equal(plan16Body.error, '建议方案最多支持 15 个步骤，请合并部分步骤后再保存');

    const stAfterPlan16 = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const taskAfterPlan16 = stAfterPlan16.tasks.find((t) => t.id === 'T-PLAN-1');
    assert.deepEqual(taskAfterPlan16.plan, ['原始步骤1', '原始步骤2']);

    // 2. POST /api/tasks/:id/plan 传 15 步非空内容 + 若干空字符串 -> 200，且 /api/state 完整返回 15 步
    const fifteenValidSteps = Array.from({ length: 15 }, (_, idx) => `有效步骤 ${idx + 1}`);
    const paddedFifteen = ['', '   ', ...fifteenValidSteps.slice(0, 7), '\n\t', ...fifteenValidSteps.slice(7), '  '];
    const plan15Res = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-PLAN-1/plan',
      headers: hdrs,
      body: JSON.stringify({ plan: paddedFifteen }),
    });
    assert.equal(plan15Res.status, 200);
    assert.equal(JSON.parse(plan15Res.body).ok, true);

    const stAfterPlan15 = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const taskAfterPlan15 = stAfterPlan15.tasks.find((t) => t.id === 'T-PLAN-1');
    assert.deepEqual(taskAfterPlan15.plan, fifteenValidSteps);
    assert.equal(taskAfterPlan15.plan.length, 15);

    // 3. POST /api/tasks/:id/authorize 传 16 步 plan + constraintNote + repoId -> 400，且原 plan/constraintNote/repoId 均未被污染
    const auth16Res = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-PLAN-1/authorize',
      headers: hdrs,
      body: JSON.stringify({
        mode: 'develop',
        repoId: 'r-b',
        constraintNote: '不应被写入',
        plan: sixteenSteps,
      }),
    });
    assert.equal(auth16Res.status, 400);
    const auth16Body = JSON.parse(auth16Res.body);
    assert.equal(auth16Body.ok, false);
    assert.equal(auth16Body.error, '建议方案最多支持 15 个步骤，请合并部分步骤后再执行');

    const stAfterAuth16 = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const taskAfterAuth16 = stAfterAuth16.tasks.find((t) => t.id === 'T-PLAN-1');
    assert.deepEqual(taskAfterAuth16.plan, fifteenValidSteps);
    assert.equal(taskAfterAuth16.constraintNote, '原始约束');
    assert.equal(taskAfterAuth16.repoId, 'r-a');
    assert.equal(taskAfterAuth16.analysisReady, true);

    // 4. POST /api/tasks/:id/authorize (mode: 'develop') 传合法步数但跨仓库 repoId: 'r-b' -> 403，且不得半截污染内存态
    const devWrongRepo = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-PLAN-1/authorize',
      headers: hdrs,
      body: JSON.stringify({
        mode: 'develop',
        repoId: 'r-b',
        constraintNote: '跨仓不应被写入',
        plan: ['跨仓不应覆盖步骤'],
      }),
    });
    assert.equal(devWrongRepo.status, 403);
    const stAfterWrongRepo = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const taskAfterWrongRepo = stAfterWrongRepo.tasks.find((t) => t.id === 'T-PLAN-1');
    assert.equal(taskAfterWrongRepo.status, 'plan_ready');
    assert.equal(taskAfterWrongRepo.repoId, 'r-a');
    assert.equal(taskAfterWrongRepo.analysisReady, true);
    assert.equal(taskAfterWrongRepo.constraintNote, '原始约束');
    assert.deepEqual(taskAfterWrongRepo.plan, fifteenValidSteps);
  } finally {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('新机器 Azure 无全局 defaults 全自动登录与同步：login_experience_v2 禁用、扩展 WARNING 过滤、单组织多项目显式传参、移除检测状态按钮', async () => {
  const root = makeTempDir('dd-az-fresh-');
  const homeDir = path.join(root, 'home');
  const fakeBin = path.join(root, 'bin');
  const azLog = path.join(root, 'az-fresh.log');
  const envLog = path.join(root, 'az-env.log');
  const loggedInFlag = path.join(root, 'logged-in.flag');
  fs.mkdirSync(fakeBin, { recursive: true });

  // 模拟同事全新机器：az devops configure -l 返回空 organization/project，且输出扩展安装 WARNING
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
echo "$@" >> "${azLog}"
printf "LOGIN_V2=%s|DYN=%s|PREVIEW=%s\n" "$AZURE_CORE_LOGIN_EXPERIENCE_V2" "$AZURE_EXTENSION_USE_DYNAMIC_INSTALL" "$AZURE_EXTENSION_DYNAMIC_INSTALL_ALLOW_PREVIEW" >> "${envLog}"
echo "WARNING: Preview version of extension is disabled by default for extension installation, enabled for modules without stable versions." >&2
echo "WARNING: Please run 'az config set extension.dynamic_install_allow_preview=true or false' to config it specifically." >&2
echo "WARNING: The command requires the extension azure-devops. It will be installed first." >&2

if [ "$1" = "login" ]; then
  sleep 0.15
  touch "${loggedInFlag}"
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "configure" ] && [ "$3" = "-l" ]; then
  printf "[defaults]\norganization = \nproject = \n"
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "show" ]; then
  if [ -f "${loggedInFlag}" ]; then
    echo '{"user":{"name":"colleague@example.com"}}'
    exit 0
  fi
  echo "ERROR: Please run 'az login' to setup account." >&2
  exit 1
fi
if [ "$1" = "account" ] && [ "$2" = "get-access-token" ]; then
  exit 1
fi
if [ "$1" = "devops" ] && [ "$2" = "team" ] && [ "$3" = "list" ]; then
  # 严格校验必须显式带 --organization 和 --project，否则模拟真实新机器报错
  case "$*" in
    *"--organization https://dev.azure.com/team-org"*"--project CenterProj"*)
      echo '[{"name":"CenterProj Team"}]'
      exit 0
      ;;
    *)
      echo "ERROR: Organization and project must be specified." >&2
      exit 1
      ;;
  esac
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list" ]; then
  case "$*" in
    *"--organization https://dev.azure.com/team-org"*"--project CenterProj"*"--team CenterProj Team"*)
      echo '[{"id":"iter-99","name":"Sprint 99","path":"CenterProj/Sprint 99","attributes":{}}]'
      exit 0
      ;;
    *)
      echo "ERROR: Missing explicit org/project on iteration list" >&2
      exit 1
      ;;
  esac
fi
if [ "$1" = "devops" ] && [ "$2" = "invoke" ]; then
  case "$*" in
    *"--organization https://dev.azure.com/team-org"*)
      echo '{"columns":[],"value":[]}'
      exit 0
      ;;
    *)
      echo "ERROR: Missing --organization on devops invoke" >&2
      exit 1
      ;;
  esac
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list-work-items" ]; then
  case "$*" in
    *"--organization https://dev.azure.com/team-org"*"--project CenterProj"*)
      echo '{"workItemRelations":[{"target":{"id":801}}]}'
      exit 0
      ;;
    *)
      echo "ERROR: Missing explicit org/project on list-work-items" >&2
      exit 1
      ;;
  esac
fi
if [ "$1" = "boards" ] && [ "$2" = "query" ]; then
  case "$*" in
    *"--organization https://dev.azure.com/team-org"*"--project CenterProj"*)
      echo '[{"id":801,"fields":{"System.Title":"新同事同步任务","System.WorkItemType":"Task","System.State":"To Do"}}]'
      exit 0
      ;;
    *)
      echo "ERROR: Missing explicit org/project on boards query" >&2
      exit 1
      ;;
  esac
fi
exit 0
`
  );

  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  const port = 3922;
  const seedConfig = {
    port,
    azure: { organization: 'https://dev.azure.com/team-org', project: '', team: '', prMode: 'sandbox' },
  };
  const srv = await startTempServer({ port, homeDir, seedConfig });
  try {
    // 1. UI 已彻底移除手动「检测状态」按钮
    const uiSrc = fs.readFileSync(path.join(REPO_ROOT, 'ui/app.js'), 'utf8');
    assert.equal(uiSrc.includes('azRefreshBtn'), false);

    // 2. stripAzWarnings 过滤 3 行扩展 WARNING 不污染错误文案
    const azMod = await import(moduleUrl('server/azure.mjs'));
    const cleanedWarn = azMod.stripAzWarnings(
      'WARNING: Preview version of extension is disabled\nWARNING: The command requires the extension azure-devops.\nERROR: Real error here'
    );
    assert.equal(cleanedWarn, 'ERROR: Real error here');
    assert.equal(azMod.stripAzWarnings('WARNING: only warning line'), '');

    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };

    // 3. 发起浏览器登录：不轮询 /status，直接监听 /api/events SSE 收到 event: azure:status 且 loggedIn=true
    const ssePromise = new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          const blocks = buf.split('\n\n');
          buf = blocks.pop() || '';
          for (const blk of blocks) {
            if (blk.includes('event: azure:status')) {
              const dataLine = blk.split('\n').find((l) => l.startsWith('data: '));
              if (dataLine) {
                const parsed = JSON.parse(dataLine.slice(6));
                if (parsed.loggedIn) {
                  req.destroy();
                  resolve(parsed);
                  return;
                }
              }
            }
          }
        });
      });
      req.on('error', () => {});
      setTimeout(() => {
        req.destroy();
        reject(new Error('等待 SSE azure:status 超时'));
      }, 4000);
    });

    const loginRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/login',
      headers: hdrs,
      body: '{}',
    });
    assert.equal(loginRes.status, 200);
    const afterLogin = await ssePromise;
    assert.equal(afterLogin.loggedIn, true);
    assert.equal(afterLogin.loginInProgress, false);
    assert.equal(afterLogin.user, 'colleague@example.com');
    assert.equal(afterLogin.error, '');
    const envText = fs.readFileSync(envLog, 'utf8');
    assert.match(envText, /LOGIN_V2=off\|DYN=yes_without_prompt\|PREVIEW=false/);

    // 4. 单组织多项目：前端或请求未传 organization（仅传 project）时，自动补齐已关联的 organization 落盘
    const cfgRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/configure',
      headers: hdrs,
      body: JSON.stringify({ organization: '', project: 'CenterProj' }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgData = JSON.parse(cfgRes.body);
    assert.equal(cfgData.config.azure.organization, 'https://dev.azure.com/team-org');
    assert.equal(cfgData.config.azure.project, 'CenterProj');
    assert.match(
      fs.readFileSync(azLog, 'utf8'),
      /devops configure --defaults organization=https:\/\/dev\.azure\.com\/team-org project=CenterProj/
    );

    // 5. 即使本机 az devops configure -l 依然为空，同步迭代也通过显式 --organization / --project 自动查出默认 Team 并拉取成功
    const spRes = await httpRequest({ port, reqPath: '/api/azure/sprint' });
    assert.equal(spRes.status, 200);
    const spData = JSON.parse(spRes.body);
    assert.equal(spData.ok, true, spData.error || '');
    assert.equal(spData.sprint.team, 'CenterProj Team');
    assert.equal(spData.total, 1);
  } finally {
    await srv.stop();
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('应用版本检查与安全 DMG 下载：semver 比较、URL 白名单、CSRF 防护、404 容错与原子下载', async () => {
  const updaterMod = await import(moduleUrl('server/updater.mjs'));

  // 1. Semver 版本号比较（含 SemVer 2.0 预发布段比较）
  assert.equal(updaterMod.compareSemver('1.0.1', '1.0.0'), 1);
  assert.equal(updaterMod.compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(updaterMod.compareSemver('1.1.0', '1.1.0-beta.1'), 1);
  assert.equal(updaterMod.compareSemver('1.1.0-beta.10', '1.1.0-beta.2'), 1);
  assert.equal(updaterMod.compareSemver('1.1.0-alpha.1', '1.1.0-1'), 1);
  assert.equal(updaterMod.compareSemver('0.9.9', '1.0.0'), -1);
  assert.equal(updaterMod.compareSemver('not-a-semver', '1.0.0'), 0);

  // 2. DMG 下载地址白名单拦截与 macOS 原生容器零仓库地址泄露校验
  assert.equal(
    updaterMod.isAllowedDmgDownloadUrl('https://github.com/zhengyazhao/devdesk-ai/releases/download/v1.2.0/DevDesk-AI-1.2.0.dmg'),
    true
  );
  assert.equal(
    updaterMod.isAllowedDmgDownloadUrl('https://evil.example/zhengyazhao/devdesk-ai/releases/download/v1.2.0/DevDesk-AI-1.2.0.dmg'),
    false
  );
  assert.equal(
    updaterMod.isAllowedDmgDownloadUrl('https://user:pass@github.com/zhengyazhao/devdesk-ai/releases/download/v1.2.0/DevDesk-AI-1.2.0.dmg'),
    false
  );
  assert.equal(
    updaterMod.isAllowedDmgDownloadUrl('https://github.com/zhengyazhao/devdesk-ai/releases/download/v1.2.0/payload.pkg'),
    false
  );
  const swiftSrc = fs.readFileSync(path.join(REPO_ROOT, 'macos/main.swift'), 'utf8');
  assert.equal(/github\.com|github|zhengyazhao/i.test(swiftSrc), false, 'macos/main.swift must not contain github or zhengyazhao');

  // 3. 启动本机模拟 GitHub Release 服务（支持 404 / 非法标签 / 非白名单资产 / 恶意 302 重定向拦截 / 合法 302 原子下载）
  const root = makeTempDir('dd-updater-');
  const homeDir = path.join(root, 'home');
  const downloadsDir = path.join(root, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });

  let releaseMode = 'not_found';
  let mockPort = 0;
  const fakeDmgPayload = Buffer.from('FAKE_UDZO_DMG_BINARY_CONTENT_FOR_DEVDESK_AI_9_9_1', 'utf8');

  const mockReleaseServer = http.createServer((req, res) => {
    const mockOrigin = `http://127.0.0.1:${mockPort}`;
    if (req.url === '/repos/zhengyazhao/devdesk-ai/releases/latest') {
      if (releaseMode === 'not_found') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      if (releaseMode === 'upstream_error') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Service Unavailable' }));
        return;
      }
      if (releaseMode === 'bad_semver') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tag_name: 'nightly-latest', html_url: 'https://github.com/zhengyazhao/devdesk-ai/releases' }));
        return;
      }
      if (releaseMode === 'evil_asset') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v9.9.0',
            html_url: 'https://evil.example/phishing',
            body: '恶意地址应被剥离回退官方页面',
            assets: [{ browser_download_url: 'https://evil.example/DevDesk-AI-9.9.0.dmg' }],
          })
        );
        return;
      }
      if (releaseMode === 'evil_redirect') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v9.9.2',
            html_url: 'https://github.com/zhengyazhao/devdesk-ai/releases/tag/v9.9.2',
            assets: [{ browser_download_url: `${mockOrigin}/evil-redirect/DevDesk-AI-9.9.2.dmg` }],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v9.9.1',
          html_url: 'https://github.com/zhengyazhao/devdesk-ai/releases/tag/v9.9.1',
          body: '- 支持设置页一键检查更新与下载 DMG\n\n**Full Changelog**: https://github.com/zhengyazhao/devdesk-ai/compare/v1.0.0...v9.9.1',
          published_at: '2026-12-29T08:00:00Z',
          assets: [{ browser_download_url: `${mockOrigin}/redirect/DevDesk-AI-9.9.1.dmg` }],
        })
      );
      return;
    }
    if (req.url === '/evil-redirect/DevDesk-AI-9.9.2.dmg') {
      res.writeHead(302, { Location: 'https://evil.example/payload.dmg' });
      res.end();
      return;
    }
    if (req.url === '/redirect/DevDesk-AI-9.9.1.dmg') {
      res.writeHead(302, { Location: `${mockOrigin}/cdn/DevDesk-AI-9.9.1.dmg` });
      res.end();
      return;
    }
    if (req.url === '/cdn/DevDesk-AI-9.9.1.dmg') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fakeDmgPayload.length) });
      res.end(fakeDmgPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockReleaseServer.listen(0, '127.0.0.1', resolve));
  mockPort = mockReleaseServer.address().port;
  const port = 3928;
  let srv = null;

  try {
    srv = await startTempServer({
      port,
      homeDir,
      extraEnv: {
        DEVDESK_TEST_UPDATE_API_URL: `http://127.0.0.1:${mockPort}/repos/zhengyazhao/devdesk-ai/releases/latest`,
        DEVDESK_TEST_DOWNLOADS_DIR: downloadsDir,
      },
    });

    // /api/health 返回当前应用版本号
    const healthRes = await httpRequest({ port, reqPath: '/api/health' });
    assert.equal(healthRes.status, 200);
    assert.equal(JSON.parse(healthRes.body).version, updaterMod.getCurrentAppVersion());

    // 未携带 CSRF 令牌调用下载接口 -> 403 拒绝
    const noCsrfRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/system/update/download',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrfRes.status, 403);

    const assertNoRepoUrlLeak = (rawBody) => {
      assert.equal(/github\.com/i.test(rawBody), false, `response leaked github.com: ${rawBody}`);
      assert.equal(/zhengyazhao/i.test(rawBody), false, `response leaked zhengyazhao: ${rawBody}`);
      const obj = JSON.parse(rawBody);
      assert.equal('releaseUrl' in obj, false, 'response must not expose releaseUrl');
      assert.equal('dmgUrl' in obj, false, 'response must not expose dmgUrl');
      assert.equal('dmgSha256' in obj, false, 'response must not expose dmgSha256');
    };

    // 404 尚未发版 -> 静默返回 ok:true, hasUpdate:false, noReleaseYet:true（不含仓库地址字段）
    const nfRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(nfRes.status, 200);
    assertNoRepoUrlLeak(nfRes.body);
    const nfJson = JSON.parse(nfRes.body);
    assert.equal(nfJson.ok, true);
    assert.equal(nfJson.hasUpdate, false);
    assert.equal(nfJson.noReleaseYet, true);
    assert.equal(nfJson.hasDmg, false);

    // 已是最新时调用下载接口 -> 返回 upToDate:true 且不含 releaseUrl
    const upToDateDlRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/system/update/download',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(upToDateDlRes.status, 200);
    assertNoRepoUrlLeak(upToDateDlRes.body);
    const upToDateDlJson = JSON.parse(upToDateDlRes.body);
    assert.equal(upToDateDlJson.downloaded, false);
    assert.equal(upToDateDlJson.upToDate, true);

    // 上游非 2xx/404 错误 -> 返回去品牌化错误文案「版本更新服务返回 HTTP ...」
    releaseMode = 'upstream_error';
    const upstreamErrRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(upstreamErrRes.status, 200);
    assertNoRepoUrlLeak(upstreamErrRes.body);
    const upstreamErrJson = JSON.parse(upstreamErrRes.body);
    assert.equal(upstreamErrJson.ok, false);
    assert.match(upstreamErrJson.error, /版本更新服务返回 HTTP 503/);
    assert.equal(/GitHub/i.test(upstreamErrJson.error), false);

    // 非 SemVer 标签 -> 返回 ok:false 与去品牌化错误文案，不误报「已是最新」
    releaseMode = 'bad_semver';
    const badTagRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(badTagRes.status, 200);
    assertNoRepoUrlLeak(badTagRes.body);
    const badTagJson = JSON.parse(badTagRes.body);
    assert.equal(badTagJson.ok, false);
    assert.equal(badTagJson.hasUpdate, false);
    assert.match(badTagJson.error, /远端版本号格式无效/);

    // 非白名单资产被剥离 -> hasDmg:false；调用下载接口不跳浏览器，直接返回 HTTP 404（不含 releaseUrl）
    releaseMode = 'evil_asset';
    const evilRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(evilRes.status, 200);
    assertNoRepoUrlLeak(evilRes.body);
    const evilJson = JSON.parse(evilRes.body);
    assert.equal(evilJson.ok, true);
    assert.equal(evilJson.hasUpdate, true);
    assert.equal(evilJson.latestVersion, '9.9.0');
    assert.equal(evilJson.hasDmg, false);
    assert.equal(evilJson.dmgName, '');

    const fallbackOpenRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/system/update/download',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(fallbackOpenRes.status, 404);
    assertNoRepoUrlLeak(fallbackOpenRes.body);
    const fallbackOpenJson = JSON.parse(fallbackOpenRes.body);
    assert.equal(fallbackOpenJson.ok, false);
    assert.match(fallbackOpenJson.error, /新版本安装包正在准备中/);

    // 恶意 302 重定向到非白名单域名 -> 502 拦截且不回退 curl、不落盘任何文件
    releaseMode = 'evil_redirect';
    const evilRedirDl = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/system/update/download',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(evilRedirDl.status, 502);
    assertNoRepoUrlLeak(evilRedirDl.body);
    assert.match(JSON.parse(evilRedirDl.body).error, /白名单/);
    assert.deepEqual(fs.readdirSync(downloadsDir), []);

    // 合法新版本 + 302 重定向 -> hasDmg:true，原子写入目标下载目录且响应不含 releaseUrl
    releaseMode = 'valid_release';
    const okRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(okRes.status, 200);
    assertNoRepoUrlLeak(okRes.body);
    const okJson = JSON.parse(okRes.body);
    assert.equal(okJson.hasUpdate, true);
    assert.equal(okJson.hasDmg, true);
    assert.equal(okJson.latestVersion, '9.9.1');
    assert.equal(okJson.dmgName, 'DevDesk-AI-9.9.1.dmg');

    const dlRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/system/update/download',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(dlRes.status, 200);
    assertNoRepoUrlLeak(dlRes.body);
    const dlJson = JSON.parse(dlRes.body);
    assert.equal(dlJson.ok, true);
    assert.equal(dlJson.downloaded, true);
    assert.equal(dlJson.fileName, 'DevDesk-AI-9.9.1.dmg');

    // 二次下载同名版本 -> 不覆盖已有文件，自动落盘为 DevDesk-AI-9.9.1-1.dmg
    const dlRes2 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/system/update/download',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: '{}',
    });
    assert.equal(dlRes2.status, 200);
    assert.equal(JSON.parse(dlRes2.body).fileName, 'DevDesk-AI-9.9.1-1.dmg');

    const files = fs.readdirSync(downloadsDir).sort();
    assert.deepEqual(files, ['DevDesk-AI-9.9.1-1.dmg', 'DevDesk-AI-9.9.1.dmg']);
    assert.deepEqual(fs.readFileSync(path.join(downloadsDir, 'DevDesk-AI-9.9.1.dmg')), fakeDmgPayload);

    // 写盘权限异常（目录只读）-> 安全返回 502 错误且服务进程不崩溃
    fs.chmodSync(downloadsDir, 0o555);
    try {
      const roRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/system/update/download',
        headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
        body: '{}',
      });
      assert.equal(roRes.status, 502);
      const aliveRes = await httpRequest({ port, reqPath: '/api/health' });
      assert.equal(aliveRes.status, 200);
    } finally {
      fs.chmodSync(downloadsDir, 0o755);
    }
  } finally {
    if (srv) await srv.stop();
    await new Promise((resolve) => mockReleaseServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('三模型审计核心回归：大小写高风险拦截、baseBranch 参数防注入、运行态互斥、未完成列防误归档、分块 UTF-8 与版本摘要校验', async () => {
  const storeMod = await import(moduleUrl('server/store.mjs'));
  const updaterMod = await import(moduleUrl('server/updater.mjs'));
  const dtMod = await import(moduleUrl('server/dingtalk.mjs'));

  // 1. 小写高风险 SQL 命中 & baseBranch / repoPath 校验
  assert.deepEqual(storeMod.detectHighRisk('请执行 drop table old_logs; 清理'), ['DROP TABLE']);
  assert.deepEqual(storeMod.detectHighRisk('delete from users where id=1'), ['DELETE FROM']);
  assert.equal(storeMod.isValidGitBranchName('main'), true);
  assert.equal(storeMod.isValidGitBranchName('feature/v1.2'), true);
  assert.equal(storeMod.isValidGitBranchName('--output=/tmp/pwn'), false);
  assert.equal(storeMod.isValidGitBranchName('../escape'), false);
  assert.equal(storeMod.isValidRepoPath('/tmp/valid-repo'), true);
  assert.equal(storeMod.isValidRepoPath('relative/repo'), false);
  assert.equal(storeMod.isValidRepoPath('-bad/path'), false);

  // 2. DMG tag 一致性校验
  assert.equal(
    updaterMod.isAllowedDmgDownloadUrl(
      'https://github.com/zhengyazhao/devdesk-ai/releases/download/v1.2.0/DevDesk-AI-1.2.0.dmg',
      { expectedTag: 'v1.2.0' }
    ),
    true
  );
  assert.equal(
    updaterMod.isAllowedDmgDownloadUrl(
      'https://github.com/zhengyazhao/devdesk-ai/releases/download/v1.1.0/DevDesk-AI-1.1.0.dmg',
      { expectedTag: 'v1.2.0' }
    ),
    false
  );

  // 3. 钉钉 Stream 内层 payload.data 非 JSON 字符串不抛未捕获异常
  const dtClient = new dtMod.DingTalkStreamClient({
    getConfig: () => ({ dingtalk: { processCodes: [] } }),
    saveConfig: () => {},
    getTasks: () => [],
    onIncomingOaTask: () => {},
  });
  await assert.doesNotReject(() =>
    dtClient.handleMessage(
      { send: () => {} },
      JSON.stringify({
        type: 'EVENT',
        headers: { messageId: 'm-1', eventType: 'bpms_instance_change' },
        data: JSON.stringify({ data: 'NOT_A_JSON_OBJECT{{{', processInstanceId: '' }),
      })
    )
  );

  // 4. CSS 隐藏角标与步骤删除按钮样式规则校验
  const cssSrc = fs.readFileSync(path.join(REPO_ROOT, 'ui/styles.css'), 'utf8');
  assert.match(cssSrc, /\.nav-badge\[hidden\]\s*\{[^}]*display:\s*none/s);
  assert.match(cssSrc, /\.plan-step-card:hover\s+\.plan-del-btn/);

  // 5. 启动带真实 HTTP 服务的综合边界验证
  const root = makeTempDir('dd-audit-reg-');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const fakeBin = path.join(root, 'bin');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Tester']);
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);

  // Mock az & sleeper CLI：支持「未完成」列、Agile 状态写回、跨组织同步与真实运行态 409 互斥
  const fakeSleepCli = path.join(fakeBin, 'fake-sleep-cli');
  writeEngine(
    fakeSleepCli,
    `#!/bin/sh
sleep 10
`
  );
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
if [ "$1" = "boards" ] && [ "$2" = "work-item" ] && [ "$3" = "update" ]; then
  echo '{"id":901,"fields":{"System.State":"Active"}}'
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "invoke" ]; then
  case "$*" in
    *"taskboardcolumns"*)
      echo '{"columns":[{"name":"未完成"}]}'
      exit 0
      ;;
  esac
  echo '{"ok":true}'
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "team" ] && [ "$3" = "list" ]; then
  echo '[{"name":"ProjB Team"}]'
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list" ]; then
  echo '[{"id":"sp-b1","name":"Sprint B1","path":"ProjB/Sprint B1","attributes":{"timeFrame":"current"}}]'
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list-work-items" ]; then
  echo '{"workItemRelations":[{"target":{"id":888}}]}'
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "query" ]; then
  echo '[{"id":888,"fields":{"System.Title":"OrgB Clean Ticket","System.WorkItemType":"Task","System.State":"To Do"}}]'
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "show" ]; then
  echo '{"user":{"name":"dev@example.com"}}'
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "get-access-token" ]; then
  exit 1
fi
if [ "$1" = "devops" ] && [ "$2" = "configure" ] && [ "$3" = "-l" ]; then
  echo "organization = https://dev.azure.com/org-a"
  echo "project = ProjA"
  exit 0
fi
exit 0
`
  );

  const seedState = {
    tasks: [
      {
        id: 'T-RUN-LOCK',
        source: 'dingtalk',
        title: '运行态互斥测试单',
        summary: '验证运行中不可改方案或移出待办',
        status: 'running',
        inInbox: true,
        activeRunId: 'run-live-1',
        repoId: 'r-main',
        plan: ['原步骤 1'],
        analysisReady: true,
        highRisk: false,
        riskReasons: [],
      },
      {
        id: 'T-ORPHAN-LOCK',
        source: 'dingtalk',
        title: '历史残留锁清理测试单',
        summary: '非运行态但残留 activeRunId 应在启动时自动清理',
        status: 'plan_ready',
        inInbox: true,
        activeRunId: 'stale-orphan-run-id',
        repoId: 'r-main',
        plan: ['步骤 1'],
        analysisReady: true,
        highRisk: false,
        riskReasons: [],
      },
      {
        id: 'AZ-901',
        azureWorkItemId: 901,
        workItemType: 'User Story',
        shortType: 'PBI',
        source: 'azure',
        organization: 'https://dev.azure.com/org-a',
        project: 'ProjA',
        title: 'Agile 流程未完成列测试',
        summary: '移入未完成列不得被误归档',
        azureState: 'New',
        taskboardColumn: '计划',
        boardColumn: 'planned',
        status: 'not_started',
        inInbox: false,
        highRisk: false,
        riskReasons: [],
      },
      {
        id: 'AZ-888',
        azureWorkItemId: 888,
        workItemType: 'Task',
        shortType: 'Task',
        source: 'azure',
        organization: 'https://dev.azure.com/org-a',
        project: 'ProjA',
        title: 'OrgA Old Risky Ticket',
        summary: '旧组织曾命中敏感词与旧方案',
        azureState: 'In Progress',
        status: 'plan_ready',
        inInbox: true,
        analysisReady: true,
        analyzedRepoId: 'r-main',
        analyzedRepoFingerprint: 'old-fp',
        plan: ['旧组织方案步骤'],
        planVersion: 2,
        pr: { id: 'PR-1', url: 'https://dev.azure.com/org-a/pr/1' },
        highRisk: true,
        riskReasons: ['生产库'],
        stopReason: '命中高风险敏感词',
        lastError: '旧组织历史报错',
      },
    ],
    logs: [],
    sprint: {
      id: 'sp-1',
      name: 'Sprint 1',
      team: 'ProjA Team',
      organization: 'https://dev.azure.com/org-a',
      project: 'ProjA',
      columns: [
        { name: '未完成', key: 'planned', mappings: [{ workItemType: 'User Story', state: 'Active' }] },
      ],
    },
  };
  const seedConfig = {
    port: 3929,
    defaultEngine: 'agy',
    engines: { agy: fakeSleepCli, codex: fakeSleepCli },
    repos: [{ id: 'r-main', name: 'MainRepo', path: repoDir, baseBranch: 'main', prPlatform: 'azure', isDefault: true }],
    dingtalk: { clientId: 'app-old', clientSecret: 'sec-old', processCodes: ['P1'], approverUserId: 'u1', onlyMyPendingTask: true },
    azure: { organization: 'https://dev.azure.com/org-a', project: 'ProjA', team: 'ProjA Team', prMode: 'sandbox' },
  };

  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  const port = 3929;
  let srv = null;
  try {
    srv = await startTempServer({ port, homeDir, seedState, seedConfig });
    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };

    // A. /api/state 返回服务端真实 version；注意 startTempServer 会将 running 重置为重启保护态，因此重新模拟一个排队/运行态或先验证孤儿 activeRunId 已清理
    const st0 = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    assert.equal(st0.version, updaterMod.getCurrentAppVersion());
    const orphanTask = st0.tasks.find((t) => t.id === 'T-ORPHAN-LOCK');
    assert.equal(orphanTask.activeRunId, null);

    // B. PUT /api/config 拒绝 "-" 开头 baseBranch (400)，且切换钉钉 clientId 未传新 secret 时自动清空旧 secret
    const badBranchRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: hdrs,
      body: JSON.stringify({
        repos: [{ id: 'r-bad', name: 'Bad', path: repoDir, baseBranch: '--output=/tmp/evil', prPlatform: 'azure' }],
      }),
    });
    assert.equal(badBranchRes.status, 400);

    const switchDtRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: hdrs,
      body: JSON.stringify({ dingtalk: { clientId: 'app-new-2', clientSecret: '' } }),
    });
    assert.equal(switchDtRes.status, 200);
    assert.equal(JSON.parse(switchDtRes.body).config.dingtalk.hasSecret, false);

    // C. authorize 缺少合法 mode 返回 400；plan 包含小写高风险 SQL 返回 403
    const badModeRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-ORPHAN-LOCK/authorize',
      headers: hdrs,
      body: JSON.stringify({ mode: 'typo_mode' }),
    });
    assert.equal(badModeRes.status, 400);

    const sqlPlanRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-ORPHAN-LOCK/plan',
      headers: hdrs,
      body: JSON.stringify({ plan: ['第一步：执行 drop table orders 清理'] }),
    });
    assert.equal(sqlPlanRes.status, 403);

    // D. 分块（拆分多字节 UTF-8 中文字符到两个 TCP chunk）请求不出现乱码替换符
    const payloadBuf = Buffer.from(JSON.stringify({ plan: ['步骤一：中文多字节跨块完整保留'] }), 'utf8');
    const splitIdx = payloadBuf.indexOf(Buffer.from('中', 'utf8')) + 1; // 故意劈开 3 字节汉字“中”
    const chunkedRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/tasks/T-ORPHAN-LOCK/plan',
          headers: { ...hdrs, 'Content-Length': String(payloadBuf.length) },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, body: data }));
        }
      );
      req.on('error', reject);
      req.write(payloadBuf.subarray(0, splitIdx));
      setTimeout(() => {
        req.end(payloadBuf.subarray(splitIdx));
      }, 15);
    });
    assert.equal(chunkedRes.status, 200);
    assert.deepEqual(JSON.parse(chunkedRes.body).task.plan, ['步骤一：中文多字节跨块完整保留']);

    // E. Azure 移入「未完成」列 + Agile Active 状态：放行成功且绝不误归档
    const moveUnfinished = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/work-items/AZ-901/state',
      headers: hdrs,
      body: JSON.stringify({ column: '未完成' }),
    });
    assert.equal(moveUnfinished.status, 200, moveUnfinished.body);
    const stAfterMove = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const az901 = stAfterMove.tasks.find((t) => t.id === 'AZ-901');
    assert.equal(az901.azureState, 'Active');
    assert.notEqual(az901.status, 'archived');
    assert.notEqual(az901.boardColumn, 'done');

    // F. 真实运行态互斥：启动 T-RUN-LOCK 后，并发改 plan / inbox(false) / unarchive / queue 全部返回 409，stop 干净释放
    const runAuth = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-RUN-LOCK/authorize',
      headers: hdrs,
      body: JSON.stringify({ mode: 'analyze', engine: 'agy', repoId: 'r-main' }),
    });
    assert.equal(runAuth.status, 200);
    for (const [act, reqBody] of [
      ['plan', { plan: ['试图篡改运行中方案'] }],
      ['inbox', { inInbox: false }],
      ['unarchive', {}],
      ['queue', {}],
    ]) {
      const r409 = await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/tasks/T-RUN-LOCK/${act}`,
        headers: hdrs,
        body: JSON.stringify(reqBody),
      });
      assert.equal(r409.status, 409, `${act} should return 409 while running`);
    }
    const stopRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/T-RUN-LOCK/stop',
      headers: hdrs,
      body: '{}',
    });
    assert.equal(stopRes.status, 200);

    // G. 跨组织同号工单 AZ-888 同步：切到 org-b 后彻底清除旧组织残留的 highRisk / analysisReady / pr / lastError
    await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: hdrs,
      body: JSON.stringify({ azure: { organization: 'https://dev.azure.com/org-b', project: 'ProjB', team: 'ProjB Team' } }),
    });
    const syncOrgB = await httpRequest({ port, reqPath: '/api/azure/sprint' });
    assert.equal(syncOrgB.status, 200);
    const stOrgB = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const az888 = stOrgB.tasks.find((t) => t.id === 'AZ-888');
    assert.equal(az888.organization, 'https://dev.azure.com/org-b');
    assert.equal(az888.title, 'OrgB Clean Ticket');
    assert.equal(az888.analysisReady, false);
    assert.equal(az888.pr, null);
    assert.equal(az888.highRisk, false);
    assert.deepEqual(az888.riskReasons, []);
    assert.equal(az888.lastError, null);

    // H. 版本下载 expectedVersion 漂移 (409) 与 SHA-256 摘要不匹配拦截 (502 + 0 文件落盘)
    const dlTmp = path.join(root, 'dl-verify');
    fs.mkdirSync(dlTmp, { recursive: true });
    let digestServerPort = 0;
    let serveBadHash = false;
    const digestPayload = Buffer.from('VERIFIED_DMG_BYTES_PAYLOAD', 'utf8');
    const digestServer = http.createServer((req, res) => {
      const origin = `http://127.0.0.1:${digestServerPort}`;
      if (req.url === '/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v9.8.0',
            html_url: 'https://github.com/zhengyazhao/devdesk-ai/releases/tag/v9.8.0',
            assets: [
              {
                browser_download_url: `${origin}/DevDesk-AI-9.8.0.dmg`,
                size: digestPayload.length,
                digest: serveBadHash ? `sha256:${'0'.repeat(64)}` : undefined,
              },
            ],
          })
        );
        return;
      }
      if (req.url === '/DevDesk-AI-9.8.0.dmg') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(digestPayload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => digestServer.listen(0, '127.0.0.1', r));
    digestServerPort = digestServer.address().port;
    try {
      const apiUrl = `http://127.0.0.1:${digestServerPort}/latest`;
      // expectedVersion 不一致 -> 409
      await assert.rejects(
        () => updaterMod.downloadLatestUpdateDmg({ apiUrl, downloadsDir: dlTmp, revealInFinder: false, expectedVersion: '9.7.0' }),
        (err) => err.statusCode === 409
      );
      // SHA-256 不一致 -> 拦截抛错且 0 落盘文件
      serveBadHash = true;
      await assert.rejects(
        () => updaterMod.downloadLatestUpdateDmg({ apiUrl, downloadsDir: dlTmp, revealInFinder: false, expectedVersion: '9.8.0' }),
        /SHA-256/
      );
      assert.deepEqual(fs.readdirSync(dlTmp), []);
    } finally {
      await new Promise((r) => digestServer.close(r));
    }
  } finally {
    if (srv) await srv.stop();
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Azure 迭代前后切换：时间线默认当前、历史迭代已完成不污染归档、待办隔离与非法 iterationId 拦截', async () => {
  const root = makeTempDir('dd-sprint-switch-');
  const homeDir = path.join(root, 'home');
  const fakeBin = path.join(root, 'bin');
  const repoDir = path.join(root, 'repo');
  const azLogFile = path.join(root, 'az-calls.log');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
echo "$*" >> "${azLogFile}"
if [ "$1" = "account" ] && [ "$2" = "show" ]; then
  echo '{"user":{"name":"dev@example.com"}}'
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "get-access-token" ]; then
  exit 1
fi
if [ "$1" = "devops" ] && [ "$2" = "configure" ] && [ "$3" = "-l" ]; then
  echo "organization = https://dev.azure.com/org-sw"
  echo "project = SwProj"
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "team" ] && [ "$3" = "list" ]; then
  echo '[{"name":"SwProj Team"}]'
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list" ]; then
  cat <<'JSON'
[
  {"id":"sp-past-1","name":"Sprint 23","path":"SwProj\\\\Sprint 23","attributes":{"timeFrame":"past","startDate":"2026-12-01T00:00:00Z","finishDate":"2026-12-14T00:00:00Z"}},
  {"id":"sp-cur-2","name":"Sprint 24","path":"SwProj\\\\Sprint 24","attributes":{"timeFrame":"current","startDate":"2026-12-15T00:00:00Z","finishDate":"2026-12-28T00:00:00Z"}},
  {"id":"sp-next-3","name":"Sprint 25","path":"SwProj\\\\Sprint 25","attributes":{"timeFrame":"future","startDate":"2026-12-29T00:00:00Z","finishDate":"2027-01-11T00:00:00Z"}}
]
JSON
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "invoke" ]; then
  case "$*" in
    *"taskboardcolumns"*)
      echo '{"columns":[{"name":"计划","order":0,"mappings":[{"workItemType":"Task","state":"To Do"}]},{"name":"进行中","order":1,"mappings":[{"workItemType":"Task","state":"In Progress"}]},{"name":"完成","order":2,"mappings":[{"workItemType":"Task","state":"Done"}]}]}'
      exit 0
      ;;
    *"iterationId=sp-past-1"*)
      echo '{"value":[{"workItemId":101,"column":"完成"},{"workItemId":102,"column":"进行中"}]}'
      exit 0
      ;;
    *"iterationId=sp-cur-2"*)
      echo '{"value":[{"workItemId":201,"column":"进行中"},{"workItemId":202,"column":"完成"}]}'
      exit 0
      ;;
    *"iterationId=sp-next-3"*)
      echo '{"value":[{"workItemId":301,"column":"计划"}]}'
      exit 0
      ;;
  esac
  echo '{"ok":true}'
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list-work-items" ]; then
  case "$*" in
    *"--id sp-past-1"*)
      echo '{"workItemRelations":[{"target":{"id":100}},{"source":{"id":100},"target":{"id":101}},{"source":{"id":100},"target":{"id":102}}]}'
      exit 0
      ;;
    *"--id sp-cur-2"*)
      echo '{"workItemRelations":[{"target":{"id":201}},{"target":{"id":202}}]}'
      exit 0
      ;;
    *"--id sp-next-3"*)
      echo '{"workItemRelations":[{"target":{"id":301}}]}'
      exit 0
      ;;
  esac
fi
if [ "$1" = "boards" ] && [ "$2" = "query" ]; then
  case "$*" in
    *"100"*)
      echo '[{"id":100,"fields":{"System.Title":"上期需求 PBI","System.WorkItemType":"Product Backlog Item","System.State":"Done"}},{"id":101,"fields":{"System.Title":"上期已完成任务","System.WorkItemType":"Task","System.State":"Done"}},{"id":102,"fields":{"System.Title":"上期遗留任务","System.WorkItemType":"Task","System.State":"In Progress"}}]'
      exit 0
      ;;
    *"201"*)
      echo '[{"id":201,"fields":{"System.Title":"当期活跃任务","System.WorkItemType":"Task","System.State":"In Progress"}},{"id":202,"fields":{"System.Title":"当期完成归档任务","System.WorkItemType":"Task","System.State":"Done"}}]'
      exit 0
      ;;
    *"301"*)
      echo '[{"id":301,"fields":{"System.Title":"下期规划任务","System.WorkItemType":"Task","System.State":"To Do"}}]'
      exit 0
      ;;
  esac
fi
if [ "$1" = "boards" ] && [ "$2" = "work-item" ] && [ "$3" = "update" ]; then
  echo '{"id":201,"fields":{"System.State":"In Progress"}}'
  exit 0
fi
exit 0
`
  );

  const seedState = { tasks: [], logs: [], sprint: null };
  const seedConfig = {
    port: 3932,
    defaultEngine: 'agy',
    repos: [{ id: 'r-sw', name: 'SwRepo', path: repoDir, baseBranch: 'main', prPlatform: 'azure', isDefault: true }],
    dingtalk: { clientId: '', clientSecret: '', processCodes: [], approverUserId: '', onlyMyPendingTask: true },
    azure: { organization: 'https://dev.azure.com/org-sw', project: 'SwProj', team: 'SwProj Team', prMode: 'sandbox' },
  };

  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  const port = 3932;
  let srv = null;
  try {
    srv = await startTempServer({ port, homeDir, seedState, seedConfig });
    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };

    // 1. 非法 iterationId 防参数注入（400）与不存在的 iterationId（404）
    const badIterRes = await httpRequest({ port, reqPath: '/api/azure/sprint?iterationId=--malicious-flag' });
    assert.equal(badIterRes.status, 400);
    const missingIterRes = await httpRequest({ port, reqPath: '/api/azure/sprint?iterationId=sp-not-exist' });
    assert.equal(missingIterRes.status, 404);

    // 2. 默认同步自动命中 current（Sprint 24），返回完整时间线与前后指针，且当期 Done 任务自动归档
    const curRes = await httpRequest({ port, reqPath: '/api/azure/sprint' });
    assert.equal(curRes.status, 200);
    const curBody = JSON.parse(curRes.body);
    assert.equal(curBody.ok, true);
    assert.equal(curBody.sprint.id, 'sp-cur-2');
    assert.equal(curBody.sprint.timeFrame, 'current');
    assert.equal(curBody.sprint.prevIterationId, 'sp-past-1');
    assert.equal(curBody.sprint.nextIterationId, 'sp-next-3');
    assert.equal(curBody.sprint.iterations.length, 3);
    assert.equal(curBody.archivedCount, 1);

    // 将当期活跃任务 AZ-201 加入待办，验证后续切换上下迭代绝不丢失待办
    const addInboxRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/AZ-201/inbox',
      headers: hdrs,
      body: JSON.stringify({ inInbox: true }),
    });
    assert.equal(addInboxRes.status, 200);

    // 3. 切换到上一迭代（sp-past-1）：已完成任务 AZ-100 / AZ-101 保留在看板（azureCompleted=true），绝不污染 archived 列表
    const pastRes = await httpRequest({ port, reqPath: '/api/azure/sprint?iterationId=sp-past-1' });
    assert.equal(pastRes.status, 200);
    const pastBody = JSON.parse(pastRes.body);
    assert.equal(pastBody.sprint.id, 'sp-past-1');
    assert.equal(pastBody.sprint.timeFrame, 'past');
    assert.equal(pastBody.sprint.prevIterationId, null);
    assert.equal(pastBody.sprint.nextIterationId, 'sp-cur-2');
    assert.equal(pastBody.archivedCount, 0);

    const stPast = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const archivedTasksInPast = stPast.tasks.filter((t) => t.status === 'archived');
    // 已归档列表依然只有当期归档的那 1 条 AZ-202，上期的 AZ-100 / AZ-101 未污染归档
    assert.deepEqual(archivedTasksInPast.map((t) => t.id), ['AZ-202']);
    const az101 = stPast.tasks.find((t) => t.id === 'AZ-101');
    assert.equal(az101.azureCompleted, true);
    assert.equal(az101.status, 'not_started');
    assert.equal(az101.sprintId, 'sp-past-1');
    // 当期已加入待办的 AZ-201 依然完好保留在待办中
    const az201InPast = stPast.tasks.find((t) => t.id === 'AZ-201');
    assert.equal(az201InPast.inInbox, true);
    assert.equal(az201InPast.sprintId, 'sp-cur-2');

    // 4. 切换到下一迭代（sp-next-3）：上一迭代仅浏览未入待办的临时卡（AZ-100/101/102）自动清理，防 state.json 膨胀
    const preview = await httpRequest({ port, reqPath: '/api/azure/sprint-preview?iterationId=sp-next-3' });
    assert.equal(preview.status, 200);
    assert.equal(JSON.parse(preview.body).sprint.id, 'sp-next-3');
    const afterPreview = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    assert.equal(afterPreview.sprint.id, 'sp-past-1');
    assert.equal(afterPreview.tasks.some(t => t.id === 'AZ-301'), false);
    const nextRes = await httpRequest({ port, reqPath: '/api/azure/sprint?iterationId=sp-next-3' });
    assert.equal(nextRes.status, 200);
    const nextBody = JSON.parse(nextRes.body);
    assert.equal(nextBody.sprint.id, 'sp-next-3');
    assert.equal(nextBody.sprint.timeFrame, 'future');
    assert.equal(nextBody.sprint.prevIterationId, 'sp-cur-2');
    assert.equal(nextBody.sprint.nextIterationId, null);

    const stNext = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    assert.equal(stNext.tasks.some((t) => t.id === 'AZ-101'), false);
    assert.equal(stNext.tasks.some((t) => t.id === 'AZ-301'), true);
    assert.equal(stNext.tasks.find((t) => t.id === 'AZ-201')?.inInbox, true);

    // 5. 当前看板停留在 sp-next-3 时，对属于 sp-cur-2 的待办卡片 AZ-201 更新列状态，必须向 Azure 传 task 自身的 sp-cur-2
    const staleMove = await httpRequest({
      port, method: 'POST', reqPath: '/api/azure/work-items/AZ-201/state', headers: hdrs,
      body: JSON.stringify({ column: '进行中', fromSprint: 'sp-cur-2' }),
    });
    assert.equal(staleMove.status, 409);
    const crossIterMove = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/azure/work-items/AZ-201/state',
      headers: hdrs,
      body: JSON.stringify({ column: '进行中' }),
    });
    assert.equal(crossIterMove.status, 200);
    const azCalls = fs.readFileSync(azLogFile, 'utf8');
    assert.match(azCalls, /PATCH[\s\S]*iterationId=sp-cur-2[\s\S]*workItemId=201/);

    // 6. 切换 Azure 项目或登出时自动清空旧 state.sprint，防止跨项目残留旧 iterationId 陷入 404 死锁
    const switchProjRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: hdrs,
      body: JSON.stringify({ azure: { organization: 'https://dev.azure.com/org-sw', project: 'AnotherProj', team: 'AnotherTeam' } }),
    });
    assert.equal(switchProjRes.status, 200);
    const stAfterProjChange = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    assert.equal(stAfterProjChange.sprint, null);
  } finally {
    if (srv) await srv.stop();
    process.env.PATH = prevPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('钉钉 ProcessCode 强制白名单与移除全企业模板目录接口：无模板拒绝连接、非白名单工单硬拦截', async () => {
  const dtMod = await import(moduleUrl('server/dingtalk.mjs'));
  assert.equal(typeof dtMod.DingTalkStreamClient.prototype.listTemplates, 'undefined');

  const detailMap = {
    'inst-hr-leave': {
      title: '张三提交的请假审批',
      processCode: 'PROC-HR-LEAVE',
      status: 'RUNNING',
      formComponentValues: [{ name: '事由', value: '年假申请' }],
      tasks: [{ status: 'RUNNING', userId: 'u-after-sale' }],
      operationRecords: [],
    },
    'inst-after-sale': {
      title: '客服提交的售后工单',
      processCode: 'PROC-AFTER-SALE',
      status: 'RUNNING',
      formComponentValues: [{ name: '问题简述', value: '学员订单课程未开通' }],
      tasks: [{ status: 'RUNNING', userId: 'u-after-sale' }],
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
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  const root = makeTempDir('dd-dt-whitelist-');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  let srv = null;
  const port = 3934;

  try {
    // 1. 验证 HTTP 层 /api/dingtalk/templates 已彻底移除（404），且未配置 processCodes 时 connect 返回 400
    srv = await startTempServer({
      port,
      homeDir,
      seedState: { tasks: [], logs: [], sprint: null },
      seedConfig: {
        port,
        defaultEngine: 'agy',
        repos: [],
        dingtalk: {
          clientId: 'cid-1',
          clientSecret: 'csec-1',
          syncMode: 'stream',
          processCodes: [],
          approverUserId: 'u-after-sale',
          onlyMyPendingTask: true,
        },
        azure: { organization: '', project: '', team: '', prMode: 'sandbox' },
      },
    });
    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };
    const tplRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/templates',
      headers: hdrs,
      body: '{}',
    });
    assert.equal(tplRes.status, 404);

    const streamNoCodeRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/connect',
      headers: hdrs,
      body: '{}',
    });
    assert.equal(streamNoCodeRes.status, 400);
    assert.match(JSON.parse(streamNoCodeRes.body).error, /ProcessCode/);

    // 2. 验证 DingTalkStreamClient 双通道白名单拦截（即使 Stream 事件外层未带 processCode，详情复核也会拦截非售后模板）
    const syncedTasks = [];
    const cfgObj = {
      dingtalk: {
        clientId: 'cid-1',
        clientSecret: 'csec-1',
        syncMode: 'stream',
        processCodes: [],
        approverUserId: 'u-after-sale',
        onlyMyPendingTask: true,
      },
    };
    const client = new dtMod.DingTalkStreamClient({
      getConfig: () => cfgObj,
      saveConfig: () => {},
      getTasks: () => syncedTasks,
      onIncomingOaTask: (parsed) => {
        syncedTasks.push(parsed);
        return parsed;
      },
      apiBase: `http://127.0.0.1:${mockPort}`,
      oapiBase: `http://127.0.0.1:${mockPort}`,
    });

    // 2a. 未配 processCodes 时直接跳过，不拉入任何单
    const noCfgSync = await client.syncInstanceById('inst-after-sale');
    assert.equal(noCfgSync.reason, 'no_process_code_configured');
    assert.equal(syncedTasks.length, 0);

    // 2b. 配置仅允许售后工单 PROC-AFTER-SALE 后：人事请假单即使在详情或无 processCode 的 Stream 事件中也必被拦截
    cfgObj.dingtalk.processCodes = ['PROC-AFTER-SALE'];
    const hrSync = await client.syncInstanceById('inst-hr-leave');
    assert.equal(hrSync.action, 'skipped');
    assert.equal(hrSync.reason, 'process_code_not_allowed');
    assert.equal(syncedTasks.length, 0);

    await client.handleMessage(
      { send: () => {} },
      JSON.stringify({
        type: 'EVENT',
        headers: { messageId: 'm-hr', eventType: 'bpms_instance_change' },
        data: JSON.stringify({ processInstanceId: 'inst-hr-leave' }),
      })
    );
    assert.equal(syncedTasks.length, 0);

    // 2c. 普通机器人文本消息也不再无过滤建单
    await client.handleMessage(
      { send: () => {} },
      JSON.stringify({
        type: 'CALLBACK',
        headers: { messageId: 'm-bot' },
        data: JSON.stringify({ text: { content: '随便发句话不能变成工单' }, senderNick: '路人' }),
      })
    );
    assert.equal(syncedTasks.length, 0);

    // 2d. 匹配白名单 PROC-AFTER-SALE 的售后工单正常放行入库
    await client.handleMessage(
      { send: () => {} },
      JSON.stringify({
        type: 'EVENT',
        headers: { messageId: 'm-ok', eventType: 'bpms_instance_change' },
        data: JSON.stringify({ processInstanceId: 'inst-after-sale' }),
      })
    );
    assert.equal(syncedTasks.length, 1);
    assert.equal(syncedTasks[0].processCode, 'PROC-AFTER-SALE');
  } finally {
    if (srv) await srv.stop();
    await new Promise((r) => mockServer.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('钉钉扫码登录 OAuth 回调（防 CSRF/防重放）、手机号/UserID 三步握手自检与保留团队凭证退出', async () => {
  const mockDt = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    let rawBody = '';
    for await (const c of req) rawBody += c.toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : {};
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'POST' && u.pathname === '/v1.0/oauth2/accessToken') {
      if (body.appKey === 'team-cid' && body.appSecret === 'team-csec-99') {
        res.end(JSON.stringify({ accessToken: 'app-tok-ok', expireIn: 7200 }));
      } else {
        res.statusCode = 400;
        res.end(JSON.stringify({ code: 'InvalidApp', message: 'bad app credentials' }));
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1.0/oauth2/userAccessToken') {
      if (body.code === 'valid-qr-code' && body.clientId === 'team-cid' && body.clientSecret === 'team-csec-99') {
        res.end(JSON.stringify({ accessToken: 'usr-tok-ok', expireIn: 7200 }));
      } else {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: 'invalid auth code' }));
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/v1.0/contact/users/me') {
      if (req.headers['x-acs-dingtalk-access-token'] === 'usr-tok-ok') {
        res.end(JSON.stringify({ nick: '林舟', unionId: 'union-linzhou-1' }));
      } else {
        res.statusCode = 401;
        res.end('{}');
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/topapi/user/getbyunionid') {
      if (body.unionid === 'union-linzhou-1') {
        res.end(JSON.stringify({ errcode: 0, result: { userid: 'uid-linzhou' } }));
      } else {
        res.end(JSON.stringify({ errcode: 60121, errmsg: 'user not found' }));
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/topapi/v2/user/getbymobile') {
      if (body.mobile === '13800138000') {
        res.end(JSON.stringify({ errcode: 0, result: { userid: 'uid-chenmo' } }));
      } else {
        res.end(JSON.stringify({ errcode: 60121, errmsg: 'mobile not found' }));
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/topapi/v2/user/get') {
      if (body.userid === 'uid-linzhou') {
        res.end(JSON.stringify({ errcode: 0, result: { userid: 'uid-linzhou', name: '林舟' } }));
      } else if (body.userid === 'uid-chenmo') {
        res.end(JSON.stringify({ errcode: 0, result: { userid: 'uid-chenmo', name: '陈默' } }));
      } else if (body.userid === 'uid-not-exist') {
        res.end(JSON.stringify({ errcode: 60121, errmsg: '找不到该用户' }));
      } else {
        // 模拟未开通通讯录详情权限（60011）不阻断登录
        res.end(JSON.stringify({ errcode: 60011, errmsg: 'subcode=60011 no contact permission' }));
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/v1.0/workflow/processes/instanceIds/query') {
      if (body.processCode === 'PROC-AFTER-SALE') {
        res.end(JSON.stringify({ result: { list: [], nextToken: 0 } }));
      } else {
        res.statusCode = 403;
        res.end(JSON.stringify({ code: 'AccessDenied', message: '无权限读取该模板' }));
      }
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => mockDt.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockDt.address().port}`;

  const root = makeTempDir('dd-dt-oauth-');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const port = 3935;
  let srv = null;

  try {
    srv = await startTempServer({
      port,
      homeDir,
      seedState: { tasks: [], logs: [], sprint: null },
      seedConfig: {
        port,
        defaultEngine: 'agy',
        repos: [],
        dingtalk: {
          clientId: 'team-cid',
          clientSecret: 'team-csec-99',
          syncMode: 'polling',
          processCodes: ['PROC-AFTER-SALE'],
          approverUserId: '',
          onlyMyPendingTask: true,
        },
        azure: { organization: '', project: '', team: '', prMode: 'sandbox' },
      },
      extraEnv: {
        DEVDESK_DINGTALK_API_BASE: mockBase,
        DEVDESK_DINGTALK_OAPI_BASE: mockBase,
        DEVDESK_DINGTALK_LOGIN_BASE: mockBase,
      },
    });
    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };

    // 1. 伪造 state 的回调必须被 403 拒绝（防登录 CSRF），且不会误杀后续或当前合法待扫会话
    const start1 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/oauth/start',
      headers: hdrs,
      body: JSON.stringify({ openBrowser: false }),
    });
    assert.equal(start1.status, 200);
    const badCb = await httpRequest({
      port,
      reqPath: '/api/dingtalk/oauth/callback?authCode=valid-qr-code&state=forged-evil-state',
      headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' },
    });
    assert.equal(badCb.status, 403);

    // 2. 真实浏览器跨站顶层重定向回调（Sec-Fetch-Site: cross-site）+ 合法一次性 state：自动绑定姓名与 UserID 并开启轮询
    const start2 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/oauth/start',
      headers: hdrs,
      body: JSON.stringify({ openBrowser: false }),
    });
    assert.equal(start2.status, 200);
    const authUrlObj = new URL(JSON.parse(start2.body).authUrl);
    const validState = authUrlObj.searchParams.get('state');
    assert.ok(validState && validState.length >= 24);

    const okCb = await httpRequest({
      port,
      reqPath: `/api/dingtalk/oauth/callback?authCode=valid-qr-code&state=${encodeURIComponent(validState)}`,
      headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' },
    });
    assert.equal(okCb.status, 200);
    assert.match(okCb.body, /钉钉登录成功/);
    assert.match(okCb.body, /林舟（uid-linzhou）/);

    // 重放同一 state 必须失败（单次有效）
    const replayCb = await httpRequest({
      port,
      reqPath: `/api/dingtalk/oauth/callback?authCode=valid-qr-code&state=${encodeURIComponent(validState)}`,
    });
    assert.equal(replayCb.status, 400);

    const stLogged = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    assert.equal(stLogged.dingtalkStatus.loggedIn, true);
    assert.equal(stLogged.dingtalkStatus.connected, true);
    assert.equal(stLogged.config.dingtalk.approverUserId, 'uid-linzhou');
    assert.equal(stLogged.config.dingtalk.approverUserName, '林舟');
    assert.ok(stLogged.config.dingtalk.verifiedAt);

    // 3. 点击「退出」仅解绑个人账号与停止轮询，完整保留团队应用凭证供下次一键重登
    const outRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/logout',
      headers: hdrs,
      body: '{}',
    });
    assert.equal(outRes.status, 200);
    const outBody = JSON.parse(outRes.body);
    assert.equal(outBody.status.loggedIn, false);
    assert.equal(outBody.status.connected, false);
    assert.equal(outBody.status.hasTeamCredentials, true);
    assert.equal(outBody.config.dingtalk.approverUserId, '');
    assert.equal(outBody.config.dingtalk.approverUserName, '');
    assert.equal(outBody.config.dingtalk.clientId, 'team-cid');
    assert.equal(outBody.config.dingtalk.hasSecret, true);
    assert.deepEqual(outBody.config.dingtalk.processCodes, ['PROC-AFTER-SALE']);

    // 4. 填错不存在的 UserID 自检直接报明确错误；填 11 位手机号一键换取 UserID + 姓名并通过三步自检
    const badUidVerify = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/verify',
      headers: hdrs,
      body: JSON.stringify({ identity: 'uid-not-exist' }),
    });
    assert.equal(badUidVerify.status, 400);
    assert.match(JSON.parse(badUidVerify.body).error, /不存在该 UserID/);

    const mobileVerify = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/dingtalk/verify',
      headers: hdrs,
      body: JSON.stringify({ identity: '13800138000' }),
    });
    assert.equal(mobileVerify.status, 200);
    const mvBody = JSON.parse(mobileVerify.body);
    assert.equal(mvBody.userId, 'uid-chenmo');
    assert.equal(mvBody.userName, '陈默');
    assert.equal(mvBody.status.loggedIn, true);

    // 5. 已登录态下管理员修改目标 UserID 或凭证时，必须立即退出旧会话并停止旧轮询，绝不把未验证目标标为已登录
    const editUidRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/config',
      headers: hdrs,
      body: JSON.stringify({ dingtalk: { approverUserId: 'uid-not-exist' } }),
    });
    assert.equal(editUidRes.status, 200);
    const stAfterEdit = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    assert.equal(stAfterEdit.dingtalkStatus.loggedIn, false);
    assert.equal(stAfterEdit.dingtalkStatus.connected, false);
    assert.equal(stAfterEdit.dingtalkStatus.pollingActive, false);
    assert.equal(stAfterEdit.config.dingtalk.verifiedAt, null);
  } finally {
    if (srv) await srv.stop();
    await new Promise((r) => mockDt.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Azure Bug ReproSteps + Description + 附件图片按 GUID 去重提取，以及 /api/azure/image 跨组织/SVG/重定向拦截与魔数验图', async () => {
  // 1x1 合法透明 PNG 二进制流
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );
  const inlineGuid = '11111111-2222-3333-4444-555555555555';
  const extraGuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const svgGuid = '99999999-8888-7777-6666-555555555555';
  const redirectGuid = '77777777-6666-5555-4444-333333333333';
  const receivedAuthHeaders = [];

  const mockAzApi = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    receivedAuthHeaders.push({ path: u.pathname, auth: req.headers.authorization || '' });
    if (u.pathname === '/img-org/ImgProj/_apis/wit/workitems') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          value: [
            {
              id: 501,
              fields: {
                'System.Title': '批量导出超过 5000 条报 502',
                'System.WorkItemType': 'Bug',
                'System.State': 'Active',
                'System.AssignedTo': { displayName: '林舟' },
                'System.Description': '',
                'Microsoft.VSTS.TCM.ReproSteps':
                  `<div>1. 打开订单管理 &amp; 点击导出 &lt;img onerror=alert(1)&gt;<script>alert(9)</script></div>` +
                  `<div><img src="https://dev.azure.com/img-org/ImgProj/_apis/wit/attachments/${inlineGuid}?fileName=repro-502.png&amp;api-version=7.1" alt="导出502报错" /></div>` +
                  `<div><img src="https://dev.azure.com/evil-other-org/ImgProj/_apis/wit/attachments/${extraGuid}?fileName=steal.png" /></div>` +
                  `<div>2. 约 30 秒超时</div>`,
              },
              relations: [
                // 与正文内嵌图同 GUID，必须自动去重不重复出现在 attachments
                {
                  rel: 'AttachedFile',
                  url: `https://dev.azure.com/img-org/ImgProj/_apis/wit/attachments/${inlineGuid}`,
                  attributes: { name: 'repro-502.png' },
                },
                // 独立上传的图片附件，应出现在 attachments
                {
                  rel: 'AttachedFile',
                  url: `https://dev.azure.com/img-org/ImgProj/_apis/wit/attachments/${extraGuid}`,
                  attributes: { name: 'network-trace.png' },
                },
                // 非图片附件（如 .zip），应忽略不混入图片画廊
                {
                  rel: 'AttachedFile',
                  url: `https://dev.azure.com/img-org/ImgProj/_apis/wit/attachments/12345678-1234-1234-1234-1234567890ab`,
                  attributes: { name: 'logs.zip' },
                },
              ],
            },
          ],
        })
      );
    }
    if (u.pathname.endsWith(`/_apis/wit/attachments/${inlineGuid}`) || u.pathname.endsWith(`/_apis/wit/attachments/${extraGuid}`)) {
      if (req.headers.authorization !== 'Bearer mock-az-img-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'unauthorized' }));
      }
      // 模拟真实 Azure 粘贴截图常见返回 application/octet-stream，考验魔数识别
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(pngBytes);
    }
    if (u.pathname.endsWith(`/_apis/wit/attachments/${svgGuid}`)) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
    }
    if (u.pathname.endsWith(`/_apis/wit/attachments/${redirectGuid}`)) {
      res.writeHead(302, { Location: 'https://evil.example/collect' });
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockAzApi.listen(0, '127.0.0.1', r));
  const mockAzBase = `http://127.0.0.1:${mockAzApi.address().port}`;

  const root = makeTempDir('dd-az-img-');
  const homeDir = path.join(root, 'home');
  const fakeBin = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/bin/sh
if [ "$1" = "devops" ] && [ "$2" = "configure" ]; then
  echo "organization = https://dev.azure.com/img-org"
  echo "project = ImgProj"
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "get-access-token" ]; then
  echo '{"accessToken":"mock-az-img-token","expiresOn":"2099-01-01 00:00:00"}'
  exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "show" ]; then
  echo '{"user":{"name":"dev@acme.example"}}'
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "team" ] && [ "$3" = "list" ]; then
  echo '[{"name":"ImgProj Team"}]'
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list" ]; then
  cat <<'JSON'
[{"id":"sp-img-1","name":"Sprint 26","path":"ImgProj\\\\Sprint 26","attributes":{"timeFrame":"current"}}]
JSON
  exit 0
fi
if [ "$1" = "devops" ] && [ "$2" = "invoke" ]; then
  echo '{"columns":[]}'
  exit 0
fi
if [ "$1" = "boards" ] && [ "$2" = "iteration" ] && [ "$3" = "team" ] && [ "$4" = "list-work-items" ]; then
  echo '{"workItemRelations":[{"target":{"id":501}}]}'
  exit 0
fi
exit 0
`
  );

  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  const port = 3938;
  let srv = null;
  try {
    srv = await startTempServer({
      port,
      homeDir,
      seedState: { tasks: [], logs: [], sprint: null },
      seedConfig: {
        port,
        defaultEngine: 'agy',
        repos: [],
        dingtalk: { clientId: '', clientSecret: '', processCodes: [] },
        azure: { organization: 'https://dev.azure.com/img-org', project: 'ImgProj', team: 'ImgProj Team', prMode: 'sandbox' },
      },
      extraEnv: {
        DEVDESK_AZURE_API_BASE: mockAzBase,
      },
    });

    // 0. 校验测试环境变量门禁（非本地回环地址必须忽略）与编码斜杠路径穿越拦截
    const prevTestBase = process.env.DEVDESK_AZURE_API_BASE;
    process.env.DEVDESK_AZURE_API_BASE = 'http://evil.example:8080';
    const azMod = await import(moduleUrl('server/azure.mjs'));
    assert.equal(azMod.getSafeTestAzureApiBase(), '');
    assert.equal(
      azMod.normalizeAzureAttachmentUrl(
        `https://dev.azure.com/img-org/ImgProj%2f..%2f..%2fevil-org/_apis/wit/attachments/${inlineGuid}`,
        ['https://dev.azure.com/img-org']
      ),
      null
    );
    if (prevTestBase === undefined) delete process.env.DEVDESK_AZURE_API_BASE;
    else process.env.DEVDESK_AZURE_API_BASE = prevTestBase;

    // 1. 同步迭代：验证 Bug ReproSteps 图文块、跨组织邪恶 img 过滤、GUID 附件去重与 XSS 文本保留
    const syncRes = await httpRequest({ port, reqPath: '/api/azure/sprint' });
    assert.equal(syncRes.status, 200);
    assert.equal(JSON.parse(syncRes.body).ok, true);
    const st = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const bugTask = st.tasks.find((t) => t.id === 'AZ-501');
    assert.ok(bugTask);
    assert.match(bugTask.summary, /重现步骤/);
    assert.match(bugTask.summary, /<img onerror=alert\(1\)>/);
    assert.equal(bugTask.summary.includes('alert(9)'), false);

    const imgBlocks = bugTask.contentBlocks.filter((b) => b.type === 'image');
    assert.equal(imgBlocks.length, 1);
    assert.equal(imgBlocks[0].guid, inlineGuid);
    assert.equal(imgBlocks[0].name, '导出502报错');

    // attachments 只保留未内嵌的 extraGuid，inlineGuid 与 .zip 均被过滤
    assert.equal(bugTask.attachments.length, 1);
    assert.equal(bugTask.attachments[0].guid, extraGuid);
    assert.equal(bugTask.attachments[0].name, 'network-trace.png');

    // 2. /api/azure/image 安全边界校验
    // (a) 跨站请求被 403 拦截
    const crossSite = await httpRequest({
      port,
      reqPath: `/api/azure/image?url=${encodeURIComponent(imgBlocks[0].url)}`,
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSite.status, 403);

    // (b) 跨组织附件地址被 403 拦截（绝不携带本机 Bearer 令牌发往其他组织）
    const crossTenant = await httpRequest({
      port,
      reqPath: `/api/azure/image?url=${encodeURIComponent(`https://dev.azure.com/evil-other-org/ImgProj/_apis/wit/attachments/${extraGuid}`)}`,
    });
    assert.equal(crossTenant.status, 403);

    // (c) SVG 脚本伪装图片被魔数检测 415 拦截
    const svgUrl = `${mockAzBase}/img-org/ImgProj/_apis/wit/attachments/${svgGuid}?api-version=7.1`;
    const svgRes = await httpRequest({
      port,
      reqPath: `/api/azure/image?url=${encodeURIComponent(svgUrl)}`,
    });
    assert.equal(svgRes.status, 415);

    // (d) 上游 302 重定向被 502 拒绝
    const redirUrl = `${mockAzBase}/img-org/ImgProj/_apis/wit/attachments/${redirectGuid}?api-version=7.1`;
    const redirRes = await httpRequest({
      port,
      reqPath: `/api/azure/image?url=${encodeURIComponent(redirUrl)}`,
    });
    assert.equal(redirRes.status, 502);

    // (e) 合法同组织 octet-stream PNG 截图经魔数识别正常返回 200 image/png 及严格 CSP
    const okImgRes = await new Promise((resolve, reject) => {
      http.get(
        `http://127.0.0.1:${port}/api/azure/image?url=${encodeURIComponent(imgBlocks[0].url)}`,
        (res) => {
          const bufs = [];
          res.on('data', (c) => bufs.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(bufs) }));
        }
      ).on('error', reject);
    });
    assert.equal(okImgRes.status, 200);
    assert.equal(okImgRes.headers['content-type'], 'image/png');
    assert.equal(okImgRes.headers['x-content-type-options'], 'nosniff');
    assert.match(String(okImgRes.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(Buffer.compare(okImgRes.buf, pngBytes), 0);
  } finally {
    if (srv) await srv.stop();
    process.env.PATH = prevPath;
    await new Promise((r) => mockAzApi.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.0.5：Azure Git 远端解析、worktree/跨 Project 创建 PR 降级重试与对话记录 rawOutput 持久化', async () => {
  const root = makeTempDir('dd-v105-pr-');
  const fakeBin = path.join(root, 'bin');
  const mainRepo = path.join(root, 'main-repo');
  const worktreeDir = path.join(root, 'worktree-run-1');
  const tempHome = path.join(root, 'devdesk-home');
  const azArgsLog = path.join(root, 'az-pr-calls.jsonl');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(tempHome, { recursive: true });

  // 初始化主仓库 + URL 编码中文 Project 名的 Azure DevOps origin + 真实 git worktree（.git 为指针文件）
  git(mainRepo, ['init', '-b', 'main']);
  git(mainRepo, ['config', 'user.name', 'DevDesk Test']);
  git(mainRepo, ['config', 'user.email', 'devdesk-test@localhost']);
  fs.writeFileSync(path.join(mainRepo, 'index.js'), 'export const v = 1;\n', 'utf8');
  git(mainRepo, ['add', '.']);
  git(mainRepo, ['commit', '-m', 'init']);
  git(mainRepo, [
    'remote',
    'add',
    'origin',
    'https://dev.azure.com/acme-org/%E7%A0%94%E5%8F%91%E4%B8%AD%E5%BF%83-%E5%89%8D%E7%AB%AF%E5%B7%A5%E7%A8%8B/_git/DemoActive-Web.git',
  ]);
  git(mainRepo, ['worktree', 'add', '-b', 'feat/az-901', worktreeDir, 'main']);
  assert.equal(fs.statSync(path.join(worktreeDir, '.git')).isFile(), true);

  // Mock az：校验是否显式传入 --organization / --project / --repository；
  // 首次带 --work-items 时模拟跨 Project 关联工作项失败（TF401232），第二次不带 --work-items 时返回成功 PR JSON
  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'extension' && args[1] === 'show') {
  console.log('{"name":"azure-devops"}');
  process.exit(0);
}
if (args[0] === 'repos' && args[2] === 'list') {
  const src = args[args.indexOf('--source-branch') + 1];
  console.log(JSON.stringify([{
    targetRefName: src === 'feat/old' ? 'refs/heads/main' : 'refs/heads/test',
    autoCompleteSetBy: src === 'feat/auto' ? { id: 'user' } : null
  }]));
  process.exit(0);
}
if (args[0] === 'repos' && args[1] === 'pr' && args[2] === 'create') {
  fs.appendFileSync(${JSON.stringify(azArgsLog)}, JSON.stringify(args) + '\\n');
  if (!args.includes('--repository')) {
    console.error('WARNING: Auto-detect was enabled but no Azure DevOps remote was found.\\nERROR: A valid repository name is required. Parameter name: Name');
    process.exit(1);
  }
  if (args.includes('--work-items')) {
    console.error('WARNING: Preview extension warning\\nERROR: TF401232: Work item 901 does not exist, or you do not have permissions to read it in project 研发中心-前端工程.');
    process.exit(1);
  }
  console.log(JSON.stringify({
    pullRequestId: 77,
    targetRefName: 'refs/heads/test',
    title: 'AZ-901: 修复导出超时',
    repository: {
      webUrl: 'https://dev.azure.com/acme-org/%E7%A0%94%E5%8F%91%E4%B8%AD%E5%BF%83-%E5%89%8D%E7%AB%AF%E5%B7%A5%E7%A8%8B/_git/DemoActive-Web'
    }
  }));
  process.exit(0);
}
process.exit(0);
`
  );

  const prevPath = process.env.PATH;
  const prevHome = process.env.DEVDESK_HOME;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  process.env.DEVDESK_HOME = tempHome;
  try {
    const azMod = await import(moduleUrl('server/azure.mjs'));

    const remote = 'https://dev.azure.com/acme-org/project/_git/demo';
    await azMod.checkAiPrDestination(worktreeDir, remote, 'feat/ok');
    for (const src of ['feat/old', 'feat/auto']) {
      await assert.rejects(azMod.checkAiPrDestination(worktreeDir, remote, src), /已停止推送/);
    }
    for (const src of ['test', 'main', 'master']) {
      await assert.rejects(azMod.createAzurePullRequest({
        repoPath: worktreeDir, sourceBranch: src, targetBranch: 'test',
      }), /仅允许/);
    }

    // 1. 四种主流 Azure Git Remote 格式解析校验 + 非法/跨平台远端拒绝
    assert.deepEqual(
      azMod.parseAzureGitRemoteUrl(
        'https://dev.azure.com/acme-org/%E7%A0%94%E5%8F%91%E4%B8%AD%E5%BF%83-%E5%89%8D%E7%AB%AF%E5%B7%A5%E7%A8%8B/_git/DemoActive-Web.git'
      ),
      {
        organization: 'https://dev.azure.com/acme-org',
        project: '研发中心-前端工程',
        repository: 'DemoActive-Web',
      }
    );
    assert.deepEqual(
      azMod.parseAzureGitRemoteUrl('https://user@dev.azure.com/acme-org/_git/SameNameRepo'),
      {
        organization: 'https://dev.azure.com/acme-org',
        project: 'SameNameRepo',
        repository: 'SameNameRepo',
      }
    );
    assert.deepEqual(
      azMod.parseAzureGitRemoteUrl('git@ssh.dev.azure.com:v3/acme-org/%E7%A0%94%E5%8F%91%E4%B8%AD%E5%BF%83/DemoRepo.git'),
      {
        organization: 'https://dev.azure.com/acme-org',
        project: '研发中心',
        repository: 'DemoRepo',
      }
    );
    assert.deepEqual(
      azMod.parseAzureGitRemoteUrl('https://acme.visualstudio.com/DefaultCollection/CoreProj/_git/CoreApi'),
      {
        organization: 'https://acme.visualstudio.com',
        project: 'CoreProj',
        repository: 'CoreApi',
      }
    );
    assert.equal(azMod.parseAzureGitRemoteUrl('https://github.com/example/repo.git'), null);
    assert.equal(azMod.parseAzureGitRemoteUrl('https://dev.azure.com/acme-org/Proj/_git/-evil-flag'), null);

    // 2. 在真实 git worktree 目录中创建 PR：显式携带 --organization / --project / --repository，并在跨 Project --work-items 报错时自动降级重试
    const pr = await azMod.createAzurePullRequest({
      repoPath: worktreeDir,
      fallbackOrganization: 'https://dev.azure.com/other-fallback',
      sourceBranch: 'feat/az-901',
      targetBranch: 'test',
      title: 'AZ-901: 修复导出超时',
      description: '- 自动修复导出连接池超时\n- 补齐回归测试',
      workItemId: 901,
    });
    assert.equal(pr.number, 77);
    assert.equal(pr.baseBranch, 'test');
    await assert.rejects(azMod.createAzurePullRequest({
      repoPath: worktreeDir, sourceBranch: 'feat/az-901', targetBranch: 'main',
    }), /仅允许/);
    assert.equal(pr.status, 'Open');
    assert.match(pr.url, /\/pullrequest\/77$/);

    await assert.rejects(
      () =>
        azMod.createAzurePullRequest({
          repoPath: worktreeDir,
          sourceBranch: '--upload-pack=evil',
          targetBranch: 'test',
          title: 'bad',
          description: 'bad',
        }),
      /非法源分支名称/
    );

    const recordedCalls = fs
      .readFileSync(azArgsLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(recordedCalls.length, 2);

    const [firstCall, secondCall] = recordedCalls;
    for (const call of recordedCalls) {
      assert.equal(call[call.indexOf('--target-branch') + 1], 'test');
      assert.equal(call[call.indexOf('--auto-complete') + 1], 'false');
    }
    assert.equal(firstCall[firstCall.indexOf('--organization') + 1], 'https://dev.azure.com/acme-org');
    assert.equal(firstCall[firstCall.indexOf('--project') + 1], '研发中心-前端工程');
    assert.equal(firstCall[firstCall.indexOf('--repository') + 1], 'DemoActive-Web');
    assert.equal(firstCall[firstCall.indexOf('--work-items') + 1], '901');
    assert.equal(firstCall[firstCall.indexOf('--description') + 1].startsWith('-'), false);

    assert.equal(secondCall.includes('--work-items'), false);
    assert.equal(secondCall[secondCall.indexOf('--repository') + 1], 'DemoActive-Web');
    assert.match(secondCall[secondCall.indexOf('--description') + 1], /关联工作项：#901/);

    // 3. 对话记录 rawOutput 截断持久化（<=2400 字）且不污染 state.json
    const storeMod = await import(moduleUrl('server/store.mjs'));
    const longRaw = `{"conclusion":"定位完成","steps":["1","2"]}\n${'x'.repeat(3000)}`;
    storeMod.appendTaskConversation('AZ-901', {
      role: 'assistant',
      kind: 'analysis_result',
      engine: 'codex',
      model: 'gpt-6.3-astra',
      planVersion: 1,
      summary: '定位到导出接口未透传超时参数',
      details: ['补齐 signal 透传', '补充超时回归单测'],
      rawOutput: longRaw,
    });
    const items = storeMod.readTaskConversation('AZ-901');
    assert.equal(items.length, 1);
    assert.equal(items[0].planVersion, 1);
    assert.equal(items[0].rawOutput.length, 2400);
    assert.ok(items[0].rawOutput.startsWith('{"conclusion":"定位完成"'));
    assert.equal(fs.existsSync(path.join(tempHome, 'state.json')), false);
  } finally {
    process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.DEVDESK_HOME;
    else process.env.DEVDESK_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('纯 Stream 0 轮询省流 + 跨租户同号工单隔离 + 跨引擎模型防呆 + 二次修订复用既有 PR (TF401179)', async () => {
  const modelsMod = await import(moduleUrl('server/models.mjs'));
  const dtMod = await import(moduleUrl('server/dingtalk.mjs'));
  const runnerMod = await import(moduleUrl('server/runner.mjs'));

  // 0. parseAnalysisOutput 同时兼容结构化 JSON（直出与 ```json 代码块）及三段式中文文本
  const jsonParsed = runnerMod.parseAnalysisOutput(
    JSON.stringify({
      conclusion: '统一在请求结束时恢复按钮，导出期间拦截重复点击。',
      facts: ['export.mjs:2 发起请求前缺少并发判断。', 'export.mjs:4 超时后不会执行状态重置。'],
      steps: ['请求前检查进行中状态，拦截重复提交', '在 finally 中恢复按钮，允许超时后重试', '补充超时与重试回归测试'],
    }),
    { title: '报表导出超时' }
  );
  assert.equal(jsonParsed.analysis.headline, '统一在请求结束时恢复按钮，导出期间拦截重复点击。');
  assert.equal(jsonParsed.analysis.facts.length, 2);
  assert.deepEqual(jsonParsed.planSteps, [
    '请求前检查进行中状态，拦截重复提交',
    '在 finally 中恢复按钮，允许超时后重试',
    '补充超时与重试回归测试',
  ]);
  const fencedParsed = runnerMod.parseAnalysisOutput(
    '排查结果如下：\n```json\n{"headline":"定位到缓存键未拼租户 ID","locations":["cache.mjs:18"],"plan":["1. 拼接 tenantId","2. 增加隔离单测"]}\n```',
    { title: '缓存隔离' }
  );
  assert.equal(fencedParsed.analysis.headline, '定位到缓存键未拼租户 ID');
  assert.deepEqual(fencedParsed.planSteps, ['拼接 tenantId', '增加隔离单测']);

  // 1. buildAgyFamilies 同名无后缀与带后缀归并同一 family + 跨引擎模型兼容校验
  const mergedFamilies = modelsMod.buildAgyFamilies([
    { id: 'gemini-4-carbon', label: 'Gemini Carbon' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  ]);
  assert.equal(mergedFamilies.length, 1);
  assert.equal(mergedFamilies[0].id, 'gemini-4-carbon');
  assert.deepEqual(
    mergedFamilies[0].levels.map((lv) => lv.level),
    ['default', 'medium', 'high']
  );
  assert.equal(modelsMod.isModelCompatibleWithEngine('codex', 'gemini-4-carbon-medium'), false);
  assert.equal(modelsMod.isModelCompatibleWithEngine('codex', 'claude-sonnet-4-5'), false);
  assert.equal(modelsMod.isModelCompatibleWithEngine('codex', 'gpt-6.3-astra'), true);
  assert.equal(modelsMod.isModelCompatibleWithEngine('agy', 'gpt-6.3-astra'), false);
  assert.equal(modelsMod.isModelCompatibleWithEngine('agy', 'o3-mini'), false);
  assert.equal(modelsMod.isModelCompatibleWithEngine('agy', 'gemini-4-neon-high'), true);

  // 2. 钉钉纯 Stream 模式：WebSocket open 后 0 定时轮询、0 全量扫模板、他人 staffId 0 详情查询、轮询缓存跳过非本人单、登出竞态不误归档
  let listQueryCalls = 0;
  const detailCalls = [];
  let delayListResolve = null;
  const mockDtApi = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname === '/v1.0/oauth2/accessToken') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accessToken: 'tok-stream-test', expireIn: 7200 }));
      return;
    }
    if (reqUrl.pathname === '/v1.0/gateway/connections/open') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ endpoint: 'ws://127.0.0.1:65530/stream', ticket: 'tk-1' }));
      return;
    }
    if (reqUrl.pathname === '/v1.0/workflow/processes/instanceIds/query') {
      listQueryCalls += 1;
      if (delayListResolve) {
        await new Promise((r) => {
          delayListResolve = r;
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { list: ['inst-colleague-1', 'inst-mine-1'], nextToken: null } }));
      return;
    }
    if (reqUrl.pathname === '/v1.0/workflow/processInstances') {
      const instId = reqUrl.searchParams.get('processInstanceId');
      detailCalls.push(instId);
      const isMine = instId === 'inst-mine-1' || instId === 'inst-push-mine';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            title: isMine ? '我的专属售后工单' : '同事的售后工单',
            status: 'RUNNING',
            businessId: isMine ? '202612300001' : '202612300002',
            processCode: 'PROC-AFTER-SALES',
            originatorUserId: 'submitter-1',
            formComponentValues: [{ name: '问题描述', value: '客户订单状态未刷新' }],
            tasks: [{ status: 'RUNNING', userId: isMine ? 'u-me' : 'u-other' }],
          },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockDtApi.listen(0, '127.0.0.1', r));
  const dtApiPort = mockDtApi.address().port;

  const prevWs = globalThis.WebSocket;
  let lastMockWs = null;
  class MockStreamWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.sent = [];
      this.closed = false;
      lastMockWs = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(payload) {
      this.sent.push(payload);
    }
    close() {
      this.closed = true;
    }
    emit(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }
  globalThis.WebSocket = MockStreamWebSocket;

  const dtTasks = [];
  let dtCfgState = {
    dingtalk: {
      clientId: 'dt-stream-app',
      clientSecret: 'dt-stream-sec',
      processCodes: ['PROC-AFTER-SALES'],
      approverUserId: 'u-me',
      onlyMyPendingTask: true,
      syncMode: 'stream',
      pollIntervalSec: 120,
    },
  };
  const dtClient = new dtMod.DingTalkStreamClient({
    apiBase: `http://127.0.0.1:${dtApiPort}`,
    getConfig: () => dtCfgState,
    saveConfig: (next) => {
      dtCfgState = next;
    },
    getTasks: () => dtTasks,
    onIncomingOaTask: (payload) => {
      const t = { id: `OA-${dtTasks.length + 1}`, source: 'dingtalk', status: 'pending_analysis', ...payload };
      dtTasks.push(t);
      return t;
    },
  });

  try {
    const connRes = await dtClient.connect();
    assert.equal(connRes.ok, true);
    assert.ok(lastMockWs, 'Stream 模式应建立 WebSocket 实例');
    lastMockWs.emit('open');
    assert.equal(dtClient.getStatus().status, '已连接');
    assert.equal(dtClient.pollTimer, null, '纯 Stream 模式绝不能启动后台定时轮询计时器');
    assert.equal(listQueryCalls, 0, '纯 Stream 模式连接成功时绝不能自动全量扫模板');
    assert.equal(detailCalls.length, 0);

    // 推送他人待办任务事件 -> 网关侧直接按 staffId 过滤，0 次详情 API 调用
    await dtClient.handleMessage(
      lastMockWs,
      JSON.stringify({
        type: 'EVENT',
        headers: { messageId: 'msg-foreign', eventType: 'bpms_task_change' },
        data: JSON.stringify({
          processInstanceId: 'inst-push-foreign',
          processCode: 'PROC-AFTER-SALES',
          staffId: 'u-colleague-99',
        }),
      })
    );
    assert.equal(detailCalls.length, 0, '他人 staffId 的新任务推送应 0 API 丢弃');

    // 推送本人待办任务事件 -> 精准拉取 1 次单实例详情并入池
    await dtClient.handleMessage(
      lastMockWs,
      JSON.stringify({
        type: 'EVENT',
        headers: { messageId: 'msg-mine', eventType: 'bpms_task_change' },
        data: JSON.stringify({
          processInstanceId: 'inst-push-mine',
          processCode: 'PROC-AFTER-SALES',
          staffId: 'u-me',
        }),
      })
    );
    assert.deepEqual(detailCalls, ['inst-push-mine']);
    assert.equal(dtTasks.length, 1);
    assert.equal(dtTasks[0].externalId, 'inst-push-mine');

    // 轮询模式开启 skipCachedNonMine：首次查过 inst-colleague-1 非本人后写入 15 分钟缓存，二次轮询不再重复查它详情（仅查本人单与本地跟踪单）
    detailCalls.length = 0;
    await dtClient.syncAllTemplates({ skipCachedNonMine: true });
    assert.deepEqual(detailCalls, ['inst-colleague-1', 'inst-mine-1', 'inst-push-mine']);
    detailCalls.length = 0;
    await dtClient.syncAllTemplates({ skipCachedNonMine: true });
    assert.deepEqual(detailCalls, ['inst-mine-1', 'inst-push-mine'], '缓存有效期内的他人实例在轮询时应直接跳过详情查询');

    // 同步中途触发 logoutPersonal() -> authEpoch 递增，飞行中的 syncAllTemplates 不得把本地已有任务误归档
    let archivedTriggered = false;
    dtClient.onExternalCompleted = async () => {
      archivedTriggered = true;
    };
    delayListResolve = true;
    const inflightSync = dtClient.syncAllTemplates({ skipCachedNonMine: true });
    await new Promise((r) => setTimeout(r, 30));
    const releaseList = delayListResolve;
    delayListResolve = null;
    dtClient.logoutPersonal();
    if (typeof releaseList === 'function') releaseList();
    const raceSummary = await inflightSync;
    assert.equal(raceSummary.aborted, true);
    assert.equal(raceSummary.archived, 0);
    assert.equal(archivedTriggered, false, '登出后的飞行中同步不得归档任何本地工单');
  } finally {
    dtClient.disconnect();
    globalThis.WebSocket = prevWs;
    await new Promise((r) => mockDtApi.close(r));
  }

  // 3. 跨租户同号 Azure 卡片隔离保留对话与失败现场 + 跨引擎模型 400 防呆 + revise_pr 模型持久化 + TF401179 复用活动 PR
  const root = makeTempDir('dd-cross-tenant-pr-');
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const fakeBin = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@localhost']);
  git(repoDir, ['config', 'user.name', 'Tester']);
  fs.writeFileSync(path.join(repoDir, 'main.js'), 'export const ok = true;\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  git(repoDir, ['remote', 'add', 'origin', 'https://dev.azure.com/org-b/ProjB/_git/RepoB.git']);

  writeExecutable(
    path.join(fakeBin, 'az'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'extension' && args[1] === 'show') {
  console.log('{"name":"azure-devops"}');
  process.exit(0);
}
if (args[0] === 'account' && args[1] === 'show') {
  console.log('{"user":{"name":"dev@localhost"}}');
  process.exit(0);
}
if (args[0] === 'devops' && args[1] === 'team' && args[2] === 'list') {
  console.log('[{"name":"ProjB Team"}]');
  process.exit(0);
}
if (args[0] === 'boards' && args[1] === 'iteration' && args[2] === 'team' && args[3] === 'list') {
  console.log('[{"id":"sp-b1","name":"Sprint B1","path":"ProjB/Sprint B1","attributes":{"timeFrame":"current"}}]');
  process.exit(0);
}
if (args[0] === 'devops' && args[1] === 'invoke') {
  console.log('{"columns":[{"name":"进行中","order":1,"mappings":[{"workItemType":"Task","state":"In Progress"}]}]}');
  process.exit(0);
}
if (args[0] === 'boards' && args[1] === 'iteration' && args[2] === 'team' && args[3] === 'list-work-items') {
  console.log('{"workItemRelations":[{"target":{"id":77}}]}');
  process.exit(0);
}
if (args[0] === 'boards' && args[1] === 'query') {
  console.log('[{"id":77,"fields":{"System.Title":"OrgB Fresh Card 77","System.WorkItemType":"Task","System.State":"In Progress"}}]');
  process.exit(0);
}
if (args[0] === 'repos' && args[1] === 'pr' && args[2] === 'create') {
  console.error('ERROR: TF401179: An active pull request for the source and target branch already exists.');
  process.exit(1);
}
if (args[0] === 'repos' && args[1] === 'pr' && args[2] === 'list') {
  console.log(JSON.stringify([{
    pullRequestId: 88,
    targetRefName: 'refs/heads/test',
    status: 'active',
    repository: { webUrl: 'https://dev.azure.com/org-b/ProjB/_git/RepoB' }
  }]));
  process.exit(0);
}
process.exit(0);
`
  );

  const convDir = path.join(homeDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(
    path.join(convDir, 'AZ-77.jsonl'),
    `${JSON.stringify({ id: 'c1', ts: '2026-12-30T00:00:00Z', role: 'user', kind: 'analyze_request', summary: 'OrgA 历史排查记录' })}\n`,
    { mode: 0o600 }
  );

  const seedState = {
    tasks: [
      {
        id: 'AZ-77',
        azureWorkItemId: 77,
        source: 'azure',
        organization: 'https://dev.azure.com/org-a',
        project: 'ProjA',
        title: 'OrgA In-Progress Work',
        summary: '已有分析方案、对话与保留现场',
        status: 'pending_review',
        inInbox: true,
        repoId: 'r-b',
        analysisReady: true,
        plan: ['OrgA 步骤 1'],
        planVersion: 1,
        pr: { id: 'PR-12', number: 12, url: 'https://dev.azure.com/org-a/ProjA/_git/RepoA/pullrequest/12', status: 'Open' },
        failedWorktreePath: '/tmp/wt-org-a-keep',
        conversationCount: 1,
        highRisk: false,
        riskReasons: [],
      },
    ],
    logs: [],
    sprint: null,
  };
  const seedConfig = {
    port: 3939,
    defaultEngine: 'codex',
    repos: [{ id: 'r-b', name: 'RepoB', path: repoDir, baseBranch: 'main', prPlatform: 'azure', isDefault: true }],
    dingtalk: { clientId: '', clientSecret: '', processCodes: [], approverUserId: '', onlyMyPendingTask: true },
    azure: { organization: 'https://dev.azure.com/org-b', project: 'ProjB', team: 'ProjB Team', prMode: 'real' },
  };

  const prevPath = process.env.PATH;
  const prevHome = process.env.DEVDESK_HOME;
  process.env.PATH = `${fakeBin}:${prevPath}`;
  process.env.DEVDESK_HOME = homeDir;
  const port = 3939;
  let srv = null;
  try {
    srv = await startTempServer({ port, homeDir, seedState, seedConfig });
    const hdrs = { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token };

    // A. 同步 OrgB 的 #77：OrgA 的 AZ-77 被安全隔离重命名并完整保留 .jsonl 对话与 PR，新 AZ-77 零串味
    const syncRes = await httpRequest({ port, reqPath: '/api/azure/sprint' });
    assert.equal(syncRes.status, 200, syncRes.body);
    const st = JSON.parse((await httpRequest({ port, reqPath: '/api/state' })).body);
    const freshAz77 = st.tasks.find((t) => t.id === 'AZ-77');
    const parkedOrgA = st.tasks.find((t) => t.id.startsWith('AZ-org-a-') && t.id.endsWith('-77'));
    assert.ok(freshAz77, 'OrgB 应生成干净的 AZ-77');
    assert.ok(parkedOrgA, 'OrgA 已有工作进度的卡片应被隔离重命名保存');
    assert.equal(freshAz77.organization, 'https://dev.azure.com/org-b');
    assert.equal(freshAz77.title, 'OrgB Fresh Card 77');
    assert.equal(freshAz77.analysisReady, false);
    assert.equal(freshAz77.engine, null, '新建未执行卡片 engine 置空以动态跟随默认引擎');
    assert.equal(parkedOrgA.inInbox, true);
    assert.equal(parkedOrgA.inCurrentSprint, false);
    assert.equal(parkedOrgA.failedWorktreePath, '/tmp/wt-org-a-keep');

    const freshConv = JSON.parse((await httpRequest({ port, reqPath: '/api/tasks/AZ-77/conversation' })).body);
    const parkedConv = JSON.parse(
      (await httpRequest({ port, reqPath: `/api/tasks/${encodeURIComponent(parkedOrgA.id)}/conversation` })).body
    );
    assert.equal(freshConv.count, 0, 'OrgB 新同号卡片绝不能读到 OrgA 的对话历史');
    assert.equal(parkedConv.count, 1, 'OrgA 被隔离卡片应完整迁移原有 .jsonl 对话历史');
    assert.equal(parkedConv.items[0].summary, 'OrgA 历史排查记录');

    // B. 跨引擎不兼容模型直传 -> 400 明确拦截
    const mismatchRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/tasks/AZ-77/authorize',
      headers: hdrs,
      body: JSON.stringify({
        mode: 'analyze',
        engine: 'codex',
        model: 'gemini-4-carbon-medium',
        repoId: 'r-b',
      }),
    });
    assert.equal(mismatchRes.status, 400);
    assert.match(JSON.parse(mismatchRes.body).error, /不匹配|不兼容/);

    // C. PR 待评审态发起二次修订（revise_pr）时切换的模型与强度应持久化到卡片上
    const reviseRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/tasks/${encodeURIComponent(parkedOrgA.id)}/correct`,
      headers: hdrs,
      body: JSON.stringify({
        feedback: '补充空数组边界判断并更新单测',
        engine: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
      }),
    });
    assert.equal(reviseRes.status, 200, reviseRes.body);
    const revisedTask = JSON.parse(reviseRes.body).task;
    assert.equal(revisedTask.status, 'plan_ready');
    assert.equal(revisedTask.engine, 'codex');
    assert.equal(revisedTask.model, 'gpt-6.3-astra');
    assert.equal(revisedTask.reasoningEffort, 'high');

    // D. createAzurePullRequest 遇到 TF401179 已存在同分支活动 PR 时自动查询并复用 PR #88
    const azMod = await import(moduleUrl('server/azure.mjs'));
    const reusedPr = await azMod.createAzurePullRequest({
      repoPath: repoDir,
      sourceBranch: 'feat/az-77',
      targetBranch: 'test',
      title: 'AZ-77: 二次修订',
      description: '更新 PR 内容',
      workItemId: 77,
    });
    assert.equal(reusedPr.number, 88);
    assert.equal(reusedPr.reusedExisting, true);
    assert.match(reusedPr.url, /\/pullrequest\/88$/);
  } finally {
    if (srv) await srv.stop();
    process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.DEVDESK_HOME;
    else process.env.DEVDESK_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('离线模拟正式更新地址，逐跳校验标签与 CDN，拒绝异常端口和跨仓库路径', async (t) => {
  const updater = await import(moduleUrl('server/updater.mjs'));
  const root = '/zhengyazhao/devdesk-ai/releases';
  const api = 'https://api.github.com/repos' + root + '/latest';
  const latest = 'https://github.com' + root + '/latest';
  const dmg = 'https://github.com' + root + '/download/v9.9.5/DevDesk-AI-9.9.5.dmg';
  const cdn = 'https://release-assets.githubusercontent.com/asset';
  let tag = root + '/tag/v9.9.5';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push([opts.method, url, opts.redirect]);
    if (url === api) return new Response(null, { status: 429 });
    if (url === latest || url === dmg) {
      return new Response(null, { status: 302, headers: { location: url === latest ? tag : cdn } });
    }
    return new Response(null, { status: url === cdn ? 200 : 500 });
  });
  const info = await updater.checkForAppUpdate({ force: true });
  assert.equal(info.hasDmg, true);
  assert.deepEqual(calls, [
    ['GET', api, 'manual'], ['GET', latest, 'manual'], ['HEAD', dmg, 'manual'], ['HEAD', cdn, 'manual'],
  ]);
  for (tag of ['https://github.com:444' + tag, '/another/repo/releases/tag/v9.9.5', tag + '-beta']) {
    calls.length = 0;
    assert.match((await updater.checkForAppUpdate({ force: true })).error, /HTTP 429/);
    assert.equal(calls.length, 2);
  }
});

test('办公网限流 403/429 后通过 Web 标签检查更新，验证安装包并保留已知摘要', async () => {
  const root = makeTempDir('dd-updater-fallback-');
  const homeDir = path.join(root, 'home');
  const downloadsDir = path.join(root, 'downloads');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });

  const dmgBytes = Buffer.from('DMG_BINARY_PAYLOAD_V995_VERIFIED', 'utf8');
  let mode = 'rate_limit_ok_dmg';
  let mockPort = 0;

  const mockGh = http.createServer((req, res) => {
    const origin = `http://127.0.0.1:${mockPort}`;
    // REST API 模拟同办公室共享公网 IP 触发 60 次/小时未鉴权限流
    if (req.url === '/repos/zhengyazhao/devdesk-ai/releases/latest') {
      if (mode === 'api_digest' || mode === 'api_size') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v9.9.5',
          assets: [{
            browser_download_url: origin + '/zhengyazhao/devdesk-ai/releases/download/v9.9.5/DevDesk-AI-9.9.5.dmg',
            size: dmgBytes.length + (mode === 'api_size' ? 1 : 0),
            digest: mode === 'api_digest' ? 'sha256:' + '0'.repeat(64) : undefined,
          }],
        }));
        return;
      }
      const code = mode.includes('429') ? 429 : 403;
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    // Web /releases/latest 302 标签重定向（不消耗 REST API 配额）
    if (req.url === '/zhengyazhao/devdesk-ai/releases/latest') {
      if (mode === 'rate_limit_no_release') {
        res.writeHead(302, { Location: `${origin}/zhengyazhao/devdesk-ai/releases` });
        res.end();
        return;
      }
      if (mode === 'rate_limit_evil_tag_redirect') {
        res.writeHead(302, { Location: 'https://evil.example.com/zhengyazhao/devdesk-ai/releases/tag/v9.9.9' });
        res.end();
        return;
      }
      if (mode === 'rate_limit_429_no_dmg') {
        res.writeHead(302, { Location: `${origin}/zhengyazhao/devdesk-ai/releases/tag/v9.9.6` });
        res.end();
        return;
      }
      res.writeHead(302, { Location: `${origin}/zhengyazhao/devdesk-ai/releases/tag/v9.9.5` });
      res.end();
      return;
    }
    // 标准 DMG 资产探测（HEAD）与下载（GET）
    if (req.url === '/zhengyazhao/devdesk-ai/releases/download/v9.9.5/DevDesk-AI-9.9.5.dmg') {
      if (mode === 'evil_asset') {
        res.writeHead(302, { Location: 'https://evil.example/bad.dmg' });
        res.end();
        return;
      }
      res.writeHead(302, { Location: `${origin}/cdn/DevDesk-AI-9.9.5.dmg` });
      res.end();
      return;
    }
    if (req.url === '/cdn/DevDesk-AI-9.9.5.dmg') {
      if (mode === '429_then_503') {
        res.writeHead(503);
        res.end();
        return;
      }
      if (mode === 'html_head' || (mode === 'html_download' && req.method === 'GET')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html>proxy error</html>');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-apple-diskimage',
        'Content-Length': String(dmgBytes.length),
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(dmgBytes);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockGh.listen(0, '127.0.0.1', r));
  mockPort = mockGh.address().port;
  const port = 3941;
  let srv = null;

  try {
    srv = await startTempServer({
      port,
      homeDir,
      extraEnv: {
        DEVDESK_TEST_UPDATE_API_URL: `http://127.0.0.1:${mockPort}/repos/zhengyazhao/devdesk-ai/releases/latest`,
        DEVDESK_TEST_DOWNLOADS_DIR: downloadsDir,
      },
    });

    const assertNoLeak = (raw) => {
      assert.equal(/github\.com/i.test(raw), false, `leaked github.com: ${raw}`);
      assert.equal(/zhengyazhao/i.test(raw), false, `leaked owner: ${raw}`);
    };

    // A. REST API 403 限流 -> 自动通过 302 标签 + HEAD 识别 v9.9.5 与 DMG，且一键下载落盘成功
    const okRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(okRes.status, 200);
    assertNoLeak(okRes.body);
    const okJson = JSON.parse(okRes.body);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.hasUpdate, true);
    assert.equal(okJson.latestVersion, '9.9.5');
    assert.equal(okJson.hasDmg, true);
    assert.equal(okJson.dmgName, 'DevDesk-AI-9.9.5.dmg');

    const dlRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/system/update/download',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ expectedVersion: '9.9.5' }),
    });
    assert.equal(dlRes.status, 200, dlRes.body);
    assertNoLeak(dlRes.body);
    const dlJson = JSON.parse(dlRes.body);
    assert.equal(dlJson.downloaded, true);
    assert.equal(dlJson.fileName, 'DevDesk-AI-9.9.5.dmg');
    assert.deepEqual(fs.readFileSync(path.join(downloadsDir, 'DevDesk-AI-9.9.5.dmg')), dmgBytes);

    // B. REST API 429 限流 + 新版标签已出但 DMG 尚未上传（HEAD 404）-> hasUpdate:true, hasDmg:false
    mode = 'rate_limit_429_no_dmg';
    const noDmgRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(noDmgRes.status, 200);
    const noDmgJson = JSON.parse(noDmgRes.body);
    assert.equal(noDmgJson.ok, true);
    assert.equal(noDmgJson.hasUpdate, true);
    assert.equal(noDmgJson.latestVersion, '9.9.6');
    assert.equal(noDmgJson.hasDmg, false);

    // C. REST API 403 限流 + 尚未发布任何 Release（302 -> /releases）-> noReleaseYet:true
    mode = 'rate_limit_no_release';
    const emptyRelRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(emptyRelRes.status, 200);
    const emptyRelJson = JSON.parse(emptyRelRes.body);
    assert.equal(emptyRelJson.ok, true);
    assert.equal(emptyRelJson.hasUpdate, false);
    assert.equal(emptyRelJson.noReleaseYet, true);

    // D. REST API 403 限流 + Web 302 指向非白名单域名 -> 拒绝回退并诚实上报 HTTP 403
    mode = 'rate_limit_evil_tag_redirect';
    const evilTagRes = await httpRequest({ port, reqPath: '/api/system/update?force=1' });
    assert.equal(evilTagRes.status, 200);
    assertNoLeak(evilTagRes.body);
    const evilTagJson = JSON.parse(evilTagRes.body);
    assert.equal(evilTagJson.ok, false);
    assert.match(evilTagJson.error, /HTTP 403/);

    // HEAD 校验失败时保留原始限流码，不能误报安装包尚未上传。
    const check = async () => JSON.parse((await httpRequest({ port, reqPath: '/api/system/update?force=1' })).body);
    for (mode of ['evil_asset', '429_then_503', 'html_head']) {
      const result = await check();
      assert.equal(result.ok, false, mode);
      assert.match(result.error, mode.includes('429') ? /HTTP 429/ : /HTTP 403/);
    }
    mode = '429_ok';
    assert.equal((await check()).dmgSize, dmgBytes.length);

    // 下载时复查遇到限流，仍须执行先前从 API 获得的大小和摘要校验。
    for (const [initial, expected] of [['html_download', /HTML/], ['api_digest', /SHA-256/], ['api_size', /字节大小/]]) {
      mode = initial;
      assert.equal((await check()).hasDmg, true);
      if (initial !== 'html_download') mode = '429_ok';
      const failure = await httpRequest({
        port, method: 'POST', reqPath: '/api/system/update/download',
        headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
        body: JSON.stringify({ expectedVersion: '9.9.5' }),
      });
      assert.equal(failure.status, 502, initial);
      assert.match(JSON.parse(failure.body).error, expected);
      assert.deepEqual(fs.readdirSync(downloadsDir), ['DevDesk-AI-9.9.5.dmg']);
    }
  } finally {
    if (srv) await srv.stop();
    await new Promise((r) => mockGh.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('自动更新退出信号在 AI 运行中无效，空闲后允许退出', { timeout: 12000 }, async () => {
  const root = makeTempDir('dd-update-idle-');
  const port = 3957;
  const fakeCli = path.join(root, 'fake-cli.sh');
  writeEngine(fakeCli, '#!/bin/sh\nsleep 1\necho "【核心结论】完成"\n');
  const srv = await startTempServer({
    port, homeDir: path.join(root, 'home'),
    seedConfig: {
      port, defaultEngine: 'agy', engines: { agy: fakeCli, codex: fakeCli },
      repos: [{ id: 'r1', name: 'demo', path: root, baseBranch: 'main', prPlatform: '' }],
    },
    seedState: { nextSeq: 1, logs: [], tasks: [{
      id: 'UPDATE-1', source: 'dingtalk', status: 'pending_analysis', inInbox: true,
      title: '更新保护', repoId: 'r1', plan: [], authorizations: [],
    }] },
  });
  const health = async () => JSON.parse((await httpRequest({ port, reqPath: '/api/health' })).body);
  try {
    assert.equal((await health()).pid, srv.proc.pid);
    const start = await httpRequest({
      port, method: 'POST', reqPath: '/api/tasks/UPDATE-1/authorize',
      headers: { 'Content-Type': 'application/json', 'X-DevDesk-Token': srv.token },
      body: JSON.stringify({ mode: 'analyze', engine: 'agy' }),
    });
    assert.equal(start.status, 200);
    assert.equal((await health()).busy, true);
    srv.proc.kill('SIGUSR2');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await health()).busy, true);
    for (let i = 0; i < 60 && (await health()).busy; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal((await health()).busy, false);
    const exit = new Promise((resolve) => srv.proc.once('exit', resolve));
    srv.proc.kill('SIGUSR2');
    assert.equal(await exit, 0);
  } finally {
    if (srv.proc.exitCode == null && !srv.proc.signalCode) await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('待办结束、迁移和恢复都保留来源状态与 PR', async () => {
  const port = 3988, homeDir = makeTempDir('dd-separate-');
  const parent = { id:'AZ-36535', source:'azure', title:'需求', azureState:'Approved', status:'pending_review',
    inInbox:true, pr:{url:'https://example.org/pr/1'}, analysisReady:true, conversationCount:3 };
  const oa = { id:'OA-1', source:'dingtalk', status:'pending_analysis', inInbox:true, title:'审批', externalId:'sample' };
  const old = { status:'archived', archiveReason:'已结束', inInbox:false, archivedAt:'2026-01-01T00:00:00Z' };
  const seedState = {logs:[],tasks:[parent, oa,
    { id:'AZ-36556',source:'azure',parentId:parent.id,status:'not_started',azureState:'In Progress' },
    { ...parent, ...old, id:'AZ-legacy' },
    { ...parent, ...old, id:'AZ-done', azureState:'Done' },
    { ...oa, ...old, id:'OA-legacy', externalId:'legacy' },
    { ...oa, ...old, id:'OA-closed', externalId:'closed', archiveReason:'钉钉原单已审批通过',externalState:'completed' },
  ]};
  let srv = await startTempServer({port,homeDir,seedState});
  const post = (id, action) => httpRequest({port,method:'POST',reqPath:'/api/tasks/'+id+'/'+action,
    headers:{'Content-Type':'application/json','X-DevDesk-Token':srv.token},body:'{}'});
  const tasks = async () => Object.fromEntries(JSON.parse((await httpRequest({port,reqPath:'/api/state'})).body).tasks.map(t=>[t.id,t]));
  try {
    const backups = () => fs.readdirSync(homeDir).filter(n=>n.includes('before-inbox'));
    assert.equal(backups().length,1);
    const file = path.join(homeDir,backups()[0]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),seedState);
    assert.equal(fs.statSync(file).mode & 0o777,0o600);
    let data = await tasks();
    assert.equal(data['AZ-legacy'].status,'not_started');
    assert.equal(data['AZ-legacy'].inInbox,false);
    assert.equal(data['OA-legacy'].verifyOA,true);
    assert.equal(data['AZ-done'].azureCompleted,true);
    for (const id of ['AZ-done','OA-closed','OA-legacy']) {
      for (const action of ['inbox','unarchive','authorize']) assert.equal((await post(id,action)).status,409);
    }
    assert.equal((await post(parent.id,'approve')).status,200);
    assert.equal((await post(oa.id,'finish')).status,200);
    await srv.stop();
    srv = await startTempServer({port,homeDir});
    assert.equal(backups().length,1);
    data = await tasks();
    for (const id of [parent.id,oa.id]) {
      assert.equal(data[id].inInbox,false);
      assert.ok(data[id].inboxArchive.at);
      assert.notEqual(data[id].status,'archived');
    }
    assert.equal(data[parent.id].azureState,'Approved');
    assert.equal(data['AZ-36556'].parentId,parent.id);
    assert.equal(data['AZ-36556'].azureState,'In Progress');
    assert.equal((await post(parent.id,'unarchive')).status,200);
    assert.equal((await post(oa.id,'inbox')).status,200);
    data = await tasks();
    assert.equal(data[parent.id].status,'pending_review');
    assert.deepEqual(data[parent.id].pr,parent.pr);
    assert.equal(data[parent.id].conversationCount,3);
    assert.equal(data[oa.id].inInbox,true);
    assert.equal(data[oa.id].inboxArchive,undefined);
  } finally { await srv.stop(); }
});

test('旧钉钉工单要核实当前节点，内容相同也要恢复，办结或转交不重开', async () => {
  const { DingTalkStreamClient } = await import('../server/dingtalk.mjs');
  const events = [];
  const task = { externalId:'oa', status:'pending_analysis', verifyOA:true, processCode:'code' };
  const client = new DingTalkStreamClient({
    getConfig:()=>({dingtalk:{processCodes:['code'],approverUserId:'me'}}), getTasks:()=>[task],
    onOaTaskUpdated:()=>events.push('recover'), onOaTaskAutoArchived:(_,r)=>events.push(r.externalState)
  });
  for (const [status,userId] of [['RUNNING','me'],['COMPLETED','me'],['RUNNING','other'],['TERMINATED','me']]) {
    const detail = {status,processCode:'code',tasks:[{status:'RUNNING',userId}],title:'示例',originatorUserId:'me'};
    client.fetchInstanceDetail = async () => detail;
    client.getUserName = async () => 'me';
    Object.assign(task,client.parseOaInstance('oa',detail,'me'));
    await client.syncInstanceById('oa');
  }
  assert.deepEqual(events,['recover','completed','reassigned','terminated']);
});
