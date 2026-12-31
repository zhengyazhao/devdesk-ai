import { migrateInboxArchive } from './task-state.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DATA_DIR = process.env.DEVDESK_HOME || path.join(os.homedir(), '.devdesk-ai');
export const STATE_FILE = path.join(DATA_DIR, 'state.json');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const WORKTREES_DIR = path.join(DATA_DIR, 'worktrees');
export const CONVERSATIONS_DIR = path.join(DATA_DIR, 'conversations');

// 硬编码安全红线（不可通过配置关闭）
export const HARD_REDLINES = [
  '严禁自动 Merge 合并到 master / main 主干分支',
  '严禁修改你当前正在编辑的项目工作区（强制 git worktree 隔离）',
  '严禁连接或写入生产业务库、严禁执行线上部署',
  '高风险工单（手机号/实名/删改数据/权限/合同）在 API 层 403 硬拦截，禁止一键执行',
];

// 高风险关键词检测
export const HIGH_RISK_KEYWORDS = [
  '更换手机号',
  '修改手机号',
  '换绑手机号',
  '实名认证',
  '删除数据',
  '清空数据',
  '权限变更',
  '合同',
  '退款打款',
  '生产库',
  'DROP TABLE',
  'DELETE FROM',
];

export function detectHighRisk(text = '') {
  const upper = String(text || '').toUpperCase();
  return HIGH_RISK_KEYWORDS.filter((kw) => upper.includes(kw.toUpperCase()));
}

export function isValidGitBranchName(branch) {
  const s = String(branch || '').trim();
  if (!s || s.length > 120) return false;
  if (s.startsWith('-') || s.startsWith('.') || s.startsWith('/') || s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock')) {
    return false;
  }
  if (s.includes('..') || s.includes('@{') || s.includes('//')) return false;
  return !/[\x00-\x20\x7f~^:?*\[\\]/.test(s);
}

export function isValidRepoPath(repoPath) {
  const s = String(repoPath || '').trim();
  if (!s || s.length > 1024 || s.startsWith('-')) return false;
  if (/[\x00-\x1f\x7f]/.test(s)) return false;
  return path.isAbsolute(s);
}

export function validateReposPayload(repos) {
  if (!Array.isArray(repos)) return { ok: false, error: 'repos 必须为数组' };
  for (let idx = 0; idx < repos.length; idx += 1) {
    const r = repos[idx];
    if (!r || typeof r !== 'object' || Array.isArray(r) || r.isSandbox || r.id === 'sandbox-demo') {
      continue;
    }
    const repoPath = String(r.path || '').trim();
    if (!isValidRepoPath(repoPath)) {
      return { ok: false, error: '本地仓库路径必须为合法绝对路径且不能以 "-" 开头' };
    }
    const baseBranch = String(r.baseBranch || '').trim() || 'main';
    if (!isValidGitBranchName(baseBranch)) {
      return { ok: false, error: `目标主干分支名称不合法：${baseBranch}` };
    }
  }
  return { ok: true };
}

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(WORKTREES_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(CONVERSATIONS_DIR, { recursive: true, mode: 0o700 });
}

function resolveConversationFile(taskId) {
  ensureDataDirs();
  const safeName = String(taskId || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80) || 'unknown';
  const base = path.resolve(CONVERSATIONS_DIR);
  const target = path.resolve(base, `${safeName}.jsonl`);
  if (!target.startsWith(base + path.sep)) {
    throw new Error('非法任务对话记录路径');
  }
  return target;
}

// 轻量追加单步对话记录（每单最多保留最近 100 行，rawOutput 截断保留 <=2400 字，绝不污染 state.json）
export function appendTaskConversation(taskId, entry = {}) {
  try {
    const file = resolveConversationFile(taskId);
    const role = ['user', 'assistant', 'system'].includes(entry.role) ? entry.role : 'system';
    const record = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: entry.ts || new Date().toISOString(),
      role,
      kind: String(entry.kind || 'event').slice(0, 40),
      ...(entry.engine ? { engine: String(entry.engine).slice(0, 20) } : {}),
      ...(entry.model ? { model: String(entry.model).slice(0, 80) } : {}),
      ...(entry.reasoningEffort ? { reasoningEffort: String(entry.reasoningEffort).slice(0, 20) } : {}),
      ...(Number.isFinite(entry.planVersion) && entry.planVersion > 0 ? { planVersion: entry.planVersion } : {}),
      summary: String(entry.summary || '').trim().slice(0, 300),
      ...(Array.isArray(entry.details) && entry.details.length > 0
        ? { details: entry.details.map((s) => String(s || '').trim().slice(0, 120)).filter(Boolean).slice(0, 8) }
        : {}),
      ...(typeof entry.rawOutput === 'string' && entry.rawOutput.trim()
        ? { rawOutput: entry.rawOutput.trim().slice(0, 2400) }
        : {}),
    };
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // 忽略不支持 chmod 的文件系统
    }
    const rawLines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (rawLines.length > 120) {
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `${rawLines.slice(-100).join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    return record;
  } catch (err) {
    console.error(`[store] 追加对话记录失败（${taskId}）：`, err?.message || err);
    return null;
  }
}

export function readTaskConversation(taskId, { limit = 100 } = {}) {
  try {
    const file = resolveConversationFile(taskId);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const items = [];
    for (const line of lines) {
      try {
        items.push(JSON.parse(line));
      } catch {
        // 跳过损坏单行
      }
    }
    const max = Math.max(1, Math.min(200, Number(limit) || 100));
    return items.slice(-max);
  } catch {
    return [];
  }
}

export function clearTaskConversation(taskId) {
  try {
    const file = resolveConversationFile(taskId);
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}

export function renameTaskConversation(oldTaskId, newTaskId) {
  try {
    const src = resolveConversationFile(oldTaskId);
    const dst = resolveConversationFile(newTaskId);
    if (!fs.existsSync(src) || src === dst) return false;
    fs.renameSync(src, dst);
    return true;
  } catch {
    return false;
  }
}

function clampMaxConcurrentRuns(value) {
  if (value === undefined || value === null || value === '') return 2;
  const num = Number(value);
  if (!Number.isFinite(num)) return 2;
  return Math.min(5, Math.max(1, Math.round(num)));
}

function sanitizeDefaultModels(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    agy: String(src.agy ?? '').trim(),
    codex: String(src.codex ?? '').trim(),
  };
}

export function defaultConfig() {
  return {
    port: 3847,
    defaultEngine: 'agy',
    defaultModels: {
      agy: '',
      codex: '',
    },
    maxConcurrentRuns: 2,
    engines: {
      agy: 'agy',
      codex: 'codex',
    },
    repos: [],
    dingtalk: {
      clientId: '',
      clientSecret: '',
      syncMode: 'manual',
      dailyLimit: 50,
      budgetVersion: 1,
      processCodes: [],
      approverUserId: '',
      approverUserName: '',
      onlyMyPendingTask: true,
      pollIntervalSec: 1800,
      lookbackDays: 30,
      autoConnect: false,
      verifiedAt: null,
      verifyError: '',
      lastStatus: '未配置',
      lastSyncAt: null,
    },
    azure: {
      organization: '',
      project: '',
      team: '',
      prMode: 'auto', // auto | sandbox
    },
  };
}

export function sanitizeRepos(repos) {
  if (!Array.isArray(repos)) return [];
  const now = Date.now();
  const seenIds = new Set();
  const out = [];
  for (let idx = 0; idx < repos.length; idx += 1) {
    const r = repos[idx];
    if (!r || typeof r !== 'object' || Array.isArray(r) || r.isSandbox || r.id === 'sandbox-demo') {
      continue;
    }
    let id = String(r.id || '').trim() || `repo-${now}-${idx}`;
    const cleanPath = String(r.path || '').trim();
    const cleanBranch = String(r.baseBranch || '').trim() || 'main';
    if (!isValidRepoPath(cleanPath) || !isValidGitBranchName(cleanBranch)) {
      continue;
    }
    if (seenIds.has(id)) {
      let suffix = 1;
      while (seenIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    seenIds.add(id);
    out.push({
      id,
      name: String(r.name || '').trim() || path.basename(cleanPath),
      path: cleanPath,
      baseBranch: cleanBranch,
      prPlatform: r.prPlatform === 'azure' ? 'azure' : '',
      testCommand: String(r.testCommand || '').trim(),
      isDefault: Boolean(r.isDefault),
    });
  }
  return out;
}

function backupCorruptFile(file, label, err) {
  const bakPath = `${file}.corrupt-${Date.now()}.bak`;
  if (fs.existsSync(file)) {
    fs.renameSync(file, bakPath);
    try {
      fs.chmodSync(bakPath, 0o600);
    } catch {
      // 忽略不支持 chmod 的文件系统
    }
    console.error(`[store] ${label} 解析失败，已隔离备份损坏文件至 ${bakPath}：`, err?.message || err);
  } else {
    console.error(`[store] ${label} 读取失败：`, err?.message || err);
  }
}

export function atomicWriteJson(file, data) {
  ensureDataDirs();
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // 忽略不支持 chmod 的文件系统
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 忽略临时文件清理异常
    }
    throw err;
  }
}

export function loadConfig() {
  ensureDataDirs();
  if (!fs.existsSync(CONFIG_FILE)) {
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    backupCorruptFile(CONFIG_FILE, 'config.json', err);
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
  const base = defaultConfig();
  const dt = { ...base.dingtalk, ...(parsed?.dingtalk || {}) };
  if (parsed?.dingtalk?.budgetVersion !== 1) {
    // Keep credentials and login intact. Never start a legacy timer on upgrade.
    if (parsed?.dingtalk) {
      const backup = CONFIG_FILE + '.before-daily-budget.bak';
      if (!fs.existsSync(backup)) atomicWriteJson(backup, parsed);
      if (!fs.statSync(backup).size) throw new Error('钉钉配置备份失败');
    }
    Object.assign(dt, { syncMode:'manual', dailyLimit:50, autoConnect:false, budgetVersion:1 });
  }
  return {
    ...base,
    ...parsed,
    defaultModels: sanitizeDefaultModels({ ...base.defaultModels, ...(parsed?.defaultModels || {}) }),
    maxConcurrentRuns: clampMaxConcurrentRuns(parsed?.maxConcurrentRuns || base.maxConcurrentRuns),
    engines: { ...base.engines, ...(parsed?.engines || {}) },
    dingtalk: dt,
    azure: { ...base.azure, ...(parsed?.azure || {}) },
    repos: sanitizeRepos(parsed?.repos),
  };
}

export function saveConfig(cfg) {
  atomicWriteJson(CONFIG_FILE, cfg);
}

// 脱敏返回给前端（绝不暴露明文密钥）
export function getSafeConfig(cfg) {
  const secret = cfg.dingtalk?.clientSecret || '';
  return {
    port: cfg.port,
    defaultEngine: cfg.defaultEngine,
    defaultModels: sanitizeDefaultModels(cfg.defaultModels),
    maxConcurrentRuns: clampMaxConcurrentRuns(cfg.maxConcurrentRuns),
    engines: cfg.engines,
    repos: cfg.repos,
    dingtalk: {
      clientId: cfg.dingtalk?.clientId || '',
      hasSecret: Boolean(secret),
      secretPreview: secret ? `${secret.slice(0, 3)}****${secret.slice(-2)}` : '',
      syncMode: cfg.dingtalk?.syncMode || 'manual',
      dailyLimit: cfg.dingtalk?.dailyLimit || 50,
      processCodes: Array.isArray(cfg.dingtalk?.processCodes) ? cfg.dingtalk.processCodes : [],
      approverUserId: cfg.dingtalk?.approverUserId || '',
      approverUserName: cfg.dingtalk?.approverUserName || '',
      onlyMyPendingTask: cfg.dingtalk?.onlyMyPendingTask !== false,
      pollIntervalSec: Number(cfg.dingtalk?.pollIntervalSec || 120),
      lookbackDays: Number(cfg.dingtalk?.lookbackDays || 30),
      autoConnect: Boolean(cfg.dingtalk?.autoConnect),
      verifiedAt: cfg.dingtalk?.verifiedAt || null,
      verifyError: cfg.dingtalk?.verifyError || '',
      lastStatus: cfg.dingtalk?.lastStatus || '未配置',
      lastSyncAt: cfg.dingtalk?.lastSyncAt || null,
    },
    azure: cfg.azure,
    redlines: HARD_REDLINES,
  };
}

export function loadState(createSeedState) {
  ensureDataDirs();
  let state;
  if (!fs.existsSync(STATE_FILE)) {
    state = createSeedState();
    saveState(state);
    return state;
  }
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    try {
      fs.chmodSync(STATE_FILE, 0o600);
    } catch {
      // 忽略不支持 chmod 的文件系统
    }
  } catch (err) {
    backupCorruptFile(STATE_FILE, 'state.json', err);
    state = createSeedState();
    saveState(state);
    return state;
  }

  // 重启中断保护 & 平滑状态迁移（兼容旧版 done/manual/pending_auth 数据）
  let dirty = false;
  let migrated = false;
  const legacyDummyPlanRe = /^(在隔离工作区新建独立开发分支|按需求修改代码并补全单测|推送分支并自动提交 PR，等待你审核|只读扫描代码库相关逻辑分支|输出一句话问题结论与代码位置证据|生成可复制的简明回复草稿)$/;
  for (const task of state.tasks || []) {
    if (task.status === 'running' || task.status === 'queued') {
      const wasQueued = task.status === 'queued';
      task.status = task.analysisReady ? 'plan_ready' : 'pending_analysis';
      task.activeRunId = null;
      task.runStage = null;
      task.stopReason = '应用重启中断，不会自动重跑';
      task.updatedAt = new Date().toISOString();
      state.logs = state.logs || [];
      state.logs.unshift({
        id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        taskId: task.id,
        taskTitle: task.title,
        actor: '系统',
        action: '重启中断保护',
        summary: wasQueued
          ? '检测到上次退出时任务仍在排队，已安全停止等待手动重新发起'
          : '检测到上次退出时任务仍在执行，已安全停止等待手动重新发起',
        level: 'warn',
        createdAt: new Date().toISOString(),
      });
      dirty = true;
    } else if (task.activeRunId) {
      // 清理非运行/排队态下历史遗留的孤儿 activeRunId，避免任务永久 409 锁死
      task.activeRunId = null;
      task.runStage = null;
      dirty = true;
    } else if (task.status === 'done' || task.status === 'manual') {
      task.archivedAt = task.archivedAt || task.updatedAt || new Date().toISOString();
      task.archiveReason = task.archiveReason || (task.status === 'done' ? '已完成' : (task.stopReason || '已结束'));
      task.status = 'archived';
      dirty = true;
    } else if (task.status === 'pending_review' && task.type === 'investigate' && task.investigation && !task.pr) {
      task.analysis = task.analysis || task.investigation;
      task.analysisReady = true;
      task.status = 'plan_ready';
      dirty = true;
    } else if (task.status === 'pending_auth' && !task.analysisReady && !task.pr) {
      task.status = 'pending_analysis';
      if (Array.isArray(task.plan) && task.plan.length > 0 && task.plan.every((s) => legacyDummyPlanRe.test(String(s).trim()))) {
        task.plan = [];
      }
      dirty = true;
    }
    if (migrateInboxArchive(task)) migrated = true;
    if (!Array.isArray(task.correctionHistory)) {
      task.correctionHistory = [];
    }
    if (typeof task.inInbox !== 'boolean') {
      task.inInbox = ['running', 'plan_ready', 'pending_review'].includes(task.status);
      dirty = true;
    }
    if (task.status === 'archived' && task.inInbox) {
      task.inInbox = false;
      dirty = true;
    }
  }
  if (migrated) {
    const backup = STATE_FILE + '.before-inbox-' + Date.now() + '.bak';
    const original = fs.readFileSync(STATE_FILE);
    fs.writeFileSync(backup, original, {flag:'wx', mode:0o600});
    if (!fs.readFileSync(backup).equals(original)) throw new Error('待办迁移备份校验失败');
  }
  if (dirty || migrated) saveState(state);
  return state;
}

export function saveState(state) {
  atomicWriteJson(STATE_FILE, state);
}
