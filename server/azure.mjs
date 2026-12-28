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

function columnKeyFromName(name) {
  const low = String(name || '').trim().toLowerCase();
  if (low.includes('完成') || low === 'done' || low.includes('closed')) return 'done';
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

async function resolveDefaultTeam(project) {
  try {
    const args = ['devops', 'team', 'list', '-o', 'json'];
    if (project) args.push('--project', project);
    const { stdout } = await execFileAsync('az', args, { timeout: 12_000 });
    const teams = JSON.parse(stdout || '[]');
    if (Array.isArray(teams) && teams.length > 0) {
      return String(teams[0].name || '').trim();
    }
  } catch {
    // ignore
  }
  return '';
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
  const isArchived = boardColumn === 'done' || ['done', 'closed', 'removed'].includes(s);
  return { taskboardColumn, boardColumn, isArchived };
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const AZURE_DEVOPS_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const TOKEN_EXPIRED_RE = /AADSTS|Interactive authentication|refresh token has expired/i;
const TOKEN_EXPIRED_MESSAGE = 'Azure 登录凭证已过期，请点击「浏览器登录 Azure」重新登录';
const LOGIN_COOLDOWN_MS = 20_000;
let loginInFlight = false;
let loginStartedAt = 0;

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

async function readAzureAccountUser() {
  try {
    const { stdout } = await execFileAsync('az', ['account', 'show', '-o', 'json'], {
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
    const { stdout } = await execFileAsync(
      'az',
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

async function discoverAzureProjects(organization) {
  if (!organization) return [];
  try {
    const { stdout } = await execFileAsync(
      'az',
      ['devops', 'project', 'list', '--organization', organization, '-o', 'json'],
      { timeout: 10_000 }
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

async function readAzureDefaults() {
  const { stdout } = await execFileAsync('az', ['devops', 'configure', '-l'], {
    timeout: 10_000,
  });
  const raw = String(stdout || '').trim();
  // 严格使用行内空白 [ \t]*，防止空值时 \s* 跨换行误匹配下一行
  const orgMatch = raw.match(/^[ \t]*organization[ \t]*=[ \t]*(.*)$/im);
  const projMatch = raw.match(/^[ \t]*project[ \t]*=[ \t]*(.*)$/im);
  return {
    raw,
    organization: cleanAzureConfigValue(orgMatch ? orgMatch[1] : ''),
    project: cleanAzureConfigValue(projMatch ? projMatch[1] : ''),
  };
}

export async function getAzureStatus() {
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
    error = err.stderr?.trim() || err.message || '读取 az devops 配置失败';
  }

  const { loggedIn, tokenExpired, user, accessToken, authError } = await checkAzureAccount();
  let organizations = [];
  let projects = [];

  // 严格保持只读探测：不在此自动改写本机全局 az devops defaults
  if (loggedIn && accessToken) {
    organizations = await discoverAzureOrganizations(accessToken);
    if (!organization && organizations.length === 1) {
      organization = organizations[0].url;
    }
  }

  if (loggedIn && organization && accessToken) {
    projects = await discoverAzureProjects(organization);
    if (!project && projects.length === 1) {
      project = projects[0];
    }
  }

  if (tokenExpired && !error) {
    error = authError;
  }

  return {
    ok: true,
    cliInstalled: true,
    loggedIn,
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

  await execFileAsync('az', ['devops', 'configure', '--defaults', ...pairs], {
    timeout: 12_000,
  });
  return getAzureStatus();
}

export async function triggerAzureLogin() {
  // 先上单飞锁，避免在 async --version 期间连点并发拉起多个浏览器登录页
  if (loginInFlight || Date.now() - loginStartedAt < LOGIN_COOLDOWN_MS) {
    return {
      ok: true,
      alreadyRunning: true,
      message: '浏览器登录页已拉起，请在浏览器完成授权后点击「检测状态」',
    };
  }

  loginInFlight = true;
  loginStartedAt = Date.now();
  try {
    await execFileAsync('az', ['--version'], { timeout: 10_000 });
  } catch {
    loginInFlight = false;
    loginStartedAt = 0;
    return {
      ok: false,
      error: '未检测到 az CLI，请先执行 brew install azure-cli',
    };
  }

  const child = spawn(
    'az',
    ['login', '--scope', `${AZURE_DEVOPS_RESOURCE}/.default`, '--allow-no-subscriptions'],
    {
      stdio: 'ignore',
      detached: true,
    }
  );
  const unlockTimer = setTimeout(() => {
    loginInFlight = false;
  }, 30_000);
  if (typeof unlockTimer.unref === 'function') unlockTimer.unref();
  child.on('error', () => {
    clearTimeout(unlockTimer);
    loginInFlight = false;
    loginStartedAt = 0;
  });
  child.on('exit', () => {
    clearTimeout(unlockTimer);
    loginInFlight = false;
  });
  child.unref();

  return {
    ok: true,
    started: true,
    message: '已在浏览器打开 Azure 登录页，完成授权后点击「检测状态」即可',
  };
}

export async function triggerAzureLogout() {
  try {
    await execFileAsync('az', ['logout'], { timeout: 15_000 });
  } catch (err) {
    const msg = `${err?.stderr || ''}\n${err?.message || ''}`;
    const alreadyOut = /not logged in|please run.*az login|no subscription|no account|no active account/i.test(msg);
    if (!alreadyOut) {
      throw createHttpError(`退出 Azure 登录失败：${String(err?.stderr || err?.message || '未知错误').trim().slice(0, 160)}`, 500);
    }
  }
  await execFileAsync('az', ['devops', 'configure', '--defaults', 'organization=', 'project='], {
    timeout: 10_000,
  });
  loginInFlight = false;
  loginStartedAt = 0;
  return {
    ok: true,
    status: await getAzureStatus(),
  };
}

// 只读同步 Azure DevOps 当前迭代完整看板（PBI + Task + 父子关系 + 真实自定义列）
export async function fetchAzureSprintBoard({ team = '' } = {}) {
  const status = await getAzureStatus();
  if (!status.configured) {
    return {
      ok: false,
      error: '本机 az devops 尚未配置 organization / project',
      sprint: null,
      items: [],
    };
  }

  const effectiveTeam = String(team || '').trim() || await resolveDefaultTeam(status.project);
  if (!effectiveTeam) {
    return {
      ok: false,
      error: '请先在「设置 → Azure DevOps」填写团队名称（Team）',
      sprint: null,
      items: [],
    };
  }

  try {
    // 1) 获取当前迭代信息
    const { stdout: iterOut } = await execFileAsync(
      'az',
      ['boards', 'iteration', 'team', 'list', '--team', effectiveTeam, '--timeframe', 'current', '-o', 'json'],
      { timeout: 20_000 }
    );
    const iters = JSON.parse(iterOut || '[]');
    const currentIter = Array.isArray(iters) ? iters[0] : null;
    if (!currentIter?.id) {
      return {
        ok: false,
        error: `团队「${effectiveTeam}」未找到当前迭代`,
        sprint: null,
        items: [],
      };
    }

    const sprint = {
      id: currentIter.id,
      name: currentIter.name,
      path: currentIter.path,
      team: effectiveTeam,
      organization: status.organization,
      project: status.project,
      startDate: currentIter.attributes?.startDate || null,
      finishDate: currentIter.attributes?.finishDate || null,
      columns: DEFAULT_TASKBOARD_COLUMNS,
      syncedAt: new Date().toISOString(),
    };

    // 1.5) 并行拉取真实 Taskboard 自定义列定义及各工作项当前所在列
    const workItemColumnMap = new Map();
    const [colsRes, wiColsRes] = await Promise.allSettled([
      execFileAsync(
        'az',
        [
          'devops', 'invoke',
          '--area', 'work',
          '--resource', 'taskboardcolumns',
          '--route-parameters', `project=${status.project}`, `team=${effectiveTeam}`,
          '--api-version', '6.0-preview',
          '-o', 'json',
        ],
        { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
      ),
      execFileAsync(
        'az',
        [
          'devops', 'invoke',
          '--area', 'work',
          '--resource', 'taskboardworkitems',
          '--route-parameters', `project=${status.project}`, `team=${effectiveTeam}`, `iterationId=${currentIter.id}`,
          '--api-version', '6.0-preview',
          '-o', 'json',
        ],
        { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }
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

    // 2) 拉取当前迭代工作项 ID 及父子关系
    const { stdout: relOut } = await execFileAsync(
      'az',
      ['boards', 'iteration', 'team', 'list-work-items', '--team', effectiveTeam, '--id', currentIter.id, '-o', 'json'],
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
      return { ok: true, organization: status.organization, project: status.project, sprint, items: [] };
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
      const { stdout: qOut } = await execFileAsync(
        'az',
        ['boards', 'query', '--wiql', wiql, '-o', 'json'],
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
      const orgUrl = String(status.organization || '').replace(/\/$/, '');
      const proj = encodeURIComponent(status.project || '');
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
        sprintName: sprint.name,
        parentId: parentId ? `AZ-${parentId}` : null,
        parentTitle,
        webUrl,
        title: String(f['System.Title'] || `工作项 #${wiId}`),
        summary: descText || `${shortType} · 状态：${azureState} · 负责人：${assignee}${parentTitle ? `\n所属需求：${parentTitle}` : ''}`,
      };
    });

    return {
      ok: true,
      organization: status.organization,
      project: status.project,
      sprint,
      items,
    };
  } catch (err) {
    return {
      ok: false,
      error: (err.stderr || err.stdout || err.message || '同步失败').toString().trim().slice(0, 400),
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
  Task: new Set(['To Do', 'In Progress', 'Test', 'Done']),
  'Product Backlog Item': new Set(['New', 'Approved', 'Committed', 'Done']),
  PBI: new Set(['New', 'Approved', 'Committed', 'Done']),
  Bug: new Set(['New', 'Approved', 'Committed', 'Done']),
};

// 真实写回 Azure DevOps 工作项状态与自定义看板列（拖拽跨列 / 抽屉切换状态时调用）
export async function updateAzureWorkItemState({ workItemId, workItemType = 'Task', state, column, team, iterationId, columns = [], organization = '' }) {
  const cleanId = Number(workItemId);
  if (!cleanId || Number.isNaN(cleanId)) {
    throw new Error('无效的 Azure WorkItem ID');
  }
  const cleanExpectedOrg = validateAzureOrganization(String(organization || '').trim());
  const defs = await readAzureDefaults().catch(() => ({ organization: '', project: '' }));
  const currentOrg = String(defs.organization || '').replace(/\/+$/, '');
  if (cleanExpectedOrg && currentOrg && cleanExpectedOrg.toLowerCase() !== currentOrg.toLowerCase()) {
    throw createHttpError(
      `当前本机 Azure 组织已切换为「${currentOrg}」，禁止修改来源组织「${cleanExpectedOrg}」的旧卡片，请先重新同步迭代`,
      409
    );
  }
  const effectiveOrg = cleanExpectedOrg || currentOrg;
  const effectiveProject = defs.project || '';

  const cleanColumn = String(column || '').trim();
  const isBug = /bug/i.test(workItemType);
  const typeKey = isBug ? 'Bug' : (/product backlog item|pbi/i.test(workItemType) ? 'PBI' : 'Task');

  let targetState = String(state || '').trim();
  if (cleanColumn) {
    // 优先使用从 Azure 同步下来的真实列 mappings
    const colDef = (Array.isArray(columns) ? columns : []).find((c) => String(c.name || '').trim() === cleanColumn);
    const matchedMapping = colDef?.mappings?.find((m) => String(m.workItemType || '').toLowerCase() === typeKey.toLowerCase());
    if (matchedMapping?.state) {
      targetState = String(matchedMapping.state).trim();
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
  if (!allowed.has(targetState)) {
    throw new Error(`不允许将 ${workItemType} 状态设为「${targetState}」（可选：${[...allowed].join(' / ')}）`);
  }

  const updateArgs = ['boards', 'work-item', 'update', '--id', String(cleanId), '--state', targetState];
  if (effectiveOrg) {
    updateArgs.push('--organization', effectiveOrg);
  }
  updateArgs.push('-o', 'json');
  const { stdout } = await execFileAsync('az', updateArgs, {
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
        await execFileAsync(
          'az',
          [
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
          ],
          { timeout: 15_000, maxBuffer: 1024 * 1024 }
        );
      } catch (err) {
        const reason = String(err?.stderr || err?.stdout || err?.message || '未知错误').trim().slice(0, 240);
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
  const { stdout } = await execFileAsync('az', args, {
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
