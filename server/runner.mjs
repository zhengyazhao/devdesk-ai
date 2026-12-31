import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { WORKTREES_DIR, appendTaskConversation } from './store.mjs';
import { checkAiPrDestination, createAzurePullRequest, parseAzureGitRemoteUrl } from './azure.mjs';
import { isModelCompatibleWithEngine } from './models.mjs';

const execFileAsync = promisify(execFile);

// 运行中的子进程句柄：taskId -> { runId, child, worktreePath, repoPath, canceled }
const activeJobs = new Map();
// 等待排队的任务（FIFO）：[{ taskId, runId, launch, getState, persist, emit }]
const pendingQueue = [];
let lastGetConfig = null;

const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;

function sanitizeModel(raw) {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('-')) return '';
  return MODEL_NAME_RE.test(s) ? s : '';
}

const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
function sanitizeReasoningEffort(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_REASONING_EFFORTS.has(s) ? s : '';
}

function resolveEffectiveModel(engine, mode, explicitModel, cfg) {
  const fromParam = sanitizeModel(explicitModel);
  if (fromParam && isModelCompatibleWithEngine(engine, fromParam)) return fromParam;
  const fromCfg = sanitizeModel(cfg?.defaultModels?.[engine]);
  if (fromCfg && isModelCompatibleWithEngine(engine, fromCfg)) return fromCfg;
  if (engine === 'agy') {
    return mode === 'develop' ? 'gemini-4-carbon-high' : 'gemini-4-carbon-medium';
  }
  return '';
}

function getMaxConcurrentRuns(cfg) {
  const val = cfg?.maxConcurrentRuns;
  if (val === undefined || val === null || val === '') return 2;
  const raw = Number(val);
  return Number.isFinite(raw) ? Math.min(5, Math.max(1, Math.round(raw))) : 2;
}

function refreshQueuePositions(emit) {
  for (let i = 0; i < pendingQueue.length; i += 1) {
    const item = pendingQueue[i];
    const state = item.getState?.();
    const task = state?.tasks?.find((t) => t.id === item.taskId);
    if (!task || task.status !== 'queued' || task.activeRunId !== item.runId) continue;
    const stage = `排队等待中（前方 ${i} 个任务）`;
    if (task.runStage !== stage) {
      task.runStage = stage;
      task.updatedAt = new Date().toISOString();
      (emit || item.emit)?.('task:stage', { taskId: task.id, runId: item.runId, runStage: stage });
    }
  }
}

export function drainQueue(getConfig) {
  const cfgGetter = typeof getConfig === 'function' ? getConfig : lastGetConfig;
  const cfg = typeof cfgGetter === 'function' ? cfgGetter() : null;
  const maxRuns = getMaxConcurrentRuns(cfg);
  while (activeJobs.size < maxRuns && pendingQueue.length > 0) {
    const item = pendingQueue.shift();
    const state = item.getState?.();
    const task = state?.tasks?.find((t) => t.id === item.taskId);
    if (!task) continue;
    if (task.status !== 'queued' || task.activeRunId !== item.runId) {
      if (task.activeRunId === item.runId) {
        task.activeRunId = null;
        task.runStage = null;
        item.persist?.();
      }
      continue;
    }
    if (task.highRisk) {
      task.status = task.analysisReady ? 'plan_ready' : 'pending_analysis';
      task.activeRunId = null;
      task.runStage = null;
      task.stopReason = '排队期间命中高风险敏感词，已拦截出队';
      task.updatedAt = new Date().toISOString();
      addAuditLog(state, task, '系统', '出队拦截（高风险）', task.stopReason, 'warn');
      item.persist?.();
      item.emit?.('state:changed', { reason: 'blocked-high-risk', taskId: task.id });
      continue;
    }
    const launched = item.launch(cfg);
    if (!launched) continue;
  }
  refreshQueuePositions();
}

export function getRunnerConcurrencyState() {
  return {
    activeCount: activeJobs.size,
    queuedCount: pendingQueue.length,
    queuedTaskIds: pendingQueue.map((q) => q.taskId),
  };
}

export function notifyMacOS(title, message) {
  const script = `on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run`;
  execFile('osascript', ['-e', script, String(title), String(message)], () => {
    // 忽略无 GUI 会话下的通知失败
  });
}

function slugifyId(id = 'task') {
  return String(id)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'task';
}

function buildBranchName(task) {
  if (task.branch && task.branch !== 'main' && task.branch !== 'master') {
    return task.branch;
  }
  return `feat/${slugifyId(task.id)}`;
}

// 识别真实 Git 仓库根目录（兼容外层目录套 1 层子仓库的结构）
export function resolveGitRoots(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) return [];
  if (fs.existsSync(path.join(repoPath, '.git'))) return [repoPath];
  const roots = [];
  try {
    for (const entry of fs.readdirSync(repoPath, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const subPath = path.join(repoPath, entry.name);
      if (fs.existsSync(path.join(subPath, '.git'))) {
        roots.push(subPath);
      }
    }
  } catch {
    // 忽略不可读目录
  }
  return roots;
}

const CN_STOP_WORDS = [
  '需要', '调整一下', '调整', '一下', '比如', '选择', '目前', '已经', '现在', '希望',
  '可以', '是否', '因为', '所以', '如果', '这个', '那个', '帮我', '请问', '进行',
  '处理', '修改', '增加', '新增', '优化', '支持', '显示', '功能', '以及', '相关',
  '对应', '时候', '范围', '情况', '问题', '要求', '需求', '工单', '模板', '提交人',
  '填写', '开通', '排查', '检查', '确认', '觉得', '应该', '麻烦', '尽快', '还有',
  '然后', '我们', '你们', '他们', '这里', '那里', '没有', '不能', '不会', '不是',
  '还是', '或者', '并且', '但是', '不过', '就是', '只读', '代码', '开发', '仓库',
];

function extractSearchKeywords(task) {
  const corrections = Array.isArray(task.correctionHistory) ? task.correctionHistory : [];
  const lastCorrection = corrections.length > 0 ? corrections[corrections.length - 1].feedback || '' : '';
  const text = [task.constraintNote || '', lastCorrection, task.title || '', task.summary || '']
    .filter(Boolean)
    .join('\n');

  const enNoise = new Set(['http', 'https', 'true', 'false', 'null', 'undefined', 'json', 'html', 'demo', 'task', 'code', 'api', 'web', 'com', 'www', 'static', 'dingtalk', 'media', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'xlsx', 'docx']);
  // 先去掉 URL、本地路径及钉钉媒体哈希，避免把附件链接当成代码检索词
  const textWithoutUrls = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bstatic\/[^\s]+/gi, ' ')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, ' ');
  const enWords = (textWithoutUrls.match(/[A-Za-z][A-Za-z0-9_]{3,20}/g) || [])
    .filter((w) => !enNoise.has(w.toLowerCase()));

  // 用停用词与标点切出中文短语，优先保留 2~6 字业务词
  let cnCleaned = text.replace(/[^\u4e00-\u9fa5]+/g, '|');
  for (const sw of CN_STOP_WORDS) {
    cnCleaned = cnCleaned.split(sw).join('|');
  }
  const cnPhrases = [];
  for (const raw of cnCleaned.split('|')) {
    const s = raw.trim();
    if (!s || s.length < 2) continue;
    // 对长段再按“的/和/与/及/在/把/将/给/到/为/时/后/前/里/中”拆分
    const subParts = s.split(/[的和与及在把将给到为时后前里中]/).map((p) => p.trim()).filter((p) => p.length >= 2);
    for (const p of subParts) {
      if (p.length <= 6) {
        cnPhrases.push(p);
      } else {
        // 过长片段取常见 4 字与 3 字滑动窗
        for (let i = 0; i <= p.length - 4; i += 2) {
          cnPhrases.push(p.slice(i, i + 4));
        }
      }
    }
  }

  // 补充高频中文双字/四字业务词权重：优先 3~5 字、其次 2 字、英文标识符
  const unique = [];
  const seen = new Set();
  const push = (w) => {
    const key = w.toLowerCase();
    if (!w || seen.has(key)) return;
    seen.add(key);
    unique.push(w);
  };
  for (const w of enWords) push(w);
  const scoredCn = [...cnPhrases].sort((a, b) => {
    const score = (x) => (x.length === 4 ? 4 : x.length === 3 ? 3 : x.length === 2 ? 2 : 1);
    return score(b) - score(a);
  });
  for (const w of scoredCn) push(w);
  return unique.slice(0, 6);
}

async function preSearchRepoFiles(gitRoots, task, maxFiles = 25) {
  const keywords = extractSearchKeywords(task);
  if (!gitRoots.length || !keywords.length) return { keywords, files: [] };

  const scores = new Map();
  const multi = gitRoots.length > 1;

  for (const root of gitRoots) {
    const prefix = multi ? `${path.basename(root)}/` : '';
    for (const kw of keywords) {
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['-c', 'core.quotepath=false', 'grep', '-l', '-i', '-F', '--', kw],
          { cwd: root, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
        );
        const hits = stdout.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 60);
        for (const f of hits) {
          const full = `${prefix}${f}`;
          scores.set(full, (scores.get(full) || 0) + (kw.length >= 3 ? 2 : 1));
        }
      } catch {
        // exit code 1 表示未命中，直接忽略
      }
    }
  }

  const files = [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxFiles)
    .map(([f]) => f);

  return { keywords, files };
}

async function listRepoFiles(repoPath, maxFiles = 40) {
  try {
    const out = await runGit(repoPath, ['-c', 'core.quotepath=false', 'ls-files']);
    return out
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, maxFiles);
  } catch {
    return [];
  }
}

export function getRepoFingerprint(repo) {
  if (!repo) return '';
  return [
    String(repo.id || ''),
    path.resolve(String(repo.path || '')),
    String(repo.baseBranch || 'main').trim() || 'main',
    String(repo.prPlatform || '').trim(),
  ].join('|');
}

function killProcessTree(child, signal = 'SIGTERM') {
  if (!child || !child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // 进程组已退出或非独立组，降级杀直接子进程
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

function waitForChildExit(child, timeoutMs = 2500) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once('close', done);
    child.once('exit', done);
  });
}

export async function verifyTestBranch(cwd) {
  const remote = await runGit(cwd, ['remote', 'get-url', '--push', 'origin']);
  const refs = await runGit(cwd, ['ls-remote', '--heads', '--', remote, 'refs/heads/test'], 20_000)
    .catch(() => { throw new Error('无法核对远端 test 分支，已停止推送'); });
  if (!/^[0-9a-f]+\s+refs\/heads\/test$/.test(refs)) {
    throw new Error('远端缺少 test 分支，已停止推送。请人工建立 test 分支后重试');
  }
}

function runGit(cwd, args, timeout = 20_000, onRegister = null) {
  if (!onRegister) {
    return execFileAsync('git', args, {
      cwd,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    }).then(({ stdout }) => stdout.trim());
  }
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    onRegister(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), 2000);
    }, timeout);
    child.stdout.on('data', (b) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += b.toString('utf8');
    });
    child.stderr.on('data', (b) => {
      if (stderr.length < 4 * 1024 * 1024) stderr += b.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (timedOut) {
        reject(new Error(`git ${args[0] || ''} 执行超时（>${Math.round(timeout / 1000)}s）`));
      } else if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || `git ${args[0] || ''} 执行失败（code ${code}）`));
      }
    });
  });
}

async function branchExists(repoPath, branch) {
  try {
    await runGit(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function safeRemoveWorktree(repoPath, worktreePath) {
  if (!worktreePath) return;
  try {
    if (fs.existsSync(worktreePath)) {
      await runGit(repoPath, ['worktree', 'remove', '--force', worktreePath]);
    }
  } catch {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await runGit(repoPath, ['worktree', 'prune']);
    } catch {
      // 忽略清理警告
    }
  }
}

function isInsideWorktreesDir(targetPath) {
  if (!targetPath) return false;
  try {
    fs.mkdirSync(WORKTREES_DIR, { recursive: true });
    const baseReal = fs.realpathSync(WORKTREES_DIR);
    if (!fs.existsSync(targetPath)) {
      const resolved = path.resolve(targetPath);
      return resolved.startsWith(baseReal + path.sep);
    }
    const targetReal = fs.realpathSync(targetPath);
    return targetReal.startsWith(baseReal + path.sep);
  } catch {
    return false;
  }
}

export async function cleanupTaskWorktree(task, repoPath = null) {
  const wtPath = task?.failedWorktreePath;
  if (!wtPath) return;
  if (!isInsideWorktreesDir(wtPath)) {
    console.error(`[runner] 拒绝清理 WORKTREES_DIR 之外的路径：${wtPath}`);
    return;
  }
  let gitRoot = repoPath || task?.failedWorktreeRepoPath || null;
  if (!gitRoot) {
    try {
      const dotGit = path.join(wtPath, '.git');
      if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8').trim();
        const m = content.match(/^gitdir:\s*(.+)$/);
        if (m) {
          const gitdir = path.resolve(wtPath, m[1].trim());
          const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
          const idx = gitdir.indexOf(marker);
          if (idx > 0) gitRoot = gitdir.slice(0, idx);
        }
      }
    } catch {
      // ignore
    }
  }
  if (gitRoot) {
    const roots = resolveGitRoots(gitRoot);
    await safeRemoveWorktree(roots.length > 0 ? roots[0] : gitRoot, wtPath);
  } else if (fs.existsSync(wtPath)) {
    try {
      fs.rmSync(wtPath, { recursive: true, force: true });
    } catch (err) {
      console.error(`[runner] 清理失败工作区失败（${wtPath}）：`, err?.message || err);
    }
  }
  if (!fs.existsSync(wtPath)) {
    task.failedWorktreePath = null;
    if ('failedWorktreeRepoPath' in task) delete task.failedWorktreeRepoPath;
  } else {
    console.error(`[runner] 失败工作区仍存在，保留记录以便排查：${wtPath}`);
  }
}

function appendLiveLog(task, text, emit) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return;
  task.liveLogs = task.liveLogs || [];
  for (const line of lines) {
    task.liveLogs.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`);
  }
  if (task.liveLogs.length > 240) {
    task.liveLogs = task.liveLogs.slice(-240);
  }
  emit('task:log', { taskId: task.id, runId: task.activeRunId, lines: task.liveLogs.slice(-lines.length) });
}

function addAuditLog(state, task, actor, action, summary, level = 'info') {
  state.logs = state.logs || [];
  const entry = {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    taskId: task.id,
    taskTitle: task.title,
    actor,
    action,
    summary,
    level,
    createdAt: new Date().toISOString(),
  };
  state.logs.unshift(entry);
  if (state.logs.length > 300) state.logs = state.logs.slice(0, 300);
  return entry;
}

function recordTurn(task, entry) {
  const saved = appendTaskConversation(task.id, entry);
  if (saved) {
    task.conversationCount = (task.conversationCount || 0) + 1;
  }
  return saved;
}

export function formatEngineFailure(engineLabel, result = {}, { phase = 'analyze' } = {}) {
  const stderr = String(result.stderr || '').trim();
  const stdout = String(result.stdout || '').trim();
  const combined = `${stderr}\n${stdout}`.trim();

  if (/print timeout|DEADLINE_EXCEEDED/i.test(combined)) {
    return phase === 'develop'
      ? `${engineLabel} 开发执行超时（已超过 5 分钟），请拆分任务或缩小修改范围后重试`
      : 'AI 查代码超时（已超过 5 分钟，仓库较大或检索范围偏宽），请在「补充方向」里写具体页面/表名/接口名后重试';
  }

  if (/hit your usage limit|usage limit reached|rate_limit_exceeded/i.test(combined)) {
    const resetMatch = combined.match(/try again at ([^\n.]+)/i);
    const resetHint = resetMatch ? `（预计 ${resetMatch[1].trim()} 恢复）` : '';
    return `${engineLabel} 账号额度已用尽${resetHint}，请稍后重试或切换其他引擎`;
  }

  const errLineRe = /(?:^|\s)(?:ERROR:|Error:|fatal:)|agy:\s*no output produced|permission check failed|auto-denied|not inside a trusted directory|unauthorized|authentication failed/i;
  const errLines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && errLineRe.test(l));
  const detail = (errLines.length > 0 ? errLines.slice(-2).join(' | ') : (stderr || stdout || '无输出')).slice(-300);
  const prefix = phase === 'develop'
    ? `${engineLabel} 开发执行异常（code ${result.code}）：`
    : `${engineLabel} 未返回有效结果（code ${result.code}）：`;
  return `${prefix}${detail}`;
}

function spawnEngineProcess({ engine, enginePath, mode, model = '', reasoningEffort = '', cwd, extraDirs = [], prompt, onChunk, onRegister }) {
  return new Promise((resolve, reject) => {
    const effectiveEffort = sanitizeReasoningEffort(reasoningEffort);
    let args;
    if (engine === 'codex') {
      const sandbox = mode === 'develop' ? 'workspace-write' : 'read-only';
      const effectiveModel = sanitizeModel(model);
      args = ['exec'];
      if (effectiveModel) args.push('-m', effectiveModel);
      if (effectiveEffort) args.push('-c', `model_reasoning_effort="${effectiveEffort}"`);
      args.push('-s', sandbox, '-c', 'approval_policy="never"');
      if (mode !== 'develop') {
        args.push('--ephemeral', '--skip-git-repo-check');
      }
      args.push('-C', cwd, prompt);
    } else {
      // 会话级最小权限白名单（不改全局 settings.json，不开 --dangerously-skip-permissions）
      // 注意：agy 的 command(...) 按字面词前缀匹配，禁止写尾随 * 或无界放开 command(git -C)；
      // 对 git -C <path> 仅用词级锚定正则精确放行纯只读子命令（兼容项目 CLAUDE.md 的 git -C 规范，封死 push/commit/reset）
      const readonlyCommands = [
        'command(regex:git -C [^\\s-](\\S+)? (grep|ls-files|status|log|show|diff|rev-parse))',
        'command(git rev-parse)',
        'command(git grep)',
        'command(git ls-files)',
        'command(git status)',
        'command(git log)',
        'command(git show)',
        'command(git diff)',
        'command(rg)',
        'command(ls)',
        'command(grep)',
        'command(cat)',
        'command(head)',
        'command(tail)',
        'command(wc)',
        'command(pwd)',
        'command(tree)',
        'command(stat)',
        'command(file)',
      ];
      const permissions = mode === 'develop'
        ? { allow: [...new Set(['read_file(*)', 'write_file(*)', 'command(git diff)', ...readonlyCommands])] }
        : { allow: ['read_file(*)', ...readonlyCommands], deny: ['write_file(*)'] };
      const effectiveModel = sanitizeModel(model) || (mode === 'develop' ? 'gemini-4-carbon-high' : 'gemini-4-carbon-medium');
      const hasEffortSuffix = /-(low|medium|high|xhigh|max)$/i.test(effectiveModel);
      const sessionSettings = JSON.stringify({ permissions });
      args = [
        '-p', prompt,
        '--no-server',
        '--mode', 'accept-edits',
        '--model', effectiveModel,
        ...(!hasEffortSuffix && effectiveEffort ? ['--effort', effectiveEffort] : []),
        '--disable-slash-commands',
        '--add-dir', cwd,
        ...extraDirs.flatMap((d) => ['--add-dir', d]),
        '--settings', sessionSettings,
        '--output-format', 'text',
        '--print-timeout', '300s',
      ];
    }

    const child = spawn(enginePath, args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    onRegister(child);

    let stdout = '';
    let stderr = '';
    const killTimer = setTimeout(() => {
      onChunk(`执行超时（330s），正在中止 ${engine.toUpperCase()} 子进程...`);
      killProcessTree(child, 'SIGTERM');
      setTimeout(() => killProcessTree(child, 'SIGKILL'), 3000);
    }, 330_000);

    const MAX_SUBPROCESS_CHARS = 4 * 1024 * 1024;
    const appendCapped = (prev, addition) => {
      const next = prev + addition;
      return next.length > MAX_SUBPROCESS_CHARS ? next.slice(-MAX_SUBPROCESS_CHARS) : next;
    };
    child.stdout.on('data', (buf) => {
      const s = buf.toString('utf8');
      stdout = appendCapped(stdout, s);
      onChunk(s);
    });
    child.stderr.on('data', (buf) => {
      const s = buf.toString('utf8');
      stderr = appendCapped(stderr, s);
      onChunk(s);
    });
    child.on('error', (err) => {
      clearTimeout(killTimer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(killTimer);
      resolve({ code, signal, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function extractSection(text, sectionName) {
  const re = new RegExp(`【${sectionName}】\\s*([\\s\\S]*?)(?=【[^】]+】|$)`);
  const m = String(text || '').match(re);
  return m ? m[1].trim() : '';
}

function tryParseStructuredAnalysisJson(text) {
  const src = String(text || '').trim();
  if (!src) return null;
  const candidates = [];
  const fenceMatch = src.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  if (fenceMatch) candidates.push(fenceMatch[1]);
  if (src.startsWith('{') && src.endsWith('}')) candidates.push(src);
  const firstBrace = src.indexOf('{');
  const lastBrace = src.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(src.slice(firstBrace, lastBrace + 1));
  }
  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      const hasKnownField = ['conclusion', 'headline', 'summary', 'facts', 'locations', 'evidence', 'steps', 'plan', 'planSteps']
        .some((k) => Object.prototype.hasOwnProperty.call(obj, k));
      if (hasKnownField) return obj;
    } catch {
      // ignore non-JSON candidate
    }
  }
  return null;
}

export function parseAnalysisOutput(raw, task = { title: '' }) {
  const clean = String(raw || '').trim();
  const structured = tryParseStructuredAnalysisJson(clean);
  if (structured) {
    const rawHeadline = String(
      structured.conclusion || structured.headline || structured.summary || ''
    ).trim();
    const rawFacts = Array.isArray(structured.facts)
      ? structured.facts
      : (Array.isArray(structured.locations)
        ? structured.locations
        : (Array.isArray(structured.evidence) ? structured.evidence : []));
    const rawSteps = Array.isArray(structured.steps)
      ? structured.steps
      : (Array.isArray(structured.plan)
        ? structured.plan
        : (Array.isArray(structured.planSteps) ? structured.planSteps : []));
    const headline = rawHeadline || '已完成只读代码排查，详见执行方案。';
    const facts = rawFacts
      .map((item) => String(item || '').replace(/^[-*•\d.]+\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 8);
    const planSteps = rawSteps
      .map((item) => String(item || '').replace(/^[-*•]\s*/, '').replace(/^\d+[.、)]\s*/, '').trim())
      .filter((item) => item.length > 1)
      .slice(0, 15);
    const replyDraft = String(structured.replyDraft || structured.reply || '').trim()
      || `针对「${task?.title || '当前任务'}」的只读代码排查结论：${headline.slice(0, 120)}。`;
    return {
      analysis: {
        headline: headline.replace(/^[-*#]+\s*/, '').slice(0, 160),
        facts,
        inferences: [
          '本次分析基于本地代码库只读扫描，未修改任何文件',
          '未验证：尚未连接生产业务库核对真实线上记录',
        ],
        replyDraft,
        rawOutput: clean.slice(0, 4000),
        isSimulated: false,
      },
      planSteps,
    };
  }

  const secHeadline = extractSection(clean, '核心结论');
  const secLocations = extractSection(clean, '代码位置');
  const secPlan = extractSection(clean, '建议方案');
  const secReply = extractSection(clean, '回复草稿');

  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
  const headline =
    secHeadline.split('\n').map((l) => l.trim()).find(Boolean) ||
    lines.find((l) => !l.startsWith('#') && !l.startsWith('-') && !l.startsWith('*') && !l.startsWith('【') && l.length > 6) ||
    '已完成只读代码排查，详见执行日志。';

  const fileRefs = [...new Set(clean.match(/[a-zA-Z0-9_./-]+\.(js|mjs|ts|tsx|vue|jsx|py|go|java|cs|php)(:\d+)?/g) || [])];
  const locLines = secLocations
    ? secLocations.split('\n').map((l) => l.replace(/^[-*•\d.]+\s*/, '').trim()).filter(Boolean).slice(0, 6)
    : [];
  const facts = locLines.length > 0
    ? locLines
    : (fileRefs.length > 0 ? fileRefs.slice(0, 6).map((r) => `涉及位置：${r}`) : lines.slice(0, 3).map((l) => l.replace(/^[-*#]+\s*/, '')));

  const planSteps = secPlan
    ? secPlan
        .split('\n')
        .map((l) => l.replace(/^[-*•]\s*/, '').replace(/^\d+[.、)]\s*/, '').trim())
        .filter((l) => l.length > 2)
        .slice(0, 15)
    : [];

  const replyDraft =
    secReply ||
    `针对「${task.title}」的只读代码排查结论：${headline.slice(0, 120)}。${fileRefs.length ? `涉及位置：${fileRefs.slice(0, 3).join('、')}。` : ''}`;

  return {
    analysis: {
      headline: headline.replace(/^[-*#]+\s*/, '').slice(0, 160),
      facts,
      inferences: [
        '本次分析基于本地代码库只读扫描，未修改任何文件',
        '未验证：尚未连接生产业务库核对真实线上记录',
      ],
      replyDraft,
      rawOutput: clean.slice(0, 4000),
      isSimulated: false,
    },
    planSteps,
  };
}

async function runTestCommand(worktreePath, testCommand, onLog, { onRegister, timeoutMs = 180_000 } = {}) {
  const cleanCmd = String(testCommand || '').trim();
  if (!cleanCmd) {
    return { ok: true, status: 'skipped', summary: '未配置测试命令（已跳过）', output: '' };
  }
  onLog(`运行测试：${cleanCmd}`);
  const shell = process.env.SHELL || '/bin/sh';
  const flag = shell.endsWith('sh') && !shell.endsWith('zsh') && !shell.endsWith('bash') ? '-c' : '-lc';
  return new Promise((resolve) => {
    const child = spawn(shell, [flag, cleanCmd], {
      cwd: worktreePath,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    onRegister?.(child);
    let out = '';
    let timedOut = false;
    let killTimer = null;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      onLog(`测试命令执行超时（>${Math.round(timeoutMs / 1000)}s），正在中止...`);
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), 2000);
    }, timeoutMs);
    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
    };
    const MAX_TEST_OUT_CHARS = 4 * 1024 * 1024;
    const appendTestOut = (s) => {
      const next = out + s;
      out = next.length > MAX_TEST_OUT_CHARS ? next.slice(-MAX_TEST_OUT_CHARS) : next;
    };
    child.stdout.on('data', (b) => {
      const s = b.toString('utf8');
      appendTestOut(s);
      onLog(s);
    });
    child.stderr.on('data', (b) => {
      const s = b.toString('utf8');
      appendTestOut(s);
      onLog(s);
    });
    child.on('close', (code) => {
      clearTimers();
      if (timedOut) {
        resolve({
          ok: false,
          status: 'timeout',
          summary: `测试超时（>${Math.round(timeoutMs / 1000)}s）`,
          output: out.slice(-1500),
        });
        return;
      }
      const passMatch = out.match(/pass\s+(\d+)/i);
      const failMatch = out.match(/fail\s+(\d+)/i);
      if (code === 0) {
        const summary = passMatch
          ? `单测 ${passMatch[1]} / ${Number(passMatch[1]) + Number(failMatch?.[1] || 0)} 通过`
          : '测试命令执行通过（exit 0）';
        resolve({ ok: true, status: 'passed', summary, output: out.slice(-1500) });
      } else {
        resolve({ ok: false, status: 'failed', summary: `测试未通过（exit ${code}）`, output: out.slice(-1500) });
      }
    });
    child.on('error', (err) => {
      clearTimers();
      resolve({ ok: false, status: 'failed', summary: `测试启动失败：${err.message}`, output: '' });
    });
  });
}

export async function stopTaskRun(taskId, getState, persist, emit, getConfig = null) {
  const state = getState();
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, status: 404, error: '任务不存在' };

  const qIdx = pendingQueue.findIndex((item) => item.taskId === taskId);
  if (qIdx >= 0) {
    pendingQueue.splice(qIdx, 1);
    task.status = task.analysisReady ? 'plan_ready' : 'pending_analysis';
    task.activeRunId = null;
    task.runStage = null;
    task.stopReason = '已取消排队';
    task.updatedAt = new Date().toISOString();
    appendLiveLog(task, '已取消排队，任务已恢复待处理状态。', emit);
    addAuditLog(state, task, '负责人', '取消排队', '已从执行队列中移除任务', 'warn');
    recordTurn(task, { role: 'user', kind: 'run_stopped', summary: '取消排队' });
    refreshQueuePositions(emit);
    persist();
    emit('state:changed', { reason: 'queue_canceled', taskId });
    return { ok: true, canceledQueue: true, task };
  }

  const job = activeJobs.get(taskId);
  if (job) {
    job.canceled = true;
    const runningChild = job.child;
    if (runningChild) {
      killProcessTree(runningChild, 'SIGTERM');
      const forceTimer = setTimeout(() => killProcessTree(runningChild, 'SIGKILL'), 1500);
      await waitForChildExit(runningChild, 2500);
      clearTimeout(forceTimer);
    }
    if (job.worktreePath && isInsideWorktreesDir(job.worktreePath)) {
      await safeRemoveWorktree(job.repoPath, job.worktreePath);
    }
    if (activeJobs.get(taskId)?.runId === job.runId) {
      activeJobs.delete(taskId);
    }
  }
  await cleanupTaskWorktree(task, job?.repoPath || null);

  task.status = task.analysisReady ? 'plan_ready' : 'pending_analysis';
  task.activeRunId = null;
  task.runStage = null;
  task.stopReason = '已由负责人手动中止';
  task.updatedAt = new Date().toISOString();
  appendLiveLog(task, '已手动中止执行并清理隔离工作区。', emit);
  addAuditLog(state, task, '负责人', '中止任务', '手动停止后台执行，旧任务输出将被丢弃', 'warn');
  recordTurn(task, { role: 'user', kind: 'run_stopped', summary: '手动中止执行' });
  persist();
  emit('state:changed', { reason: 'stopped', taskId });
  if (job) {
    drainQueue(getConfig);
  }
  return { ok: true, task };
}

// 进程退出或升级重启时统一终止所有 detached 子进程组，防止 agy/codex/单测成为后台孤儿进程
export function shutdownAllActiveRuns() {
  pendingQueue.length = 0;
  for (const [, job] of activeJobs.entries()) {
    job.canceled = true;
    if (job.child) {
      killProcessTree(job.child, 'SIGTERM');
      const childRef = job.child;
      setTimeout(() => killProcessTree(childRef, 'SIGKILL'), 600).unref?.();
    }
  }
  activeJobs.clear();
}

export function startTaskRun({ task, mode, engine, model = '', reasoningEffort = '', getState, getConfig, persist, emit }) {
  lastGetConfig = getConfig;
  const state = getState();
  const cfg = getConfig();
  let repo;
  if (task.repoId) {
    repo = cfg.repos.find((r) => r.id === task.repoId);
    if (!repo) {
      return { ok: false, status: 400, error: '任务绑定的目标仓库已移除，请重新选择仓库' };
    }
  } else {
    repo = cfg.repos.find((r) => r.isDefault) || cfg.repos[0];
  }
  if (!repo || !fs.existsSync(repo.path)) {
    return { ok: false, status: 400, error: repo ? `目标仓库路径不存在：${repo.path}` : '请先在「设置 → 本地仓库映射」添加至少一个项目仓库' };
  }

  const chosenEngine = engine === 'codex' ? 'codex' : 'agy';
  const enginePath = cfg.engines?.[chosenEngine] || chosenEngine;
  const effectiveModel = resolveEffectiveModel(chosenEngine, mode, model, cfg);
  const rawEffort = sanitizeReasoningEffort(reasoningEffort);
  // AGY 模型 ID 已自带强度后缀时不记录被忽略的 effort；Codex CLI 最高档位为 xhigh
  const agyHasSuffix = chosenEngine === 'agy' && /-(low|medium|high|xhigh|max)$/i.test(effectiveModel);
  const normalizedEffort = chosenEngine === 'codex' && rawEffort === 'max' ? 'xhigh' : rawEffort;
  const effectiveEffort = agyHasSuffix ? '' : normalizedEffort;
  const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const isAnalyze = mode === 'analyze' || mode === 'investigate';
  const repoFingerprint = getRepoFingerprint(repo);
  if (!isAnalyze && (!task.analysisReady || task.analyzedRepoFingerprint !== repoFingerprint)) {
    return { ok: false, status: 403, error: '目标仓库或配置已变更，请先在当前仓库重新执行只读排查' };
  }
  if (!task.repoId) {
    task.repoId = repo.id;
  }
  const setStage = (stage) => {
    if (task.activeRunId !== runId || task.status !== 'running') return;
    const liveJob = activeJobs.get(task.id);
    if (liveJob && (liveJob.runId !== runId || liveJob.canceled)) return;
    task.runStage = stage;
    task.updatedAt = new Date().toISOString();
    emit('task:stage', { taskId: task.id, runId, runStage: stage });
  };

  // 记录授权（启动 AI 时自动加入待办，确保在待办实时看到进度）
  task.inInbox = true;
  task.engine = chosenEngine;
  task.model = effectiveModel || null;
  task.reasoningEffort = effectiveEffort || null;
  task.activeRunId = runId;
  task.stopReason = null;
  task.lastError = null;
  task.liveLogs = [];
  task.updatedAt = new Date().toISOString();
  task.authorizations = task.authorizations || [];
  task.authorizations.push({
    id: `auth-${runId}`,
    action: mode,
    engine: chosenEngine,
    model: effectiveModel || null,
    reasoningEffort: effectiveEffort || null,
    planVersion: task.planVersion || 1,
    constraintNote: task.constraintNote || '',
    authorizedAt: new Date().toISOString(),
  });

  const actionText = isAnalyze ? '查代码给方案' : '确认开发并提 PR';
  const modelDesc = effectiveModel ? ` · 模型 ${effectiveModel}` : '';
  const effortDesc = effectiveEffort ? ` · 强度 ${effectiveEffort}` : '';
  addAuditLog(
    state,
    task,
    '负责人',
    `授权 · ${actionText}`,
    `指定引擎 ${chosenEngine.toUpperCase()}${modelDesc}${effortDesc} · 方案 v${task.planVersion || 1}${task.constraintNote ? ` · 约束：${task.constraintNote}` : ''}`,
    'info'
  );
  recordTurn(task, {
    role: 'user',
    kind: isAnalyze ? 'analyze_request' : 'develop_request',
    engine: chosenEngine,
    model: effectiveModel,
    reasoningEffort: effectiveEffort,
    planVersion: task.planVersion || 0,
    summary: isAnalyze
      ? (task.constraintNote ? `发起排查：${task.constraintNote}` : '发起 AI 只读查代码')
      : (task.constraintNote ? `确认开发：${task.constraintNote}` : '确认按方案隔离开发并提 PR'),
    details: isAnalyze ? [] : (Array.isArray(task.plan) ? task.plan : []),
  });

  // 冻结授权时刻的执行内容快照，防止排队期间工单/方案/测试命令/推送模式漂移（TOCTOU）
  const authSnapshot = {
    title: String(task.title || ''),
    summary: String(task.summary || ''),
    plan: Array.isArray(task.plan) ? [...task.plan] : [],
    constraintNote: String(task.constraintNote || ''),
    testCommand: String(repo.testCommand || '').trim(),
    prPlatform: String(repo.prPlatform || ''),
    prMode: String(cfg?.azure?.prMode || 'auto'),
  };

  const launchJob = ({ fromQueue = false, latestCfg = null } = {}) => {
    const currentCfg = latestCfg || getConfig();
    let activeRepo = repo;
    if (fromQueue) {
      if (task.repoId) {
        activeRepo = (currentCfg?.repos || []).find((r) => r.id === task.repoId) || null;
      } else {
        activeRepo = (currentCfg?.repos || []).find((r) => r.isDefault) || (currentCfg?.repos || [])[0] || null;
      }
      const latestFp = getRepoFingerprint(activeRepo);
      const snapshotDrifted =
        !isAnalyze &&
        activeRepo &&
        (String(activeRepo.testCommand || '').trim() !== authSnapshot.testCommand ||
          String(activeRepo.prPlatform || '') !== authSnapshot.prPlatform ||
          String(currentCfg?.azure?.prMode || 'auto') !== authSnapshot.prMode ||
          String(task.title || '') !== authSnapshot.title ||
          String(task.summary || '') !== authSnapshot.summary ||
          String(task.constraintNote || '') !== authSnapshot.constraintNote ||
          JSON.stringify(task.plan || []) !== JSON.stringify(authSnapshot.plan));
      const invalidReason = !activeRepo
        ? '排队期间目标仓库已被移除，已中止出队'
        : (!fs.existsSync(activeRepo.path)
          ? `排队期间目标仓库路径已失效：${activeRepo.path}`
          : (!isAnalyze && (!task.analysisReady || task.analyzedRepoFingerprint !== latestFp)
            ? '排队期间仓库配置或分析指纹已变更，请在当前仓库重新排查后再开发'
            : (snapshotDrifted
              ? '排队期间工单内容、开发方案或推送策略已发生变更，请核对最新内容后重新确认开发'
              : '')));
      if (invalidReason) {
        task.status = task.analysisReady ? 'plan_ready' : 'pending_analysis';
        task.activeRunId = null;
        task.runStage = null;
        task.stopReason = invalidReason;
        task.updatedAt = new Date().toISOString();
        addAuditLog(state, task, '系统', '出队拦截（授权变更）', invalidReason, 'warn');
        persist();
        emit('state:changed', { reason: 'dequeued-invalid-repo', taskId: task.id });
        return false;
      }
    }
    const jobRepo = activeRepo;
    const jobRepoFp = getRepoFingerprint(jobRepo);
    const jobCfg = currentCfg;
    task.status = 'running';
    task.runStage = isAnalyze ? '准备查代码…' : '准备隔离工作区…';
    task.updatedAt = new Date().toISOString();
    const job = {
      runId,
      child: null,
      worktreePath: null,
      repoPath: jobRepo.path,
      canceled: false,
      hasLocalCommit: false,
      hasPushed: false,
    };
    activeJobs.set(task.id, job);
    persist();
    emit('state:changed', { reason: fromQueue ? 'dequeued' : 'started', taskId: task.id });

    const isStillActive = () => task.activeRunId === runId && task.status === 'running' && !job.canceled;

    // 异步执行真实调度流水线
    (async () => {
      const engineLabel = chosenEngine.toUpperCase();
      try {
        if (task.failedWorktreePath) {
          await cleanupTaskWorktree(task, jobRepo.path);
        }
        if (!isStillActive()) return;

        if (isAnalyze) {
          setStage(`${engineLabel} 只读查代码中…`);
          const gitRoots = resolveGitRoots(jobRepo.path);
          const analyzeCwd = gitRoots.length === 1 ? gitRoots[0] : jobRepo.path;
          const extraDirs = gitRoots.length > 1 ? gitRoots : [];
          const { keywords, files: hitFiles } = await preSearchRepoFiles(gitRoots, task, 25);
          if (!isStillActive()) return;
          const fallbackFiles = hitFiles.length === 0 && gitRoots.length === 1
            ? await listRepoFiles(analyzeCwd, 40)
            : [];
          if (!isStillActive()) return;
          const candidateFiles = hitFiles.length > 0 ? hitFiles : fallbackFiles;

          const repoDesc = gitRoots.length > 0
            ? gitRoots.map((p) => path.basename(p)).join('、')
            : path.basename(jobRepo.path);
          appendLiveLog(
            task,
            `启动 ${engineLabel} 只读查代码（目录：${repoDesc}${effectiveModel ? `，模型：${effectiveModel}` : ''}${hitFiles.length ? `，预检索词「${keywords.slice(0, 4).join('/')}」命中 ${hitFiles.length} 个候选文件` : '，未命中预检索关键词，将按需搜索'}，不修改任何文件）...`,
            emit
          );

          const corrections = Array.isArray(task.correctionHistory) ? task.correctionHistory : [];
          const prompt = [
            `请只读查看代码，诊断这个工单到底是什么问题并给出具体改动方案。禁止修改任何文件。`,
            `【重要效率要求】优先用 read_file 查看候选文件；仅执行单条简单只读检索命令（如 git grep、git -C <仓库目录> grep、rg 或 grep），禁止用 &&、|、; 拼接复合命令，禁止任何写操作或 git 写子命令，禁止派发子代理（invoke_subagent / run_workflow / swarm）！请在 3~6 次工具调用内快速定位并直接作答。`,
            `当前代码工作目录：${analyzeCwd}${extraDirs.length ? `\n包含的子 Git 仓库：\n${extraDirs.join('\n')}` : ''}`,
            corrections.length
              ? `【负责人纠正意见（务必优先遵照）】\n${corrections.map((c, i) => `${i + 1}. ${c.feedback}`).join('\n')}`
              : '',
            candidateFiles.length
              ? `${hitFiles.length ? '预检索命中的高相关文件（优先用 read_file 查看最相关的 2~4 个）：' : '仓库文件样例（可用 git grep 精确检索）：'}\n${candidateFiles.join('\n')}`
              : '',
            `工单标题：${task.title}`,
            `需求描述：${task.summary}`,
            task.constraintNote ? `补充排查方向：${task.constraintNote}` : '',
            `请严格按以下 3 个标题输出简洁中文（总字数控制在 400 字内）：\n【核心结论】\n一句话说明是什么问题或当前逻辑\n【代码位置】\n- 文件路径:行号 与关键逻辑\n【建议方案】\n1. 具体步骤 1\n2. 具体步骤 2\n3. 具体步骤 3`,
          ]
            .filter(Boolean)
            .join('\n\n');

          const result = await spawnEngineProcess({
            engine: chosenEngine,
            enginePath,
            mode: 'investigate',
            model: effectiveModel,
            reasoningEffort: effectiveEffort,
            cwd: analyzeCwd,
            extraDirs,
            prompt,
            onRegister: (c) => (job.child = c),
            onChunk: (chunk) => {
              if (isStillActive()) appendLiveLog(task, chunk, emit);
            },
          });

        if (!isStillActive()) return;
        const combinedErr = `${result.stderr || ''}\n${result.stdout || ''}`;
        const isTimeout = /print timeout|DEADLINE_EXCEEDED/i.test(combinedErr);
        const hasUsablePartial =
          isTimeout &&
          result.stdout &&
          result.stdout.length > 40 &&
          result.stdout.includes('【核心结论】');

        if (!hasUsablePartial && (result.code !== 0 || !result.stdout || /no output produced/i.test(result.stderr || ''))) {
          throw new Error(formatEngineFailure(engineLabel, result, { phase: 'analyze' }));
        }

        const parsed = parseAnalysisOutput(result.stdout, task);
        if (hasUsablePartial) {
          parsed.analysis.inferences.unshift('说明：本次达到超时上限，已保留 AI 返回的阶段性结论');
        }
        task.analysis = parsed.analysis;
        task.investigation = parsed.analysis;
        task.analysisReady = true;
        task.analyzedRepoId = jobRepo.id;
        task.analyzedRepoFingerprint = jobRepoFp;
        if (parsed.planSteps.length > 0) {
          task.plan = parsed.planSteps;
        } else {
          task.plan = [
            parsed.analysis.headline
              ? `按最新诊断结论修改代码并补充验证：${parsed.analysis.headline.slice(0, 96)}`
              : '按上述最新分析结论实施代码改动并补充测试',
          ];
        }
        task.planVersion = (task.planVersion || 0) + 1;
        task.status = 'plan_ready';
        task.activeRunId = null;
        task.runStage = null;
        task.updatedAt = new Date().toISOString();
        addAuditLog(state, task, engineLabel, hasUsablePartial ? '已出具方案（部分）' : '已出具方案', parsed.analysis.headline, 'success');
        recordTurn(task, {
          role: 'assistant',
          kind: 'analysis_result',
          engine: chosenEngine,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          planVersion: task.planVersion,
          summary: parsed.analysis.headline,
          details: Array.isArray(task.plan) ? task.plan : [],
          rawOutput: parsed.analysis.rawOutput || '',
        });
        persist();
        emit('state:changed', { reason: 'completed', taskId: task.id });
        notifyMacOS('DevDesk AI · 方案已出具', `${task.title}：${parsed.analysis.headline}`);
        return;
      }

      // ============ develop 隔离开发并提 PR 流水线 ============
      const devGitRoots = resolveGitRoots(jobRepo.path);
      if (devGitRoots.length === 0) {
        throw new Error(`目标目录不是 Git 仓库，无法创建隔离分支：${jobRepo.path}`);
      }
      if (devGitRoots.length > 1) {
        throw new Error(`该目录下包含多个 Git 子仓库（${devGitRoots.map((p) => path.basename(p)).join('、')}），请在「设置 → 本地仓库映射」中直接添加具体子仓库路径后再开发`);
      }
      const gitRepoPath = devGitRoots[0];
      job.repoPath = gitRepoPath;

      const branch = buildBranchName(task);
      const baseBranch = jobRepo.baseBranch || 'main';
      if (/^(?:refs\/heads\/)?(?:main|master|test)$/i.test(branch) || branch === baseBranch) {
        throw new Error('安全红线拦截：禁止直接操作 main/master/test 或开发基线分支');
      }

      const worktreePath = path.join(WORKTREES_DIR, `${slugifyId(task.id)}-${runId}`);
      job.worktreePath = worktreePath;

      let baseRef = baseBranch;
      const hasLocalBase = await runGit(gitRepoPath, ['rev-parse', '--verify', `refs/heads/${baseBranch}`])
        .then(() => true)
        .catch(() => false);
      if (!hasLocalBase) {
        const hasRemoteBase = await runGit(gitRepoPath, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}`])
          .then(() => true)
          .catch(() => false);
        if (hasRemoteBase) {
          baseRef = `origin/${baseBranch}`;
        }
      }

      const exists = await branchExists(gitRepoPath, branch);
      if (!isStillActive()) return;
      setStage('创建隔离分支…');
      appendLiveLog(task, exists ? `复用已有分支 ${branch} 创建隔离工作区...` : `基于 ${baseRef} 创建隔离分支 ${branch}...`, emit);
      if (exists) {
        await runGit(gitRepoPath, ['worktree', 'add', worktreePath, branch], 30_000, (c) => (job.child = c));
      } else {
        await runGit(gitRepoPath, ['worktree', 'add', '-b', branch, worktreePath, baseRef], 30_000, (c) => (job.child = c));
      }
      if (!isStillActive()) return;

      const lastFeedback = task.revisionHistory?.length
        ? task.revisionHistory[task.revisionHistory.length - 1].feedback
        : '';

      const files = await listRepoFiles(worktreePath);
      const prompt = [
        `你正在一个独立的 git worktree 隔离分支（${branch}）内开发任务。`,
        `严格禁止：派发子代理（invoke_subagent / run_workflow / swarm）、创建或合并 PR、执行 git merge/git push/git commit/git reset、修改当前工作区之外的文件、删除现有核心功能。请直接用 read_file / edit_file / write_file 和必要的 git grep 完成改动（测试与 Git 提交由外层调度器自动执行）。`,
        files.length ? `仓库文件清单：\n${files.join('\n')}` : '',
        `任务标题：${authSnapshot.title}`,
        `需求描述：${authSnapshot.summary}`,
        `计划步骤：\n${authSnapshot.plan.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
        authSnapshot.constraintNote ? `负责人补充约束：${authSnapshot.constraintNote}` : '',
        lastFeedback ? `本轮 PR 修改意见：${lastFeedback}` : '',
        `完成后请用简洁中文汇报改了哪些文件。`,
      ]
        .filter(Boolean)
        .join('\n\n');

      setStage(`${engineLabel} 隔离分支开发中…`);
      appendLiveLog(task, `启动 ${engineLabel} 隔离开发（目录已隔离${effectiveModel ? `，模型：${effectiveModel}` : ''}，不影响当前工作区）...`, emit);
      const result = await spawnEngineProcess({
        engine: chosenEngine,
        enginePath,
        mode: 'develop',
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        cwd: worktreePath,
        prompt,
        onRegister: (c) => (job.child = c),
        onChunk: (chunk) => {
          if (isStillActive()) appendLiveLog(task, chunk, emit);
        },
      });
      if (!isStillActive()) return;

      if (result.code !== 0) {
        throw new Error(formatEngineFailure(engineLabel, result, { phase: 'develop' }));
      }

      // 确定性脚本收尾：检查变更 -> 提交 -> 跑测试 -> push -> 创建 PR
      const statusOut = await runGit(worktreePath, ['status', '--porcelain']);
      if (!statusOut) {
        throw new Error(`${engineLabel} 已完成但未产生任何代码文件改动（已保护原分支，未提交空 PR）`);
      }

      const currentBranch = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (currentBranch !== branch) {
        throw new Error('安全红线拦截：检测到当前分支已改变，中止提交');
      }

      setStage('运行自动测试…');
      const testRes = await runTestCommand(
        worktreePath,
        authSnapshot.testCommand,
        (line) => {
          if (isStillActive()) appendLiveLog(task, line, emit);
        },
        { onRegister: (c) => (job.child = c) }
      );
      if (!isStillActive()) return;
      if (!testRes.ok) {
        throw new Error(
          `测试门禁未通过（${testRes.status}）：${testRes.summary}${testRes.output ? `\n${testRes.output.slice(-400)}` : ''}`
        );
      }

      if (!isStillActive()) return;
      // 测试执行后重新核对当前分支，防止测试脚本切换分支或污染主干
      const postTestBranch = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (postTestBranch !== branch || postTestBranch === 'main' || postTestBranch === 'master') {
        throw new Error(`安全红线拦截：测试执行后分支异常（当前 ${postTestBranch}，预期 ${branch}），中止提交`);
      }

      await runGit(worktreePath, ['add', '-A'], 20_000, (c) => (job.child = c));
      if (!isStillActive()) return;
      const commitMsg = `${task.id}: ${task.title}`;
      await runGit(worktreePath, ['commit', '-m', commitMsg], 20_000, (c) => (job.child = c));
      job.hasLocalCommit = true;

      const diffStat = await runGit(worktreePath, ['diff', '--shortstat', `${baseRef}...HEAD`]);
      const fullDiff = await runGit(worktreePath, ['diff', `${baseRef}...HEAD`]);
      const filesChanged = Number((diffStat.match(/(\d+)\s+file/) || [])[1] || 1);
      const insertions = Number((diffStat.match(/(\d+)\s+insertion/) || [])[1] || 0);
      const deletions = Number((diffStat.match(/(\d+)\s+deletion/) || [])[1] || 0);

      let pushUrlsRaw = '';
      try {
        pushUrlsRaw = await runGit(worktreePath, ['remote', 'get-url', '--push', '--all', 'origin'], 10_000);
      } catch {
        try {
          pushUrlsRaw = await runGit(worktreePath, ['remote', 'get-url', 'origin'], 10_000);
        } catch {
          pushUrlsRaw = '';
        }
      }
      const isSingleAzureUrl = (rawUrl) => Boolean(parseAzureGitRemoteUrl(rawUrl));
      const pushUrlList = String(pushUrlsRaw || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const isAzureOrigin = pushUrlList.length > 0 && pushUrlList.every(isSingleAzureUrl);
      const shouldPushAndPr = authSnapshot.prPlatform === 'azure' && authSnapshot.prMode !== 'sandbox' && isAzureOrigin;
      if (!isStillActive()) return;

      const targetBranch = 'test';
      let pr;
      if (shouldPushAndPr) {
        if (pushUrlList.length !== 1) throw new Error('存在多个推送地址，已停止，请核对仓库配置');
        if (task.pr && !task.pr.isSimulated && task.pr.branch === postTestBranch && task.pr.baseBranch !== targetBranch) {
          throw new Error('旧 PR 目标不是 test，请人工处理后再继续');
        }
        setStage('核对远端 test 分支和已有 PR…');
        await verifyTestBranch(worktreePath);
        await checkAiPrDestination(worktreePath, pushUrlList[0], postTestBranch);
        if (!isStillActive()) return;
        setStage('推送分支并提 PR…');
        appendLiveLog(task, `推送开发分支 ${postTestBranch} 到远端...`, emit);
        await runGit(worktreePath, ['push', '-u', 'origin', `refs/heads/${postTestBranch}:refs/heads/${postTestBranch}`], 30_000, (c) => (job.child = c));
        if (!isStillActive()) return;
        job.hasPushed = true;
        appendLiveLog(task, '向 test 提交 Azure PR，等待人工审核，不自动合并。', emit);
        pr = await createAzurePullRequest({
          repoPath: worktreePath,
          remoteUrl: pushUrlList[0],
          fallbackOrganization: jobCfg.azure?.organization || '',
          sourceBranch: postTestBranch,
          targetBranch,
          title: commitMsg,
          description: `${task.summary}\n\n测试结果：${testRes.summary}\n请人工审核合入 test。主干 PR 仅由人工发起。`,
          workItemId: task.azureWorkItemId,
        });
        if (!isStillActive()) return;
      } else {
        setStage('生成本地预览 PR…');
        const prNum = task.pr?.number || (420 + (state.nextSeq % 500));
        pr = {
          number: prNum,
          title: commitMsg,
          status: 'Local',
          baseBranch: targetBranch,
          branch: postTestBranch,
          url: '',
          isSimulated: true,
        };
        const reasonText = jobCfg.azure?.prMode === 'sandbox'
          ? '处于沙箱模式'
          : (jobRepo.prPlatform !== 'azure' ? '未启用 Azure PR' : '远端非 Azure DevOps');
        appendLiveLog(task, `${reasonText}，仅本地隔离分支提交，未推送远端，已生成本地预览 PR #${prNum}。`, emit);
      }

      const highlights = [
        `已完成隔离分支开发：改动 ${filesChanged} 个文件（+${insertions} / -${deletions}）`,
        testRes.status === 'skipped'
          ? '自动验证：未配置测试命令（已跳过）'
          : `自动验证：${testRes.summary}`,
        shouldPushAndPr
          ? '未验证：尚未联调测试服真实接口，合并前请在 PR 页核对细节'
          : '仅本地隔离分支提交，未推送远端（未触碰远端仓库）',
      ];

      task.branch = postTestBranch;
      task.type = 'develop';
      task.pr = {
        ...pr,
        filesChanged,
        insertions,
        deletions,
        testSummary: testRes.summary,
        testOk: testRes.ok,
        highlights,
        diff: fullDiff.slice(0, 12000),
      };
      task.status = 'pending_review';
      task.activeRunId = null;
      task.runStage = null;
      task.updatedAt = new Date().toISOString();

      addAuditLog(
        state,
        task,
        engineLabel,
        `开发完成 · PR #${pr.number}`,
        `分支 ${currentBranch} · 改动 ${filesChanged} 文件 (+${insertions}/-${deletions}) · ${testRes.summary}`,
        testRes.ok ? 'success' : 'warn'
      );
      recordTurn(task, {
        role: 'assistant',
        kind: 'develop_result',
        engine: chosenEngine,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        planVersion: task.planVersion || 0,
        summary: `PR #${pr.number} · 分支 ${postTestBranch} · 改动 ${filesChanged} 个文件 · ${testRes.summary}`,
        details: highlights,
        rawOutput: String(result.stdout || '').slice(-2400),
      });
      persist();
      emit('state:changed', { reason: 'completed', taskId: task.id });
      notifyMacOS(`DevDesk AI · PR #${pr.number} 待审核`, `${task.title}（${testRes.summary}）`);
    } catch (err) {
      if (!isStillActive()) return;
      let preservedWorktree = false;
      if (!isAnalyze && !job.canceled && job.worktreePath && fs.existsSync(job.worktreePath)) {
        let hasDirty = false;
        try {
          const st = await runGit(job.worktreePath, ['status', '--porcelain'], 10_000);
          hasDirty = Boolean(st);
        } catch {
          // ignore
        }
        if (hasDirty || (job.hasLocalCommit && !job.hasPushed)) {
          task.failedWorktreePath = job.worktreePath;
          task.failedWorktreeRepoPath = job.repoPath || jobRepo.path;
          preservedWorktree = true;
        }
      }
      if (!isStillActive()) return;
      task.status = 'failed';
      task.activeRunId = null;
      task.runStage = null;
      task.lastError = `${err.message || String(err)}${preservedWorktree ? `（已保留失败工作区：${job.worktreePath}）` : ''}`;
      task.updatedAt = new Date().toISOString();
      appendLiveLog(task, `执行失败：${task.lastError}`, emit);
      addAuditLog(state, task, engineLabel, '执行失败', task.lastError, 'error');
      recordTurn(task, {
        role: 'system',
        kind: 'run_failed',
        engine: chosenEngine,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        summary: task.lastError,
      });
      persist();
      emit('state:changed', { reason: 'failed', taskId: task.id });
      notifyMacOS('DevDesk AI · 执行失败', `${task.title}：${task.lastError.slice(0, 80)}`);
      } finally {
        if (job.runId === runId) {
          if (job.worktreePath && task.failedWorktreePath !== job.worktreePath) {
            await safeRemoveWorktree(job.repoPath, job.worktreePath);
          }
          if (activeJobs.get(task.id)?.runId === runId) {
            activeJobs.delete(task.id);
          }
          drainQueue(getConfig);
        }
      }
    })();
    return true;
  };

  if (activeJobs.size >= getMaxConcurrentRuns(cfg)) {
    const aheadCount = pendingQueue.length;
    task.status = 'queued';
    task.activeRunId = runId;
    task.runStage = `排队等待中（前方 ${aheadCount} 个任务）`;
    pendingQueue.push({
      taskId: task.id,
      runId,
      launch: (latestCfg) => launchJob({ fromQueue: true, latestCfg }),
      getState,
      persist,
      emit,
    });
    persist();
    emit('state:changed', { reason: 'queued', taskId: task.id });
    return { ok: true, queued: true, queuePosition: pendingQueue.length, runId, task };
  }

  launchJob({ fromQueue: false, latestCfg: cfg });
  return { ok: true, queued: false, runId, task };
}
