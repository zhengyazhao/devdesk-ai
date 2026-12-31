import { finishInbox, resumeInbox, sourceClosed } from './task-state.mjs';
import { readQuota } from './dialog.mjs';
import { executable } from './engines.mjs';
import { manageWorkspace } from './workspace.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import {
  DATA_DIR, atomicWriteJson,
  appendTaskConversation,
  clearTaskConversation,
  detectHighRisk,
  getSafeConfig,
  loadConfig,
  loadState,
  readTaskConversation,
  renameTaskConversation,
  sanitizeRepos,
  saveConfig,
  saveState,
  validateReposPayload,
} from './store.mjs';
import { createSeedState } from './seed.mjs';
import {
  boardAccount, invalidateBoard,
  configureAzureDefaults,
  fetchAzureAttachmentImage,
  fetchAzureSprintBoard,
  getAzureStatus,
  triggerAzureLogin,
  triggerAzureLogout,
  updateAzureWorkItemState,
} from './azure.mjs';
import { DingTalkStreamClient, decodeTeamBundle, encodeTeamBundle } from './dingtalk.mjs';
import { isModelCompatibleWithEngine, isValidModelId, isValidReasoningEffort, listAllEngineModels } from './models.mjs';
import { recoverProposal, addRunMessage, buildBranchName, getRunnerConcurrencyState, drainQueue, getRepoFingerprint, notifyMacOS, resolveGitRoots, shutdownAllActiveRuns, startTaskRun, stopTaskRun } from './runner.mjs';
import { checkForAppUpdate, downloadLatestUpdateDmg, getCurrentAppVersion } from './updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '../ui');
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex');
// 建议方案单任务允许的最大步骤数
const MAX_PLAN_STEPS = 15;

let config = loadConfig();
let state = loadState(createSeedState);
for (const task of state.tasks) {
  recoverProposal(task);
  if (task.failedWorktreePath && !task.recoveryBranch) task.recoveryBranch = buildBranchName(task);
}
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
  delete task.developmentNote;
  delete task.diagnostic;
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
    if (task.status === 'running' || task.status === 'queued') {
      await stopTaskRun(task.id, () => state, persist, emit, () => config);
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
    engine: null,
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
  dataDir: DATA_DIR,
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
    const recovered = task.verifyOA;
    delete task.verifyOA;
    const nextTitle = parsed.title || task.title;
    const bodyChanged = task.title !== nextTitle || task.summary !== parsed.summary;
    task.title = nextTitle;
    task.summary = parsed.summary;
    task.commentFingerprint = parsed.commentFingerprint;
    task.externalNotice = null;
    task.externalState = null;
    if (
      bodyChanged &&
      task.analysisReady &&
      !task.pr &&
      !task.activeRunId &&
      task.status !== 'running' &&
      task.status !== 'queued'
    ) {
      task.analysisReady = false;
      task.analyzedRepoFingerprint = null;
      if (task.status === 'plan_ready') {
        task.status = 'pending_analysis';
      }
      task.stopReason = '工单需求或补充评论已更新，请核对后重新查代码更新方案';
    }
    task.updatedAt = new Date().toISOString();
    await recomputeTaskRisk(task);
    state.logs.unshift({
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      taskId: task.id,
      taskTitle: task.title,
      actor: '钉钉 OA',
      action: recovered ? '已核实并恢复钉钉原单' : '工单内容/评论更新',
      summary: `已同步最新表单与补充评论（未自动重启执行）`,
      level: 'info',
      createdAt: new Date().toISOString(),
    });
    persist();
    emit('state:changed', { reason: 'oa-updated', taskId: task.id });
    if (!recovered) notifyMacOS('DevDesk AI · 工单有新补充', `${task.title} 已同步最新评论`);
  },
  onOaTaskAutoArchived: async (externalId, { reason, externalState, parsed }) => {
    const task = state.tasks.find((t) => t.externalId === externalId);
    if (!task || task.status === 'archived') return;
    if (task.activeRunId || ['running', 'queued', 'pending_review'].includes(task.status)) return;
    delete task.verifyOA;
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
    if (task.status === 'running' || task.status === 'queued') {
      await stopTaskRun(task.id, () => state, persist, emit, () => config);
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
  ...(process.env.DEVDESK_DINGTALK_API_BASE ? { apiBase: process.env.DEVDESK_DINGTALK_API_BASE } : {}),
  ...(process.env.DEVDESK_DINGTALK_OAPI_BASE ? { oapiBase: process.env.DEVDESK_DINGTALK_OAPI_BASE } : {}),
  ...(process.env.DEVDESK_DINGTALK_LOGIN_BASE ? { loginBase: process.env.DEVDESK_DINGTALK_LOGIN_BASE } : {}),
});

function escCallbackHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sendOAuthHtml(res, statusCode, { ok, title, detail }) {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DevDesk AI · 钉钉登录</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f5f6f8; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; color: #191c25; }
    .card { width: min(420px, 90vw); background: #fff; border: 1px solid #e2e5ec; border-radius: 16px; padding: 28px 26px; box-shadow: 0 12px 36px rgba(15, 23, 42, 0.08); text-align: center; }
    .badge { width: 44px; height: 44px; border-radius: 50%; margin: 0 auto 14px; display: flex; align-items: center; justify-content: center; font-size: 22px; font-weight: 700; background: ${ok ? '#ecfdf5' : '#fef2f2'}; color: ${ok ? '#059669' : '#dc2626'}; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    p { margin: 0; font-size: 13.5px; line-height: 1.55; color: #5b6270; word-break: break-word; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${ok ? '✓' : '!'}</div>
    <h1>${escCallbackHtml(title)}</h1>
    <p>${escCallbackHtml(detail)}</p>
  </div>
</body>
</html>`;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(html);
}

// Notify open windows at the Beijing day boundary without contacting DingTalk.
function scheduleUsageReset() {
  const dayMs = 86400000;
  setTimeout(() => {
    emit('dingtalk:usage', dingtalkClient.budget.status());
    scheduleUsageReset();
  }, dayMs - (Date.now() + 8 * 3600000) % dayMs + 50).unref();
}
scheduleUsageReset();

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
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf8');
      totalBytes += buf.length;
      if (totalBytes > 1024 * 1024) {
        settled = true;
        const err = new Error('请求体过大（上限 1MB）');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) return resolve({});
      const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('JSON 格式错误');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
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

const pendingAzureMoves = new Set();
const workspaceLocks = new Set();
let sprintGeneration = 0;
const sprintReads = new Map();
const previewFile = path.join(DATA_DIR, 'board-previews.json');
function previewOwner(account, scope) {
  return account?.accessToken && account.user
    ? crypto.createHash('sha256').update(JSON.stringify([account.user, scope])).digest('hex') : '';
}
function previews(owner) {
  if (!owner) return [];
  try {
    const data = JSON.parse(fs.readFileSync(previewFile, 'utf8'));
    return data.owner === owner ? data.boards.filter(b => Date.now() - b.at < 86400000) : [];
  } catch { return []; }
}
function savePreview(owner, result) {
  if (!owner || !result?.ok || !result.sprint?.id) return;
  // Persist only display fields, never descriptions, identity rules or task history.
  const fields = ['id','azureWorkItemId','sprintOrder','assigneeColor','effort','remainingWork','workItemType',
    'shortType','azureState','taskboardColumn','boardColumn','isArchived','assignee','title','parentId','sprintId'];
  const items = result.items.map(item => Object.fromEntries(fields.map(k => [k,item[k]])));
  const snapshot = {at:Date.now(), sprint:result.sprint, items};
  const boards = previews(owner).filter(b => b.sprint.id !== snapshot.sprint.id).slice(-5);
  try { atomicWriteJson(previewFile, {owner, boards:[...boards,snapshot]}); } catch { /* optional */ }
}
const sprintScope = () => JSON.stringify([config.azure?.organization, config.azure?.project, config.azure?.team]);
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
      const { activeCount, queuedCount } = getRunnerConcurrencyState();
      return json(res, 200, { ok: true, pid: process.pid, port: PORT, version: getCurrentAppVersion(), busy: activeCount + queuedCount > 0 });
    }

    // 钉钉 OAuth2 浏览器扫码回调（由浏览器跨站顶层导航触发，强制通过单次加密 state 令牌防重放与防登录 CSRF）
    if (method === 'GET' && pathname === '/api/dingtalk/oauth/callback') {
      const code = url.searchParams.get('authCode') || url.searchParams.get('code') || '';
      const oauthState = url.searchParams.get('state') || '';
      try {
        const r = await dingtalkClient.completeOAuthCallback({ code, state: oauthState });
        emit('state:changed', { reason: 'dingtalk-oauth' });
        const displayWho = r.userName ? `${r.userName}（${r.userId}）` : r.userId;
        return sendOAuthHtml(res, 200, {
          ok: true,
          title: '钉钉登录成功',
          detail: `已绑定账号：${displayWho}，售后工单自动同步已开启。你可以直接关闭此浏览器标签页返回 DevDesk AI。`,
        });
      } catch (err) {
        emit('state:changed', { reason: 'dingtalk-oauth-error' });
        return sendOAuthHtml(res, err.statusCode || 400, {
          ok: false,
          title: '钉钉扫码登录未完成',
          detail: err.message || '扫码校验失败，请返回 DevDesk AI 重试或改用手机号 / UserID 验证登录。',
        });
      }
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

    // 应用版本更新检查与安全 DMG 下载（受上方 Origin / CSRF / Content-Type 门卫保护）
    if (method === 'GET' && pathname === '/api/system/update') {
      const force = url.searchParams.get('force') === '1';
      const info = await checkForAppUpdate({ force });
      return json(res, 200, info);
    }
    if (method === 'POST' && pathname === '/api/system/update/download') {
      try {
        const body = await readBody(req);
        const expectedVersion = typeof body.expectedVersion === 'string' ? body.expectedVersion.trim() : '';
        const dl = await downloadLatestUpdateDmg({ expectedVersion });
        return json(res, 200, dl);
      } catch (err) {
        return json(res, err.statusCode || 502, { ok: false, error: err.message || '下载更新包失败' });
      }
    }

    // Only the local system picker supplies the executable, never accept an HTTP path.
    if (method === 'POST' && pathname === '/api/system/pick-engine') {
      const name = url.searchParams.get('engine');
      if (!['agy', 'codex'].includes(name)) return json(res, 400, { error: '未知引擎' });
      const script = `try
        return POSIX path of (choose file with prompt "选择可信的 ${name} 可执行程序")
      on error number -128
        return ""
      end try`;
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 120000 });
      const bin = stdout.trim();
      if (!bin) return json(res, 200, { canceled: true });
      if (path.basename(bin) !== name || !executable(bin)) return json(res, 400, { error: '请选择可执行的 ' + name + ' 文件' });
      const next = { ...config, engines: { ...config.engines, [name]: bin } };
      saveConfig(next);
      config.engines = next.engines;
      return json(res, 200, { ok: true });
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
        version: getCurrentAppVersion(),
        tasks: state.tasks,
        logs: state.logs,
        sprint: state.sprint || null,
        config: getSafeConfig(config),
        dingtalkStatus: dingtalkClient.getStatus(),
      });
    }

    // 本机 AI 引擎可用模型列表（AGY CLI 与 Codex 当前账号动态查询）
    if (method === 'GET' && pathname === '/api/engines/quota') {
      return json(res, 200, {ok:true, windows:await readQuota(url.searchParams.get('engine'), config)});
    }
    if (method === 'GET' && pathname === '/api/engines/models') {
      const force = url.searchParams.get('refresh') === '1';
      const result = await listAllEngineModels(config, { force, resetRejected: force,
        engine: url.searchParams.get('engine'), preferCache: !force && url.searchParams.has('cached') });
      return json(res, 200, { ok: true, ...result });
    }

    // 钉钉 Stream 连接 / 断开 / OA 同步 / 手机号查 userId / 团队配置导入导出（仅按显式配置的 ProcessCode 白名单拉单，不扫描全企业模板目录）
    if (method === 'POST' && pathname === '/api/dingtalk/connect') {
      const r = await dingtalkClient.connect();
      return json(res, r.ok ? 200 : 400, r);
    }
    if (method === 'POST' && pathname === '/api/dingtalk/disconnect') {
      dingtalkClient.disconnect();
      return json(res, 200, { ok: true, status: dingtalkClient.getStatus() });
    }
    if (method === 'POST' && pathname === '/api/dingtalk/logout') {
      const r = dingtalkClient.logoutPersonal();
      emit('state:changed', { reason: 'dingtalk-logout' });
      return json(res, 200, { ...r, config: getSafeConfig(config) });
    }
    if (method === 'POST' && pathname === '/api/dingtalk/verify') {
      const body = await readBody(req);
      try {
        const identityInput = typeof body.identity === 'string' ? body.identity.trim() : '';
        const r = await dingtalkClient.verifyAndActivate({ identityInput });
        emit('state:changed', { reason: 'dingtalk-verified' });
        return json(res, 200, { ...r, config: getSafeConfig(config) });
      } catch (err) {
        emit('state:changed', { reason: 'dingtalk-verify-failed' });
        return json(res, err.statusCode || 400, {
          ok: false,
          error: err.message || '钉钉连接与身份验证失败',
          config: getSafeConfig(config),
        });
      }
    }
    if (method === 'POST' && pathname === '/api/dingtalk/oauth/start') {
      const body = await readBody(req);
      try {
        const redirectUri = `http://127.0.0.1:${PORT}/api/dingtalk/oauth/callback`;
        const openBrowser = body.openBrowser !== false;
        const r = dingtalkClient.startOAuthLogin({ redirectUri, openBrowser });
        return json(res, 200, r);
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '拉起钉钉扫码登录失败' });
      }
    }
    if (method === 'POST' && pathname === '/api/dingtalk/sync') {
      try {
        const { taskId } = await readBody(req);
        if (taskId) {
          const task = state.tasks.find(t => t.id === taskId && t.source === 'dingtalk' && t.externalId);
          if (!task || !dingtalkClient.getStatus().loggedIn) return json(res,403,{error:'请先登录并选择钉钉工单'});
          const result = await dingtalkClient.syncInstanceById(task.externalId);
          if (['process_code_not_allowed','session_changed','already_archived'].includes(result.reason)) {
            return json(res,409,{error:'工单已归档、模板不匹配或账号已变更，请刷新页面'});
          }
          return json(res,200,{ok:true,action:result.action});
        }
        const r = await dingtalkClient.syncAllTemplates();
        return json(res, r.ok ? 200 : 400, r);
      } catch (err) {
        return json(res, 400, { ok: false, error: err.message || '钉钉同步失败', errors: [err.message || '钉钉同步失败'] });
      }
    }
    if (method === 'POST' && pathname === '/api/dingtalk/lookup-user') {
      const body = await readBody(req);
      try {
        const r = await dingtalkClient.lookupUserIdByMobile(body.mobile);
        return json(res, 200, { ok: true, ...r });
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '查询钉钉 UserID 失败' });
      }
    }
    if (method === 'POST' && pathname === '/api/dingtalk/export-bundle') {
      try {
        const bundle = encodeTeamBundle(config.dingtalk);
        return json(res, 200, { ok: true, bundle });
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '导出团队配置失败' });
      }
    }
    if (method === 'POST' && pathname === '/api/dingtalk/import-bundle') {
      const body = await readBody(req);
      try {
        const imported = decodeTeamBundle(body.bundle);
        const prev = config.dingtalk;
        const clientChanged = prev.clientId !== imported.clientId;
        const nextSecret = imported.clientSecret || (clientChanged ? '' : prev.clientSecret);
        const secretChanged = nextSecret !== (prev.clientSecret || '');
        const codesChanged = (imported.processCodes || []).join(',') !== (prev.processCodes || []).join(',');
        const credsOrCodesChanged = clientChanged || secretChanged || codesChanged;
        const connChanged =
          credsOrCodesChanged ||
          prev.pollIntervalSec !== imported.pollIntervalSec;
        const wasConnected = Boolean(dingtalkClient.getStatus().connected);
        config.dingtalk = {
          ...prev,
          clientId: imported.clientId,
          // 切换成新应用且导入串未携带 Secret 时，严禁沿用旧应用 Secret
          clientSecret: nextSecret,
          syncMode: prev.syncMode,
          processCodes: imported.processCodes,
          onlyMyPendingTask: imported.onlyMyPendingTask,
          pollIntervalSec: prev.syncMode === 'polling' ? prev.pollIntervalSec : imported.pollIntervalSec,
          lookbackDays: imported.lookbackDays,
          // 保留接收方本机已有的 approverUserId / lastSyncAt / lastStatus；一旦应用凭证或模板白名单变更，立即清空旧验证标记并停止旧同步
          approverUserId: prev.approverUserId || '',
          approverUserName: clientChanged ? '' : (prev.approverUserName || ''),
          verifiedAt: credsOrCodesChanged ? null : (prev.verifiedAt || null),
          verifyError: '',
          autoConnect: credsOrCodesChanged ? false : Boolean(prev.autoConnect),
        };
        saveConfig(config);
        if (credsOrCodesChanged) {
          dingtalkClient.invalidateAuthSession({ disconnect: true });
        } else if (wasConnected && connChanged) {
          dingtalkClient.disconnect();
          if (config.dingtalk.clientId && config.dingtalk.clientSecret && config.dingtalk.processCodes.length > 0) {
            dingtalkClient.connect().catch(() => {});
          }
        }
        emit('state:changed', { reason: 'config' });
        return json(res, 200, {
          ok: true,
          hasApproverUserId: Boolean(config.dingtalk.approverUserId),
          config: getSafeConfig(config),
        });
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '导入团队配置失败' });
      }
    }

    const clearSprintIfAzureContextChanged = ({ force = false } = {}) => {
      if (!state.sprint) return false;
      if (force) {
        state.sprint = null;
        persist();
        return true;
      }
      const spOrg = String(state.sprint.organization || '').trim().replace(/\/+$/, '').toLowerCase();
      const cfgOrg = String(config.azure?.organization || '').trim().replace(/\/+$/, '').toLowerCase();
      const spProj = String(state.sprint.project || '').trim().toLowerCase();
      const cfgProj = String(config.azure?.project || '').trim().toLowerCase();
      const spTeam = String(state.sprint.team || '').trim().toLowerCase();
      const cfgTeam = String(config.azure?.team || '').trim().toLowerCase();
      const mismatched =
        (cfgOrg && spOrg && cfgOrg !== spOrg) ||
        (cfgProj && spProj && cfgProj !== spProj) ||
        (!cfgOrg && !cfgProj && (spOrg || spProj)) ||
        (cfgTeam && spTeam && cfgTeam !== spTeam);
      if (mismatched) {
        state.sprint = null;
        persist();
        return true;
      }
      return false;
    };

    const syncAzureStatusToConfig = async () => {
      const status = await getAzureStatus({
        fallbackOrg: config.azure?.organization || '',
        fallbackProject: config.azure?.project || '',
      });
      if (status.loggedIn && status.configured) {
        const nextOrg = status.organization || '';
        const nextProj = status.project || '';
        if (config.azure.organization !== nextOrg || config.azure.project !== nextProj) {
          config.azure.organization = nextOrg;
          config.azure.project = nextProj;
          saveConfig(config);
          if (clearSprintIfAzureContextChanged()) {
            emit('state:changed', { reason: 'azure-context-changed' });
          }
        }
      }
      return status;
    };

    // Azure 状态、浏览器登录、配置写回、安全图片附件代理与 Sprint 同步
    if (method === 'GET' && pathname === '/api/azure/image') {
      const rawImgUrl = url.searchParams.get('url') || '';
      try {
        const activeOrg = String(config.azure?.organization || state.sprint?.organization || '').trim();
        const allowedOrgs = activeOrg ? [activeOrg] : [];
        const img = await fetchAzureAttachmentImage({ rawUrl: rawImgUrl, allowedOrgs });
        res.writeHead(200, {
          'Content-Type': img.mime,
          'Content-Length': String(img.buffer.length),
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; img-src 'self'",
        });
        return res.end(img.buffer);
      } catch (err) {
        return json(res, err.statusCode || 502, {
          ok: false,
          error: err.message || '加载 Azure 工作项图片失败',
        });
      }
    }
    if (method === 'GET' && pathname === '/api/azure/status') {
      const status = await syncAzureStatusToConfig();
      return json(res, 200, status);
    }
    if (method === 'POST' && pathname === '/api/azure/configure') {
      const body = await readBody(req);
      const organization = typeof body.organization === 'string'
        ? body.organization.trim()
        : (config.azure?.organization || '');
      const effectiveOrg = organization || String(config.azure?.organization || '').trim();
      const project = typeof body.project === 'string' ? body.project.trim() : '';
      const team = typeof body.team === 'string' ? body.team.trim() : null;
      const prevOrg = String(config.azure.organization || '').replace(/\/+$/, '').toLowerCase();
      const orgChanged = Boolean(effectiveOrg) && prevOrg && effectiveOrg.replace(/\/+$/, '').toLowerCase() !== prevOrg;
      try {
        let status;
        if (effectiveOrg || project) {
          status = await configureAzureDefaults({
            organization: effectiveOrg,
            project,
            clearProject: orgChanged && !project,
          });
          config.azure.organization = status.organization || effectiveOrg;
          config.azure.project = orgChanged && !project ? '' : (status.project || project);
        } else {
          status = await syncAzureStatusToConfig();
        }
        if (team !== null) {
          config.azure.team = team;
        } else if (orgChanged) {
          config.azure.team = '';
        }
        saveConfig(config);
        clearSprintIfAzureContextChanged();
        emit('state:changed', { reason: 'config' });
        emit('azure:status', status);
        return json(res, 200, { ok: true, status, config: getSafeConfig(config) });
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '保存 Azure 配置失败' });
      }
    }
    if (method === 'POST' && pathname === '/api/azure/login') {
      try {
        const r = await triggerAzureLogin({
          onSettled: async () => {
            invalidateBoard();
            const latestStatus = await syncAzureStatusToConfig();
            emit('azure:status', latestStatus);
          },
        });
        return json(res, r.ok ? 200 : 400, r);
      } catch (err) {
        return json(res, 500, { ok: false, error: err.message || '启动 Azure 登录失败' });
      }
    }
    if (method === 'POST' && pathname === '/api/azure/logout') {
      try {
        const r = await triggerAzureLogout();
        invalidateBoard();
        try { fs.unlinkSync(previewFile); } catch {}
        config.azure.organization = '';
        config.azure.project = '';
        config.azure.team = '';
        saveConfig(config);
        sprintGeneration++;
        sprintReads.clear();
        clearSprintIfAzureContextChanged({ force: true });
        emit('state:changed', { reason: 'config' });
        emit('azure:status', r.status);
        return json(res, 200, { ok: true, status: r.status, config: getSafeConfig(config) });
      } catch (err) {
        return json(res, err.statusCode || 500, { ok: false, error: err.message || '退出 Azure 登录失败' });
      }
    }
    if (method === 'GET' && pathname === '/api/azure/sprint-cache') {
      const owner = previewOwner(await boardAccount(), sprintScope());
      return json(res, 200, { boards:previews(owner) });
    }
    if (method === 'GET' && (pathname === '/api/azure/sprint' || pathname === '/api/azure/sprint-preview')) {
      const preview = pathname.endsWith('-preview');
      const generation = preview ? sprintGeneration : ++sprintGeneration;
      const scope = sprintScope();
      const team = config.azure?.team || '';
      const requestedIterationId = String(url.searchParams.get('iterationId') || '').trim();
      let result;
      try {
        if (url.searchParams.has('refresh')) invalidateBoard();
        const account = team && config.azure?.organization && config.azure?.project ? await boardAccount() : null;
        const owner = previewOwner(account, scope);
        if (scope !== sprintScope() || generation !== sprintGeneration) {
          return json(res, 409, { ok:false, error:'迭代已切换，请刷新' });
        }
        const key = JSON.stringify([scope, owner, requestedIterationId]);
        if (!sprintReads.has(key)) {
          const read = fetchAzureSprintBoard({
            account, team, organization: config.azure?.organization || '',
            project: config.azure?.project || '', iterationId: requestedIterationId,
          }).finally(() => { if (sprintReads.get(key) === read) sprintReads.delete(key); });
          sprintReads.set(key, read);
        }
        result = await sprintReads.get(key);
        if (scope !== sprintScope() || (!preview && generation !== sprintGeneration)) {
          return json(res, 409, { ok: false, error: '迭代已切换，请刷新' });
        }
        if (generation === sprintGeneration) savePreview(owner, result);
        if (preview) return json(res, 200, result);
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '同步 Azure 迭代失败' });
      }
      if (result.ok) {
        const syncedOrg = String(result.sprint?.organization || result.organization || config.azure?.organization || '')
          .trim()
          .replace(/\/+$/, '');
        const syncedProj = String(result.sprint?.project || result.project || config.azure?.project || '').trim();
        const syncedSprintId = String(result.sprint?.id || '').trim();
        const sprintTf = String(result.sprint?.timeFrame || '').toLowerCase();
        const isPastSprint = sprintTf === 'past';
        const isCurrentSprint = !['past', 'future'].includes(sprintTf);
        state.sprint = {
          ...result.sprint,
          organization: syncedOrg,
          project: syncedProj,
        };
        // 首次同步真实 Azure 迭代卡片时，清掉内置假种子卡片
        if (result.items.length > 0) {
          state.tasks = state.tasks.filter(
            (t) => !(t.source === 'azure' && !t.webUrl && SEED_AZURE_IDS.has(t.id))
          );
        }
        const syncedIdSet = new Set(result.items.map((it) => it.id));
        // 清理其他迭代仅用于浏览、未入待办且无 AI 记录的临时卡片，防翻看多期历史迭代造成 state.json 膨胀；已入待办/运行中/已归档记录完整保留
        state.tasks = state.tasks.filter((t) => {
          if (t.source !== 'azure' || syncedIdSet.has(t.id)) return true;
          const isUntouchedBrowseCard =
            !t.failedWorktreePath && !t.savedWorkspaces?.length &&
            !t.inboxArchive && !t.conversationCount && !t.inInbox &&
            !t.analysisReady &&
            !t.pr &&
            !t.activeRunId &&
            (t.status === 'not_started' || t.status === 'pending_analysis') &&
            (!Array.isArray(t.authorizations) || t.authorizations.length === 0);
          if (isUntouchedBrowseCard) return false;
          t.inCurrentSprint = false;
          return true;
        });
        let added = 0;
        let updated = 0;
        let archivedCount = 0;
        const defaultRepo = config.repos.find((r) => r.isDefault) || config.repos[0];
        const now = new Date().toISOString();

        for (const item of result.items) {
          let existing = state.tasks.find((t) => t.id === item.id);
          if (existing) {
            const prevOrg = String(existing.organization || '').trim().replace(/\/+$/, '').toLowerCase();
            const prevProj = String(existing.project || '').trim().toLowerCase();
            const isCrossTenantCollision =
              (prevOrg && syncedOrg && prevOrg !== syncedOrg.toLowerCase()) ||
              (prevProj && syncedProj && prevProj !== syncedProj.toLowerCase());

            if (isCrossTenantCollision) {
              const hasUserHistory = Boolean(
                existing.activeRunId ||
                existing.status === 'running' ||
                existing.status === 'queued' ||
                existing.inboxArchive || existing.inInbox ||
                existing.analysisReady ||
                existing.pr ||
                existing.failedWorktreePath || existing.savedWorkspaces?.length ||
                (existing.conversationCount || 0) > 0 ||
                (Array.isArray(existing.authorizations) && existing.authorizations.length > 0)
              );
              if (hasUserHistory) {
                const oldId = existing.id;
                if (existing.activeRunId || existing.status === 'running' || existing.status === 'queued') {
                  await stopTaskRun(oldId, () => state, persist, emit, () => config);
                  existing.stopReason = '已切换 Azure 组织/项目，原运行任务已安全中止并独立保留';
                }
                const orgSeg = prevOrg.split('/').filter(Boolean).pop() || 'org';
                const tenantSlug = `${orgSeg}-${prevProj || 'proj'}`.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 28);
                const wiSuffix = String(existing.azureWorkItemId || oldId.replace(/^AZ-/i, '') || Date.now());
                let parkedId = `AZ-${tenantSlug}-${wiSuffix}`;
                let collisionSeq = 2;
                while (state.tasks.some((t) => t.id === parkedId)) {
                  parkedId = `AZ-${tenantSlug}-${wiSuffix}-${collisionSeq++}`;
                }
                existing.id = parkedId;
                existing.inCurrentSprint = false;
                renameTaskConversation(oldId, parkedId);
                existing = null;
              } else {
                clearTaskConversation(existing.id);
                existing.conversationCount = 0;
                existing.analysisReady = false;
                existing.analysis = null;
                existing.analyzedRepoId = null;
                existing.analyzedRepoFingerprint = null;
                existing.investigation = null;
                existing.plan = [];
                existing.planVersion = 0;
                existing.pr = null;
                existing.branch = null;
                existing.constraintNote = '';
                delete existing.developmentNote;
                delete existing.diagnostic;
                existing.correctionHistory = [];
                existing.revisionHistory = [];
                existing.authorizations = [];
                existing.liveLogs = [];
                existing.highRisk = false;
                existing.riskReasons = [];
                existing.stopReason = null;
                existing.lastError = null;
                existing.externalNotice = null;
                existing.externalState = null;
                existing.inInbox = false;
                existing.repoId = defaultRepo?.id || '';
                existing.summary = item.summary || '';
                existing.contentBlocks = [];
                existing.attachments = [];
                const shouldCrossArchive = Boolean(item.isArchived && isCurrentSprint);
                existing.status = shouldCrossArchive ? 'archived' : 'not_started';
                existing.archivedAt = shouldCrossArchive ? now : null;
                existing.archiveReason = shouldCrossArchive ? `Azure 状态：${item.azureState}` : null;
              }
            }
          }

          if (existing) {
            const summaryChanged = Boolean(item.summary && item.summary !== existing.summary);
            const titleChanged = Boolean(item.title && item.title !== existing.title);
            existing.title = item.title;
            existing.workItemType = item.workItemType;
            existing.shortType = item.shortType;
            existing.azureState = item.azureState;
            existing.azureCompleted = Boolean(item.isArchived);
            existing.isArchived = existing.azureCompleted;
            existing.taskboardColumn = item.taskboardColumn;
            existing.boardColumn = item.boardColumn;
            const sameTeam = existing.sprintTeam === result.sprint.team &&
              existing.organization === syncedOrg && existing.project === syncedProj;
            if (result.sprint.stylesAvailable || !sameTeam || !item.assigneeId || existing.assigneeId !== item.assigneeId) {
              existing.assigneeColor = item.assigneeColor;
            }
            if (result.sprint.orderAvailable || !sameTeam || existing.sprintId !== syncedSprintId || existing.sprintOrder == null) {
              existing.sprintOrder = item.sprintOrder;
            }
            existing.sprintTeam = result.sprint.team;
            existing.assigneeId = item.assigneeId;
            existing.effort = item.effort;
            existing.remainingWork = item.remainingWork;
            existing.hasDescription = item.hasDescription;
            existing.assignee = item.assignee;
            existing.submitter = item.submitter;
            existing.sprintId = syncedSprintId;
            existing.sprintName = item.sprintName;
            existing.project = syncedProj || existing.project || '';
            existing.inCurrentSprint = true;
            existing.parentId = item.parentId;
            existing.parentTitle = item.parentTitle;
            existing.webUrl = item.webUrl;
            existing.organization = syncedOrg || existing.organization || '';
            existing.richSections = item.richSections || [];
            existing.contentBlocks = Array.isArray(item.contentBlocks) ? item.contentBlocks : [];
            existing.attachments = Array.isArray(item.attachments) ? item.attachments : [];
            if (
              item.summary &&
              !existing.activeRunId &&
              existing.status !== 'running' &&
              existing.status !== 'queued'
            ) {
              existing.summary = item.summary;
              if ((summaryChanged || titleChanged) && existing.analysisReady && !existing.pr) {
                existing.analysisReady = false;
                existing.analyzedRepoFingerprint = null;
                if (existing.status === 'plan_ready') {
                  existing.status = 'pending_analysis';
                }
                existing.stopReason = 'Azure 卡片内容已更新，请核对最新内容后重新查代码';
              }
            }
            await recomputeTaskRisk(existing, `${item.title || ''}\n${item.summary || ''}`);
            // 仅当前迭代自动将已完成卡片归档；浏览历史（past）或未来（future）迭代绝不污染「设置 → 已归档」
            if (isCurrentSprint && item.isArchived && existing.status !== 'archived' && existing.status !== 'running' && existing.status !== 'queued') {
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
          const shouldArchive = Boolean(item.isArchived && isCurrentSprint);
          state.tasks.push({
            ...item,
            sprintTeam: result.sprint.team,
            azureCompleted: Boolean(item.isArchived),
            organization: syncedOrg,
            project: syncedProj,
            sprintId: syncedSprintId,
            inCurrentSprint: true,
            source: 'azure',
            sourceLabel: item.shortType || 'Azure',
            type: 'develop',
            status: shouldArchive ? 'archived' : 'not_started',
            inInbox: false,
            archivedAt: shouldArchive ? now : null,
            archiveReason: shouldArchive ? `Azure 状态：${item.azureState}` : null,
            repoId: defaultRepo?.id || 'sandbox-demo',
            plan: [],
            analysisReady: false,
            analysis: null,
            constraintNote: '',
            engine: null,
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
          if (shouldArchive) archivedCount += 1;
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
      return json(res, result.statusCode || 200, result);
    }

    // 保存设置（仓库、钉钉凭证、默认引擎/模型、并发数、Azure 配置）
    if (method === 'PUT' && pathname === '/api/config') {
      const body = await readBody(req);
      // 先完成全部字段校验，防止返回 400 前污染内存 config
      const nextDefaultModels = { ...(config.defaultModels || { agy: '', codex: '' }) };
      if (body.defaultModels && typeof body.defaultModels === 'object') {
        for (const eng of ['agy', 'codex']) {
          if (body.defaultModels[eng] !== undefined) {
            const rawModel = String(body.defaultModels[eng] || '').trim();
            if (rawModel && !isValidModelId(rawModel)) {
              return json(res, 400, { ok: false, error: `${eng.toUpperCase()} 默认模型 ID 不合法` });
            }
            nextDefaultModels[eng] = rawModel;
          }
        }
      }
      if (Array.isArray(body.repos)) {
        const repoCheck = validateReposPayload(body.repos);
        if (!repoCheck.ok) {
          return json(res, 400, { ok: false, error: repoCheck.error });
        }
      }
      const interval = body.dingtalk?.pollIntervalSec;
      if (interval !== undefined && (!Number.isInteger(Number(interval)) || Number(interval) < 30 || Number(interval) > 86400)) {
        return json(res,400,{error:'轮询间隔应为 30 到 86400 秒'});
      }
      const budget = body.dingtalk?.dailyLimit;
      if (budget !== undefined && (!Number.isInteger(budget) || budget < 1 || budget > 10000)) {
        return json(res,400,{error:'每日额度应为 1 到 10000 的整数'});
      }
      const oldMode = config.dingtalk.syncMode;
      const oldInterval = config.dingtalk.pollIntervalSec;
      const prevMaxConcurrent = Number(config.maxConcurrentRuns || 2);
      if (body.defaultEngine === 'agy' || body.defaultEngine === 'codex') {
        config.defaultEngine = body.defaultEngine;
      }
      if (body.defaultModels && typeof body.defaultModels === 'object') {
        config.defaultModels = nextDefaultModels;
      }
      if (body.maxConcurrentRuns !== undefined && body.maxConcurrentRuns !== null && body.maxConcurrentRuns !== '') {
        const num = Number(body.maxConcurrentRuns);
        config.maxConcurrentRuns = Number.isFinite(num) ? Math.min(5, Math.max(1, Math.round(num))) : 2;
      }
      if (Array.isArray(body.repos)) {
        config.repos = sanitizeRepos(body.repos);
      }
      let dingtalkCredsOrTargetChanged = false;
      if (body.dingtalk) {
        const prevClientId = config.dingtalk.clientId;
        const prevSecret = config.dingtalk.clientSecret;
        const prevCodesKey = (config.dingtalk.processCodes || []).join(',');
        const prevUid = config.dingtalk.approverUserId || '';
        const nextClientId = String(body.dingtalk.clientId ?? prevClientId).trim();
        config.dingtalk.clientId = nextClientId;
        if (body.dingtalk.clientSecret && body.dingtalk.clientSecret.trim() !== '') {
          config.dingtalk.clientSecret = body.dingtalk.clientSecret.trim();
        } else if (nextClientId !== prevClientId) {
          config.dingtalk.clientSecret = '';
        }
        if (['manual','polling','stream'].includes(body.dingtalk.syncMode)) {
          config.dingtalk.syncMode = body.dingtalk.syncMode;
        }
        if (Array.isArray(body.dingtalk.processCodes)) {
          config.dingtalk.processCodes = [
            ...new Set(body.dingtalk.processCodes.map((s) => String(s).trim()).filter(Boolean)),
          ];
        }
        if (typeof body.dingtalk.approverUserId === 'string') {
          const nextUid = body.dingtalk.approverUserId.trim();
          if (nextUid !== prevUid) {
            config.dingtalk.approverUserName = '';
          }
          config.dingtalk.approverUserId = nextUid;
        }
        dingtalkCredsOrTargetChanged =
          config.dingtalk.clientId !== prevClientId ||
          config.dingtalk.clientSecret !== prevSecret ||
          (config.dingtalk.processCodes || []).join(',') !== prevCodesKey ||
          (config.dingtalk.approverUserId || '') !== prevUid;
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
        if (budget !== undefined) config.dingtalk.dailyLimit = budget;
        if (config.dingtalk.syncMode === 'manual') {
          config.dingtalk.dailyLimit = 50;
          config.dingtalk.autoConnect = false;
        }
        if (dingtalkCredsOrTargetChanged) {
          config.dingtalk.verifiedAt = null;
          config.dingtalk.verifyError = '';
          if (typeof body.dingtalk.autoConnect !== 'boolean') {
            config.dingtalk.autoConnect = false;
          }
        }
      }
      if (body.azure?.prMode) {
        config.azure.prMode = body.azure.prMode === 'sandbox' ? 'sandbox' : 'auto';
      }
      if (typeof body.azure?.organization === 'string') {
        config.azure.organization = body.azure.organization.trim();
      }
      if (typeof body.azure?.project === 'string') {
        config.azure.project = body.azure.project.trim();
      }
      if (typeof body.azure?.team === 'string') {
        config.azure.team = body.azure.team.trim();
      }
      saveConfig(config);
      if (dingtalkCredsOrTargetChanged) {
        dingtalkClient.invalidateAuthSession({ disconnect: true });
      } else if (body.dingtalk && dingtalkClient.getStatus().connected && (config.dingtalk.processCodes || []).length === 0) {
        dingtalkClient.disconnect();
      }
      if (body.dingtalk && !dingtalkCredsOrTargetChanged && (oldMode !== config.dingtalk.syncMode ||
          oldInterval !== config.dingtalk.pollIntervalSec)) {
        dingtalkClient.invalidateAuthSession({disconnect:true});
        if (config.dingtalk.verifiedAt && config.dingtalk.processCodes.length) {
          dingtalkClient.connect().catch(() => {});
        }
      }
      if (body.azure) {
        clearSprintIfAzureContextChanged();
      }
      if (config.maxConcurrentRuns > prevMaxConcurrent) {
        drainQueue(() => config);
      }
      emit('state:changed', { reason: 'config' });
      return json(res, 200, { ok: true, config: getSafeConfig(config) });
    }

    // 拖拽卡片/抽屉变更 Azure WorkItem 真实状态
    const azStateMatch = pathname.match(/^\/api\/azure\/work-items\/([^/]+)\/state$/);
    if (method === 'POST' && azStateMatch) {
      const taskId = decodeURIComponent(azStateMatch[1]);
      const task =
        state.tasks.find((t) => t.id === taskId) ||
        state.tasks.find((t) => t.inCurrentSprint !== false && String(t.azureWorkItemId) === taskId) ||
        state.tasks.find((t) => String(t.azureWorkItemId) === taskId);
      if (!task || !task.azureWorkItemId) {
        return json(res, 404, { ok: false, error: '未找到对应的 Azure 迭代卡片' });
      }
      const body = await readBody(req);
      const targetState = String(body.state || '').trim();
      const targetColumn = String(body.column || '').trim();
      if (pendingAzureMoves.has(task.id)) return json(res, 409, { ok: false, error: '该工作项正在同步' });
      if (body.fromSprint && (task.inCurrentSprint === false || task.sprintId !== body.fromSprint ||
          state.sprint?.id !== body.fromSprint || (task.sprintTeam && task.sprintTeam !== state.sprint?.team))) {
        return json(res, 409, { ok: false, error: '任务已离开当前迭代，请重新同步' });
      }
      pendingAzureMoves.add(task.id);
      sprintGeneration++;
      sprintReads.clear();
      try {
        const taskOrg = String(task.organization || '').replace(/\/+$/, '');
        const currentOrg = String(config.azure?.organization || '').replace(/\/+$/, '');
        if (taskOrg && currentOrg && taskOrg.toLowerCase() !== currentOrg.toLowerCase()) {
          return json(res, 409, {
            ok: false,
            error: `该卡片属于旧组织（${taskOrg}），与当前组织（${currentOrg}）不一致，请先重新同步迭代`,
          });
        }
        const resAz = await updateAzureWorkItemState({
          workItemId: task.azureWorkItemId,
          workItemType: task.workItemType || (task.shortType === 'PBI' ? 'Product Backlog Item' : 'Task'),
          state: targetState,
          column: targetColumn,
          team: state.sprint?.team || config.azure?.team || '',
          iterationId: task.sprintId || state.sprint?.id || '',
          columns: state.sprint?.columns || [],
          organization: taskOrg || currentOrg,
          project: task.project || state.sprint?.project || config.azure?.project || '',
        });
        const now = new Date().toISOString();
        const prevLabel = task.taskboardColumn || task.azureState || '未知';
        const isPastTaskSprint = Boolean(
          String(state.sprint?.timeFrame || '').toLowerCase() === 'past' &&
          (!task.sprintId || String(task.sprintId) === String(state.sprint?.id || ''))
        );
        task.azureState = resAz.azureState;
        task.azureCompleted = Boolean(resAz.isArchived);
        task.isArchived = task.azureCompleted;
        task.taskboardColumn = resAz.taskboardColumn;
        task.boardColumn = resAz.boardColumn;
        task.updatedAt = now;
        if (resAz.isArchived) {
          if (task.activeRunId || task.status === 'running' || task.status === 'queued') {
            await stopTaskRun(task.id, () => state, persist, emit, () => config);
          }
          task.activeRunId = null;
          task.runStage = null;
          task.inInbox = false;
          if (!isPastTaskSprint) {
            task.status = 'archived';
            task.archivedAt = now;
            task.archiveReason = `Azure 状态：${resAz.azureState}`;
          }
        } else if (task.status === 'archived') {
          task.status = task.pr ? 'pending_review' : (task.analysisReady ? 'plan_ready' : 'not_started');
          task.archivedAt = null;
          task.archiveReason = null;
        }
        state.logs.unshift({
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          taskTitle: task.title,
          actor: '负责人',
          action: '更新 Azure 状态',
          summary: `${prevLabel} → ${resAz.taskboardColumn || resAz.azureState}${resAz.isArchived && !isPastTaskSprint ? '（已自动归档）' : ''}`,
          level: 'success',
          createdAt: now,
        });
        persist();
        emit('state:changed', { reason: 'azure-state-updated', taskId: task.id });
        return json(res, 200, { ok: true, task, result: resAz });
      } catch (err) {
        return json(res, err.statusCode || 400, { ok: false, error: err.message || '更新 Azure 状态失败' });
      } finally {
        sprintGeneration++;
        sprintReads.clear();
        pendingAzureMoves.delete(task.id);
      }
    }

    // 读取单个任务的精简对话记录（按需读取，供后续回看每一步交互）
    const convMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/conversation$/);
    if (method === 'GET' && convMatch) {
      const taskId = decodeURIComponent(convMatch[1]);
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return json(res, 404, { ok: false, error: '任务不存在' });
      const limit = Number(url.searchParams.get('limit') || 100);
      const items = readTaskConversation(task.id, { limit });
      return json(res, 200, { ok: true, taskId: task.id, count: items.length, items });
    }

    // 任务动作路由：/api/tasks/:id/:action
    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/([^/]+)$/);
    if (method === 'POST' && taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);
      const action = taskMatch[2];
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return json(res, 404, { ok: false, error: '任务不存在' });

      const body = await readBody(req);

      if (workspaceLocks.has(task)) return json(res, 409, { ok: false, error: '工作区正在处理' });
      if (['authorize','correct','queue','unarchive'].includes(action) || (action === 'inbox' && body.inInbox !== false)) {
        if (task.verifyOA || sourceClosed(task) || task.status === 'archived') {
          return json(res, 409, { ok:false, error:'请先同步原平台，确认工单仍可处理' });
        }
      }
      if (action === 'followup') {
        if (detectHighRisk(String(body.text || '')).length) return json(res,403,{error:'补充消息涉及高风险操作，请人工处理'});
        const result = await addRunMessage(task, body, persist, emit);
        return json(res, result.ok ? 200 : 409, result);
      }
      if (action === 'workspace') {
        if (task.activeRunId || ['running','queued'].includes(task.status)) {
          return json(res, 409, { ok: false, error: '请先停止运行中的任务' });
        }
        workspaceLocks.add(task);
        try {
          const result = await manageWorkspace(task, body);
          persist();
          return json(res, 200, { ok: true, ...result });
        } finally { workspaceLocks.delete(task); }
      }

      if (action === 'plan') {
        if (task.activeRunId || task.status === 'running' || task.status === 'queued') {
          return json(res, 409, { ok: false, error: '任务正在执行或排队中，请先中止或取消排队后再修改方案' });
        }
        if (!Array.isArray(body.plan)) {
          return json(res, 400, { ok: false, error: 'plan 必须为数组' });
        }
        const cleaned = body.plan.map((s) => String(s || '').trim()).filter(Boolean);
        if (cleaned.length > MAX_PLAN_STEPS) {
          return json(res, 400, {
            ok: false,
            error: `建议方案最多支持 ${MAX_PLAN_STEPS} 个步骤，请合并部分步骤后再保存`,
          });
        }
        const planRisks = detectHighRisk(cleaned.join('\n'));
        if (planRisks.length > 0) {
          return json(res, 403, {
            ok: false,
            error: `方案步骤命中高风险敏感词（${planRisks.join('、')}），禁止保存执行`,
          });
        }
        task.plan = cleaned;
        task.proposalFormat = 2;
        task.updatedAt = new Date().toISOString();
        persist();
        return json(res, 200, { ok: true, task });
      }

      if (action === 'inbox') {
        const add = body.inInbox !== false;
        if (!add && (task.activeRunId || task.status === 'running' || task.status === 'queued')) {
          return json(res, 409, { ok: false, error: '任务正在执行或排队中，请先中止后再移出待办' });
        }
        if (add) resumeInbox(task);
        else task.inInbox = false;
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
        if (task.activeRunId || task.status === 'running' || task.status === 'queued') {
          return json(res, 409, { ok: false, error: '任务正在执行或排队中，请先中止或取消排队后再切换仓库' });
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
        if (task.activeRunId || task.status === 'running' || task.status === 'queued') {
          return json(res, 409, { ok: false, error: '该任务已在执行或排队中，请勿重复点击' });
        }
        const engine = (body.engine === 'agy' || body.engine === 'codex')
          ? body.engine
          : (task.engine === 'agy' || task.engine === 'codex'
            ? task.engine
            : (config.defaultEngine === 'codex' ? 'codex' : 'agy'));
        const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
        if (requestedModel && !isValidModelId(requestedModel)) {
          return json(res, 400, { ok: false, error: '模型 ID 不合法' });
        }
        if (requestedModel && !isModelCompatibleWithEngine(engine, requestedModel)) {
          return json(res, 400, { ok: false, error: `所选模型（${requestedModel}）与 ${engine.toUpperCase()} 引擎不匹配` });
        }
        const requestedEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim().toLowerCase() : '';
        if (requestedEffort && !isValidReasoningEffort(requestedEffort)) {
          return json(res, 400, { ok: false, error: '思考强度参数不合法' });
        }
        const rawMode = body.mode;
        if (!['analyze', 'investigate', 'develop'].includes(rawMode)) {
          return json(res, 400, { ok: false, error: '授权模式参数无效（仅支持 analyze / develop）' });
        }
        const mode = (rawMode === 'analyze' || rawMode === 'investigate') ? 'analyze' : 'develop';
        const requestedRepoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
        if (requestedRepoId && !config.repos.some((r) => r.id === requestedRepoId)) {
          return json(res, 400, { ok: false, error: '目标仓库不存在' });
        }
        // 在产生任何 task 字段变更前校验 plan 步数上限与补充高风险词，避免失败请求留下半截副作用
        let cleanedPlan = null;
        if (Array.isArray(body.plan)) {
          cleanedPlan = body.plan.map((s) => String(s || '').trim()).filter(Boolean);
          if (cleanedPlan.length > MAX_PLAN_STEPS) {
            return json(res, 400, {
              ok: false,
              error: `建议方案最多支持 ${MAX_PLAN_STEPS} 个步骤，请合并部分步骤后再执行`,
            });
          }
        }
        if (mode === 'develop' && body.developmentNote !== undefined && typeof body.developmentNote !== 'string') {
          return json(res, 400, { ok:false, error:'开发补充必须是文本' });
        }
        const extraRiskText = [
          mode === 'develop' ? (body.developmentNote ?? task.developmentNote ?? '')
            : (body.constraintNote ?? task.constraintNote ?? ''),
          ...(cleanedPlan || task.plan || []),
        ].join('\n');
        const dynamicRisks = detectHighRisk(extraRiskText);
        if (dynamicRisks.length > 0) {
          return json(res, 403, {
            ok: false,
            error: `执行内容命中高风险敏感词（${dynamicRisks.join('、')}）已硬拦截，禁止一键自动执行`,
          });
        }
        // 强约束：develop 必须在产生任何 task 字段变更前完成授权指纹核验，防止 403 失败请求半截污染内存态
        if (mode === 'develop') {
          if (!task.analysisReady) {
            return json(res, 403, {
              ok: false,
              error: '请先点「让 AI 查代码给方案」，确认方案后再发起开发提 PR',
            });
          }
          const effectiveRepoId = requestedRepoId || task.repoId;
          const targetRepo = config.repos.find((r) => r.id === effectiveRepoId);
          if (
            !targetRepo ||
            (requestedRepoId && task.repoId && requestedRepoId !== task.repoId) ||
            task.analyzedRepoFingerprint !== getRepoFingerprint(targetRepo)
          ) {
            return json(res, 403, {
              ok: false,
              error: '目标仓库或配置已变更，请先在当前仓库重新执行只读排查',
            });
          }
        }
        if (requestedRepoId) {
          invalidateAnalysisOnRepoChange(task, requestedRepoId);
        }
        if (mode === 'develop') {
          if (typeof body.developmentNote === 'string') task.developmentNote = body.developmentNote.trim();
        } else if (typeof body.constraintNote === 'string') {
          task.constraintNote = body.constraintNote.trim();
        }
        if (cleanedPlan) {
          task.plan = cleanedPlan;
        }
        const r = startTaskRun({
          task,
          mode,
          engine,
          planning: body.planning === true,
          automatic: body.automatic === true,
          model: requestedModel,
          reasoningEffort: requestedEffort,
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
        if (task.activeRunId || task.status === 'running' || task.status === 'queued') {
          return json(res, 409, { ok: false, error: '该任务已在执行或排队中，请勿重复操作' });
        }
        const feedback = String(body.feedback || '').trim();
        if (!feedback) return json(res, 400, { ok: false, error: '请填写纠正意见' });
        const feedbackRisks = detectHighRisk(feedback);
        if (feedbackRisks.length > 0) {
          return json(res, 403, {
            ok: false,
            error: `纠正意见命中高风险敏感词（${feedbackRisks.join('、')}），禁止 AI 自动执行`,
          });
        }
        const engine = (body.engine === 'agy' || body.engine === 'codex')
          ? body.engine
          : (task.engine === 'agy' || task.engine === 'codex' ? task.engine : (config.defaultEngine === 'codex' ? 'codex' : 'agy'));
        const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
        if (requestedModel && !isValidModelId(requestedModel)) {
          return json(res, 400, { ok: false, error: '模型 ID 不合法' });
        }
        if (requestedModel && !isModelCompatibleWithEngine(engine, requestedModel)) {
          return json(res, 400, { ok: false, error: `所选模型（${requestedModel}）与 ${engine.toUpperCase()} 引擎不匹配` });
        }
        const requestedEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim().toLowerCase() : '';
        if (requestedEffort && !isValidReasoningEffort(requestedEffort)) {
          return json(res, 400, { ok: false, error: '思考强度参数不合法' });
        }
        if (typeof body.repoId === 'string' && config.repos.some((r) => r.id === body.repoId)) {
          invalidateAnalysisOnRepoChange(task, body.repoId);
        }
        task.correctionHistory = task.correctionHistory || [];
        task.correctionHistory.push({
          version: task.planVersion || 0,
          feedback,
          createdAt: new Date().toISOString(),
        });
        const convSaved = appendTaskConversation(task.id, {
          role: 'user',
          kind: 'correction',
          engine,
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
          planVersion: task.planVersion || 0,
          summary: feedback,
        });
        if (convSaved) {
          task.conversationCount = (task.conversationCount || 0) + 1;
        }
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

        // PR 待验收阶段提纠正：记入修订意见与所选引擎/模型，切回方案待确认开发（保留原补充约束 constraintNote）
        if (task.status === 'pending_review' && task.pr) {
          const engineChanged = task.engine && task.engine !== engine;
          task.engine = engine;
          if (requestedModel) {
            task.model = requestedModel;
            task.reasoningEffort = requestedEffort || null;
          } else if (engineChanged || body.model === '') {
            task.model = null;
            task.reasoningEffort = requestedEffort || null;
          }
          task.revisionHistory = task.revisionHistory || [];
          task.revisionHistory.push({ version: task.planVersion || 1, feedback, createdAt: new Date().toISOString() });
          task.plan = [feedback];
          task.proposalFormat = 2;
          task.planVersion = (task.planVersion || 1) + 1;
          task.status = 'plan_ready';
          task.analysisReady = true;
          task.updatedAt = new Date().toISOString();
          persist();
          emit('state:changed', { reason: 'corrected', taskId });
          return json(res, 200, { ok: true, mode: 'revise_pr', task });
        }

        // 方案阶段纠正 AI：立即带着纠正意见重新只读查代码出新版方案
        const r = startTaskRun({
          task,
          mode: 'analyze',
          engine,
          planning: body.planning === true,
          automatic: body.automatic === true,
          model: requestedModel,
          reasoningEffort: requestedEffort,
          getState: () => state,
          getConfig: () => config,
          persist,
          emit,
        });
        return json(res, r.ok ? 200 : r.status || 400, { ...r, mode: 'reanalyze' });
      }

      if (action === 'finish' || action === 'approve') {
        if (!task.inInbox) return json(res, 409, {ok:false, error:'该任务已不在待办中'});
        if (task.status === 'running' || task.status === 'queued') {
          await stopTaskRun(taskId, () => state, persist, emit, () => config);
        }
        const reason = String(body.reason || (task.status === 'pending_review' ? '确认完成' : '已结束')).trim();
        finishInbox(task, reason, new Date().toISOString());
        state.logs.unshift({
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          taskTitle: task.title,
          actor: '负责人',
          action: task.pr ? '确认完成 · 待办已归档' : '结束 · 待办已归档',
          summary: reason,
          level: 'success',
          createdAt: task.inboxArchive.at,
        });
        persist();
        emit('state:changed', { reason: 'archived', taskId });
        return json(res, 200, { ok: true, task });
      }

      if (action === 'unarchive') {
        if (task.activeRunId || task.status === 'running' || task.status === 'queued') {
          return json(res, 409, { ok: false, error: '任务仍在执行或排队中，无法还原' });
        }
        if (!task.inboxArchive) return json(res, 409, {ok:false, error:'没有可恢复的待办记录'});
        resumeInbox(task);
        task.updatedAt = new Date().toISOString();
        persist();
        emit('state:changed', { reason: 'unarchived', taskId });
        return json(res, 200, { ok: true, task });
      }

      if (action === 'stop') {
        const r = await stopTaskRun(taskId, () => state, persist, emit, () => config);
        return json(res, r.ok ? 200 : r.status || 400, r);
      }

      if (action === 'queue') {
        if (task.highRisk) {
          return json(res, 403, { ok: false, error: '高风险工单禁止转入自动执行队列' });
        }
        if (task.activeRunId || task.status === 'running' || task.status === 'queued') {
          return json(res, 409, { ok: false, error: '该任务已在执行或排队中' });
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
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      json(res, err.statusCode || 500, { ok: false, error: err.message || '服务器内部错误' });
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`DevDesk AI 本地服务已启动：http://127.0.0.1:${PORT}`);
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    dingtalkClient.disconnect();
  } catch {
    // ignore
  }
  try {
    shutdownAllActiveRuns();
  } catch {
    // ignore
  }
  const forceTimer = setTimeout(() => process.exit(0), 700);
  forceTimer.unref?.();
  server.close(() => {
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Sparkle requests shutdown only after staging the update. Never interrupt a run.
process.on('SIGUSR2', () => {
  const { activeCount, queuedCount } = getRunnerConcurrencyState();
  if (!activeCount && !queuedCount) gracefulShutdown('SIGUSR2');
});
