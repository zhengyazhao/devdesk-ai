import { readTaskboard } from './sprint-style.mjs';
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
let cachedAzAccessToken = { token: '', expiresAt: 0 };
let inFlightAzTokenPromise = null;

function clearCachedAzAccessToken() {
  cachedAzAccessToken = { token: '', expiresAt: 0 };
  inFlightAzTokenPromise = null;
}

async function getCachedAzureAccessToken() {
  if (cachedAzAccessToken.token && Date.now() < cachedAzAccessToken.expiresAt) {
    return cachedAzAccessToken.token;
  }
  if (inFlightAzTokenPromise) {
    return inFlightAzTokenPromise;
  }
  inFlightAzTokenPromise = (async () => {
    try {
      const acct = await checkAzureAccount();
      if (acct.accessToken) {
        cachedAzAccessToken = {
          token: acct.accessToken,
          expiresAt: Date.now() + 4 * 60_000,
        };
        return acct.accessToken;
      }
      return '';
    } finally {
      inFlightAzTokenPromise = null;
    }
  })();
  return inFlightAzTokenPromise;
}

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
  if (accessToken && safeOrg && safeProj && !isMockTempAz() && !getSafeTestAzureApiBase()) {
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

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&hellip;/gi, '…')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function stripHtml(html) {
  const withoutScripts = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(withoutScripts)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const DEV_AZURE_ATTACHMENT_PATH_RE = /^\/[^/]+(?:\/[^/]+)?\/_apis\/wit\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const VSO_ATTACHMENT_PATH_RE = /^(?:\/DefaultCollection)?(?:\/[^/]+)?\/_apis\/wit\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
const IMAGE_FILENAME_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const MAX_AZURE_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_INLINE_DATA_URI_LEN = 2 * 1024 * 1024;

// 仅允许本地回环 HTTP 地址作为测试沙箱 API 基址，杜绝恶意环境变量诱导本机外发真实 Bearer Token
export function getSafeTestAzureApiBase() {
  const raw = String(process.env.DEVDESK_AZURE_API_BASE || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== 'http:' ||
      (host !== '127.0.0.1' && host !== 'localhost') ||
      parsed.username ||
      parsed.password ||
      (parsed.pathname && parsed.pathname !== '/') ||
      parsed.search ||
      parsed.hash
    ) {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function extractCanonicalAzureOrgName(orgUrl) {
  const raw = String(orgUrl || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === 'dev.azure.com') {
      const seg = parsed.pathname.split('/').filter(Boolean)[0] || '';
      return seg.toLowerCase();
    }
    if (host.endsWith('.visualstudio.com') && host.length > '.visualstudio.com'.length) {
      return host.slice(0, -'.visualstudio.com'.length).toLowerCase();
    }
    const testBase = getSafeTestAzureApiBase();
    if (testBase && parsed.origin === testBase) {
      const seg = parsed.pathname.split('/').filter(Boolean)[0] || '';
      return seg ? `test:${parsed.origin}/${seg.toLowerCase()}` : '';
    }
  } catch {
    // ignore
  }
  return '';
}

function getEffectiveAzureApiOrgUrl(effectiveOrg) {
  const testBase = getSafeTestAzureApiBase();
  if (testBase) {
    const orgName = extractCanonicalAzureOrgName(effectiveOrg) || 'mock-org';
    const cleanSeg = orgName.startsWith('test:') ? orgName.split('/').pop() : orgName;
    return `${testBase}/${cleanSeg}`;
  }
  return String(effectiveOrg || '').replace(/\/+$/, '');
}

// 校验并规范化 Azure DevOps 工作项图片附件 URL（严格限定同组织 + 锚定前缀段数 + 拒绝编码斜杠穿越，杜绝跨租户或 SSRF 泄露令牌）
export function normalizeAzureAttachmentUrl(rawSrc, allowedOrgs = []) {
  const cleanSrc = String(rawSrc || '').trim();
  if (!cleanSrc) return null;

  if (cleanSrc.startsWith('data:image/')) {
    if (cleanSrc.length <= MAX_INLINE_DATA_URI_LEN && RASTER_DATA_URI_RE.test(cleanSrc)) {
      return { url: cleanSrc, guid: '', fileName: 'inline-image.png', isDataUri: true };
    }
    return null;
  }

  const orgCandidates = (Array.isArray(allowedOrgs) ? allowedOrgs : [allowedOrgs])
    .map((o) => String(o || '').trim())
    .filter(Boolean);
  const allowedOrgKeys = new Set(orgCandidates.map(extractCanonicalAzureOrgName).filter(Boolean));
  const testBase = getSafeTestAzureApiBase();
  if (testBase) {
    for (const o of orgCandidates) {
      const k = extractCanonicalAzureOrgName(o);
      if (k && !k.startsWith('test:')) {
        allowedOrgKeys.add(`test:${testBase}/${k}`);
      }
    }
  }

  let parsed;
  try {
    const baseForRelative = orgCandidates[0] ? getEffectiveAzureApiOrgUrl(orgCandidates[0]) : undefined;
    parsed = cleanSrc.startsWith('/') && baseForRelative ? new URL(cleanSrc, baseForRelative) : new URL(cleanSrc);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (/%2f|%5c|%2e/i.test(parsed.pathname) || parsed.pathname.includes('\\')) return null;
  if (parsed.pathname.split('/').some((seg) => seg === '.' || seg === '..')) return null;

  const isTestOrigin = Boolean(testBase && parsed.origin === testBase);
  if (!isTestOrigin && parsed.protocol !== 'https:') return null;

  const targetOrgKey = extractCanonicalAzureOrgName(parsed.href);
  if (!targetOrgKey || (allowedOrgKeys.size > 0 && !allowedOrgKeys.has(targetOrgKey))) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isVsoHost = !isTestOrigin && host.endsWith('.visualstudio.com');
  const pathMatch = parsed.pathname.match(isVsoHost ? VSO_ATTACHMENT_PATH_RE : DEV_AZURE_ATTACHMENT_PATH_RE);
  if (!pathMatch) return null;
  const guid = pathMatch[1].toLowerCase();
  const rawFileName = parsed.searchParams.get('fileName') || '';
  const cleanFileName = path.basename(rawFileName.trim()) || `attachment-${guid.slice(0, 8)}.png`;

  // 若配置了合法本地回环测试沙箱基址，将目标地址映射到回环沙箱发请求；真实环境仅保留干净 api-version=7.1
  let upstreamOriginAndPath = `${parsed.origin}${parsed.pathname}`;
  if (testBase && !isTestOrigin) {
    upstreamOriginAndPath = `${testBase}${parsed.pathname.startsWith(`/${targetOrgKey}/`) ? parsed.pathname : `/${targetOrgKey}${parsed.pathname}`}`;
  }
  const normalized = new URL(upstreamOriginAndPath);
  if (rawFileName) {
    normalized.searchParams.set('fileName', cleanFileName);
  }
  normalized.searchParams.set('api-version', '7.1');

  return {
    url: normalized.toString(),
    guid,
    fileName: cleanFileName,
    isDataUri: false,
  };
}

function parseHtmlToRichBlocks(html, effectiveOrg) {
  const raw = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');
  if (!raw.trim()) return { blocks: [], plainText: '', inlineGuids: new Set() };

  const blocks = [];
  const plainParts = [];
  const inlineGuids = new Set();
  let textBuf = '';

  const flushText = () => {
    const cleaned = textBuf
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    textBuf = '';
    if (cleaned) {
      blocks.push({ type: 'text', text: cleaned });
      plainParts.push(cleaned);
    }
  };

  const tokenRe = /<img\b[^>]*>|<br\s*\/?>|<li\b[^>]*>|<\/?(?:p|div|li|tr|h[1-6]|blockquote|pre|ul|ol|table)\b[^>]*>|<[^>]+>/gi;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      textBuf += decodeHtmlEntities(raw.slice(lastIndex, match.index));
    }
    const tag = match[0];
    if (/^<img\b/i.test(tag)) {
      const srcMatch = tag.match(/(?:^|[\s"'/])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i);
      const altMatch = tag.match(/(?:^|[\s"'/])alt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const rawSrc = decodeHtmlEntities(srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : '');
      const rawAlt = decodeHtmlEntities(altMatch ? (altMatch[1] ?? altMatch[2] ?? '') : '').trim();
      const norm = normalizeAzureAttachmentUrl(rawSrc, [effectiveOrg]);
      if (norm) {
        flushText();
        if (norm.guid) inlineGuids.add(norm.guid);
        blocks.push({
          type: 'image',
          url: norm.url,
          name: rawAlt || norm.fileName,
          guid: norm.guid || '',
        });
      }
    } else if (/^<br\b/i.test(tag)) {
      textBuf += '\n';
    } else if (/^<li\b/i.test(tag)) {
      if (textBuf && !textBuf.endsWith('\n')) textBuf += '\n';
      textBuf += '• ';
    } else if (/^<\/?(?:p|div|li|tr|h[1-6]|blockquote|pre|ul|ol|table)\b/i.test(tag)) {
      if (textBuf && !textBuf.endsWith('\n')) textBuf += '\n';
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < raw.length) {
    textBuf += decodeHtmlEntities(raw.slice(lastIndex));
  }
  flushText();

  return {
    blocks,
    plainText: plainParts.join('\n\n').trim(),
    inlineGuids,
  };
}

export function extractAzureWorkItemRichContent(wi, effectiveOrg) {
  const f = wi?.fields || {};
  const sections = [
    { label: '', html: f['System.Description'] || '' },
    { label: '重现步骤', html: f['Microsoft.VSTS.TCM.ReproSteps'] || '' },
    { label: '验收标准', html: f['Microsoft.VSTS.Common.AcceptanceCriteria'] || '' },
  ];

  const contentBlocks = [];
  const plainSections = [];
  const inlineGuids = new Set();
  const nonEmptyCount = sections.filter((s) => String(s.html || '').trim()).length;

  for (const sec of sections) {
    if (!String(sec.html || '').trim()) continue;
    const parsed = parseHtmlToRichBlocks(sec.html, effectiveOrg);
    if (parsed.blocks.length === 0) continue;
    for (const g of parsed.inlineGuids) inlineGuids.add(g);

    const needHeading = Boolean(sec.label && (nonEmptyCount > 1 || sec.label === '重现步骤'));
    if (needHeading) {
      if (parsed.blocks[0]?.type === 'text') {
        parsed.blocks[0] = {
          type: 'text',
          text: `${sec.label}\n${parsed.blocks[0].text}`,
        };
      } else {
        contentBlocks.push({ type: 'text', text: sec.label });
      }
      plainSections.push(parsed.plainText ? `${sec.label}\n${parsed.plainText}` : sec.label);
    } else if (parsed.plainText) {
      plainSections.push(parsed.plainText);
    }
    contentBlocks.push(...parsed.blocks);
  }

  // 解析工作项关联的独立图片附件（自动按 GUID 去重，避免正文中粘贴过的截图在底部重复出现）
  const attachments = [];
  const seenAttachmentUrls = new Set();
  const rels = Array.isArray(wi?.relations) ? wi.relations : [];
  for (const rel of rels) {
    if (String(rel?.rel || '') !== 'AttachedFile') continue;
    const attrName = String(rel?.attributes?.name || '').trim();
    if (attrName && !IMAGE_FILENAME_RE.test(attrName)) continue;
    const rawRelUrl = attrName && rel?.url && !String(rel.url).includes('fileName=')
      ? `${rel.url}${String(rel.url).includes('?') ? '&' : '?'}fileName=${encodeURIComponent(attrName)}`
      : String(rel?.url || '');
    const norm = normalizeAzureAttachmentUrl(rawRelUrl, [effectiveOrg]);
    if (!norm) continue;
    if (norm.guid && inlineGuids.has(norm.guid)) continue;
    const dedupeKey = norm.guid || norm.url;
    if (seenAttachmentUrls.has(dedupeKey)) continue;
    seenAttachmentUrls.add(dedupeKey);
    attachments.push({
      url: norm.url,
      name: attrName ? path.basename(attrName) : norm.fileName,
      guid: norm.guid || '',
    });
  }

  return {
    richSections: sections.filter(sec => String(sec.html || '').trim()).map(({ label, html }) => ({ label, source: String(html) })),
    plainText: plainSections.join('\n\n').trim(),
    contentBlocks,
    attachments,
  };
}

export function detectRasterImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF87a / GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  // BMP: 42 4D ("BM") 且长度至少含 DIB 头
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  return '';
}

// 通过本机 az 登录态 Bearer Token 安全代理读取当前组织下的 Azure 工作项图片附件（防 SSRF / 跨组织越权 / SVG XSS）
export async function fetchAzureAttachmentImage({ rawUrl, allowedOrgs = [] } = {}) {
  const cleanOrgs = (Array.isArray(allowedOrgs) ? allowedOrgs : [allowedOrgs])
    .map((o) => String(o || '').trim())
    .filter(Boolean);
  if (cleanOrgs.length === 0) {
    const defs = await readAzureDefaults().catch(() => ({ organization: '' }));
    if (defs.organization) cleanOrgs.push(defs.organization);
  }
  if (cleanOrgs.length === 0) {
    throw createHttpError('当前尚未关联 Azure DevOps 组织，无法读取工作项图片', 403);
  }

  const normalized = normalizeAzureAttachmentUrl(rawUrl, cleanOrgs);
  if (!normalized || normalized.isDataUri) {
    throw createHttpError('拒绝加载非当前 Azure DevOps 组织的工作项附件地址', 403);
  }

  const accessToken = await getCachedAzureAccessToken();
  if (!accessToken) {
    throw createHttpError('Azure 登录已失效或未获取到访问令牌，请重新登录 Azure DevOps', 401);
  }

  const res = await fetch(normalized.url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'image/*, application/octet-stream;q=0.9',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });

  if (res.status >= 300 && res.status < 400) {
    throw createHttpError('Azure 附件接口返回异常重定向，已拒绝跨源转发令牌', 502);
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      clearCachedAzAccessToken();
    }
    throw createHttpError(`读取 Azure 附件图片失败（HTTP ${res.status}）`, res.status === 404 ? 404 : 502);
  }

  const chunks = [];
  let total = 0;
  if (res.body) {
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_AZURE_IMAGE_BYTES) {
        throw createHttpError('Azure 附件图片超过 15MB 安全上限', 413);
      }
      chunks.push(buf);
    }
  }
  const buffer = Buffer.concat(chunks, total);
  const mime = detectRasterImageMime(buffer);
  if (!mime) {
    throw createHttpError('附件内容不是受支持的光栅图片格式（仅允许 PNG/JPEG/GIF/WEBP/BMP）', 415);
  }

  return {
    buffer,
    mime,
    fileName: normalized.fileName,
  };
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
  if (!accessToken || isMockTempAz() || getSafeTestAzureApiBase()) return [];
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
  if (accessToken && !isMockTempAz() && !getSafeTestAzureApiBase()) {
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
    clearCachedAzAccessToken();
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
  clearCachedAzAccessToken();
  return {
    ok: true,
    status: await getAzureStatus(),
  };
}

let directory;
let boardAuth;
export function invalidateBoard() {
  directory = boardAuth = null;
}

export async function boardAccount() {
  if (isMockTempAz() || getSafeTestAzureApiBase()) return checkAzureAccount();
  const base = getAzureConfigDir();
  const stamp = ['azureProfile.json', 'msal_token_cache.json', 'msal_token_cache.bin']
    .map(file => fs.statSync(path.join(base, file), {throwIfNoEntry:false})?.mtimeMs).join('/');
  if (boardAuth?.stamp === stamp && boardAuth.until > Date.now()) return boardAuth.promise;
  const promise = checkAzureAccount();
  boardAuth = { stamp, promise, until:Date.now() + 30000 };
  const account = await promise;
  if (!account.accessToken && boardAuth?.promise === promise) boardAuth = null;
  return account;
}

// 只读同步 Azure DevOps 指定或当前迭代完整看板（全量时间线 + PBI + Task + 父子关系 + 真实自定义列）
export async function fetchAzureSprintBoard({ account: checkedAccount, team = '', organization = '', project = '', iterationId = '' } = {}) {
  const cleanIterationId = validateAzureIterationId(iterationId);
  const cleanExplicitOrg = validateAzureOrganization(String(organization || '').trim());
  const cleanExplicitProj = validateAzureProject(String(project || '').trim());
  // A configured board needs only the current token, not organization/project discovery.
  const configured = cleanExplicitOrg && cleanExplicitProj && !isMockTempAz();
  const account = configured ? (checkedAccount || await boardAccount()) : null;
  const status = account || await getAzureStatus({ fallbackOrg: cleanExplicitOrg, fallbackProject: cleanExplicitProj });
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

  if (!account?.accessToken) await ensureAzureDevopsExtension();
  const acct = account || await checkAzureAccount();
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

  const direct = acct.accessToken && !isMockTempAz() && !getSafeTestAzureApiBase();
  const work = [effectiveOrg, encodeURIComponent(effectiveProject), encodeURIComponent(effectiveTeam), '_apis/work/'].join('/');
  async function boardQuery(resource, key, args, options) {
    if (direct) {
      try {
        const response = await fetch(work + resource, {
          headers: { Authorization: 'Bearer ' + acct.accessToken, Accept: 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(8000),
        });
        if (response.ok) {
          const data = await response.json();
          if (Array.isArray(data?.[key])) {
            return { stdout: JSON.stringify(resource.startsWith('teamsettings/iterations?') ? data.value : data) };
          }
        }
      } catch { /* Unsupported or older deployment. Fall back to the existing CLI. */ }
      await ensureAzureDevopsExtension();
    }
    return runAz(args, options);
  }

  try {
    // 1) 一次性拉取团队全部迭代时间线（含 past / current / future），支持前后迭代切换
    const scope = JSON.stringify([acct.user, effectiveOrg, effectiveProject, effectiveTeam]);
    const reusable = direct && acct.user && !getSafeTestAzureApiBase() && cleanIterationId;
    const cached = reusable && directory?.scope === scope && directory.until > Date.now()
      && directory.list.some(it => it.id === cleanIterationId);
    const { stdout: iterOut } = cached ? {} : await boardQuery('teamsettings/iterations?api-version=7.1', 'value',
      [
        'boards', 'iteration', 'team', 'list',
        '--organization', effectiveOrg,
        '--project', effectiveProject,
        '--team', effectiveTeam,
        '-o', 'json',
      ],
      { timeout: 25_000 }
    );
    const parsedIters = cached ? directory.list : JSON.parse(iterOut || '[]');
    if (!cached && direct && acct.user && Array.isArray(parsedIters) && !getSafeTestAzureApiBase()) {
      directory = { scope, list:parsedIters, until:Date.now() + 180000 };
    }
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
    const styles = isMockTempAz() || getSafeTestAzureApiBase() ? null : readTaskboard(sprint, acct.accessToken);
    const [colsRes, wiColsRes, relationsResult] = await Promise.allSettled([
      boardQuery('taskboardcolumns?api-version=6.0-preview', 'columns',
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
      boardQuery(`taskboardworkitems/${encodeURIComponent(targetId)}?api-version=6.0-preview`, 'value',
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
      boardQuery(`teamsettings/iterations/${encodeURIComponent(targetId)}/workitems?api-version=7.1`, 'workItemRelations',
        [
          'boards', 'iteration', 'team', 'list-work-items',
          '--organization', effectiveOrg,
          '--project', effectiveProject,
          '--team', effectiveTeam,
          '--id', targetId,
          '-o', 'json',
        ],
        { timeout: 25_000, maxBuffer: 5 * 1024 * 1024 }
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
    if (relationsResult.status === 'rejected') throw relationsResult.reason;
    const relOut = relationsResult.value.stdout;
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

    // 3) 分批拉取完整字段（有访问令牌时优先走 WIT Batch REST $expand=Relations 一次性取回 Description / Bug ReproSteps / AcceptanceCriteria 及图片附件，失败或 CLI Mock 环境自动回退 az boards query）
    const safeTestApiBase = getSafeTestAzureApiBase();
    const useRestBatch = Boolean(
      acct.accessToken && (safeTestApiBase || !isMockTempAz())
    );
    const apiOrgBase = getEffectiveAzureApiOrgUrl(effectiveOrg);
    const loadBatch = async (chunk) => {
      if (useRestBatch && apiOrgBase) {
        try {
          const restUrl = `${apiOrgBase}/${encodeURIComponent(effectiveProject)}/_apis/wit/workitems?ids=${chunk.join(',')}&$expand=Relations&api-version=7.1`;
          const restRes = await fetch(restUrl, {
            headers: {
              Authorization: `Bearer ${acct.accessToken}`,
              Accept: 'application/json',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(20_000),
          });
          if (restRes.ok) {
            const restJson = await restRes.json();
            if (Array.isArray(restJson?.value)) {
              return restJson.value;
            }
          }
        } catch {
          // 平滑回退 CLI WIQL 查询
        }
      }
      const wiql = [
        'SELECT [System.Id], [System.Title], [System.WorkItemType], [System.State], [System.AssignedTo], [System.CreatedBy], [Microsoft.VSTS.Scheduling.Effort], [Microsoft.VSTS.Scheduling.RemainingWork], [System.Description], [System.Tags]',
        'FROM WorkItems',
        `WHERE [System.Id] IN (${chunk.join(',')})`,
      ].join(' ');
      const { stdout: qOut } = await runAz(
        ['boards', 'query', '--organization', effectiveOrg, '--project', effectiveProject, '--wiql', wiql, '-o', 'json'],
        { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 }
      );
      const batch = JSON.parse(qOut || '[]');
      if (!Array.isArray(batch)) throw new Error('未获取到完整的工作项列表');
      return batch;
    };
    const rawItems = [];
    const batchSize = direct ? 100 : 60;
    for (let start = 0; start < ids.length; start += batchSize * 3) {
      const group = ids.slice(start, start + batchSize * 3);
      const jobs = [];
      for (let i = 0; i < group.length; i += batchSize) jobs.push(loadBatch(group.slice(i, i + batchSize)));
      rawItems.push(...(await Promise.all(jobs)).flat());
    }

    const titleById = new Map();
    for (const wi of rawItems) {
      titleById.set(Number(wi.id), String(wi.fields?.['System.Title'] || ''));
    }

    const board = await styles;
    sprint.stylesAvailable = Boolean(board?.hasStyles);
    sprint.stateColors = board?.stateColors || {};
    sprint.orderAvailable = Boolean(board?.order.size);
    const fallbackOrder = new Map(ids.map((id, i) => [id, i]));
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
      const rich = extractAzureWorkItemRichContent(wi, effectiveOrg);
      const descText = rich.plainText;
      const parentId = parentMap.get(wiId) || null;
      const parentTitle = parentId ? (titleById.get(parentId) || '') : '';
      const orgUrl = String(effectiveOrg || '').replace(/\/$/, '');
      const proj = encodeURIComponent(effectiveProject || '');
      const webUrl = orgUrl && proj ? `${orgUrl}/${proj}/_workitems/edit/${wiId}` : '';
      const fallbackSummary = `${shortType} · 状态：${azureState} · 负责人：${assignee}${parentTitle ? `\n所属需求：${parentTitle}` : ''}`;

      return {
        id: `AZ-${wiId}`,
        azureWorkItemId: wiId,
        sprintOrder: board?.order.get(wiId) ?? ((board?.order.size || 0) + fallbackOrder.get(wiId)),
        assigneeId: f['System.AssignedTo']?.id || '',
        assigneeColor: board?.colorFor(wiId, f['System.AssignedTo']) || '',
        effort: f['Microsoft.VSTS.Scheduling.Effort'] ?? null,
        remainingWork: f['Microsoft.VSTS.Scheduling.RemainingWork'] ?? null,
        hasDescription: Boolean(descText),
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
        summary: descText || fallbackSummary,
        richSections: rich.richSections,
        contentBlocks: rich.contentBlocks,
        attachments: rich.attachments,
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

function safeDecodeUriPart(part) {
  const s = String(part || '').trim();
  if (!s) return '';
  try {
    return decodeURIComponent(s).trim();
  } catch {
    return s;
  }
}

function stripTrailingGitExt(name) {
  const s = String(name || '').trim();
  return s.replace(/\.git$/i, '').trim();
}

function validateAzureRepositoryName(repo) {
  const s = String(repo || '').trim();
  if (!s || s.startsWith('-') || CONTROL_CHAR_RE.test(s) || s.includes('/') || s.includes('\\')) {
    return '';
  }
  return s;
}

// 从 Git 远端地址精确解析 Azure DevOps { organization, project, repository }（兼容 HTTPS 编码中文项目名、SSH v3、visualstudio.com 及 git worktree）
export function parseAzureGitRemoteUrl(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw || CONTROL_CHAR_RE.test(raw)) return null;

  const buildValidated = (org, proj, repo) => {
    const cleanOrg = tryValidateAzureOrg(org);
    const cleanRepo = validateAzureRepositoryName(stripTrailingGitExt(safeDecodeUriPart(repo)));
    const decodedProj = safeDecodeUriPart(proj) || cleanRepo;
    const cleanProj = tryValidateAzureProj(decodedProj);
    if (!cleanOrg || !cleanProj || !cleanRepo) return null;
    return {
      organization: cleanOrg,
      project: cleanProj,
      repository: cleanRepo,
    };
  };

  // 1) SSH v3: git@ssh.dev.azure.com:v3/{org}/{project}/{repo}(.git) 或 ssh://git@ssh.dev.azure.com(:22)/v3/{org}/{project}/{repo}
  const sshDevMatch = raw.match(
    /^(?:ssh:\/\/)?(?:[^@/\s]+@)?ssh\.dev\.azure\.com(?::\d+)?[:/]v3\/([^/]+)\/([^/]+)\/([^/?#]+?)(?:\.git)?\/?$/i
  );
  if (sshDevMatch) {
    const orgSeg = safeDecodeUriPart(sshDevMatch[1]);
    return orgSeg ? buildValidated(`https://dev.azure.com/${encodeURIComponent(orgSeg)}`, sshDevMatch[2], sshDevMatch[3]) : null;
  }

  // 2) SSH visualstudio.com:
  //    (a) {org}@vs-ssh.visualstudio.com:v3/{org}/{project}/{repo}
  //    (b) ssh://{org}@vs-ssh.visualstudio.com:22/(DefaultCollection/)?{project}/_ssh/{repo}
  const sshVsoV3 = raw.match(
    /^(?:ssh:\/\/)?(?:[^@/\s]+@)?vs-ssh\.visualstudio\.com(?::\d+)?[:/]v3\/([^/]+)\/([^/]+)\/([^/?#]+?)(?:\.git)?\/?$/i
  );
  if (sshVsoV3) {
    const orgSeg = safeDecodeUriPart(sshVsoV3[1]);
    return orgSeg && /^[A-Za-z0-9-]+$/.test(orgSeg)
      ? buildValidated(`https://${orgSeg}.visualstudio.com`, sshVsoV3[2], sshVsoV3[3])
      : null;
  }
  const sshVsoLegacy = raw.match(
    /^(?:ssh:\/\/)?([^@/\s]+)@(?:vs-ssh\.visualstudio\.com|([A-Za-z0-9-]+)\.visualstudio\.com)(?::\d+)?[:/](?:DefaultCollection\/)?(?:([^/]+)\/)?_ssh\/([^/?#]+?)(?:\.git)?\/?$/i
  );
  if (sshVsoLegacy) {
    const orgSeg = safeDecodeUriPart(sshVsoLegacy[2] || sshVsoLegacy[1]);
    return orgSeg && /^[A-Za-z0-9-]+$/.test(orgSeg)
      ? buildValidated(`https://${orgSeg}.visualstudio.com`, sshVsoLegacy[3] || sshVsoLegacy[4], sshVsoLegacy[4])
      : null;
  }

  // 3) HTTPS: https://(user@)?dev.azure.com/{org}/({project}/)?_git/{repo}
  //    以及 https://{org}.visualstudio.com/(DefaultCollection/)?({project}/)?_git/{repo}
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const segs = parsed.pathname.split('/').filter(Boolean);

  if (host === 'dev.azure.com') {
    const gitIdx = segs.findIndex((s) => s.toLowerCase() === '_git');
    if (gitIdx >= 1 && segs[gitIdx + 1]) {
      const orgSeg = safeDecodeUriPart(segs[0]);
      const projSeg = gitIdx >= 2 ? segs[gitIdx - 1] : segs[gitIdx + 1];
      const repoSeg = segs[gitIdx + 1];
      return orgSeg ? buildValidated(`https://dev.azure.com/${encodeURIComponent(orgSeg)}`, projSeg, repoSeg) : null;
    }
  } else if (host.endsWith('.visualstudio.com') && host.length > '.visualstudio.com'.length) {
    const trimmed = segs[0]?.toLowerCase() === 'defaultcollection' ? segs.slice(1) : segs;
    const gitIdx = trimmed.findIndex((s) => s.toLowerCase() === '_git');
    if (gitIdx >= 0 && trimmed[gitIdx + 1]) {
      const projSeg = gitIdx >= 1 ? trimmed[gitIdx - 1] : trimmed[gitIdx + 1];
      const repoSeg = trimmed[gitIdx + 1];
      return buildValidated(`https://${host}`, projSeg, repoSeg);
    }
  }
  return null;
}

async function detectGitOriginUrl(repoPath) {
  if (!repoPath) return '';
  for (const gitArgs of [
    ['remote', 'get-url', '--push', 'origin'],
    ['remote', 'get-url', 'origin'],
  ]) {
    try {
      const { stdout } = await execFileAsync('git', gitArgs, { cwd: repoPath, timeout: 5_000 });
      const firstLine = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (firstLine) return firstLine;
    } catch {
      // try next
    }
  }
  return '';
}

function validateAzureBranchRef(branch, label) {
  const s = String(branch || '').trim();
  if (!s || s.startsWith('-') || CONTROL_CHAR_RE.test(s)) {
    throw new Error(`非法${label}名称`);
  }
  return s;
}

function safeAzTextArg(val, fallback = '') {
  const raw = String(val || fallback || '');
  // 防止以 "-" 开头的 Markdown 列表描述被 az CLI (Python argparse) 误判为命令行 flag
  return raw.startsWith('-') ? `\n${raw}` : raw;
}

// Reusing a source branch also updates every active PR attached to it.
// Check Azure before pushing, including revisions of tasks created by older clients.
export async function checkAiPrDestination(repoPath, remoteUrl, sourceBranch) {
  const remote = parseAzureGitRemoteUrl(remoteUrl);
  if (!remote) throw new Error('无法确认 Azure PR 仓库');
  await ensureAzureDevopsExtension();
  const { stdout } = await runAz([
    'repos', 'pr', 'list', '--organization', remote.organization,
    '--project', remote.project, '--repository', remote.repository,
    '--source-branch', validateAzureBranchRef(sourceBranch, '源分支'),
    '--status', 'active', '-o', 'json',
  ], { cwd: repoPath, timeout: 20_000, maxBuffer: 2 * 1024 * 1024 });
  const active = JSON.parse(stdout);
  if (!Array.isArray(active) || active.some(pr =>
    pr.targetRefName !== 'refs/heads/test' || pr.autoCompleteSetBy)) {
    throw new Error('该功能分支关联非 test 或自动合并的 PR，已停止推送，请人工核对');
  }
}

// 仅在真实授权的 Azure 仓库开发完成后调用，严禁自动 merge / complete
export async function createAzurePullRequest({
  repoPath,
  remoteUrl = '',
  fallbackOrganization = '',
  sourceBranch,
  targetBranch,
  title,
  description,
  workItemId,
}) {
  const cleanSourceBranch = validateAzureBranchRef(sourceBranch, '源分支');
  const cleanTargetBranch = validateAzureBranchRef(targetBranch, '目标分支');
  if (cleanTargetBranch !== 'test' || /^(?:refs\/heads\/)?(?:test|main|master)$/i.test(cleanSourceBranch)) {
    throw new Error('AI 仅允许从功能分支向 test 提交 PR，主干由人工操作');
  }
  const effectiveRemoteUrl = String(remoteUrl || '').trim() || (await detectGitOriginUrl(repoPath));
  const parsedRemote = parseAzureGitRemoteUrl(effectiveRemoteUrl);
  const effectiveOrg = parsedRemote?.organization || tryValidateAzureOrg(fallbackOrganization);
  const effectiveProject = parsedRemote?.project || '';
  const effectiveRepository = parsedRemote?.repository || '';
  const cleanWiId = workItemId && Number.isFinite(Number(workItemId)) && Number(workItemId) > 0
    ? String(Number(workItemId))
    : '';

  const buildPrArgs = ({ includeWorkItems = true, descOverride = '' } = {}) => {
    const args = ['repos', 'pr', 'create'];
    if (effectiveOrg) args.push('--organization', effectiveOrg);
    if (effectiveProject) args.push('--project', effectiveProject);
    if (effectiveRepository) args.push('--repository', effectiveRepository);
    args.push(
      '--source-branch',
      cleanSourceBranch,
      '--target-branch',
      cleanTargetBranch,
      '--title',
      safeAzTextArg(title, cleanSourceBranch),
      '--description',
      safeAzTextArg(descOverride || description || title, cleanSourceBranch),
      '--auto-complete',
      'false',
      '-o',
      'json'
    );
    if (includeWorkItems && cleanWiId) {
      args.push('--work-items', cleanWiId);
    }
    return args;
  };

  await ensureAzureDevopsExtension();

  const tryLookupExistingActivePr = async () => {
    const listArgs = ['repos', 'pr', 'list'];
    if (effectiveOrg) listArgs.push('--organization', effectiveOrg);
    if (effectiveProject) listArgs.push('--project', effectiveProject);
    if (effectiveRepository) listArgs.push('--repository', effectiveRepository);
    listArgs.push(
      '--source-branch',
      cleanSourceBranch,
      '--target-branch',
      cleanTargetBranch,
      '--status',
      'active',
      '-o',
      'json'
    );
    const { stdout: listOut } = await runAz(listArgs, {
      cwd: repoPath,
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const arr = JSON.parse(listOut || '[]');
    return Array.isArray(arr) && arr.length > 0 ? arr[0] : null;
  };

  const formatPrResult = (prObj, reused = false) => {
    if (prObj.autoCompleteSetBy || prObj.targetRefName !== 'refs/heads/test') {
      throw new Error('无法确认 PR 目标为 test 且关闭自动合并');
    }
    const prId = prObj.pullRequestId;
    const repoWebUrl = prObj.repository?.webUrl || '';
    const url = repoWebUrl ? `${repoWebUrl}/pullrequest/${prId}` : prObj.url || '';
    return {
      number: prId,
      title: prObj.title || title,
      status: 'Open',
      baseBranch: cleanTargetBranch,
      branch: cleanSourceBranch,
      url,
      isSimulated: false,
      ...(reused ? { reusedExisting: true } : {}),
    };
  };

  let stdout = '';
  try {
    ({ stdout } = await runAz(buildPrArgs({ includeWorkItems: true }), {
      cwd: repoPath,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    }));
  } catch (err) {
    const rawReason = stripAzWarnings(err?.stderr || err?.stdout || err?.message || '');
    // 同源分支已存在打开态 PR（二次修订推送后常见 TF401179）：自动查询并复用既有活跃 PR，避免把已推送的新提交误判为失败
    if (/TF401179|already exists/i.test(rawReason)) {
      const existingPr = await tryLookupExistingActivePr().catch(() => null);
      if (existingPr?.pullRequestId) {
        return formatPrResult(existingPr, true);
      }
    }
    // 当代码仓库所在 Azure Project 与看板工作项所在 Project 不同导致 --work-items 关联被拒时，自动降级为写入描述重试，避免卡死已推送分支的 PR 创建
    const isWorkItemLinkErr = Boolean(
      cleanWiId && /work[- ]?item|TF401232|TF401289|--work-items/i.test(rawReason)
    );
    if (isWorkItemLinkErr) {
      const baseDesc = String(description || title).trim();
      const fallbackDesc = baseDesc.includes(`#${cleanWiId}`)
        ? baseDesc
        : `${baseDesc}\n关联工作项：#${cleanWiId}`;
      try {
        ({ stdout } = await runAz(
          buildPrArgs({ includeWorkItems: false, descOverride: fallbackDesc }),
          {
            cwd: repoPath,
            timeout: 30_000,
            maxBuffer: 2 * 1024 * 1024,
          }
        ));
      } catch (retryErr) {
        const retryReason = stripAzWarnings(retryErr?.stderr || retryErr?.stdout || retryErr?.message || '创建 Azure PR 失败');
        if (/TF401179|already exists/i.test(retryReason)) {
          const existingPr = await tryLookupExistingActivePr().catch(() => null);
          if (existingPr?.pullRequestId) {
            return formatPrResult(existingPr, true);
          }
        }
        throw new Error(`创建 Azure PR 失败：${retryReason.slice(0, 320)}`);
      }
    } else {
      throw new Error(`创建 Azure PR 失败：${(rawReason || '未知错误').slice(0, 320)}`);
    }
  }

  return formatPrResult(JSON.parse(stdout), false);
}
