import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import {
  detectHighRisk,
  getSafeConfig,
  loadConfig,
  loadState,
  sanitizeRepos,
  saveConfig,
  saveState,
} from './store.mjs';
import { createSeedState } from './seed.mjs';
import { getAzureStatus, fetchAzureSprintBoard, updateAzureWorkItemState } from './azure.mjs';
import { DingTalkStreamClient } from './dingtalk.mjs';
import { cleanupTaskWorktree, getRepoFingerprint, notifyMacOS, resolveGitRoots, startTaskRun, stopTaskRun } from './runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '../ui');
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex');

let config = loadConfig();
let state = loadState(createSeedState);
const PORT = Number(process.env.PORT || config.port || 3847);

function isAllowedHost(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return false;
  let parsed;
  try {
    parsed = new URL(`http://${raw}`);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  if (!allowedHosts.has(hostname)) return false;
  // 严格核对显式端口（包括 :80 规范化为空的情形）
  const portMatch = raw.match(/:(\d+)$/);
  if (portMatch && Number(portMatch[1]) !== PORT) return false;
  if (parsed.port && Number(parsed.port) !== PORT) return false;
  return true;
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (origin) {
    const allowed = new Set([
      `http://127.0.0.1:${PORT}`,
      `http://localhost:${PORT}`,
      `http://[::1]:${PORT}`,
    ]);
    if (!allowed.has(String(origin).trim())) return false;
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite) {
    const val = String(secFetchSite).trim().toLowerCase();
    if (val !== 'same-origin' && val !== 'none') return false;
  }
  return true;
}

function isValidSessionToken(headerValue) {
  const candidate = String(headerValue || '');
  const expectedBuf = Buffer.from(SESSION_TOKEN, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (candidateBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

function invalidateAnalysisOnRepoChange(task, newRepoId) {
  if (!task || !newRepoId || task.repoId === newRepoId) return false;
  const hadAnalysis = Boolean(task.analysisReady || task.analyzedRepoId || task.analyzedRepoFingerprint || task.pr);
  task.repoId = newRepoId;
  if (hadAnalysis) {
    task.analysisReady = false;
    task.analyzedRepoId = null;
    task.analyzedRepoFingerprint = null;
    task.analysis = null;
    task.investigation = null;
    task.pr = null;
    task.branch = null;
    task.plan = [];
    if (task.status === 'plan_ready' || task.status === 'pending_review') {
      task.status = 'pending_analysis';
    }
    const now = new Date().toISOString();
    task.updatedAt = now;
    state.logs.unshift({
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      taskId: task.id,
      taskTitle: task.title,
      actor: '系统',
      action: '更换仓库，旧方案已失效',
      summary: '目标仓库变更，已重置旧分析结论、分支与方案，请重新执行只读排查',
      level: 'warn',
      createdAt: now,
    });
    return true;
  }
  task.updatedAt = new Date().toISOString();
  return false;
}

async function recomputeTaskRisk(task, extraText = '') {
  const risks = detectHighRisk(`${task.title || ''}\n${task.summary || ''}\n${extraText || ''}`);
  if (risks.length > 0) {
    const newlyFlagged = !task.highRisk;
    task.highRisk = true;
    task.riskReasons = risks;
    task.stopReason = '命中高风险敏感词，禁止 AI 自动执行';
    if (task.status === 'running') {
      await stopTaskRun(task.id, () => state, persist, emit);
      task.stopReason = '更新后命中高风险敏感词，已自动中止并拦截';
    }
    if (newlyFlagged) {
      state.logs.unshift({
        id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        taskId: task.id,
        taskTitle: task.title,
        actor: '系统',
        action: '风险重算拦截',
        summary: `内容更新后新命中敏感词：${risks.join('、')}，已禁止 AI 自动执行`,
        level: 'warn',
        createdAt: new Date().toISOString(),
      });
    }
    return true;
  }
  return false;
}

// SSE 实时推送连接池
const sseClients = new Set();

function emit(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function persist() {
  saveState(state);
}

const SEED_DINGTALK_IDS = new Set(['DD-1018', 'DD-1019', 'DD-1024', 'DD-1025']);
const SEED_AZURE_IDS = new Set(['AZ-382', 'AZ-374', 'AZ-385']);

function createIncomingDingTalkTask({
  externalId = '',
  processCode = '',
  templateLabel = '',
  businessId = '',
  title,
  submitter,
  summary,
  type = 'investigate',
  plan,
  riskReasons,
  commentFingerprint = '',
}) {
  if (externalId) {
    const dup = state.tasks.find((t) => t.externalId === externalId);
    if (dup) return dup;
    // 首次拉入真实钉钉 OA 工单时，自动清掉初始演示用的假钉钉单，避免混杂
    state.tasks = state.tasks.filter(
      (t) => !(t.source === 'dingtalk' && !t.externalId && SEED_DINGTALK_IDS.has(t.id))
    );
  }
  const id = businessId ? `OA-${String(businessId).slice(-6)}` : `DD-${state.nextSeq++}`;
  const finalId = state.tasks.some((t) => t.id === id) ? `DD-${state.nextSeq++}` : id;
  const risks = Array.isArray(riskReasons) ? riskReasons : detectHighRisk(`${title}\n${summary}`);
  const highRisk = risks.length > 0;
  const now = new Date().toISOString();
  const defaultRepo = config.repos.find((r) => r.isDefault) || config.repos[0];
  const task = {
    id: finalId,
    externalId: externalId || null,
    processCode: processCode || null,
    commentFingerprint: commentFingerprint || '',
    source: 'dingtalk',
    sourceLabel: templateLabel || (externalId ? '钉钉 OA' : '钉钉'),
    type,
    status: 'pending_analysis',
    inInbox: false, // 先留在「钉钉」池子中，由负责人点击「加入待办」才进入待办
    title,
    submitter: submitter || '钉钉成员',
    repoId: defaultRepo?.id || 'sandbox-demo',
    summary,
    plan: Array.isArray(plan) && plan.length > 0 && !externalId ? plan : [],
    analysisReady: false,
    analysis: null,
    constraintNote: '',
    engine: config.defaultEngine || 'agy',
    highRisk,
    riskReasons: risks,
    planVersion: 0,
    branch: null,
    pr: null,
    investigation: null,
    activeRunId: null,
    stopReason: highRisk ? '命中高风险敏感词，禁止 AI 自动执行' : null,
    lastError: null,
    correctionHistory: [],
    revisionHistory: [],
    authorizations: [],
    liveLogs: [],
    createdAt: now,
    updatedAt: now,
  };
  state.tasks.unshift(task);
  state.logs.unshift({
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    taskId: task.id,
    taskTitle: task.title,
    actor: highRisk ? '系统' : externalId ? '钉钉 OA' : '钉钉',
    action: highRisk ? '新单高风险拦截' : '收到新工单',
    summary: highRisk
      ? `提交人：${task.submitter} · 命中 ${risks.join('、')}，仅允许人工结束后归档`
      : `提交人：${task.submitter} · 等待 AI 查代码给方案`,
    level: highRisk ? 'warn' : 'info',
    createdAt: now,
  });
  persist();
  emit('state:changed', { reason: 'incoming', taskId: task.id });
  notifyMacOS(highRisk ? 'DevDesk AI · 高风险拦截' : 'DevDesk AI · 新钉钉工单', `${title}（提交人：${task.submitter}）`);
  return task;
}

const dingtalkClient = new DingTalkStreamClient({
  getConfig: () => config,
  saveConfig: (c) => {
    config = c;
    saveConfig(c);
  },
  getTasks: () => state.tasks,
  onIncomingOaTask: (ticket) => createIncomingDingTalkTask(ticket),
  onOaTaskUpdated: async (externalId, parsed) => {
    const task = state.tasks.find((t) => t.externalId === externalId);
    if (!task || task.status === 'archived') return;
    task.title = parsed.title || task.title;
    task.summary = parsed.summary;
    task.commentFingerprint = parsed.commentFingerprint;
    task.externalNotice = null;
    task.externalState = null;
    task.updatedAt = new Date().toISOString();
    await recomputeTaskRisk(task);
    state.logs.unshift({
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      taskId: task.id,
      taskTitle: task.title,
      actor: '钉钉 OA',
      action: '工单内容/评论更新',
      summary: `已同步最新表单与补充评论（未自动重启执行）`,
      level: 'info',
      createdAt: new Date().toISOString(),
    });
    persist();
    emit('state:changed', { reason: 'oa-updated', taskId: task.id });
    notifyMacOS('DevDesk AI · 工单有新补充', `${task.title} 已同步最新评论`);
  },
  onOaTaskAutoArchived: async (externalId, { reason, externalState, parsed }) => {
    const task = state.tasks.find((t) => t.externalId === externalId);
    if (!task || task.status === 'archived') return;
    await cleanupTaskWorktree(task);
    if (parsed) {
      task.title = parsed.title || task.title;
      task.summary = parsed.summary;
      task.commentFingerprint = parsed.commentFingerprint;
      await recomputeTaskRisk(task);
    }
    const now = new Date().toISOString();
    task.status = 'archived';
    task.inInbox = false;
    task.runStage = null;
    task.archivedAt = now;
    task.archiveReason = reason || '钉钉原单已办结';
    task.externalState = externalState || 'completed';
    task.externalNotice = null;
    task.updatedAt = now;
    state.logs.unshift({
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      taskId: task.id,
      taskTitle: task.title,
      actor: '钉钉 OA',
      action: '原单已处理 · 自动归档',
      summary: task.archiveReason,
      level: 'info',
      createdAt: now,
    });
    persist();
    emit('state:changed', { reason: 'oa-auto-archived', taskId: task.id });
  },
  onOaTaskExternalNotice: async (externalId, { reason, externalState, parsed }) => {
    const task = state.tasks.find((t) => t.externalId === externalId);
    if (!task || task.status === 'archived') return;
    let contentChanged = false;
    if (parsed) {
      contentChanged =
        task.title !== (parsed.title || task.title) ||
        task.summary !== parsed.summary ||
        task.commentFingerprint !== parsed.commentFingerprint;
      if (contentChanged) {
        task.title = parsed.title || task.title;
        task.summary = parsed.summary;
        task.commentFingerprint = parsed.commentFingerprint;
        await recomputeTaskRisk(task);
      }
    }
    const notice = `${reason}（当前本地仍在处理或待验收，未自动归档，请确认后手动结束）`;
    const noticeChanged = task.externalNotice !== notice || task.externalState !== externalState;
    if (!contentChanged && !noticeChanged) return;
    const now = new Date().toISOString();
    task.externalState = externalState;
    task.externalNotice = notice;
    task.updatedAt = now;
    if (noticeChanged) {
      state.logs.unshift({
        id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        taskId: task.id,
        taskTitle: task.title,
        actor: '钉钉 OA',
        action: '原单状态变更（保留现场）',
        summary: reason,
        level: 'warn',
        createdAt: now,
      });
      notifyMacOS('DevDesk AI · 原钉钉工单状态变更', `${task.title}：${reason}`);
    }
    persist();
    emit('state:changed', { reason: 'oa-external-notice', taskId: task.id });
  },
  onExternalCanceled: async (externalId) => {
    const task = state.tasks.find((t) => t.externalId === externalId);
    if (!task || task.status === 'archived') return;
    if (task.status === 'running') {
      await stopTaskRun(task.id, () => state, persist, emit);
    }
    task.status = 'stopped';
    task.externalState = 'terminated';
    task.stopReason = '钉钉原审批单已撤销，已停止自动处理';
    task.externalNotice = '钉钉原审批单已撤销，请确认后点「结束」归档';
    task.updatedAt = new Date().toISOString();
    state.logs.unshift({
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      taskId: task.id,
      taskTitle: task.title,
      actor: '钉钉 OA',
      action: '原审批已撤销',
      summary: '已同步停止本地处理',
      level: 'warn',
      createdAt: new Date().toISOString(),
    });
    persist();
    emit('state:changed', { reason: 'oa-canceled', taskId: task.id });
    notifyMacOS('DevDesk AI · 工单已撤销', task.title);
  },
  emit,
});

if (config.dingtalk?.autoConnect && config.dingtalk?.clientId && config.dingtalk?.clientSecret) {
  dingtalkClient.connect().catch(() => {});
}

function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let uiRealDir;
  try {
    uiRealDir = fs.realpathSync(UI_DIR);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const candidate = path.resolve(uiRealDir, `.${safePath}`);
  let realPath;
  try {
    realPath = fs.realpathSync(candidate);
    if (!fs.statSync(realPath).isFile()) {
      throw new Error('not a file');
    }
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  if (!realPath.startsWith(uiRealDir + path.sep) && realPath !== uiRealDir) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  const noCacheHeaders = {
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    Pragma: 'no-cache',
    Expires: '0',
  };
  if (safePath === '/index.html') {
    const cssVer = Math.floor(fs.statSync(path.join(uiRealDir, 'styles.css')).mtimeMs);
    const jsVer = Math.floor(fs.statSync(path.join(uiRealDir, 'app.js')).mtimeMs);
    const html = fs
      .readFileSync(realPath, 'utf8')
      .replace('/styles.css', `/styles.css?v=${cssVer}`)
      .replace('/app.js', `/app.js?v=${jsVer}`)
      .replace('</head>', `  <meta name="devdesk-csrf" content="${SESSION_TOKEN}" />\n</head>`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...noCacheHeaders });
    res.end(html);
    return;
  }
  const ext = path.extname(realPath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    ...noCacheHeaders,
  });
  fs.createReadStream(realPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  if (!isAllowedHost(req.headers.host)) {
    return json(res, 403, { ok: false, error: '拒绝非本机 Host 访问' });
  }
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const { pathname } = url;
    const method = req.method || 'GET';

    // 健康检查（仅受 Host 校验，保持开放给 .app 探活）
    if (method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (method === 'GET' && pathname === '/api/health') {
      return json(res, 200, { ok: true, pid: process.pid, port: PORT });
    }

    // 所有非健康检查 /api/* 接口校验 Origin / Sec-Fetch-Site；写接口额外校验 CSRF token 与 JSON Content-Type
    if (pathname.startsWith('/api/')) {
      if (!isAllowedOrigin(req)) {
        return json(res, 403, { ok: false, error: '拒绝跨站请求' });
      }
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
        if (!isValidSessionToken(req.headers['x-devdesk-token'])) {
          return json(res, 403, { ok: false, error: '缺少或无效的会话令牌（x-devdesk-token）' });
        }
        const ct = String(req.headers['content-type'] || '').trim().toLowerCase();
        if (!(ct === 'application/json' || ct.startsWith('application/json;'))) {
          return json(res, 415, { ok: false, error: '请求 Content-Type 必须为 application/json' });
        }
      }
    }

    // macOS 原生文件夹选择弹窗（用于添加本地仓库）
    if (method === 'POST' && pathname === '/api/system/pick-folder') {
      try {
        const script = [
          'try',
          '  tell application "System Events" to activate',
          '  set chosen to POSIX path of (choose folder with prompt "选择本地代码仓库目录")',
          '  return chosen',
          'on error number -128',
          '  return "__CANCELED__"',
          'end try',
        ].join('\n');
        const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 120_000 });
        const raw = stdout.trim();
        if (!raw || raw === '__CANCELED__') {
          return json(res, 200, { ok: false, canceled: true });
        }
        const dirPath = raw.replace(/\/+$/, '');
        const gitRoots = resolveGitRoots(dirPath);
        const probeDir = gitRoots.length === 1 ? gitRoots[0] : dirPath;
        let baseBranch = 'main';
        try {
          const { stdout: ref } = await execFileAsync(
            'git',
            ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
            { cwd: probeDir, timeout: 5000 }
          );
          const clean = ref.trim().replace(/^origin\//, '');
          if (clean) baseBranch = clean;
        } catch {
          try {
            await execFileAsync('git', ['rev-parse', '--verify', 'refs/heads/master'], { cwd: probeDir, timeout: 3000 });
            baseBranch = 'master';
          } catch {
            baseBranch = 'main';
          }
        }
        return json(res, 200, {
          ok: true,
          path: dirPath,
          suggestedName: path.basename(dirPath),
          baseBranch,
          resolvedGitRoot: gitRoots.length === 1 ? gitRoots[0] : null,
        });
      } catch (err) {
        return json(res, 500, { ok: false, error: err.stderr?.trim() || err.message || '打开文件夹选择器失败' });
      }
    }

    // SSE 实时事件流
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 25_000);
      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    // 获取全量工作台状态
    if (method === 'GET' && pathname === '/api/state') {
      return json(res, 200, {
        tasks: state.tasks,
        logs: state.logs,
        sprint: state.sprint || null,
        config: getSafeConfig(config),
        dingtalkStatus: dingtalkClient.getStatus(),
      });
    }

    // 钉钉 Stream 连接 / 断开 / OA 同步 / 模板查询 / 手机号查 userId
    if (method === 'POST' && pathname === '/api/dingtalk/connect') {
      const r = await dingtalkClient.connect();
      return json(res, r.ok ? 200 : 400, r);
    }
    if (method === 'POST' && pathname === '/api/dingtalk/disconnect') {
      dingtalkClient.disconnect();
      return json(res, 200, { ok: true, status: dingtalkClient.getStatus() });
    }
    if (method === 'POST' && pathname === '/api/dingtalk/sync') {
      try {
        const r = await dingtalkClient.syncAllTemplates();
        return json(res, r.ok ? 200 : 400, r);
      } catch (err) {
        return json(res, 400, { ok: false, error: err.message || '钉钉同步失败', errors: [err.message || '钉钉同步失败'] });
      }
    }
    if (method === 'POST' && pathname === '/api/dingtalk/templates') {
      const body = await readBody(req);
      const templates = await dingtalkClient.listTemplates(body.userId || '');
      return json(res, 200, { ok: true, templates });
    }
    if (method === 'POST' && pathname === '/api/dingtalk/lookup-user') {
      const body = await readBody(req);
      const r = await dingtalkClient.lookupUserIdByMobile(body.mobile);
      return json(res, 200, { ok: true, ...r });
    }

    // Azure 状态与 Sprint 同步
    if (method === 'GET' && pathname === '/api/azure/status') {
      const status = await getAzureStatus();
      if (status.configured) {
        config.azure.organization = status.organization;
        config.azure.project = status.project;
        saveConfig(config);
      }
      return json(res, 200, status);
    }
    if (method === 'GET' && pathname === '/api/azure/sprint') {
      const team = config.azure?.team || '';
      const result = await fetchAzureSprintBoard({ team });
      if (result.ok) {
        state.sprint = result.sprint;
        // 首次同步真实 Azure 迭代卡片时，清掉内置假种子卡片
        if (result.items.length > 0) {
          state.tasks = state.tasks.filter(
            (t) => !(t.source === 'azure' && !t.webUrl && SEED_AZURE_IDS.has(t.id))
          );
        }
        let added = 0;
        let updated = 0;
        let archivedCount = 0;
        const defaultRepo = config.repos.find((r) => r.isDefault) || config.repos[0];
        const now = new Date().toISOString();

        for (const item of result.items) {
          const existing = state.tasks.find((t) => t.id === item.id);
          if (existing) {
            existing.title = item.title;
            existing.workItemType = item.workItemType;
            existing.shortType = item.shortType;
            existing.azureState = item.azureState;
            existing.taskboardColumn = item.taskboardColumn;
            existing.boardColumn = item.boardColumn;
            existing.assignee = item.assignee;
            existing.submitter = item.submitter;
            existing.sprintName = item.sprintName;
            existing.parentId = item.parentId;
            existing.parentTitle = item.parentTitle;
            existing.webUrl = item.webUrl;
            if (!existing.analysisReady && !existing.pr && item.summary) {
              existing.summary = item.summary;
            }
            await recomputeTaskRisk(existing, `${item.title || ''}\n${item.summary || ''}`);
            if (item.isArchived && existing.status !== 'archived' && existing.status !== 'running') {
              existing.status = 'archived';
              existing.inInbox = false;
              existing.archivedAt = now;
              existing.archiveReason = `Azure 状态：${item.azureState}`;
              archivedCount += 1;
            } else if (!item.isArchived && existing.status === 'archived' && String(existing.archiveReason || '').startsWith('Azure 状态：')) {
              existing.status = 'not_started';
              existing.inInbox = false;
              existing.archivedAt = null;
              existing.archiveReason = null;
            }
            updated += 1;
            continue;
          }

          const risks = detectHighRisk(`${item.title}\n${item.summary}`);
          state.tasks.push({
            ...item,
            source: 'azure',
            sourceLabel: item.shortType || 'Azure',
            type: 'develop',
            status: item.isArchived ? 'archived' : 'not_started',
            inInbox: false,
            archivedAt: item.isArchived ? now : null,
            archiveReason: item.isArchived ? `Azure 状态：${item.azureState}` : null,
            repoId: defaultRepo?.id || 'sandbox-demo',
            plan: [],
            analysisReady: false,
            analysis: null,
            constraintNote: '',
            engine: config.defaultEngine || 'agy',
            highRisk: risks.length > 0,
            riskReasons: risks,
            planVersion: 0,
            branch: null,
            pr: null,
            investigation: null,
            activeRunId: null,
            stopReason: risks.length > 0 ? '命中高风险敏感词，禁止 AI 自动执行' : null,
            lastError: null,
            correctionHistory: [],
            revisionHistory: [],
            authorizations: [],
            liveLogs: [],
            createdAt: now,
            updatedAt: now,
          });
          added += 1;
          if (item.isArchived) archivedCount += 1;
        }
        persist();
        emit('state:changed', { reason: 'azure-sync' });
        return json(res, 200, {
          ok: true,
          sprint: result.sprint,
          total: result.items.length,
          added,
          updated,
          archivedCount,
        });
      }
      return json(res, 200, result);
    }

    // 保存设置（仓库、钉钉凭证、默认引擎）
    if (method === 'PUT' && pathname === '/api/config') {
      const body = await readBody(req);
      if (body.defaultEngine === 'agy' || body.defaultEngine === 'codex') {
        config.defaultEngine = body.defaultEngine;
      }
      if (Array.isArray(body.repos)) {
        config.repos = sanitizeRepos(body.repos);
      }
      if (body.dingtalk) {
        config.dingtalk.clientId = String(body.dingtalk.clientId ?? config.dingtalk.clientId).trim();
        if (body.dingtalk.clientSecret && body.dingtalk.clientSecret.trim() !== '') {
          config.dingtalk.clientSecret = body.dingtalk.clientSecret.trim();
        }
        if (body.dingtalk.syncMode === 'polling' || body.dingtalk.syncMode === 'stream') {
          config.dingtalk.syncMode = body.dingtalk.syncMode;
        }
        if (Array.isArray(body.dingtalk.processCodes)) {
          config.dingtalk.processCodes = [
            ...new Set(body.dingtalk.processCodes.map((s) => String(s).trim()).filter(Boolean)),
          ];
        }
        if (typeof body.dingtalk.approverUserId === 'string') {
          config.dingtalk.approverUserId = body.dingtalk.approverUserId.trim();
        }
        if (typeof body.dingtalk.onlyMyPendingTask === 'boolean') {
          config.dingtalk.onlyMyPendingTask = body.dingtalk.onlyMyPendingTask;
        }
        if (body.dingtalk.pollIntervalSec !== undefined) {
          config.dingtalk.pollIntervalSec = Math.max(30, Number(body.dingtalk.pollIntervalSec) || 120);
        }
        if (body.dingtalk.lookbackDays !== undefined) {
          config.dingtalk.lookbackDays = Math.min(120, Math.max(1, Number(body.dingtalk.lookbackDays) || 7));
        }
        if (typeof body.dingtalk.autoConnect === 'boolean') {
          config.dingtalk.autoConnect = body.dingtalk.autoConnect;
        }
      }
      if (body.azure?.prMode) {
        config.azure.prMode = body.azure.prMode === 'sandbox' ? 'sandbox' : 'auto';
      }
      if (typeof body.azure?.team === 'string') {
        config.azure.team = body.azure.team.trim();
      }
      saveConfig(config);
      emit('state:changed', { reason: 'config' });
      return json(res, 200, { ok: true, config: getSafeConfig(config) });
    }

    // 拖拽卡片/抽屉变更 Azure WorkItem 真实状态
    const azStateMatch = pathname.match(/^\/api\/azure\/work-items\/([^/]+)\/state$/);
    if (method === 'POST' && azStateMatch) {
      const taskId = decodeURIComponent(azStateMatch[1]);
      const task = state.tasks.find((t) => t.id === taskId || String(t.azureWorkItemId) === taskId);
      if (!task || !task.azureWorkItemId) {
        return json(res, 404, { ok: false, error: '未找到对应的 Azure 迭代卡片' });
      }
      const body = await readBody(req);
      const targetState = String(body.state || '').trim();
      const targetColumn = String(body.column || '').trim();
      try {
        const resAz = await updateAzureWorkItemState({
          workItemId: task.azureWorkItemId,
          workItemType: task.workItemType || (task.shortType === 'PBI' ? 'Product Backlog Item' : 'Task'),
          state: targetState,
          column: targetColumn,
          team: state.sprint?.team || config.azure?.team || '',
          iterationId: state.sprint?.id || '',
          columns: state.sprint?.columns || [],
        });
        const now = new Date().toISOString();
        const prevLabel = task.taskboardColumn || task.azureState || '未知';
        task.azureState = resAz.azureState;
        task.taskboardColumn = resAz.taskboardColumn;
        task.boardColumn = resAz.boardColumn;
        task.updatedAt = now;
        if (resAz.isArchived) {
          task.status = 'archived';
          task.inInbox = false;
          task.archivedAt = now;
          task.archiveReason = `Azure 状态：${resAz.azureState}`;
        } else if (task.status === 'archived') {
          task.status = task.analysisReady ? 'plan_ready' : 'not_started';
          task.archivedAt = null;
          task.archiveReason = null;
        }
        state.logs.unshift({
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          taskTitle: task.title,
          actor: '负责人',
          action: '更新 Azure 状态',
          summary: `${prevLabel} → ${resAz.taskboardColumn || resAz.azureState}${resAz.isArchived ? '（已自动归档）' : ''}`,
          level: 'success',
          createdAt: now,
        });
        persist();
        emit('state:changed', { reason: 'azure-state-updated', taskId: task.id });
        return json(res, 200, { ok: true, task, result: resAz });
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '更新 Azure 状态失败' });
      }
    }

    // 任务动作路由：/api/tasks/:id/:action
    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/([^/]+)$/);
    if (method === 'POST' && taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const action = taskMatch[2];
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return json(res, 404, { ok: false, error: '任务不存在' });

      const body = await readBody(req);

      if (action === 'plan') {
        if (!Array.isArray(body.plan)) {
          return json(res, 400, { ok: false, error: 'plan 必须为数组' });
        }
        const cleaned = body.plan.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 15);
        task.plan = cleaned;
        task.updatedAt = new Date().toISOString();
        persist();
        return json(res, 200, { ok: true, task });
      }

      if (action === 'inbox') {
        const add = body.inInbox !== false;
        task.inInbox = add;
        if (add && task.status === 'not_started') {
          task.status = 'pending_analysis';
        }
        task.updatedAt = new Date().toISOString();
        state.logs.unshift({
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          taskTitle: task.title,
          actor: '负责人',
          action: add ? '加入待办' : '移出待办',
          summary: `${task.source === 'azure' ? '迭代' : '钉钉'} · ${add ? '已加入待办等待处理' : '已退回原列表池子'}`,
          level: 'info',
          createdAt: task.updatedAt,
        });
        persist();
        emit('state:changed', { reason: 'inbox-toggle', taskId });
        return json(res, 200, { ok: true, task });
      }

      if (action === 'repo') {
        if (task.activeRunId || task.status === 'running') {
          return json(res, 409, { ok: false, error: '任务正在执行中，请先中止后再切换仓库' });
        }
        const repoId = String(body.repoId || '').trim();
        if (!config.repos.some((r) => r.id === repoId)) {
          return json(res, 400, { ok: false, error: '目标仓库不存在' });
        }
        const invalidated = invalidateAnalysisOnRepoChange(task, repoId);
        persist();
        if (invalidated) {
          emit('state:changed', { reason: 'repo-changed', taskId });
        }
        return json(res, 200, { ok: true, task, invalidated });
      }

      if (action === 'authorize') {
        if (task.highRisk) {
          return json(res, 403, {
            ok: false,
            error: `高风险工单（${task.riskReasons.join('、')}）已硬拦截，禁止一键自动执行`,
          });
        }
        if (task.activeRunId || task.status === 'running') {
          return json(res, 409, { ok: false, error: '该任务已在执行中，请勿重复点击' });
        }
        if (typeof body.repoId === 'string' && body.repoId.trim() !== '') {
          if (!config.repos.some((r) => r.id === body.repoId)) {
            return json(res, 400, { ok: false, error: '目标仓库不存在' });
          }
          invalidateAnalysisOnRepoChange(task, body.repoId);
        }
        if (typeof body.constraintNote === 'string') {
          task.constraintNote = body.constraintNote.trim();
        }
        if (Array.isArray(body.plan)) {
          const cleanedPlan = body.plan.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 15);
          if (cleanedPlan.length > 0) task.plan = cleanedPlan;
        }
        const rawMode = body.mode;
        const mode = (rawMode === 'analyze' || rawMode === 'investigate') ? 'analyze' : 'develop';
        // 强约束：未先让 AI 只读查代码出方案前，或目标仓库/路径/分支指纹不一致时，禁止开发
        if (mode === 'develop' && !task.analysisReady) {
          return json(res, 403, {
            ok: false,
            error: '请先点「让 AI 查代码给方案」，确认方案后再发起开发提 PR',
          });
        }
        if (mode === 'develop') {
          const targetRepo = config.repos.find((r) => r.id === task.repoId);
          if (!targetRepo || task.analyzedRepoFingerprint !== getRepoFingerprint(targetRepo)) {
            return json(res, 403, {
              ok: false,
              error: '目标仓库或配置已变更，请先在当前仓库重新执行只读排查',
            });
          }
        }
        const engine = body.engine === 'codex' ? 'codex' : config.defaultEngine || 'agy';
        const r = startTaskRun({
          task,
          mode,
          engine,
          getState: () => state,
          getConfig: () => config,
          persist,
          emit,
        });
        return json(res, r.ok ? 200 : r.status || 400, r);
      }

      if (action === 'correct') {
        if (task.highRisk) {
          return json(res, 403, { ok: false, error: '高风险工单禁止 AI 自动执行' });
        }
        if (task.activeRunId || task.status === 'running') {
          return json(res, 409, { ok: false, error: '该任务已在执行中，请勿重复操作' });
        }
        const feedback = String(body.feedback || '').trim();
        if (!feedback) return json(res, 400, { ok: false, error: '请填写纠正意见' });
        if (typeof body.repoId === 'string' && config.repos.some((r) => r.id === body.repoId)) {
          invalidateAnalysisOnRepoChange(task, body.repoId);
        }
        task.correctionHistory = task.correctionHistory || [];
        task.correctionHistory.push({
          version: task.planVersion || 0,
          feedback,
          createdAt: new Date().toISOString(),
        });
        state.logs.unshift({
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          taskTitle: task.title,
          actor: '负责人',
          action: '纠正 AI',
          summary: feedback,
          level: 'info',
          createdAt: new Date().toISOString(),
        });

        // PR 待验收阶段提纠正：记入修订意见，切回方案待确认开发
        if (task.status === 'pending_review' && task.pr) {
          task.revisionHistory = task.revisionHistory || [];
          task.revisionHistory.push({ version: task.planVersion || 1, feedback, createdAt: new Date().toISOString() });
          task.constraintNote = feedback;
          task.plan = [
            task.branch ? `切回已有开发分支 ${task.branch}` : '在隔离工作区准备开发分支',
            `按纠正意见调整：${feedback.slice(0, 80)}`,
            '重新运行单测并更新 PR',
          ];
          task.planVersion = (task.planVersion || 1) + 1;
          task.status = 'plan_ready';
          task.analysisReady = true;
          task.updatedAt = new Date().toISOString();
          persist();
          emit('state:changed', { reason: 'corrected', taskId });
          return json(res, 200, { ok: true, mode: 'revise_pr', task });
        }

        // 方案阶段纠正 AI：立即带着纠正意见重新只读查代码出新版方案
        const engine = body.engine === 'codex' ? 'codex' : task.engine || config.defaultEngine || 'agy';
        const r = startTaskRun({
          task,
          mode: 'analyze',
          engine,
          getState: () => state,
          getConfig: () => config,
          persist,
          emit,
        });
        return json(res, r.ok ? 200 : r.status || 400, { ...r, mode: 'reanalyze' });
      }

      if (action === 'finish' || action === 'approve') {
        if (task.status === 'running') {
          await stopTaskRun(taskId, () => state, persist, emit);
        }
        await cleanupTaskWorktree(task);
        const reason = String(body.reason || (task.status === 'pending_review' ? '确认完成' : '已结束')).trim();
        task.status = 'archived';
        task.inInbox = false;
        task.runStage = null;
        task.archivedAt = new Date().toISOString();
        task.archiveReason = reason;
        task.externalNotice = null;
        task.externalState = null;
        task.updatedAt = task.archivedAt;
        state.logs.unshift({
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          taskTitle: task.title,
          actor: '负责人',
          action: task.pr ? '确认完成 · 已归档' : '结束 · 已归档',
          summary: reason,
          level: 'success',
          createdAt: task.archivedAt,
        });
        persist();
        emit('state:changed', { reason: 'archived', taskId });
        return json(res, 200, { ok: true, task });
      }

      if (action === 'unarchive') {
        task.status = task.source === 'azure' ? 'not_started' : (task.analysisReady ? 'plan_ready' : 'pending_analysis');
        task.archivedAt = null;
        task.archiveReason = null;
        task.externalNotice = null;
        task.externalState = null;
        task.updatedAt = new Date().toISOString();
        persist();
        emit('state:changed', { reason: 'unarchived', taskId });
        return json(res, 200, { ok: true, task });
      }

      if (action === 'stop') {
        const r = await stopTaskRun(taskId, () => state, persist, emit);
        return json(res, r.ok ? 200 : r.status || 400, r);
      }

      if (action === 'queue') {
        if (task.highRisk) {
          return json(res, 403, { ok: false, error: '高风险工单禁止转入自动执行队列' });
        }
        task.status = task.analysisReady ? 'plan_ready' : 'pending_analysis';
        task.updatedAt = new Date().toISOString();
        persist();
        emit('state:changed', { reason: 'queued', taskId });
        return json(res, 200, { ok: true, task });
      }
    }

    if (pathname.startsWith('/api/')) {
      return json(res, 404, { ok: false, error: '接口不存在' });
    }

    serveStatic(req, res, pathname);
  } catch (err) {
    json(res, 500, { ok: false, error: err.message || '服务器内部错误' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`DevDesk AI 本地服务已启动：http://127.0.0.1:${PORT}`);
});
