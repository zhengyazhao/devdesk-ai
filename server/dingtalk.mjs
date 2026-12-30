import { detectHighRisk } from './store.mjs';
import { notifyMacOS } from './runner.mjs';

function formatFieldValue(val) {
  if (val === null || val === undefined) return '';
  const s = String(val).trim();
  if (!s || s === 'null' || s === 'undefined') return '';
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item)))
          .filter(Boolean)
          .join('、');
      }
      return JSON.stringify(parsed);
    } catch {
      return s;
    }
  }
  return s;
}

function extractTemplateLabel(rawTitle) {
  const m = String(rawTitle || '').trim().match(/提交的(.+)$/);
  return m ? m[1].trim().slice(0, 16) : '钉钉 OA';
}

function extractSubmitterFromTitle(rawTitle) {
  const m = String(rawTitle || '').trim().match(/^(.{1,12})提交的/);
  return m ? m[1].trim() : '';
}

function firstShortLine(text, maxLen = 38) {
  const clean = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) || '';
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function cleanOaTitle(rawTitle, formComponents = [], processCode = '') {
  const byName = (re) => {
    const f = formComponents.find((item) => re.test(String(item.name || '')));
    return formatFieldValue(f?.value);
  };

  // 通用环境授权模板
  if (/正式环境授权|线上授权|生产授权/.test(String(rawTitle || ''))) {
    const sys = byName(/系统名称|访问应用/);
    return sys ? `正式环境授权 · ${firstShortLine(sys, 30)}` : '正式环境授权';
  }

  // 需求工单模板
  const reqTitle = byName(/^(需求标题|主题|需求名称)$/);
  if (reqTitle && reqTitle.length >= 3) return firstShortLine(reqTitle, 44);
  const reqDesc = byName(/需求描述/);
  if (reqDesc) return firstShortLine(reqDesc, 38);

  // 学员售后&后台工单模板
  const issueDesc = byName(/问题简述/);
  const ticketType = byName(/工单类型/);
  if (issueDesc) {
    const short = firstShortLine(issueDesc, 34);
    return ticketType ? `${ticketType} · ${short}` : short;
  }

  const title = String(rawTitle || '').trim();
  return title.replace(/^.{1,12}提交的/, '').trim() || title || '钉钉 OA 工单';
}

const TEAM_BUNDLE_PREFIX = 'DEVDESK-DT1:';

function createBundleError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function normalizeProcessCodes(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const code = item.trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

export function encodeTeamBundle(dingtalkCfg) {
  const clientId = String(dingtalkCfg?.clientId || '').trim();
  if (!clientId) {
    throw createBundleError('请先填写钉钉 ClientId 后再导出团队配置口令');
  }
  const rawPoll = Number(dingtalkCfg?.pollIntervalSec || 120);
  const pollIntervalSec = Math.max(30, Number.isFinite(rawPoll) ? Math.floor(rawPoll) : 120);
  const rawLookback = Number(dingtalkCfg?.lookbackDays || 30);
  const lookbackDays = Math.min(120, Math.max(1, Number.isFinite(rawLookback) ? Math.floor(rawLookback) : 30));

  // 严格白名单：绝不包含 approverUserId、lastSyncAt、lastStatus
  const payload = {
    v: 1,
    clientId,
    clientSecret: String(dingtalkCfg?.clientSecret || '').trim(),
    syncMode: dingtalkCfg?.syncMode === 'stream' ? 'stream' : 'polling',
    processCodes: normalizeProcessCodes(dingtalkCfg?.processCodes),
    onlyMyPendingTask: dingtalkCfg?.onlyMyPendingTask !== false,
    pollIntervalSec,
    lookbackDays,
  };
  return `${TEAM_BUNDLE_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

export function decodeTeamBundle(raw) {
  if (typeof raw !== 'string') {
    throw createBundleError('团队配置口令格式无效，应为以 DEVDESK-DT1: 开头的字符串');
  }
  const text = raw.trim();
  if (!text.startsWith(TEAM_BUNDLE_PREFIX)) {
    throw createBundleError('团队配置口令前缀无效，必须以 DEVDESK-DT1: 开头');
  }
  const encoded = text.slice(TEAM_BUNDLE_PREFIX.length).trim();
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw createBundleError('团队配置口令内容为空或包含非法字符');
  }
  let parsed;
  try {
    const jsonStr = Buffer.from(encoded, 'base64url').toString('utf8');
    parsed = JSON.parse(jsonStr);
  } catch {
    throw createBundleError('团队配置口令解码失败，请确认口令完整未被截断');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createBundleError('团队配置口令内容格式错误，应为 JSON 对象');
  }
  if (parsed.v !== 1) {
    throw createBundleError(`不支持的团队配置口令版本（v=${String(parsed.v)}），仅支持 v=1`);
  }
  const clientId = typeof parsed.clientId === 'string' ? parsed.clientId.trim() : '';
  if (!clientId) {
    throw createBundleError('团队配置口令缺少有效的 clientId');
  }
  const rawPoll = parsed.pollIntervalSec === undefined || parsed.pollIntervalSec === null
    ? 120
    : Number(parsed.pollIntervalSec);
  const pollIntervalSec = Math.max(30, Number.isFinite(rawPoll) ? Math.floor(rawPoll) : 120);
  const rawLookback = parsed.lookbackDays === undefined || parsed.lookbackDays === null
    ? 30
    : Number(parsed.lookbackDays);
  const lookbackDays = Math.min(120, Math.max(1, Number.isFinite(rawLookback) ? Math.floor(rawLookback) : 30));

  return {
    v: 1,
    clientId,
    clientSecret: typeof parsed.clientSecret === 'string' ? parsed.clientSecret.trim() : '',
    syncMode: parsed.syncMode === 'stream' ? 'stream' : 'polling',
    processCodes: normalizeProcessCodes(parsed.processCodes),
    onlyMyPendingTask: parsed.onlyMyPendingTask === undefined || parsed.onlyMyPendingTask === null
      ? true
      : Boolean(parsed.onlyMyPendingTask),
    pollIntervalSec,
    lookbackDays,
  };
}

// 钉钉 OA 审批只读客户端（OpenAPI v1.0 + Stream 长连接 + 轮询兜底）
// 按用户确认口径：不脱敏（保留完整表单字段与补充评论）、仅只读不回写 OA 状态
export class DingTalkStreamClient {
  constructor({
    getConfig,
    saveConfig,
    getTasks,
    onIncomingOaTask,
    onOaTaskUpdated,
    onOaTaskAutoArchived,
    onOaTaskExternalNotice,
    onExternalCanceled,
    onIncomingTicket,
    emit,
    apiBase = 'https://api.dingtalk.com',
    oapiBase = 'https://oapi.dingtalk.com',
  }) {
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.getTasks = getTasks || (() => []);
    this.onIncomingOaTask = onIncomingOaTask || onIncomingTicket;
    this.onOaTaskUpdated = onOaTaskUpdated || (() => {});
    this.onOaTaskAutoArchived = onOaTaskAutoArchived || (() => {});
    this.onOaTaskExternalNotice = onOaTaskExternalNotice || (() => {});
    this.onExternalCanceled = onExternalCanceled || (() => {});
    this.onIncomingTicket = onIncomingTicket || onIncomingOaTask;
    this.emit = emit || (() => {});
    this.apiBase = apiBase.replace(/\/$/, '');
    this.oapiBase = oapiBase.replace(/\/$/, '');

    this.ws = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.manualDisconnect = false;
    this.status = '未连接';
    this.lastError = '';
    this.syncing = false;

    this.tokenCache = { token: '', expiresAt: 0, key: '' };
    this.userNameCache = new Map();
  }

  getStatus() {
    const cfg = this.getConfig();
    const mode = cfg.dingtalk?.syncMode === 'stream' ? 'stream' : 'polling';
    return {
      status: this.status,
      mode,
      connected: this.status === '已连接' || this.status === '只读轮询中',
      pollingActive: Boolean(this.pollTimer),
      syncing: this.syncing,
      lastError: this.lastError,
      lastSyncAt: cfg.dingtalk?.lastSyncAt || null,
    };
  }

  setStatus(status, err = '') {
    this.status = status;
    this.lastError = err;
    const cfg = this.getConfig();
    cfg.dingtalk.lastStatus = err ? `${status}：${err}` : status;
    this.saveConfig(cfg);
    this.emit('dingtalk:status', this.getStatus());
  }

  async getAccessToken(forceRefresh = false) {
    const cfg = this.getConfig();
    const { clientId, clientSecret } = cfg.dingtalk || {};
    if (!clientId || !clientSecret) {
      throw new Error('请先在「设置」填写钉钉 ClientId 与 ClientSecret');
    }
    const cacheKey = `${clientId}:${clientSecret}`;
    if (
      !forceRefresh &&
      this.tokenCache.token &&
      this.tokenCache.key === cacheKey &&
      Date.now() < this.tokenCache.expiresAt
    ) {
      return this.tokenCache.token;
    }

    const res = await fetch(`${this.apiBase}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`获取 accessToken 失败（${res.status}）：${text.slice(0, 160)}`);
    }
    const data = JSON.parse(text || '{}');
    if (!data.accessToken) {
      throw new Error('钉钉未返回 accessToken，请核对 ClientId / ClientSecret');
    }
    const ttlMs = Math.max(60, Number(data.expireIn || 7200) - 300) * 1000;
    this.tokenCache = {
      token: data.accessToken,
      expiresAt: Date.now() + ttlMs,
      key: cacheKey,
    };
    return data.accessToken;
  }

  async lookupUserIdByMobile(mobile) {
    const clean = String(mobile || '').trim();
    if (!clean) throw new Error('请输入手机号');
    const token = await this.getAccessToken();
    const res = await fetch(
      `${this.oapiBase}/topapi/v2/user/getbymobile?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: clean }),
      }
    );
    const data = await res.json();
    if (data.errcode !== 0 || !data.result?.userid) {
      const errmsg = String(data.errmsg || '');
      if (data.errcode === 60011 || /qyapi_get_member_by_mobile|subcode=60011/i.test(errmsg)) {
        const err = new Error('钉钉应用尚未开通「按手机号查询成员」权限（qyapi_get_member_by_mobile），请管理员在钉钉开放平台开通该权限后重试');
        err.statusCode = 403;
        throw err;
      }
      throw new Error(data.errmsg || `未查询到该手机号对应的钉钉用户（errcode=${data.errcode}）`);
    }
    return { userId: String(data.result.userid) };
  }

  async getUserName(userId) {
    const id = String(userId || '').trim();
    if (!id) return '钉钉成员';
    if (this.userNameCache.has(id)) return this.userNameCache.get(id);
    try {
      const token = await this.getAccessToken();
      const res = await fetch(
        `${this.oapiBase}/topapi/v2/user/get?access_token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userid: id, language: 'zh_CN' }),
        }
      );
      const data = await res.json();
      const name = data?.errcode === 0 && data.result?.name ? String(data.result.name) : id;
      this.userNameCache.set(id, name);
      return name;
    } catch {
      return id;
    }
  }

  async listTemplates(userId = '') {
    const token = await this.getAccessToken();
    const effectiveUserId = String(userId || this.getConfig().dingtalk?.approverUserId || '').trim();

    const normalize = (list) => {
      const seen = new Set();
      return (Array.isArray(list) ? list : [])
        .map((t) => ({
          name: String(t.name || t.title || t.processCode || '').trim(),
          processCode: String(t.processCode || '').trim(),
        }))
        .filter((t) => t.processCode && !seen.has(t.processCode) && seen.add(t.processCode));
    };

    const collected = [];
    let nextToken = 0;
    let firstRes = null;
    for (let page = 0; page < 10; page += 1) {
      const params = new URLSearchParams({ maxResults: '100', nextToken: String(nextToken) });
      if (effectiveUserId) params.set('userId', effectiveUserId);

      const res = await fetch(
        `${this.apiBase}/v1.0/workflow/processes/userVisibilities/templates?${params.toString()}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-acs-dingtalk-access-token': token,
          },
        }
      );
      if (page === 0) firstRes = res;
      if (!res.ok) {
        if (page === 0) break;
        break;
      }
      const data = await res.json();
      const list = data.result?.processList || data.result || data.processList || [];
      if (Array.isArray(list)) collected.push(...list);
      const next = data.result?.nextToken;
      if (!next || list.length === 0) break;
      nextToken = next;
    }

    if (collected.length > 0) {
      return normalize(collected);
    }

    // 回退到管理员可管理模板接口
    if (effectiveUserId) {
      const fallbackRes = await fetch(
        `${this.apiBase}/v1.0/workflow/processes/managements/templates?userId=${encodeURIComponent(effectiveUserId)}`,
        {
          headers: {
            'Content-Type': 'application/json',
            'x-acs-dingtalk-access-token': token,
          },
        }
      );
      if (fallbackRes.ok) {
        const fbData = await fallbackRes.json();
        return normalize(fbData.result || fbData.processList);
      }
    }

    const errText = firstRes ? await firstRes.text().catch(() => '') : '';
    throw new Error(`拉取 OA 审批模板失败（${firstRes?.status || 'network'}）：${errText.slice(0, 160)}`);
  }

  async queryInstanceIds(processCode, lookbackDays = 7) {
    const token = await this.getAccessToken();
    const days = Math.min(120, Math.max(1, Number(lookbackDays || 7)));
    const startTime = Date.now() - days * 86_400_000;
    const allIds = new Set();
    let nextToken = 0;

    for (let page = 0; page < 3; page += 1) {
      const res = await fetch(`${this.apiBase}/v1.0/workflow/processes/instanceIds/query`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify({
          processCode,
          startTime,
          maxResults: 20,
          nextToken,
          statuses: ['RUNNING'],
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`查询模板 ${processCode} 实例失败（${res.status}）：${text.slice(0, 160)}`);
      }
      const data = JSON.parse(text || '{}');
      const ids = data.result?.list || [];
      for (const id of ids) {
        if (id) allIds.add(String(id));
      }
      const next = data.result?.nextToken;
      if (!next || ids.length < 20) break;
      nextToken = Number(next);
    }

    return [...allIds];
  }

  async fetchInstanceDetail(processInstanceId) {
    const token = await this.getAccessToken();
    const url = `${this.apiBase}/v1.0/workflow/processInstances?processInstanceId=${encodeURIComponent(processInstanceId)}`;
    const res = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': token,
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`读取审批详情失败（${res.status}）：${text.slice(0, 160)}`);
    }
    const data = JSON.parse(text || '{}');
    return data.result || data;
  }

  parseOaInstance(processInstanceId, detail, submitterName, commentsWithNames = []) {
    const formValues = Array.isArray(detail.formComponentValues) ? detail.formComponentValues : [];
    const formLines = [];
    for (const f of formValues) {
      const name = String(f.name || '').trim();
      const value = formatFieldValue(f.value);
      if (name && value) {
        formLines.push(`${name}：${value}`);
      }
    }

    const commentLines = commentsWithNames.map((c) => `- ${c.actor}：${c.remark}`);
    const summaryParts = [];
    if (formLines.length > 0) {
      summaryParts.push(formLines.join('\n'));
    } else if (detail.title) {
      summaryParts.push(String(detail.title));
    }
    if (commentLines.length > 0) {
      summaryParts.push(`【补充评论】\n${commentLines.join('\n')}`);
    }

    const title = cleanOaTitle(detail.title, formValues, detail.processCode);
    const summary = summaryParts.join('\n\n') || title;
    const fullText = `${title}\n${summary}`;
    const riskReasons = detectHighRisk(fullText);

    const cfg = this.getConfig();
    const approverUserId = String(cfg.dingtalk?.approverUserId || '').trim();
    const onlyMyPendingTask = cfg.dingtalk?.onlyMyPendingTask !== false;
    // 兼容真实钉钉 OA v1.0 字段 t.status 与旧示例字段 t.taskStatus
    const runningTasks = (Array.isArray(detail.tasks) ? detail.tasks : []).filter(
      (t) => String(t.status || t.taskStatus || '').toUpperCase() === 'RUNNING'
    );
    const isMyPendingTask = onlyMyPendingTask
      ? Boolean(approverUserId) && runningTasks.some((t) => String(t.userId || '') === approverUserId)
      : detail.status === 'RUNNING';

    const type = /排查|异常|原因|定位|报错|为什么|不生效|进度停滞|售后/.test(fullText)
      ? 'investigate'
      : 'develop';

    const commentFingerprint = `${commentLines.length}:${commentLines.join('|')}`;
    const templateLabel = extractTemplateLabel(detail.title);

    return {
      externalId: processInstanceId,
      processCode: String(detail.processCode || ''),
      templateLabel,
      businessId: String(detail.businessId || ''),
      title,
      submitter: submitterName || String(detail.originatorUserId || '钉钉成员'),
      summary,
      type,
      oaStatus: String(detail.status || 'RUNNING').toUpperCase(),
      oaResult: String(detail.result || ''),
      isMyPendingTask,
      commentCount: commentLines.length,
      commentFingerprint,
      riskReasons,
      rawCreatedAt: detail.createTime || null,
    };
  }

  async syncInstanceById(processInstanceId) {
    const id = String(processInstanceId || '').trim();
    if (!id) return { action: 'skipped', reason: 'empty_id' };

    const cfg = this.getConfig();
    const onlyMyPendingTask = cfg.dingtalk?.onlyMyPendingTask !== false;
    const approverUserId = String(cfg.dingtalk?.approverUserId || '').trim();
    if (onlyMyPendingTask && !approverUserId) {
      throw new Error('已勾选「仅拉流转到我的工单」，请先在设置中填写你的钉钉 UserID');
    }

    const detail = await this.fetchInstanceDetail(id);
    const existing = this.getTasks().find((t) => t.externalId === id);

    // 已归档工单不再被后续轮询改写状态
    if (existing && existing.status === 'archived') {
      return { action: 'skipped', reason: 'already_archived' };
    }

    // 钉钉原单已撤销：不在待办且未在运行/待审时直接自动归档；待办中或运行/待审中则中止并提示
    if (String(detail.status || '').toUpperCase() === 'TERMINATED') {
      if (!existing) {
        return { action: 'skipped', reason: 'terminated' };
      }
      if (!existing.inInbox && existing.status !== 'running' && existing.status !== 'queued' && existing.status !== 'pending_review') {
        const reason = '钉钉原审批单已撤销';
        await this.onOaTaskAutoArchived(id, { reason, externalState: 'terminated', parsed: null });
        return { action: 'archived', externalId: id, reason };
      }
      if (existing.externalState === 'terminated' && existing.status === 'stopped') {
        return { action: 'skipped', reason: 'already_terminated' };
      }
      await this.onExternalCanceled(id);
      return { action: 'canceled', externalId: id };
    }

    // 优先直接从 OA 标题提取发起人中文名（如「张三提交的需求工单」），免依赖通讯录权限
    const titleSubmitter = extractSubmitterFromTitle(detail.title);
    const submitterName = titleSubmitter || (await this.getUserName(detail.originatorUserId));
    const records = (Array.isArray(detail.operationRecords) ? detail.operationRecords : []).filter(
      (r) => String(r.remark || '').trim().length > 0
    );
    const commentsWithNames = [];
    for (const r of records) {
      const actor = r.showName
        ? String(r.showName).trim()
        : r.userId
          ? await this.getUserName(r.userId)
          : '审批人';
      commentsWithNames.push({ actor, remark: String(r.remark).trim(), date: r.date || '' });
    }

    const parsed = this.parseOaInstance(id, detail, submitterName, commentsWithNames);

    // 已有工单：检查是否已办结/离开审批节点，或标题/内容/评论变化；绝不自动重跑
    if (existing) {
      const isCompleted = parsed.oaStatus === 'COMPLETED' || parsed.oaStatus === 'ABORTED';
      const leftMyQueue = onlyMyPendingTask && parsed.oaStatus === 'RUNNING' && !parsed.isMyPendingTask;
      const contentChanged =
        existing.title !== parsed.title ||
        existing.summary !== parsed.summary ||
        existing.commentFingerprint !== parsed.commentFingerprint;

      if (isCompleted || leftMyQueue) {
        let reason = '钉钉原单已离开我的审批节点';
        if (parsed.oaStatus === 'COMPLETED') {
          const resultLower = String(parsed.oaResult || '').toLowerCase();
          if (resultLower === 'agree') reason = '钉钉原单已审批通过';
          else if (resultLower === 'refuse') reason = '钉钉原单已审批拒绝';
          else reason = '钉钉原单已办结';
        } else if (parsed.oaStatus === 'ABORTED') {
          reason = '钉钉原单已终止';
        }
        const externalState = isCompleted ? 'completed' : 'reassigned';

        // 保护边界：正在跑 AI、排队中或已有 PR 待验收时不强行归档，只挂载提示
        if (existing.status === 'running' || existing.status === 'queued' || existing.status === 'pending_review') {
          const notice = `${reason}（当前本地仍在处理或待验收，未自动归档，请确认后手动结束）`;
          const noticeChanged = existing.externalNotice !== notice || existing.externalState !== externalState;
          await this.onOaTaskExternalNotice(id, { reason, externalState, parsed });
          if (!contentChanged && !noticeChanged) {
            return { action: 'skipped', reason: 'external_resolved_protected' };
          }
          return { action: 'updated', externalId: id, title: parsed.title };
        }

        await this.onOaTaskAutoArchived(id, { reason, externalState, parsed });
        return { action: 'archived', externalId: id, title: parsed.title, reason };
      }

      if (contentChanged || existing.externalNotice || existing.externalState) {
        await this.onOaTaskUpdated(id, parsed);
        return { action: 'updated', externalId: id, title: parsed.title };
      }
      return { action: 'skipped', reason: 'unchanged' };
    }

    // 口径 A：仅当当前审批节点流转到研发负责人（我）才拉入工作台
    if (parsed.oaStatus !== 'RUNNING' || !parsed.isMyPendingTask) {
      return { action: 'skipped', reason: 'not_my_pending_task' };
    }

    const created = this.onIncomingOaTask(parsed);
    return { action: 'synced', externalId: id, task: created };
  }

  async syncAllTemplates() {
    if (this.syncing) {
      return { ok: true, skipped: 0, synced: 0, updated: 0, archived: 0, canceled: 0, errors: [], message: '正在同步中' };
    }
    const cfg = this.getConfig();
    const onlyMyPendingTask = cfg.dingtalk?.onlyMyPendingTask !== false;
    const approverUserId = String(cfg.dingtalk?.approverUserId || '').trim();
    if (onlyMyPendingTask && !approverUserId) {
      throw new Error('已勾选「仅拉流转到我的工单」，请先在设置中填写你的钉钉 UserID');
    }
    const processCodes = (cfg.dingtalk?.processCodes || []).map((s) => String(s).trim()).filter(Boolean);
    if (processCodes.length === 0) {
      return {
        ok: false,
        synced: 0,
        updated: 0,
        archived: 0,
        skipped: 0,
        canceled: 0,
        errors: ['请先在「设置」填写或勾选至少一个 OA 审批模板（processCode）'],
      };
    }

    this.syncing = true;
    const summary = { ok: true, synced: 0, updated: 0, archived: 0, skipped: 0, canceled: 0, errors: [] };
    try {
      const idSet = new Set();
      for (const code of processCodes) {
        try {
          const ids = await this.queryInstanceIds(code, cfg.dingtalk?.lookbackDays || 7);
          for (const id of ids) idSet.add(id);
        } catch (err) {
          summary.errors.push(err.message || String(err));
        }
      }

      // 同时复查本机尚未归档的真实 OA 工单，感知办结、离岗、撤销、标题变更或新评论
      for (const t of this.getTasks()) {
        if (t.externalId && ['pending_analysis', 'plan_ready', 'queued', 'running', 'pending_review', 'stopped', 'failed'].includes(t.status)) {
          idSet.add(t.externalId);
        }
      }

      for (const id of idSet) {
        try {
          const res = await this.syncInstanceById(id);
          if (res.action === 'synced') summary.synced += 1;
          else if (res.action === 'updated') summary.updated += 1;
          else if (res.action === 'archived') summary.archived += 1;
          else if (res.action === 'canceled') summary.canceled += 1;
          else summary.skipped += 1;
        } catch (err) {
          summary.errors.push(`${id}: ${err.message || String(err)}`);
        }
      }

      cfg.dingtalk.lastSyncAt = new Date().toISOString();
      this.saveConfig(cfg);
      this.emit('dingtalk:status', this.getStatus());
      if (summary.errors.length > 0 && summary.synced === 0 && summary.updated === 0 && summary.archived === 0) {
        summary.ok = false;
      }
      return summary;
    } finally {
      this.syncing = false;
    }
  }

  startPolling() {
    this.stopPolling();
    const sec = Math.max(30, Number(this.getConfig().dingtalk?.pollIntervalSec || 120));
    this.pollTimer = setInterval(() => {
      const codes = this.getConfig().dingtalk?.processCodes || [];
      if (codes.length > 0) {
        this.syncAllTemplates().catch(() => {});
      }
    }, sec * 1000);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  disconnect() {
    this.manualDisconnect = true;
    this.stopPolling();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setStatus('已断开');
  }

  scheduleReconnect() {
    if (this.manualDisconnect || this.reconnectTimer) return;
    const delays = [5000, 15000, 30000];
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualDisconnect) {
        this.connect().catch(() => {});
      }
    }, delay);
  }

  startPollingOnly() {
    this.stopPolling();
    const cfg = this.getConfig();
    const { clientId, clientSecret, processCodes } = cfg.dingtalk || {};
    if (!clientId || !clientSecret) {
      this.setStatus('未配置', '请先在「设置」填写 ClientId 与 ClientSecret');
      return { ok: false, error: '请先填写钉钉 ClientId 与 ClientSecret' };
    }
    if (!Array.isArray(processCodes) || processCodes.length === 0) {
      this.setStatus('未配置', '请先勾选至少一个 OA 审批模板');
      return { ok: false, error: '请先勾选至少一个 OA 审批模板' };
    }
    this.startPolling();
    this.setStatus('只读轮询中');
    this.syncAllTemplates().catch(() => {});
    return { ok: true, status: this.getStatus() };
  }

  async connect() {
    this.disconnect();
    this.manualDisconnect = false;
    const cfg = this.getConfig();
    const mode = cfg.dingtalk?.syncMode === 'stream' ? 'stream' : 'polling';
    // 复用线上已发布应用时，默认绝不连 Stream WebSocket，避免抢线上事件
    if (mode === 'polling') {
      return this.startPollingOnly();
    }
    const { clientId, clientSecret } = cfg.dingtalk || {};
    if (!clientId || !clientSecret) {
      this.setStatus('未配置', '请先在「设置」填写 ClientId 与 ClientSecret');
      return { ok: false, error: '请先填写钉钉 ClientId 与 ClientSecret' };
    }

    this.setStatus('连接中');
    try {
      const accessToken = await this.getAccessToken();
      const openRes = await fetch(`${this.apiBase}/v1.0/gateway/connections/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': accessToken,
        },
        body: JSON.stringify({
          clientId,
          clientSecret,
          subscriptions: [
            { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
            { type: 'EVENT', topic: '*' },
          ],
          ua: 'devdesk-ai/1.0',
        }),
      });
      if (!openRes.ok) {
        const body = await openRes.text();
        throw new Error(`注册 Stream 网关失败（${openRes.status}）：${body.slice(0, 160)}`);
      }
      if (typeof WebSocket !== 'function') {
        const msg = '当前 Node.js 版本未提供原生 WebSocket（Stream 长连接需 Node.js 22+），请切换为「仅只读定时轮询」或升级 Node.js';
        this.setStatus('连接失败', msg);
        return { ok: false, error: msg };
      }
      const { endpoint, ticket } = await openRes.json();
      const wsUrl = `${endpoint}?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.reconnectAttempt = 0;
        this.setStatus('已连接');
        this.startPolling();
        notifyMacOS('DevDesk AI', '钉钉 OA Stream 长连接已就绪');
        if ((this.getConfig().dingtalk?.processCodes || []).length > 0) {
          this.syncAllTemplates().catch(() => {});
        }
      });

      ws.addEventListener('message', (event) => {
        this.handleMessage(ws, String(event.data || '')).catch((err) => {
          console.error('[dingtalk] Stream 消息处理异常：', err?.message || err);
        });
      });

      ws.addEventListener('error', () => {
        this.setStatus('连接异常', 'WebSocket 通信失败');
      });

      ws.addEventListener('close', () => {
        if (this.ws === ws) {
          this.ws = null;
          this.stopPolling();
          if (!this.manualDisconnect) {
            this.setStatus('重连中');
            this.scheduleReconnect();
          }
        }
      });

      return { ok: true, status: this.getStatus() };
    } catch (err) {
      this.setStatus('连接失败', err.message || String(err));
      return { ok: false, error: err.message || String(err) };
    }
  }

  async handleMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const headers = msg.headers || {};
    const messageId = headers.messageId;

    if (ws && messageId) {
      const ackPayload =
        msg.type === 'SYSTEM' && headers.topic === 'ping'
          ? { code: 200, headers: { contentType: 'application/json', messageId }, message: 'OK', data: msg.data }
          : { code: 200, headers: { contentType: 'application/json', messageId }, message: 'OK', data: '{}' };
      try {
        ws.send(JSON.stringify(ackPayload));
      } catch {
        // ignore
      }
    }

    if (msg.type === 'SYSTEM') return;

    let payload = {};
    try {
      payload = typeof msg.data === 'string' ? JSON.parse(msg.data) : msg.data || {};
    } catch {
      payload = {};
    }

    const eventType = String(headers.eventType || payload.eventType || '');
    let inner = payload;
    if (typeof payload.data === 'string') {
      try {
        inner = JSON.parse(payload.data || '{}') || {};
      } catch {
        inner = {};
      }
    } else if (payload.data && typeof payload.data === 'object') {
      inner = payload.data;
    }

    // 1) OA 审批事件实时触发
    if (eventType === 'bpms_task_change' || eventType === 'bpms_instance_change') {
      const instanceId = inner.processInstanceId || payload.processInstanceId;
      const processCode = String(inner.processCode || payload.processCode || '');
      const allowedCodes = (this.getConfig().dingtalk?.processCodes || []).map((s) => String(s).trim()).filter(Boolean);
      if (!instanceId) return;
      if (allowedCodes.length > 0 && processCode && !allowedCodes.includes(processCode)) return;
      await this.syncInstanceById(instanceId).catch(() => {});
      return;
    }

    // 2) 兼容普通机器人消息回调
    const content =
      payload.text?.content?.trim() ||
      payload.content?.trim() ||
      '';
    if (!content) return;
    const submitter = payload.senderNick || payload.originatorName || '钉钉成员';
    const title = content.split('\n')[0].slice(0, 36);
    this.onIncomingOaTask({
      externalId: '',
      title,
      submitter,
      summary: content,
      type: /排查|异常|原因|定位/.test(content) ? 'investigate' : 'develop',
      riskReasons: detectHighRisk(content),
    });
  }
}
