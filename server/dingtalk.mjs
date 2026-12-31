import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RequestBudget } from './dingtalk-budget.mjs';
import { atomicWriteJson, detectHighRisk } from './store.mjs';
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
    dataDir,
    now = Date.now,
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
    loginBase = 'https://login.dingtalk.com',
  }) {
    this.getConfig = getConfig;
    this.now = now;
    this.budget = new RequestBudget(dataDir, () => getConfig().dingtalk, now);
    this.progressFile = dataDir && path.join(dataDir, 'dingtalk-progress.json');
    this.inflight = new Map();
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
    this.loginBase = loginBase.replace(/\/$/, '');

    this.ws = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.manualDisconnect = false;
    this.status = '未连接';
    this.lastError = '';
    this.syncing = false;
    this.oauthPending = null;
    this.authEpoch = 0;

    this.tokenCache = { token: '', expiresAt: 0, key: '' };
    this.userNameCache = new Map();
    this.activeConnToken = null;
  }

  // 作废任何在途扫码或握手校验请求，并按需断开现有轮询/长连接
  invalidateAuthSession({ disconnect = true } = {}) {
    this.authEpoch += 1;
    this.oauthPending = null;
    this.userNameCache.clear();
    const hasActiveConn = Boolean(
      this.pollTimer ||
      this.reconnectTimer ||
      this.ws ||
      ['手动同步', '只读轮询中', '已连接', '连接中', '重连中'].includes(this.status)
    );
    if (disconnect && hasActiveConn) {
      this.disconnect();
    } else {
      this.emit('dingtalk:status', this.getStatus());
    }
  }

  getStatus() {
    const cfg = this.getConfig();
    const dt = cfg.dingtalk || {};
    const mode = dt.syncMode || 'manual';
    const hasTeamCredentials = Boolean(
      dt.clientId &&
      dt.clientSecret &&
      Array.isArray(dt.processCodes) &&
      dt.processCodes.some((s) => String(s || '').trim())
    );
    const connected = this.status === '手动同步' || this.status === '已连接' || this.status === '只读轮询中';
    const loggedIn = Boolean(hasTeamCredentials && dt.approverUserId && dt.verifiedAt);
    const oauthInProgress = Boolean(this.oauthPending && Date.now() < this.oauthPending.expiresAt);
    return {
      status: this.status,
      mode,
      connected,
      loggedIn,
      hasTeamCredentials,
      approverUserId: dt.approverUserId || '',
      approverUserName: dt.approverUserName || '',
      verifiedAt: dt.verifiedAt || null,
      verifyError: dt.verifyError || '',
      oauthInProgress,
      usage: this.budget.status(),
      pollingActive: Boolean(this.pollTimer),
      syncing: this.syncing,
      lastError: this.lastError,
      lastSyncAt: dt.lastSyncAt || null,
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

  async request(url, options) {
    this.budget.reserve(url);
    this.emit('dingtalk:usage', this.budget.status());
    return fetch(url, { ...options, redirect:'error' });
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

    const res = await this.request(`${this.apiBase}/v1.0/oauth2/accessToken`, {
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
    const res = await this.request(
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

  // 探测指定 UserID 是否存在并尽量取回员工姓名（仅在明确缺少通讯录详情权限 60011 时做最小权限放行，其余网关/协议/业务故障一律阻断）
  async probeUserProfile(userId) {
    const id = String(userId || '').trim();
    if (!id) throw new Error('请先填写你的钉钉 UserID');
    const token = await this.getAccessToken();
    const res = await this.request(
      `${this.oapiBase}/topapi/v2/user/get?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userid: id, language: 'zh_CN' }),
      }
    );
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`校验个人钉钉账号失败（HTTP ${res.status}）：${text.slice(0, 140)}`);
      err.statusCode = 400;
      throw err;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      const err = new Error('钉钉人员详情接口返回非合法 JSON，请稍后重试');
      err.statusCode = 400;
      throw err;
    }
    if (data?.errcode === 0 && data.result) {
      const name = String(data.result.name || '').trim();
      if (name) this.userNameCache.set(id, name);
      return { userId: id, name };
    }
    const errmsg = String(data?.errmsg || '');
    if (data?.errcode === 60121 || /user not found|找不到该用户/i.test(errmsg)) {
      const err = new Error(`企业通讯录中不存在该 UserID（${id}），请核对是否填错`);
      err.statusCode = 400;
      throw err;
    }
    if (data?.errcode === 60011 || /subcode=60011/i.test(errmsg)) {
      return { userId: id, name: '' };
    }
    const err = new Error(`个人钉钉账号校验失败（errcode=${String(data?.errcode ?? 'unknown')}）：${errmsg || '钉钉服务返回异常'}`);
    err.statusCode = 400;
    throw err;
  }

  // 三步真实握手自检：① 企业应用凭证 → ② 个人账号绑定（支持手机号或 UserID）→ ③ 逐项探测全部指定工单模板只读权限；通过后原子落盘并开启同步
  checkLoginBudget() {
    const usage = this.budget.status();
    if (!usage.remaining) throw Object.assign(
      new Error(usage.error || '今日钉钉 API 额度已用完，北京时间零点恢复。'),
      {statusCode:usage.error ? 503 : 429});
  }

  async verifyAndActivate({
    identityInput = '',
    candidateUserId = '',
    candidateUserName = '',
    expectedEpoch = null,
  } = {}) {
    this.checkLoginBudget();
    let myEpoch;
    if (expectedEpoch !== null) {
      if (this.authEpoch !== expectedEpoch) {
        const err = new Error('登录会话已变更或已退出，本次旧验证结果已忽略');
        err.statusCode = 409;
        throw err;
      }
      myEpoch = expectedEpoch;
    } else {
      this.authEpoch += 1;
      this.oauthPending = null;
      myEpoch = this.authEpoch;
    }

    const ensureCurrentEpoch = () => {
      if (this.authEpoch !== myEpoch) {
        const err = new Error('登录会话已变更或已退出，本次旧验证结果已忽略');
        err.statusCode = 409;
        throw err;
      }
    };

    const cfg = this.getConfig();
    const dt = cfg.dingtalk || {};
    const snapSyncMode = dt.syncMode === 'stream' ? 'stream' : 'polling';
    const snapCodes = (Array.isArray(dt.processCodes) ? dt.processCodes : []).map((s) => String(s).trim()).filter(Boolean);

    const recordFail = (message, statusCode = 400) => {
      if (statusCode === 429 || statusCode === 503) throw Object.assign(new Error(message), {statusCode});
      if (this.authEpoch === myEpoch) {
        if (this.pollTimer || this.reconnectTimer || this.ws || ['手动同步', '只读轮询中', '已连接', '连接中', '重连中'].includes(this.status)) {
          this.disconnect();
        }
        const latestCfg = this.getConfig();
        if (latestCfg.dingtalk) {
          latestCfg.dingtalk.verifiedAt = null;
          latestCfg.dingtalk.verifyError = message;
          latestCfg.dingtalk.autoConnect = false;
          this.saveConfig(latestCfg);
        }
        this.emit('dingtalk:status', this.getStatus());
      }
      const err = new Error(message);
      err.statusCode = statusCode;
      throw err;
    };

    if (!dt.clientId || !dt.clientSecret) {
      recordFail('尚未配置企业应用凭证，请先粘贴团队接入码（或由管理员填写 ClientId / ClientSecret）', 400);
    }
    if (snapCodes.length === 0) {
      recordFail('尚未配置售后工单模板 ProcessCode，请联系管理员确认团队接入码或手动填入 PROC-XXXX', 400);
    }

    // 第一步：强制刷新校验企业应用 ClientId + ClientSecret 是否真实有效
    try {
      await this.getAccessToken(true);
    } catch (err) {
      ensureCurrentEpoch();
      recordFail(`企业应用凭证验证失败：${err.message || '请核对 ClientId 与 ClientSecret'}`, err.statusCode || 400);
    }
    ensureCurrentEpoch();

    // 第二步：在独立候选变量上解析并验证个人账号，避免在握手完成前提前污染持久配置
    let resolvedUid = String(candidateUserId || '').trim();
    let resolvedName = resolvedUid
      ? (String(candidateUserName || '').trim() || (dt.approverUserId === resolvedUid ? String(dt.approverUserName || '').trim() : ''))
      : '';

    if (!resolvedUid) {
      const rawIdentity = String(identityInput || '').trim();
      if (rawIdentity) {
        if (/^1[3-9]\d{9}$/.test(rawIdentity)) {
          try {
            const looked = await this.lookupUserIdByMobile(rawIdentity);
            ensureCurrentEpoch();
            resolvedUid = looked.userId;
          } catch (err) {
            if (err.statusCode === 409) throw err;
            ensureCurrentEpoch();
            recordFail(err.message || '手机号查询钉钉 UserID 失败', err.statusCode || 400);
          }
        } else {
          resolvedUid = rawIdentity;
        }
        resolvedName = dt.approverUserId === resolvedUid ? String(dt.approverUserName || '').trim() : '';
      } else {
        resolvedUid = String(dt.approverUserId || '').trim();
        resolvedName = String(dt.approverUserName || '').trim();
      }
    }

    if (!resolvedUid) {
      recordFail('请先点击「钉钉扫码登录」或输入你的手机号 / 钉钉 UserID', 400);
    }

    try {
      const profile = await this.probeUserProfile(resolvedUid);
      ensureCurrentEpoch();
      if (profile.name) {
        resolvedName = profile.name;
      }
    } catch (err) {
      if (err.statusCode === 409) throw err;
      ensureCurrentEpoch();
      recordFail(err.message || '个人钉钉账号校验失败', err.statusCode || 400);
    }

    // 第三步：逐项实测全部已配置售后工单模板 ProcessCode 的只读查询权限，杜绝部分模板无权静默放行
    for (const code of snapCodes) {
      try {
        await this.queryInstanceIds(code, 1);
      } catch (err) {
        ensureCurrentEpoch();
        if (err.statusCode === 429 || err.statusCode === 503) throw err;
        const rawMsg = String(err.message || '');
        if (/AccessDenied|60011|permission|权限/i.test(rawMsg)) {
          recordFail(`钉钉应用缺少审批实例只读权限（Workflow.Instance.Read，模板 ${code}），请管理员在钉钉后台开通后重试`, 403);
        }
        recordFail(`工单模板（${code}）读取校验失败：${rawMsg}`, 400);
      }
      ensureCurrentEpoch();
    }

    // 第四步：仅在握手与连接注册全部成功且会话版本未变时才原子落盘已登录状态与 autoConnect
    if (snapSyncMode === 'stream') {
      const connRes = await this.connect();
      if (this.authEpoch !== myEpoch) {
        if (connRes?.connToken && this.activeConnToken === connRes.connToken) {
          this.disconnect();
        }
        ensureCurrentEpoch();
      }
      if (!connRes?.ok) {
        recordFail(connRes?.error || '启动钉钉同步失败', connRes?.statusCode || 400);
      }
      const latestCfg = this.getConfig();
      latestCfg.dingtalk.approverUserId = resolvedUid;
      latestCfg.dingtalk.approverUserName = resolvedName;
      latestCfg.dingtalk.verifiedAt = new Date().toISOString();
      latestCfg.dingtalk.verifyError = '';
      latestCfg.dingtalk.autoConnect = latestCfg.dingtalk.syncMode !== 'manual';
      this.saveConfig(latestCfg);
    } else {
      ensureCurrentEpoch();
      const latestCfg = this.getConfig();
      latestCfg.dingtalk.approverUserId = resolvedUid;
      latestCfg.dingtalk.approverUserName = resolvedName;
      latestCfg.dingtalk.verifiedAt = new Date().toISOString();
      latestCfg.dingtalk.verifyError = '';
      latestCfg.dingtalk.autoConnect = latestCfg.dingtalk.syncMode !== 'manual';
      this.saveConfig(latestCfg);
      const connRes = await this.connect();
      if (this.authEpoch !== myEpoch) {
        if (connRes?.connToken && this.activeConnToken === connRes.connToken) {
          this.disconnect();
        }
        ensureCurrentEpoch();
      }
      if (!connRes?.ok) {
        recordFail(connRes?.error || '启动钉钉同步失败', connRes?.statusCode || 400);
      }
    }

    if (resolvedName) {
      this.userNameCache.set(resolvedUid, resolvedName);
    }
    this.emit('dingtalk:status', this.getStatus());
    return {
      ok: true,
      userId: resolvedUid,
      userName: resolvedName || '',
      status: this.getStatus(),
    };
  }

  // 启动钉钉官方 OAuth2 浏览器扫码登录（单次 state 防重放，回调至本机 127.0.0.1）
  startOAuthLogin({ redirectUri, openBrowser = true } = {}) {
    this.checkLoginBudget();
    const cfg = this.getConfig();
    const dt = cfg.dingtalk || {};
    if (!dt.clientId || !dt.clientSecret) {
      const err = new Error('请先粘贴团队接入码（或由管理员配置应用凭证）后再扫码登录');
      err.statusCode = 400;
      throw err;
    }
    const cleanRedirect = String(redirectUri || '').trim();
    if (!cleanRedirect) {
      const err = new Error('缺少本地扫码回调地址');
      err.statusCode = 400;
      throw err;
    }
    this.authEpoch += 1;
    const state = crypto.randomBytes(18).toString('hex');
    this.oauthPending = {
      state,
      redirectUri: cleanRedirect,
      expiresAt: Date.now() + 5 * 60_000,
      epoch: this.authEpoch,
    };
    const params = new URLSearchParams({
      redirect_uri: cleanRedirect,
      response_type: 'code',
      client_id: dt.clientId,
      scope: 'openid',
      state,
      prompt: 'consent',
    });
    const authUrl = `${this.loginBase}/oauth2/auth?${params.toString()}`;
    if (openBrowser) {
      execFile('open', [authUrl], () => {});
    }
    this.emit('dingtalk:status', this.getStatus());
    return {
      ok: true,
      authUrl,
      redirectUri: cleanRedirect,
    };
  }

  // 处理钉钉浏览器扫码回调：先比对再原子消费匹配 state（防旧二维码/伪造请求误杀最新有效会话），再结合 epoch 版本门卫防退出后写回
  async completeOAuthCallback({ code = '', state = '' } = {}) {
    const cleanState = String(state || '').trim();
    const cleanCode = String(code || '').trim();
    const pending = this.oauthPending;

    if (!pending || Date.now() >= pending.expiresAt) {
      this.oauthPending = null;
      this.emit('dingtalk:status', this.getStatus());
      const err = new Error('扫码登录会话已过期或无效，请返回 DevDesk AI 重新点击「钉钉扫码登录」');
      err.statusCode = 400;
      throw err;
    }
    if (!cleanState) {
      const err = new Error('扫码登录缺少 state 参数，请返回 DevDesk AI 重新点击「钉钉扫码登录」');
      err.statusCode = 400;
      throw err;
    }
    const expectedBuf = Buffer.from(pending.state, 'utf8');
    const actualBuf = Buffer.from(cleanState, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      const err = new Error('扫码登录 state 校验失败，已拒绝本次回调');
      err.statusCode = 403;
      throw err;
    }

    // state 匹配成功后在首个异步点前同步置空，确保同 state 并发/重放最多兑换一次
    this.oauthPending = null;
    const myEpoch = pending.epoch;
    if (!cleanCode) {
      this.emit('dingtalk:status', this.getStatus());
      const err = new Error('未收到钉钉授权码（authCode），可能已取消扫码授权');
      err.statusCode = 400;
      throw err;
    }

    const ensureCallbackEpoch = () => {
      if (this.authEpoch !== myEpoch) {
        const err = new Error('登录状态已变更或已退出，本次旧扫码回调已忽略');
        err.statusCode = 409;
        throw err;
      }
    };

    try {
      ensureCallbackEpoch();
      const cfg = this.getConfig();
      const dt = cfg.dingtalk || {};
      const snapClientId = dt.clientId;
      const snapSecret = dt.clientSecret;

      const tokenRes = await this.request(`${this.apiBase}/v1.0/oauth2/userAccessToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: snapClientId,
          clientSecret: snapSecret,
          code: cleanCode,
          grantType: 'authorization_code',
        }),
      });
      const tokenText = await tokenRes.text();
      ensureCallbackEpoch();
      if (!tokenRes.ok) {
        const err = new Error(`换取钉钉用户登录令牌失败（${tokenRes.status}）：${tokenText.slice(0, 140)}`);
        err.statusCode = 400;
        throw err;
      }
      const tokenData = JSON.parse(tokenText || '{}');
      const userAccessToken = String(tokenData.accessToken || '').trim();
      if (!userAccessToken) {
        const err = new Error('钉钉未返回有效的 userAccessToken');
        err.statusCode = 400;
        throw err;
      }

      const meRes = await this.request(`${this.apiBase}/v1.0/contact/users/me`, {
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': userAccessToken,
        },
      });
      const meText = await meRes.text();
      ensureCallbackEpoch();
      if (!meRes.ok) {
        const err = new Error(`读取扫码用户基本信息失败（${meRes.status}）：${meText.slice(0, 140)}`);
        err.statusCode = 400;
        throw err;
      }
      const meData = JSON.parse(meText || '{}');
      const unionId = String(meData.unionId || '').trim();
      const nick = String(meData.nick || '').trim();
      if (!unionId) {
        const err = new Error('扫码返回缺少 unionId，请确认所扫账号属于当前企业');
        err.statusCode = 400;
        throw err;
      }

      const appToken = await this.getAccessToken();
      ensureCallbackEpoch();
      const uidRes = await this.request(
        `${this.oapiBase}/topapi/user/getbyunionid?access_token=${encodeURIComponent(appToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ unionid: unionId }),
        }
      );
      const uidData = await uidRes.json().catch(() => ({}));
      ensureCallbackEpoch();
      const userid = String(uidData?.result?.userid || '').trim();
      if (uidData?.errcode !== 0 || !userid) {
        const errmsg = String(uidData?.errmsg || '');
        if (uidData?.errcode === 60011 || /subcode=60011/i.test(errmsg)) {
          const err = new Error('钉钉应用尚未开通「根据 unionid 获取 userid」权限，请管理员在钉钉后台开通，或返回使用 UserID 直接验证登录');
          err.statusCode = 403;
          throw err;
        }
        if (uidData?.errcode === 60121) {
          const err = new Error('你扫码的钉钉账号不属于当前企业组织，请切换公司钉钉账号后重试');
          err.statusCode = 403;
          throw err;
        }
        const err = new Error(errmsg || `未能通过扫码换取企业员工 UserID（errcode=${uidData?.errcode}）`);
        err.statusCode = 400;
        throw err;
      }

      return await this.verifyAndActivate({
        candidateUserId: userid,
        candidateUserName: nick,
        expectedEpoch: myEpoch,
      });
    } finally {
      this.emit('dingtalk:status', this.getStatus());
    }
  }

  // 退出个人钉钉登录（停止轮询并解绑个人 UserID/姓名，同时递增会话版本作废一切在途回调，保留团队应用凭证方便下次一键重登）
  logoutPersonal() {
    this.invalidateAuthSession({ disconnect: true });
    const cfg = this.getConfig();
    if (cfg.dingtalk) {
      cfg.dingtalk.approverUserId = '';
      cfg.dingtalk.approverUserName = '';
      cfg.dingtalk.verifiedAt = null;
      cfg.dingtalk.verifyError = '';
      cfg.dingtalk.autoConnect = false;
      cfg.dingtalk.lastStatus = '未登录';
      this.saveConfig(cfg);
    }
    this.status = '未连接';
    this.lastError = '';
    this.emit('dingtalk:status', this.getStatus());
    return { ok: true, status: this.getStatus() };
  }

  async getUserName(userId) {
    const id = String(userId || '').trim();
    if (!id) return '钉钉成员';
    if (this.userNameCache.has(id)) return this.userNameCache.get(id);
    try {
      const token = await this.getAccessToken();
      const res = await this.request(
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

  async queryInstanceIds(processCode, lookbackDays = 7) {
    // Login only needs one successful page per template to verify read access.
    return (await this.instancePage(processCode, this.now() - lookbackDays * 86400000, 0)).ids;
  }

  async instancePage(processCode, startTime, nextToken) {
    const token = await this.getAccessToken();
    const res = await this.request(`${this.apiBase}/v1.0/workflow/processes/instanceIds/query`, {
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
    let data;
    try {
      data = JSON.parse(text || '{}');
    } catch {
      throw new Error(`查询模板 ${processCode} 实例返回非合法 JSON：${text.slice(0, 160)}`);
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.result?.list)) {
      const errHint = data?.code || data?.message ? `${data.code || ''} ${data.message || ''}`.trim() : text.slice(0, 160);
      throw new Error(`查询模板 ${processCode} 实例返回异常响应：${errHint || '缺少 result.list'}`);
    }
    const ids = data.result.list.filter(Boolean).map(String);
    const next = Number(data.result.nextToken || 0);
    if (!Number.isSafeInteger(next) || next < 0 || (next && next === nextToken)) {
      throw new Error('钉钉列表分页游标异常');
    }
    return { ids, next };
  }

  async fetchInstanceDetail(processInstanceId) {
    const token = await this.getAccessToken();
    const url = `${this.apiBase}/v1.0/workflow/processInstances?processInstanceId=${encodeURIComponent(processInstanceId)}`;
    const res = await this.request(url, {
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

  parseOaInstance(processInstanceId, detail, submitterName, commentsWithNames = [], { approverUserIdOverride = null } = {}) {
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
    const approverUserId = approverUserIdOverride !== null
      ? String(approverUserIdOverride || '').trim()
      : String(cfg.dingtalk?.approverUserId || '').trim();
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

  async syncInstanceById(id, options = {}) {
    const key = this.authEpoch + ':' + id;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const work = this.readInstance(id, options).finally(() => this.inflight.delete(key));
    this.inflight.set(key, work);
    return work;
  }

  async readInstance(processInstanceId, { expectedProcessCode = '', expectedEpoch = null } = {}) {
    const id = String(processInstanceId || '').trim();
    if (!id) return { action: 'skipped', reason: 'empty_id' };

    const startEpoch = expectedEpoch !== null ? expectedEpoch : this.authEpoch;
    const isSessionValid = () => this.authEpoch === startEpoch;

    const cfg = this.getConfig();
    const allowedCodes = (cfg.dingtalk?.processCodes || []).map((s) => String(s).trim()).filter(Boolean);
    const onlyMyPendingTask = cfg.dingtalk?.onlyMyPendingTask !== false;
    const approverUserId = String(cfg.dingtalk?.approverUserId || '').trim();
    if (onlyMyPendingTask && !approverUserId) {
      throw new Error('已勾选「仅拉流转到我的工单」，请先在设置中填写你的钉钉 UserID');
    }

    const existing = this.getTasks().find((t) => t.externalId === id);
    if (!existing && allowedCodes.length === 0) {
      return { action: 'skipped', reason: 'no_process_code_configured' };
    }
    if (existing && existing.processCode && allowedCodes.length > 0 && !allowedCodes.includes(String(existing.processCode).trim())) {
      return { action: 'skipped', reason: 'process_code_not_allowed' };
    }

    if (existing?.status === 'archived') return { action:'skipped', reason:'already_archived' };
    const detail = await this.fetchInstanceDetail(id);
    if (!isSessionValid()) {
      return { action: 'skipped', reason: 'session_changed' };
    }

    // 已归档工单不再被后续轮询改写状态
    if (existing && existing.status === 'archived') {
      return { action: 'skipped', reason: 'already_archived' };
    }

    const effectiveCode = String(detail.processCode || expectedProcessCode || existing?.processCode || '').trim();
    if (!existing) {
      if (!effectiveCode || !allowedCodes.includes(effectiveCode)) {
        return { action: 'skipped', reason: 'process_code_not_allowed' };
      }
    } else if (effectiveCode && allowedCodes.length > 0 && !allowedCodes.includes(effectiveCode)) {
      return { action: 'skipped', reason: 'process_code_not_allowed' };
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
    if (!isSessionValid()) {
      return { action: 'skipped', reason: 'session_changed' };
    }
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
      if (!isSessionValid()) {
        return { action: 'skipped', reason: 'session_changed' };
      }
      commentsWithNames.push({ actor, remark: String(r.remark).trim(), date: r.date || '' });
    }

    const parsed = this.parseOaInstance(id, detail, submitterName, commentsWithNames, {
      approverUserIdOverride: approverUserId,
    });

    // 已有工单：检查是否已办结/离开审批节点，或标题/内容/评论变化；绝不自动重跑
    if (existing) {
      if (!isSessionValid()) {
        return { action: 'skipped', reason: 'session_changed' };
      }
      const isCompleted = parsed.oaStatus === 'COMPLETED' || parsed.oaStatus === 'ABORTED';
      const leftMyQueue = onlyMyPendingTask && Boolean(approverUserId) && parsed.oaStatus === 'RUNNING' && !parsed.isMyPendingTask;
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

      if (existing.verifyOA && String(detail.status || '').toUpperCase() !== 'RUNNING') {
        return { action:'skipped', reason:'unconfirmed_status' };
      }
      if (existing.verifyOA || contentChanged || existing.externalNotice || existing.externalState) {
        await this.onOaTaskUpdated(id, parsed);
        return { action: 'updated', externalId: id, title: parsed.title };
      }
      return { action: 'skipped', reason: 'unchanged' };
    }

    // 口径 A：仅当当前审批节点流转到研发负责人（我）才拉入工作台；非本人待办缓存 15 分钟免重复查详情耗额度
    if (parsed.oaStatus !== 'RUNNING' || !parsed.isMyPendingTask) {
      return { action: 'skipped', reason: 'not_my_pending_task' };
    }

    const created = this.onIncomingOaTask(parsed);
    return { action: 'synced', externalId: id, task: created };
  }

  progress() {
    const dt = this.getConfig().dingtalk;
    const scope = crypto.createHash('sha256').update(JSON.stringify([dt.clientId, dt.approverUserId,
      dt.processCodes, dt.onlyMyPendingTask, dt.lookbackDays])).digest('hex');
    if (this.checkpoint?.scope === scope) return this.checkpoint;
    if (this.progressFile && fs.existsSync(this.progressFile)) {
      const saved = JSON.parse(fs.readFileSync(this.progressFile, 'utf8'));
      if (saved.scope === scope) return this.checkpoint = saved;
    }
    return this.checkpoint = {scope, expires:{}, events:{}, work:null};
  }

  saveProgress(progress) {
    if (this.progressFile && this.checkpoint === progress) atomicWriteJson(this.progressFile, progress);
  }

  async syncAllTemplates({ skipCachedNonMine = false } = {}) {
    const summary = {ok:true, synced:0, updated:0, archived:0, skipped:0, canceled:0, errors:[]};
    if (this.syncing) return {...summary, message:'正在同步中'};
    const usage = this.budget.status();
    if (usage.error) throw new Error(usage.error);
    if (!usage.remaining) return {...summary, limited:true, message:'今日额度已用完，北京时间零点后可继续同步。'};
    const epoch = this.authEpoch;
    const dt = this.getConfig().dingtalk;
    if (dt.onlyMyPendingTask !== false && !dt.approverUserId?.trim()) {
      throw new Error('请先在设置中填写你的钉钉 UserID');
    }
    const codes = [...new Set((dt.processCodes || []).map(s => s.trim()).filter(Boolean))];
    if (!codes.length) throw new Error('请先配置 OA 审批模板');
    const progress = this.progress();
    const now = this.now();
    const saving = (dt.syncMode || 'manual') === 'manual';
    const valid = () => epoch === this.authEpoch && progress === this.progress();
    const existing = new Map(this.getTasks().filter(t => t.externalId).map(t => [t.externalId, t]));
    for (const [id, until] of Object.entries(progress.expires)) if (until <= now) delete progress.expires[id];
    const work = progress.work ||= {
      start:now - Math.min(120, Math.max(1, Number(dt.lookbackDays || 7))) * 86400000,
      pages:codes.map(code => ({code, cursor:0})), ids:[], queue:null,
    };
    this.syncing = true;
    try {
      // Persist each cursor and its IDs together. A spent budget cannot lose a page.
      while (work.pages.length && valid()) {
        const page = work.pages[0];
        let result;
        try {
          result = await this.instancePage(page.code, work.start, page.cursor);
        } catch (err) {
          if (err.statusCode === 429 || err.statusCode === 503) throw err;
          // A missing permission or stale cursor must not starve the other templates.
          if (!valid()) break;
          summary.errors.push(err.message);
          work.pageFailed = true;
          work.pages.shift();
          this.saveProgress(progress);
          continue;
        }
        const { ids, next } = result;
        if (!valid()) break;
        work.ids.push(...ids.map(id => [id, page.code]));
        work.pages.shift();
        if (next && page.seen?.includes(next)) {
          work.pageFailed = true;
          summary.errors.push('钉钉列表分页游标循环');
        } else if (next) work.pages.push({code:page.code, cursor:next, seen:[...(page.seen || []),page.cursor]});
        this.saveProgress(progress);
      }
      if (!valid()) return {...summary, aborted:true};
      if (!work.queue) {
        const found = new Map(work.ids);
        const ordered = new Map(Object.entries(progress.events));
        for (const [id,code] of found) {
          if (existing.get(id)?.status === 'archived') continue;
          if (!existing.has(id) && (saving || skipCachedNonMine) && progress.expires[id] > now) continue;
          if (!saving || !existing.has(id)) ordered.set(id,code);
        }
        for (const [id,t] of existing) {
          if (t.processCode && !codes.includes(t.processCode)) continue;
          if (!['pending_analysis','plan_ready','queued','running','pending_review','stopped','failed'].includes(t.status)) continue;
          // A previously listed running ID disappearing is a reason to verify immediately.
          if (saving && !t.verifyOA && progress.expires[id] > now && (found.has(id) || !progress.listed?.includes(id))) continue;
          if (!ordered.has(id)) ordered.set(id,found.get(id) || t.processCode || '');
        }
        if (!work.pageFailed) progress.listed = [...found.keys()];
        work.queue = [...ordered];
        work.ids = [];
        this.saveProgress(progress);
      }
      while (work.queue.length && valid()) {
        const [id, expectedProcessCode] = work.queue[0];
        try {
          const res = await this.syncInstanceById(id, {expectedProcessCode, expectedEpoch:epoch});
          if (!valid()) break;
          summary[res.action] = (summary[res.action] || 0) + 1;
          if (res.reason === 'not_my_pending_task') progress.expires[id] = this.now() + 15 * 60000;
          else if (saving) progress.expires[id] = this.now() + 6 * 3600000;
          delete progress.events[id];
        } catch (err) {
          if (err.statusCode === 429 || err.statusCode === 503) throw err;
          if (!valid()) break;
          summary.errors.push(err.message);
          progress.events[id] = expectedProcessCode;
        }
        work.queue.shift();
        this.saveProgress(progress);
      }
      if (!valid()) return {...summary, aborted:true};
      progress.work = null;
      this.saveProgress(progress);
      if (!work.pageFailed && !summary.errors.length && !Object.keys(progress.events).length) {
        const cfg = this.getConfig();
        cfg.dingtalk.lastSyncAt = new Date(this.now()).toISOString();
        this.saveConfig(cfg);
      } else summary.message = '部分模板或工单读取失败，请稍后重新同步';
    } catch (err) {
      if (!valid()) return {...summary, aborted:true};
      if (err.statusCode !== 429) throw err;
      this.saveProgress(progress);
      summary.limited = true;
      summary.message = '今日额度已用完，进度已保存。北京时间零点后可继续同步。';
    } finally {
      this.syncing = false;
      this.emit('dingtalk:status', this.getStatus());
    }
    return summary;
  }

  startPolling() {
    this.stopPolling();
    const sec = Math.max(30, Number(this.getConfig().dingtalk?.pollIntervalSec || 300));
    this.pollTimer = setInterval(() => {
      const codes = this.getConfig().dingtalk?.processCodes || [];
      if (codes.length > 0 && this.budget.status().remaining > 0) {
        this.syncAllTemplates({ skipCachedNonMine: true }).catch(() => {});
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
    this.activeConnToken = null;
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

  startPollingOnly(connToken = Symbol('dt-poll')) {
    this.stopPolling();
    const cfg = this.getConfig();
    const { clientId, clientSecret, processCodes } = cfg.dingtalk || {};
    if (!clientId || !clientSecret) {
      this.setStatus('未配置', '请先在「设置」填写 ClientId 与 ClientSecret');
      return { ok: false, error: '请先填写钉钉 ClientId 与 ClientSecret' };
    }
    if (!Array.isArray(processCodes) || processCodes.length === 0) {
      this.setStatus('未配置', '请先填写指定工单模板 ProcessCode');
      return { ok: false, error: '请先在「设置 → 钉钉 OA」填写指定工单模板的 ProcessCode' };
    }
    this.activeConnToken = connToken;
    this.startPolling();
    this.setStatus('只读轮询中');
    this.syncAllTemplates({ skipCachedNonMine: true }).catch(() => {});
    return { ok: true, connToken, status: this.getStatus() };
  }

  async connect() {
    this.disconnect();
    this.manualDisconnect = false;
    const connToken = Symbol('dt-conn');
    this.activeConnToken = connToken;
    const connectEpoch = this.authEpoch;
    const cfg = this.getConfig();
    const mode = cfg.dingtalk?.syncMode || 'manual';
    if (mode === 'manual') {
      if (!cfg.dingtalk?.clientId || !cfg.dingtalk.clientSecret || !cfg.dingtalk.processCodes?.length)
        return {ok:false, error:'请先配置钉钉应用和审批模板 ProcessCode'};
      this.activeConnToken = connToken;
      this.setStatus('手动同步');
      return {ok:true, connToken, status:this.getStatus()};
    }
    // 复用线上已发布应用时，默认绝不连 Stream WebSocket，避免抢线上事件
    if (mode === 'polling') {
      return this.startPollingOnly(connToken);
    }
    const { clientId, clientSecret, processCodes } = cfg.dingtalk || {};
    if (!clientId || !clientSecret) {
      this.setStatus('未配置', '请先在「设置」填写 ClientId 与 ClientSecret');
      return { ok: false, error: '请先填写钉钉 ClientId 与 ClientSecret' };
    }
    const cleanCodes = (Array.isArray(processCodes) ? processCodes : []).map((s) => String(s).trim()).filter(Boolean);
    if (cleanCodes.length === 0) {
      this.setStatus('未配置', '请先填写指定工单模板 ProcessCode');
      return { ok: false, error: '请先在「设置 → 钉钉 OA」填写指定工单模板的 ProcessCode' };
    }

    this.setStatus('连接中');
    try {
      const accessToken = await this.getAccessToken();
      if (this.activeConnToken !== connToken || this.authEpoch !== connectEpoch) {
        return { ok: false, connToken, error: '连接会话已变更' };
      }
      const openRes = await this.request(`${this.apiBase}/v1.0/gateway/connections/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': accessToken,
        },
        body: JSON.stringify({
          clientId,
          clientSecret,
          subscriptions: [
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
        return { ok: false, connToken, error: msg };
      }
      const { endpoint, ticket } = await openRes.json();
      if (this.activeConnToken !== connToken || this.authEpoch !== connectEpoch) {
        return { ok: false, connToken, error: '连接会话已变更' };
      }
      const wsUrl = `${endpoint}?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws || this.activeConnToken !== connToken) {
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
        this.reconnectAttempt = 0;
        // 纯 Stream 实时推送模式：绝不启动后台定时轮询、绝不在重连时全量扫模板，平时 0 API 消耗
        this.stopPolling();
        this.setStatus('已连接');
        notifyMacOS('DevDesk AI', '钉钉 OA Stream 纯推送已连接（0 定时轮询）');
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws || this.activeConnToken !== connToken) return;
        this.handleMessage(ws, String(event.data || '')).catch((err) => {
          console.error('[dingtalk] Stream 消息处理异常：', err?.message || err);
        });
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws || this.activeConnToken !== connToken) return;
        this.setStatus('连接异常', 'WebSocket 通信失败');
      });

      ws.addEventListener('close', () => {
        if (this.ws === ws && this.activeConnToken === connToken) {
          this.ws = null;
          this.stopPolling();
          if (!this.manualDisconnect) {
            this.setStatus('重连中');
            this.scheduleReconnect();
          }
        }
      });

      return { ok: true, connToken, status: this.getStatus() };
    } catch (err) {
      if (this.activeConnToken === connToken) {
        this.setStatus('连接失败', err.message || String(err));
      }
      return { ok: false, connToken, statusCode:err.statusCode, error: err.message || String(err) };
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

    // 仅处理已显式配置在 ProcessCode 白名单内的 OA 审批事件，非白名单或非本人新单直接零 API 丢弃
    if (eventType === 'bpms_task_change' || eventType === 'bpms_instance_change') {
      const instanceId = String(inner.processInstanceId || payload.processInstanceId || '').trim();
      const processCode = String(inner.processCode || payload.processCode || '').trim();
      const dtCfg = this.getConfig().dingtalk || {};
      const allowedCodes = (dtCfg.processCodes || []).map((s) => String(s).trim()).filter(Boolean);
      if (!instanceId || allowedCodes.length === 0) return;
      if (processCode && !allowedCodes.includes(processCode)) return;
      const existingTask = this.getTasks().find((t) => t.externalId === instanceId);
      const onlyMine = dtCfg.onlyMyPendingTask !== false;
      const myUid = String(dtCfg.approverUserId || '').trim();
      const eventStaffId = String(inner.staffId || payload.staffId || '').trim();
      if (
        eventType === 'bpms_task_change' &&
        !existingTask &&
        onlyMine &&
        myUid &&
        eventStaffId &&
        eventStaffId !== myUid
      ) {
        return;
      }
      delete this.progress().expires[instanceId];
      const epoch = this.authEpoch;
      await this.syncInstanceById(instanceId, { expectedProcessCode: processCode }).catch(() => {
        if (this.authEpoch === epoch && this.budget.status().remaining === 0) {
          const progress = this.progress();
          progress.events[instanceId] = processCode;
          this.saveProgress(progress);
        }
      });
    }
  }
}
