import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_TASKBOARD_COLUMNS = [
  { name: 'To Do', key: 'planned', order: 0, mappings: [{ workItemType: 'Task', state: 'To Do' }, { workItemType: 'Bug', state: 'New' }] },
  { name: 'In Progress', key: 'in_progress', order: 1, mappings: [{ workItemType: 'Task', state: 'In Progress' }, { workItemType: 'Bug', state: 'Committed' }] },
  { name: 'Done', key: 'done', order: 2, mappings: [{ workItemType: 'Task', state: 'Done' }, { workItemType: 'Bug', state: 'Done' }] },
];

const FALLBACK_COLUMN_TO_STATE = {
  Task: {
    'To Do': 'To Do',
    'In Progress': 'In Progress',
    Test: 'Test',
    Done: 'Done',
    计划: 'To Do',
    bug确认: 'In Progress',
    进行中: 'In Progress',
    待测试: 'Test',
    完成: 'Done',
  },
  Bug: {
    'To Do': 'New',
    'In Progress': 'Committed',
    Test: 'Committed',
    Done: 'Done',
    计划: 'New',
    bug确认: 'Approved',
    进行中: 'Committed',
    待测试: 'Committed',
    完成: 'Done',
  },
};

function isDoneColumnLabel(low) {
  if (!low) return false;
  if (/(?:未|待|不|非)完成|incomplete|unfinished|undone|not\s+done/i.test(low)) {
    return false;
  }
  return low === '完成' || low === '已完成' || low === 'done' || low === 'closed' || low === 'completed' || low.includes('closed') || /(?:^|[\s/·-])(?:已)?完成(?:$|[\s/·-])/.test(low);
}

function columnKeyFromName(name) {
  const low = String(name || '').trim().toLowerCase();
  if (isDoneColumnLabel(low)) return 'done';
  if (low.includes('测试') || low.includes('test') || low.includes('qa') || low.includes('verify')) return 'to_test';
  if (low.includes('bug')) return 'bug_confirm';
  if (low.includes('进行') || low.includes('progress') || low.includes('doing') || low.includes('active')) return 'in_progress';
  return 'planned';
}

function defaultColumnByState(azureState) {
  const s = String(azureState || '').trim().toLowerCase();
  if (['done', 'closed', 'removed'].includes(s)) return 'Done';
  if (['test', 'resolved', 'qa', 'verifying'].includes(s)) return 'Test';
  if (['in progress', 'committed', 'active', 'doing'].includes(s)) return 'In Progress';
  return 'To Do';
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_ITERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function validateAzureIterationId(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (!SAFE_ITERATION_ID_RE.test(clean) || CONTROL_CHAR_RE.test(clean)) {
    throw createHttpError('迭代 ID 格式非法', 400);
  }
  return clean;
}
const AZURE_DEVOPS_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const TOKEN_EXPIRED_RE = /AADSTS|Interactive authentication|refresh token has expired/i;
const TOKEN_EXPIRED_MESSAGE = 'Azure 登录凭证已过期，请点击「浏览器登录 Azure」重新登录';
const LOGIN_COOLDOWN_MS = 10_000;
let loginInFlight = false;
let loginStartedAt = 0;
let lastLoginError = '';
let extInstallPromise = null;

export function buildAzEnv(extra = {}) {
  return {
    ...process.env,
    NO_COLOR: '1',
    AZURE_CORE_NO_COLOR: 'true',
    // 关闭 Azure CLI 2.61+ 浏览器授权后在终端等待回车选订阅的交互菜单，防止后台无 TTY 报 EOF 导致 Token 未落盘
    AZURE_CORE_LOGIN_EXPERIENCE_V2: 'off',
    // 自动静默安装扩展且关闭预览版告警，避免新机器卡在交互确认或输出 3 行 WARNING
    AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'yes_without_prompt',
    AZURE_EXTENSION_DYNAMIC_INSTALL_ALLOW_PREVIEW: 'false',
    ...extra,
  };
}

export function stripAzWarnings(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^WARNING:/i.test(l))
    .join('\n')
    .trim();
}

function runAz(args, opts = {}) {
  return execFileAsync('az', args, {
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    ...opts,
    env: buildAzEnv(opts.env),
  });
}

function getAzureConfigDir() {
  return process.env.AZURE_CONFIG_DIR || path.join(os.homedir(), '.azure');
}

function hasLocalAzureDevopsExtension() {
  const extDir = process.env.AZURE_EXTENSION_DIR || path.join(getAzureConfigDir(), 'cliextensions');
  return fs.existsSync(path.join(extDir, 'azure-devops'));
}

function resolveAzBinaryInPath() {
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === 'win32' ? 'az.cmd' : 'az');
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function isMockTempAz() {
  const bin = resolveAzBinaryInPath();
  if (!bin) return false;
  const tmpRoots = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
  return tmpRoots.some((prefix) => prefix && bin.startsWith(prefix));
}

export async function ensureAzureDevopsExtension() {
  if (hasLocalAzureDevopsExtension() || isMockTempAz()) return true;
  if (extInstallPromise) return extInstallPromise;
  extInstallPromise = (async () => {
    try {
      await runAz(['extension', 'add', '--name', 'azure-devops', '--only-show-errors'], {
        timeout: 90_000,
      });
      return true;
    } catch {
      return false;
    } finally {
      extInstallPromise = null;
    }
  })();
  return extInstallPromise;
}

async function resolveDefaultTeam({ organization = '', project = '', accessToken = '' } = {}) {
  const safeOrg = tryValidateAzureOrg(organization);
  const safeProj = tryValidateAzureProj(project);
  if (accessToken && safeOrg && safeProj) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const url = `${safeOrg.replace(/\/+$/, '')}/_apis/projects/${encodeURIComponent(safeProj)}?api-version=7.1`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (res.ok) {
        const data = await res.json();
        const defName = String(data?.defaultTeam?.name || '').trim();
        if (defName) return { team: defName, error: '' };
      }
    } catch {
      // 回退 CLI 查询
    } finally {
      clearTimeout(timer);
    }
  }

  await ensureAzureDevopsExtension();
  try {
    const args = ['devops', 'team', 'list', '-o', 'json'];
    if (safeOrg) args.push('--organization', safeOrg);
    if (safeProj) args.push('--project', safeProj);
    const { stdout } = await runAz(args, { timeout: 20_000 });
    const teams = JSON.parse(stdout || '[]');
    if (Array.isArray(teams) && teams.length > 0) {
      return { team: String(teams[0].name || '').trim(), error: '' };
    }
    return { team: '', error: '' };
  } catch (err) {
    return {
      team: '',
      error: stripAzWarnings(err?.stderr || err?.stdout || err?.message || '').slice(0, 200),
    };
  }
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function mapAzureBoardColumn(azureState, realColumnName = '') {
  const s = String(azureState || '').trim().toLowerCase();
  const taskboardColumn = String(realColumnName || '').trim() || defaultColumnByState(azureState);
  const boardColumn = columnKeyFromName(taskboardColumn);
  const isTerminalState = ['done', 'closed', 'completed', 'removed', '完成', '已完成'].includes(s);
  const isArchived = isTerminalState || (!s && boardColumn === 'done');
  return { taskboardColumn, boardColumn, isArchived };
}

function cleanAzureConfigValue(value) {
  const s = String(value || '').trim();
  if (!s || /^<(none|null|unset)>$/i.test(s) || /^none$/i.test(s)) return '';
  return s;
}

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function validateAzureOrganization(org) {
  if (!org) return '';
  if (org.startsWith('-') || CONTROL_CHAR_RE.test(org)) {
    throw createHttpError('Azure Organization 地址格式非法', 400);
  }
  let parsed;
  try {
    parsed = new URL(org);
  } catch {
    throw createHttpError('Azure Organization 必须是合法的 HTTPS URL（如 https://dev.azure.com/your-org）', 400);
  }
  const host = parsed.hostname.toLowerCase();
  const isAllowedHost = host === 'dev.azure.com'
    || (host.endsWith('.visualstudio.com') && host.length > '.visualstudio.com'.length);
  if (parsed.protocol !== 'https:' || !isAllowedHost || parsed.username || parsed.password) {
    throw createHttpError('Organization 仅允许 https://dev.azure.com/... 或 https://*.visualstudio.com/...', 400);
  }
  return org.replace(/\/+$/, '');
}

function validateAzureProject(project) {
  if (!project) return '';
  if (project.startsWith('-') || CONTROL_CHAR_RE.test(project)) {
    throw createHttpError('Azure Project 名称不能以 - 开头或包含控制字符', 400);
  }
  return project;
}

function tryValidateAzureOrg(org) {
  try {
    return validateAzureOrganization(String(org || '').trim());
  } catch {
    return '';
  }
}

function tryValidateAzureProj(proj) {
  try {
    return validateAzureProject(String(proj || '').trim());
  } catch {
    return '';
  }
}

async function readAzureAccountUser() {
  try {
    const { stdout } = await runAz(['account', 'show', '-o', 'json'], {
      timeout: 10_000,
    });
    const data = JSON.parse(stdout || '{}');
    return {
      ok: true,
      user: String(data?.user?.name || '').trim(),
    };
  } catch {
    return {
      ok: false,
      user: '',
    };
  }
}

async function checkAzureAccount() {
  try {
    const { stdout } = await runAz(
      ['account', 'get-access-token', '--resource', AZURE_DEVOPS_RESOURCE, '-o', 'json'],
      { timeout: 10_000 }
    );
    const data = JSON.parse(stdout || '{}');
    const accessToken = String(data?.accessToken || '').trim();
    if (accessToken) {
      const account = await readAzureAccountUser();
      return {
        loggedIn: true,
        tokenExpired: false,
        user: account.user,
        accessToken,
        authError: '',
      };
    }
  } catch (err) {
    const errText = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join('\n');
    if (TOKEN_EXPIRED_RE.test(errText)) {
      return {
        loggedIn: false,
        tokenExpired: true,
        user: '',
        accessToken: '',
        authError: TOKEN_EXPIRED_MESSAGE,
      };
    }
  }

  // get-access-token 返回空或不支持且非过期错误时，回退 az account show 兼容旧环境/测试 mock
  const account = await readAzureAccountUser();
  return {
    loggedIn: account.ok,
    tokenExpired: false,
    user: account.user,
    accessToken: '',
    authError: '',
  };
}

async function discoverAzureOrganizations(accessToken) {
  if (!accessToken) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    };
    const profileRes = await fetch(
      'https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=7.1',
      { headers, signal: controller.signal }
    );
    if (!profileRes.ok) return [];
    const profile = await profileRes.json();
    const memberId = String(profile?.id || '').trim();
    if (!memberId) return [];

    const accountsRes = await fetch(
      `https://app.vssps.visualstudio.com/_apis/accounts?memberId=${encodeURIComponent(memberId)}&api-version=7.1`,
      { headers, signal: controller.signal }
    );
    if (!accountsRes.ok) return [];
    const data = await accountsRes.json();
    const list = Array.isArray(data?.value) ? data.value : [];
    return list
      .map((a) => {
        const name = String(a?.accountName || '').trim();
        if (!name) return null;
        return {
          name,
          url: `https://dev.azure.com/${name}`,
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function discoverAzureProjects(organization, accessToken = '') {
  const safeOrg = tryValidateAzureOrg(organization);
  if (!safeOrg) return [];
  if (accessToken) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const names = [];
      let continuation = '';
      for (let page = 0; page < 5; page += 1) {
        const qs = continuation
          ? `$top=200&continuationToken=${encodeURIComponent(continuation)}&api-version=7.1`
          : '$top=200&api-version=7.1';
        const url = `${safeOrg.replace(/\/+$/, '')}/_apis/projects?${qs}`;
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!res.ok) break;
        const data = await res.json();
        const list = Array.isArray(data?.value) ? data.value : [];
        for (const p of list) {
          const n = String(p?.name || '').trim();
          if (n) names.push(n);
        }
        const nextToken = res.headers.get('x-ms-continuationtoken') || '';
        if (!nextToken) break;
        continuation = nextToken;
      }
      if (names.length > 0) return [...new Set(names)];
    } catch {
      // 回退 CLI 查询
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await ensureAzureDevopsExtension();
    const { stdout } = await runAz(
      ['devops', 'project', 'list', '--organization', safeOrg, '-o', 'json'],
      { timeout: 15_000 }
    );
    const data = JSON.parse(stdout || '{}');
    const list = Array.isArray(data) ? data : (Array.isArray(data?.value) ? data.value : []);
    return list
      .map((p) => String(p?.name || '').trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function parseAzureDefaultsText(raw) {
  // 严格使用行内空白 [ \t]*，防止空值时 \s* 跨换行误匹配下一行；同时校验 URL 防止非受信地址收到 Bearer Token
  const orgMatch = raw.match(/^[ \t]*organization[ \t]*=[ \t]*(.*)$/im);
  const projMatch = raw.match(/^[ \t]*project[ \t]*=[ \t]*(.*)$/im);
  return {
    raw,
    organization: tryValidateAzureOrg(cleanAzureConfigValue(orgMatch ? orgMatch[1] : '')),
    project: tryValidateAzureProj(cleanAzureConfigValue(projMatch ? projMatch[1] : '')),
  };
}

async function readAzureDefaults() {
  // 新机器尚未安装 azure-devops 扩展时，避免一打开设置页就阻塞等待扩展下载或触发 10s 超时告警
  if (!hasLocalAzureDevopsExtension() && !isMockTempAz()) {
    await runAz(['--version'], { timeout: 8_000 });
    void ensureAzureDevopsExtension();
    const cfgFile = path.join(getAzureConfigDir(), 'azuredevops', 'config');
    const raw = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8').trim() : '';
    return parseAzureDefaultsText(raw);
  }
  const { stdout } = await runAz(['devops', 'configure', '-l'], {
    timeout: 20_000,
  });
  return parseAzureDefaultsText(String(stdout || '').trim());
}

export async function getAzureStatus({ fallbackOrg = '', fallbackProject = '' } = {}) {
  let organization = '';
  let project = '';
  let raw = '';
  let error = '';

  try {
    const defs = await readAzureDefaults();
    raw = defs.raw;
    organization = defs.organization;
    project = defs.project;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        ok: false,
        cliInstalled: false,
        loggedIn: false,
        loginInProgress: false,
        tokenExpired: false,
        user: '',
        configured: false,
        organization: '',
        project: '',
        organizations: [],
        projects: [],
        raw: '',
        error: '未检测到 az CLI，请先执行 brew install azure-cli',
      };
    }
    error = stripAzWarnings(err.stderr || err.message || '');
  }

  const { loggedIn, tokenExpired, user, accessToken, authError } = await checkAzureAccount();
  let organizations = [];
  let projects = [];

  const cleanFbOrg = tryValidateAzureOrg(fallbackOrg);
  const cleanFbProj = tryValidateAzureProj(fallbackProject);

  // 严格保持只读探测：仅在唯一候选（=== 1）或匹配已存配置时自动选中，多候选留待用户确认
  if (loggedIn && accessToken) {
    organizations = await discoverAzureOrganizations(accessToken);
    if (!organization) {
      if (cleanFbOrg && (organizations.length === 0 || organizations.some((o) => o.url.toLowerCase() === cleanFbOrg.toLowerCase()))) {
        organization = cleanFbOrg;
      } else if (organizations.length === 1) {
        organization = organizations[0].url;
      }
    }
  } else if (loggedIn && !organization && cleanFbOrg) {
    organization = cleanFbOrg;
  }

  if (loggedIn && organization && accessToken) {
    projects = await discoverAzureProjects(organization, accessToken);
    if (!project) {
      if (cleanFbProj && (projects.length === 0 || projects.includes(cleanFbProj))) {
        project = cleanFbProj;
      } else if (projects.length === 1) {
        project = projects[0];
      }
    }
  } else if (loggedIn && organization && !project && cleanFbProj) {
    project = cleanFbProj;
  }

  if (lastLoginError && !error) {
    error = lastLoginError;
  } else if (tokenExpired && !error) {
    error = authError;
  } else if (loggedIn && accessToken && !organization && organizations.length === 0 && !error) {
    error = '当前登录账号下未发现 Azure DevOps 组织；若浏览器自动登录了个人微软账号，请先点「退出」，再用公司工作账号登录';
  }

  return {
    ok: true,
    cliInstalled: true,
    loggedIn,
    loginInProgress: loginInFlight,
    tokenExpired,
    user,
    configured: Boolean(organization),
    organization,
    project,
    organizations,
    projects,
    raw,
    error,
  };
}

export async function configureAzureDefaults({ organization = '', project = '', clearProject = false } = {}) {
  const cleanOrg = validateAzureOrganization(String(organization || '').trim());
  const cleanProject = validateAzureProject(String(project || '').trim());
  if (!cleanOrg && !cleanProject && !clearProject) {
    throw createHttpError('请至少填写 Organization URL 或 Project 名称', 400);
  }

  const pairs = [];
  if (cleanOrg) pairs.push(`organization=${cleanOrg}`);
  if (cleanProject) {
    pairs.push(`project=${cleanProject}`);
  } else if (clearProject) {
    pairs.push('project=');
  }

  await ensureAzureDevopsExtension();
  await runAz(['devops', 'configure', '--defaults', ...pairs], {
    timeout: 20_000,
  });
  return getAzureStatus({ fallbackOrg: cleanOrg, fallbackProject: clearProject ? '' : cleanProject });
}

export async function triggerAzureLogin({ onSettled = null } = {}) {
  // 仅在实际登录子进程尚在运行时防重入，避免已退出的失败尝试锁死前端登录按钮
  if (loginInFlight) {
    return {
      ok: true,
      alreadyRunning: true,
      loginInProgress: true,
      message: '浏览器登录页已打开，完成授权后将自动同步登录状态',
    };
  }

  loginInFlight = true;
  loginStartedAt = Date.now();
  lastLoginError = '';
  try {
    await runAz(['--version'], { timeout: 10_000 });
  } catch {
    loginInFlight = false;
    loginStartedAt = 0;
    return {
      ok: false,
      error: '未检测到 az CLI，请先执行 brew install azure-cli',
    };
  }

  // 登录期间同步在后台预装 azure-devops 扩展，不阻塞浏览器登录
  void ensureAzureDevopsExtension();

  const child = spawn(
    'az',
    ['login', '--scope', `${AZURE_DEVOPS_RESOURCE}/.default`, '--allow-no-subscriptions', '--only-show-errors'],
    {
      env: buildAzEnv(),
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
    }
  );
  let stderrBuf = '';
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString('utf8');
    });
    if (typeof child.stderr.unref === 'function') child.stderr.unref();
  }
  let settled = false;
  const finish = (code, errMsg = '') => {
    if (settled) return;
    settled = true;
    clearTimeout(unlockTimer);
    loginInFlight = false;
    loginStartedAt = 0;
    if (code === 0) {
      lastLoginError = '';
    } else if (errMsg || stderrBuf) {
      lastLoginError = stripAzWarnings(errMsg || stderrBuf).slice(0, 240);
    }
    if (typeof onSettled === 'function') {
      Promise.resolve(onSettled({ code, error: lastLoginError })).catch(() => {});
    }
  };
  const unlockTimer = setTimeout(() => {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }
    finish(-1, '浏览器登录等待超时，若尚未完成可再次点击「浏览器登录 Azure」');
  }, 180_000);
  if (typeof unlockTimer.unref === 'function') unlockTimer.unref();
  child.on('error', (err) => {
    finish(1, err?.message || '启动 az login 失败');
  });
  child.on('close', (code) => {
    finish(code ?? 0);
  });
  child.unref();

  return {
    ok: true,
    started: true,
    loginInProgress: true,
    message: '已在浏览器打开 Azure 登录页，完成授权后将自动同步登录状态',
  };
}

export async function triggerAzureLogout() {
  try {
    await runAz(['logout'], { timeout: 15_000 });
  } catch (err) {
    const msg = `${err?.stderr || ''}\n${err?.message || ''}`;
    const alreadyOut = /not logged in|please run.*az login|no subscription|no account|no active account/i.test(msg);
    if (!alreadyOut) {
      throw createHttpError(`退出 Azure 登录失败：${stripAzWarnings(err?.stderr || err?.message || '未知错误').slice(0, 160)}`, 500);
    }
  }
  if (hasLocalAzureDevopsExtension() || isMockTempAz()) {
    await runAz(['devops', 'configure', '--defaults', 'organization=', 'project='], {
      timeout: 15_000,
    });
  } else {
    const cfgFile = path.join(getAzureConfigDir(), 'azuredevops', 'config');
    if (fs.existsSync(cfgFile)) {
      const prevContent = fs.readFileSync(cfgFile, 'utf8');
      const nextContent = prevContent.replace(/^[ \t]*(organization|project)[ \t]*=.*$/gim, '$1 = ');
      fs.writeFileSync(cfgFile, nextContent, 'utf8');
    }
  }
  loginInFlight = false;
  loginStartedAt = 0;
  lastLoginError = '';
  return {
    ok: true,
    status: await getAzureStatus(),
  };
}

// 只读同步 Azure DevOps 指定或当前迭代完整看板（全量时间线 + PBI + Task + 父子关系 + 真实自定义列）
export async function fetchAzureSprintBoard({ team = '', organization = '', project = '', iterationId = '' } = {}) {
  const cleanIterationId = validateAzureIterationId(iterationId);
  const cleanExplicitOrg = validateAzureOrganization(String(organization || '').trim());
  const cleanExplicitProj = validateAzureProject(String(project || '').trim());
  const status = await getAzureStatus({ fallbackOrg: cleanExplicitOrg, fallbackProject: cleanExplicitProj });
  const effectiveOrg = cleanExplicitOrg || status.organization || '';
  const effectiveProject = cleanExplicitProj || status.project || '';
  if (!status.loggedIn || !effectiveOrg || !effectiveProject) {
    return {
      ok: false,
      error: !status.loggedIn
        ? (status.error || '请先在「设置 → Azure DevOps」完成浏览器登录')
        : '尚未关联 Azure DevOps 组织或项目，请先在「设置 → Azure DevOps」确认项目',
      sprint: null,
      items: [],
    };
  }

  await ensureAzureDevopsExtension();
  const acct = await checkAzureAccount();
  let effectiveTeam = String(team || '').trim();
  let teamErr = '';
  if (!effectiveTeam) {
    const resolved = await resolveDefaultTeam({
      organization: effectiveOrg,
      project: effectiveProject,
      accessToken: acct.accessToken || '',
    });
    effectiveTeam = resolved.team;
    teamErr = resolved.error;
  }
  if (!effectiveTeam) {
    return {
      ok: false,
      error: `无法获取项目「${effectiveProject}」的默认团队${teamErr ? `（${teamErr}）` : '，请确认当前账号拥有该项目访问权限'}`,
      sprint: null,
      items: [],
    };
  }

  try {
    // 1) 一次性拉取团队全部迭代时间线（含 past / current / future），支持前后迭代切换
    const { stdout: iterOut } = await runAz(
      [
        'boards', 'iteration', 'team', 'list',
        '--organization', effectiveOrg,
        '--project', effectiveProject,
        '--team', effectiveTeam,
        '-o', 'json',
      ],
      { timeout: 25_000 }
    );
    const parsedIters = JSON.parse(iterOut || '[]');
    const validIters = (Array.isArray(parsedIters) ? parsedIters : []).filter((it) => it && it.id && it.name);
    if (validIters.length === 0) {
      return {
        ok: false,
        error: `项目「${effectiveProject}」团队「${effectiveTeam}」未配置迭代`,
        sprint: null,
        items: [],
      };
    }

    const iterations = validIters.map((it) => ({
      id: String(it.id),
      name: String(it.name),
      path: String(it.path || ''),
      timeFrame: String(it.attributes?.timeFrame || '').toLowerCase(),
      startDate: it.attributes?.startDate || null,
      finishDate: it.attributes?.finishDate || null,
    }));

    let targetIter = null;
    if (cleanIterationId) {
      targetIter = validIters.find((it) => String(it.id) === cleanIterationId) || null;
      if (!targetIter) {
        return {
          ok: false,
          statusCode: 404,
          error: '未找到所选迭代，请点击「同步」刷新迭代列表后重试',
          sprint: null,
          items: [],
        };
      }
    } else {
      targetIter =
        validIters.find((it) => String(it.attributes?.timeFrame || '').toLowerCase() === 'current') ||
        validIters[validIters.length - 1] ||
        validIters[0];
    }

    const targetId = String(targetIter.id);
    const targetIdx = iterations.findIndex((it) => it.id === targetId);
    const rawTf = String(targetIter.attributes?.timeFrame || '').toLowerCase();
    const timeFrame = ['past', 'current', 'future'].includes(rawTf) ? rawTf : 'current';
    const currentIterEntry = iterations.find((it) => it.timeFrame === 'current');

    const sprint = {
      id: targetId,
      name: targetIter.name,
      path: targetIter.path,
      timeFrame,
      prevIterationId: targetIdx > 0 ? iterations[targetIdx - 1].id : null,
      nextIterationId: targetIdx >= 0 && targetIdx < iterations.length - 1 ? iterations[targetIdx + 1].id : null,
      currentIterationId: currentIterEntry ? currentIterEntry.id : targetId,
      iterations,
      team: effectiveTeam,
      organization: effectiveOrg,
      project: effectiveProject,
      startDate: targetIter.attributes?.startDate || null,
      finishDate: targetIter.attributes?.finishDate || null,
      columns: DEFAULT_TASKBOARD_COLUMNS,
      syncedAt: new Date().toISOString(),
    };

    // 1.5) 并行拉取真实 Taskboard 自定义列定义及各工作项当前所在列
    const workItemColumnMap = new Map();
    const [colsRes, wiColsRes] = await Promise.allSettled([
      runAz(
        [
          'devops', 'invoke',
          '--organization', effectiveOrg,
          '--area', 'work',
          '--resource', 'taskboardcolumns',
          '--route-parameters', `project=${effectiveProject}`, `team=${effectiveTeam}`,
          '--api-version', '6.0-preview',
          '-o', 'json',
        ],
        { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 }
      ),
      runAz(
        [
          'devops', 'invoke',
          '--organization', effectiveOrg,
          '--area', 'work',
          '--resource', 'taskboardworkitems',
          '--route-parameters', `project=${effectiveProject}`, `team=${effectiveTeam}`, `iterationId=${targetId}`,
          '--api-version', '6.0-preview',
          '-o', 'json',
        ],
        { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }
      ),
    ]);
    if (colsRes.status === 'fulfilled') {
      try {
        const parsedCols = JSON.parse(colsRes.value.stdout || '{}');
        if (Array.isArray(parsedCols.columns) && parsedCols.columns.length > 0) {
          sprint.columns = [...parsedCols.columns]
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
            .map((c, idx) => ({
              name: String(c.name || '').trim(),
              key: columnKeyFromName(c.name),
              order: c.order ?? idx,
              mappings: Array.isArray(c.mappings) ? c.mappings : [],
            }))
            .filter((c) => c.name);
        }
      } catch {
        // 保留默认列
      }
    }
    if (wiColsRes.status === 'fulfilled') {
      try {
        const parsedWiCols = JSON.parse(wiColsRes.value.stdout || '{}');
        for (const entry of parsedWiCols.value || []) {
          if (entry?.workItemId && entry?.column) {
            workItemColumnMap.set(Number(entry.workItemId), String(entry.column).trim());
          }
        }
      } catch {
        // 忽略并按 state 回退
      }
    }

    // 2) 拉取目标迭代工作项 ID 及父子关系
    const { stdout: relOut } = await runAz(
      [
        'boards', 'iteration', 'team', 'list-work-items',
        '--organization', effectiveOrg,
        '--project', effectiveProject,
        '--team', effectiveTeam,
        '--id', targetId,
        '-o', 'json',
      ],
      { timeout: 25_000, maxBuffer: 5 * 1024 * 1024 }
    );
    const relData = JSON.parse(relOut || '{}');
    const relations = Array.isArray(relData.workItemRelations) ? relData.workItemRelations : [];
    const parentMap = new Map();
    const idSet = new Set();
    for (const rel of relations) {
      const targetId = rel.target?.id;
      const sourceId = rel.source?.id;
      if (targetId) {
        idSet.add(Number(targetId));
        if (sourceId) parentMap.set(Number(targetId), Number(sourceId));
      }
    }

    const ids = [...idSet].filter(Boolean);
    if (ids.length === 0) {
      return { ok: true, organization: effectiveOrg, project: effectiveProject, sprint, items: [] };
    }

    // 3) 分批拉取完整字段
    const rawItems = [];
    for (let i = 0; i < ids.length; i += 60) {
      const chunk = ids.slice(i, i + 60);
      const wiql = [
        'SELECT [System.Id], [System.Title], [System.WorkItemType], [System.State], [System.AssignedTo], [System.CreatedBy], [System.Description], [System.Tags]',
        'FROM WorkItems',
        `WHERE [System.Id] IN (${chunk.join(',')})`,
      ].join(' ');
      const { stdout: qOut } = await runAz(
        ['boards', 'query', '--organization', effectiveOrg, '--project', effectiveProject, '--wiql', wiql, '-o', 'json'],
        { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 }
      );
      const batch = JSON.parse(qOut || '[]');
      if (Array.isArray(batch)) rawItems.push(...batch);
    }

    const titleById = new Map();
    for (const wi of rawItems) {
      titleById.set(Number(wi.id), String(wi.fields?.['System.Title'] || ''));
    }

    const items = rawItems.map((wi) => {
      const f = wi.fields || {};
      const wiId = Number(wi.id);
      const workItemType = String(f['System.WorkItemType'] || 'Task');
      const shortType = /product backlog item|pbi|user story/i.test(workItemType) ? 'PBI' : /bug/i.test(workItemType) ? 'Bug' : 'Task';
      const azureState = String(f['System.State'] || '');
      const realCol = workItemColumnMap.get(wiId) || '';
      const { taskboardColumn, boardColumn, isArchived } = mapAzureBoardColumn(azureState, realCol);
      const assignee = f['System.AssignedTo']?.displayName || '未指派';
      const creator = f['System.CreatedBy']?.displayName || assignee;
      const descText = stripHtml(f['System.Description'] || '');
      const parentId = parentMap.get(wiId) || null;
      const parentTitle = parentId ? (titleById.get(parentId) || '') : '';
      const orgUrl = String(effectiveOrg || '').replace(/\/$/, '');
      const proj = encodeURIComponent(effectiveProject || '');
      const webUrl = orgUrl && proj ? `${orgUrl}/${proj}/_workitems/edit/${wiId}` : '';

      return {
        id: `AZ-${wiId}`,
        azureWorkItemId: wiId,
        workItemType,
        shortType,
        azureState,
        taskboardColumn,
        boardColumn,
        isArchived,
        assignee,
        submitter: creator,
        sprintId: sprint.id || '',
        sprintName: sprint.name,
        project: effectiveProject || '',
        parentId: parentId ? `AZ-${parentId}` : null,
        parentTitle,
        webUrl,
        title: String(f['System.Title'] || `工作项 #${wiId}`),
        summary: descText || `${shortType} · 状态：${azureState} · 负责人：${assignee}${parentTitle ? `\n所属需求：${parentTitle}` : ''}`,
      };
    });

    return {
      ok: true,
      organization: effectiveOrg,
      project: effectiveProject,
      sprint,
      items,
    };
  } catch (err) {
    return {
      ok: false,
      error: stripAzWarnings(err.stderr || err.stdout || err.message || '同步失败').slice(0, 400) || '同步失败',
      sprint: null,
      items: [],
    };
  }
}

// 兼容旧调用名
export async function fetchAzureSprintItems(opts) {
  return fetchAzureSprintBoard(opts);
}

const ALLOWED_STATES_BY_TYPE = {
  Task: new Set(['To Do', 'New', 'In Progress', 'Doing', 'Active', 'Test', 'Resolved', 'Done', 'Closed']),
  'Product Backlog Item': new Set(['New', 'To Do', 'Approved', 'Active', 'Committed', 'In Progress', 'Doing', 'Test', 'Resolved', 'Done', 'Closed']),
  'User Story': new Set(['New', 'To Do', 'Approved', 'Active', 'Committed', 'In Progress', 'Doing', 'Test', 'Resolved', 'Done', 'Closed']),
  PBI: new Set(['New', 'To Do', 'Approved', 'Active', 'Committed', 'In Progress', 'Doing', 'Test', 'Resolved', 'Done', 'Closed']),
  Bug: new Set(['New', 'To Do', 'Approved', 'Active', 'Committed', 'In Progress', 'Doing', 'Test', 'Resolved', 'Done', 'Closed']),
};

function isSafeDynamicWorkItemState(stateName) {
  const s = String(stateName || '').trim();
  return Boolean(s && s.length <= 64 && !s.startsWith('-') && !CONTROL_CHAR_RE.test(s));
}

// 真实写回 Azure DevOps 工作项状态与自定义看板列（拖拽跨列 / 抽屉切换状态时调用）
export async function updateAzureWorkItemState({ workItemId, workItemType = 'Task', state, column, team, iterationId, columns = [], organization = '', project = '' }) {
  const cleanId = Number(workItemId);
  if (!cleanId || Number.isNaN(cleanId)) {
    throw new Error('无效的 Azure WorkItem ID');
  }
  const cleanExpectedOrg = validateAzureOrganization(String(organization || '').trim());
  const cleanExpectedProj = validateAzureProject(String(project || '').trim());
  await ensureAzureDevopsExtension();
  const defs = await readAzureDefaults().catch(() => ({ organization: '', project: '' }));
  const currentOrg = String(defs.organization || '').replace(/\/+$/, '');
  if (cleanExpectedOrg && currentOrg && cleanExpectedOrg.toLowerCase() !== currentOrg.toLowerCase()) {
    throw createHttpError(
      `当前本机 Azure 组织已切换为「${currentOrg}」，禁止修改来源组织「${cleanExpectedOrg}」的旧卡片，请先重新同步迭代`,
      409
    );
  }
  const effectiveOrg = cleanExpectedOrg || currentOrg;
  const effectiveProject = cleanExpectedProj || defs.project || '';

  const cleanColumn = String(column || '').trim();
  const isBug = /bug/i.test(workItemType);
  const typeKey = isBug ? 'Bug' : (/product backlog item|pbi|user story/i.test(workItemType) ? 'PBI' : 'Task');

  let targetState = String(state || '').trim();
  let stateFromBoardMapping = false;
  if (cleanColumn) {
    // 优先使用从 Azure 同步下来的真实列 mappings（兼容 Agile / Basic / 自定义继承流程）
    const colDef = (Array.isArray(columns) ? columns : []).find((c) => String(c.name || '').trim() === cleanColumn);
    const matchedMapping = colDef?.mappings?.find((m) => {
      const wt = String(m.workItemType || '').toLowerCase();
      return wt === String(workItemType || '').toLowerCase() || wt === typeKey.toLowerCase();
    });
    if (matchedMapping?.state && isSafeDynamicWorkItemState(matchedMapping.state)) {
      targetState = String(matchedMapping.state).trim();
      stateFromBoardMapping = true;
    } else {
      const mapped = (FALLBACK_COLUMN_TO_STATE[typeKey] || FALLBACK_COLUMN_TO_STATE.Task)[cleanColumn];
      if (mapped) {
        targetState = mapped;
      } else {
        const key = columnKeyFromName(cleanColumn);
        targetState = key === 'done'
          ? 'Done'
          : key === 'to_test'
            ? (typeKey === 'Bug' ? 'Committed' : 'Test')
            : key === 'bug_confirm'
              ? (typeKey === 'Bug' ? 'Approved' : 'In Progress')
              : key === 'in_progress'
                ? (typeKey === 'Bug' ? 'Committed' : 'In Progress')
                : (typeKey === 'Bug' ? 'New' : 'To Do');
      }
    }
  }

  const allowed = ALLOWED_STATES_BY_TYPE[workItemType] || ALLOWED_STATES_BY_TYPE[typeKey] || ALLOWED_STATES_BY_TYPE.Task;
  if (!stateFromBoardMapping && !allowed.has(targetState)) {
    throw new Error(`不允许将 ${workItemType} 状态设为「${targetState}」（可选：${[...allowed].join(' / ')}）`);
  }

  const updateArgs = ['boards', 'work-item', 'update', '--id', String(cleanId), '--state', targetState];
  if (effectiveOrg) {
    updateArgs.push('--organization', effectiveOrg);
  }
  updateArgs.push('-o', 'json');
  const { stdout } = await runAz(updateArgs, {
    timeout: 20_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const updated = JSON.parse(stdout || '{}');
  const finalState = String(updated.fields?.['System.State'] || targetState);

  // 若指定了自定义列且属于 Task/Bug，继续调用 taskboardworkitems PATCH 精确落位
  if (cleanColumn && typeKey !== 'PBI' && team && iterationId) {
    if (effectiveProject) {
      const tmpFile = path.join(os.tmpdir(), `devdesk-az-col-${cleanId}-${Date.now()}.json`);
      try {
        fs.writeFileSync(tmpFile, JSON.stringify({ newColumn: cleanColumn }), 'utf8');
        const invokeArgs = [
          'devops', 'invoke',
          '--http-method', 'PATCH',
          '--area', 'work',
          '--resource', 'taskboardworkitems',
          '--route-parameters',
          `project=${effectiveProject}`,
          `team=${team}`,
          `iterationId=${iterationId}`,
          `workItemId=${cleanId}`,
          '--api-version', '6.0-preview',
          '--in-file', tmpFile,
          '-o', 'json',
        ];
        if (effectiveOrg) {
          invokeArgs.push('--organization', effectiveOrg);
        }
        await runAz(invokeArgs, { timeout: 15_000, maxBuffer: 1024 * 1024 });
      } catch (err) {
        const reason = stripAzWarnings(err?.stderr || err?.stdout || err?.message || '未知错误').slice(0, 240);
        const colErr = new Error(
          `Azure 状态已更新为 ${finalState}，但自定义列移至「${cleanColumn}」失败（${reason}），请同步核对`
        );
        colErr.statusCode = 502;
        throw colErr;
      } finally {
        try {
          fs.rmSync(tmpFile, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  const { taskboardColumn, boardColumn, isArchived } = mapAzureBoardColumn(finalState, cleanColumn);
  return {
    ok: true,
    workItemId: cleanId,
    azureState: finalState,
    taskboardColumn,
    boardColumn,
    isArchived,
  };
}

// 仅在真实授权的 Azure 仓库开发完成后调用，严禁自动 merge / complete
export async function createAzurePullRequest({ repoPath, sourceBranch, targetBranch, title, description, workItemId }) {
  const args = [
    'repos',
    'pr',
    'create',
    '--source-branch',
    sourceBranch,
    '--target-branch',
    targetBranch,
    '--title',
    title,
    '--description',
    description || title,
    '--auto-complete',
    'false',
    '-o',
    'json',
  ];
  if (workItemId) {
    args.push('--work-items', String(workItemId));
  }
  await ensureAzureDevopsExtension();
  const { stdout } = await runAz(args, {
    cwd: repoPath,
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const pr = JSON.parse(stdout);
  const prId = pr.pullRequestId;
  const repoWebUrl = pr.repository?.webUrl || '';
  const url = repoWebUrl ? `${repoWebUrl}/pullrequest/${prId}` : pr.url || '';
  return {
    number: prId,
    title: pr.title || title,
    status: 'Open',
    baseBranch: targetBranch,
    branch: sourceBranch,
    url,
    isSimulated: false,
  };
}
