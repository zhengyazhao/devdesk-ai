import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, '../package.json');

const GITHUB_REPO = 'zhengyazhao/devdesk-ai';
const DEFAULT_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_DMG_BYTES = 200 * 1024 * 1024;
const ALLOWED_REDIRECT_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const SAFE_DMG_NAME_RE = /^[A-Za-z0-9._-]{1,120}\.dmg$/;

let cachedResult = null;
let cachedAt = 0;
let cachedApiKey = '';
let downloadInFlight = false;

export function getCurrentAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    return String(pkg?.version || '1.0.0').trim() || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function parseSemver(raw) {
  const s = String(raw || '').trim().replace(/^[vV]/, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || '',
    normalized: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ''}`,
  };
}

function comparePrerelease(preA, preB) {
  const partsA = preA.split('.');
  const partsB = preB.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const a = partsA[i];
    const b = partsB[i];
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      return Number(a) > Number(b) ? 1 : -1;
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return a > b ? 1 : -1;
  }
  return 0;
}

// 返回 1 (a > b), 0 (a == b 或含非法版本号), -1 (a < b)
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

export function isAllowedDmgDownloadUrl(rawUrl, { testLoopbackOrigin = '', expectedTag = '' } = {}) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.username || u.password) return false;
    const baseName = path.posix.basename(u.pathname);
    if (!SAFE_DMG_NAME_RE.test(baseName) || baseName.startsWith('.')) return false;

    if (testLoopbackOrigin) return u.origin === testLoopbackOrigin;
    if (u.origin !== 'https://github.com') return false;
    const prefix = `/${GITHUB_REPO}/releases/download/`;
    if (!u.pathname.startsWith(prefix)) return false;
    const rest = u.pathname.slice(prefix.length);
    const parts = rest.split('/');
    if (parts.length !== 2 || !parts[0] || !SAFE_DMG_NAME_RE.test(parts[1])) return false;
    if (expectedTag && decodeURIComponent(parts[0]) !== expectedTag) return false;
    return true;
  } catch {
    return false;
  }
}

function getEffectiveApiUrl(explicitApiUrl = '') {
  if (explicitApiUrl) return explicitApiUrl;
  const envUrl = String(process.env.DEVDESK_TEST_UPDATE_API_URL || '').trim();
  if (envUrl) {
    try {
      const parsed = new URL(envUrl);
      if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') {
        return envUrl;
      }
    } catch {
      // 忽略非法测试环境变量
    }
  }
  return DEFAULT_RELEASE_API;
}

function resolveLoopbackTestOrigin(apiUrl) {
  try {
    const u = new URL(apiUrl);
    if (u.protocol === 'http:' && u.hostname === '127.0.0.1') {
      return u.origin;
    }
  } catch {
    // ignore
  }
  return '';
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const HTML_TYPE = /^(?:text\/html|application\/xhtml\+xml)\b/i;

function lastHeaders(raw) {
  // 忽略代理 CONNECT 响应头，只读取最终响应。
  const block = raw.trim().split(/\r?\n\r?\n/).at(-1);
  const headers = new Headers();
  for (const line of block.split(/\r?\n/)) {
    const sep = line.indexOf(':');
    if (sep > 0) headers.append(line.slice(0, sep), line.slice(sep + 1).trim());
  }
  return headers;
}

// 只在本机直连失败时用系统 curl，HTTP 状态交给同一套逻辑判断。
async function requestRelease(url, { json = false, method = 'GET' } = {}) {
  const headers = { 'User-Agent': 'DevDesk-AI-Updater' };
  if (json) headers.Accept = 'application/vnd.github+json';
  try {
    const res = await fetch(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(6000) });
    if (json && res.ok) return { status: res.status, body: await res.text() };
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers: res.headers };
  } catch (err) {
    if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/curl') ||
        (json ? url !== DEFAULT_RELEASE_API : resolveLoopbackTestOrigin(url))) throw err;
    const args = [
      '-q', '--proto', '=https', '--max-redirs', '0', '-sS', '--max-time', '8',
      '-H', 'User-Agent: DevDesk-AI-Updater', '-w', '\n%{http_code}',
    ];
    if (json) args.push('-H', 'Accept: application/vnd.github+json');
    else args.push('-D', '-', '-o', '/dev/null');
    if (method === 'HEAD') args.push('-I');
    const { stdout } = await execFileAsync('/usr/bin/curl', [...args, url], {
      timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
    }).catch(() => { throw err; });
    const status = Number(stdout.slice(-3));
    const body = stdout.slice(0, -4);
    return json ? { status, body } : { status, headers: lastHeaders(body) };
  }
}

async function fetchReleaseViaWebRedirect(apiUrl) {
  const testLoopbackOrigin = resolveLoopbackTestOrigin(apiUrl);
  if (!testLoopbackOrigin && apiUrl !== DEFAULT_RELEASE_API) return null;

  const origin = testLoopbackOrigin || 'https://github.com';
  const releases = '/' + GITHUB_REPO + '/releases';
  const latest = origin + releases + '/latest';
  const probe = await requestRelease(latest);
  const location = probe.headers.get('location');
  if (!REDIRECT_CODES.has(probe.status) || !location) return null;
  const target = new URL(location, latest);
  if (target.origin !== origin || target.username || target.password) return null;

  const pathname = target.pathname.replace(/\/+$/, '');
  if (pathname === releases) return { notFound: true, data: null };
  const prefix = releases + '/tag/';
  if (!pathname.startsWith(prefix)) return null;
  const tag = decodeURIComponent(pathname.slice(prefix.length));
  const version = parseSemver(tag);
  if (!version || tag !== 'v' + version.normalized || version.prerelease) return null;

  const dmgUrl = origin + releases + '/download/' + tag + '/DevDesk-AI-' + version.normalized + '.dmg';
  if (!isAllowedDmgDownloadUrl(dmgUrl, { testLoopbackOrigin, expectedTag: tag })) return null;
  const data = { tag_name: tag, assets: [] };
  let url = dmgUrl;
  for (let hop = 0; hop < 5; hop++) {
    const { status, headers } = await requestRelease(url, { method: 'HEAD' });
    if (status === 404 && hop === 0) return { notFound: false, data };
    if (REDIRECT_CODES.has(status) && headers.get('location')) {
      url = new URL(headers.get('location'), url).href;
      validateDownloadHopUrl(url, { testLoopbackOrigin });
      continue;
    }
    if (status !== 200 || HTML_TYPE.test(headers.get('content-type'))) return null;
    const size = Number(headers.get('content-length'));
    if (headers.has('content-length') && (!Number.isSafeInteger(size) || size <= 0 || size > MAX_DMG_BYTES)) return null;
    // 下载前强制复查也可能遇到限流，同一资产不能丢掉 API 已提供的完整性信息。
    const known = cachedApiKey === apiUrl && cachedResult?.dmgUrl === dmgUrl ? cachedResult : null;
    data.assets.push({
      browser_download_url: dmgUrl,
      size: known?.dmgSize || size,
      digest: known?.dmgSha256 ? 'sha256:' + known.dmgSha256 : '',
    });
    return { notFound: false, data };
  }
  return null;
}

async function fetchReleaseJson(apiUrl) {
  const { status, body } = await requestRelease(apiUrl, { json: true });
  if (status === 404) return { notFound: true, data: null };
  if (status >= 200 && status < 300) return { notFound: false, data: JSON.parse(body) };
  if (status === 403 || status === 429) {
    const fallback = await fetchReleaseViaWebRedirect(apiUrl).catch(() => null);
    if (fallback) return fallback;
  }
  throw new Error('版本更新服务返回 HTTP ' + status);
}

// 脱敏对外展示的更新说明与错误文案，确保不泄露仓库标识或远端地址
function sanitizePublicNotes(rawBody) {
  return String(rawBody || '')
    .replace(/^.*Full Changelog.*https?:\/\/github\.com\/.*$/gim, '')
    .replace(/https?:\/\/(?:[a-z0-9-]+\.)?github(?:usercontent)?\.com[^\s)>\]"']*/gi, '')
    .replace(/github\.com/gi, '')
    .replace(/@?zhengyazhao(?:\/devdesk-ai)?/gi, '')
    .trim()
    .slice(0, 2000);
}

function sanitizePublicError(rawMessage) {
  const cleaned = String(rawMessage || '网络不可达')
    .replace(/https?:\/\/(?:[a-z0-9-]+\.)?github(?:usercontent)?\.com[^\s)>\]"']*/gi, '更新服务')
    .replace(/github\.com/gi, '更新服务')
    .replace(/GitHub\s*Release\s*接口/gi, '版本更新服务')
    .replace(/@?zhengyazhao(?:\/devdesk-ai)?/gi, '')
    .trim();
  return (cleaned || '网络不可达').slice(0, 140);
}

function toPublicUpdateInfo(internal) {
  const out = {
    ok: Boolean(internal.ok),
    currentVersion: internal.currentVersion,
    latestVersion: internal.latestVersion,
    hasUpdate: Boolean(internal.hasUpdate),
    noReleaseYet: Boolean(internal.noReleaseYet),
    hasDmg: Boolean(internal.dmgUrl),
    dmgName: internal.dmgName || '',
    dmgSize: Number(internal.dmgSize) > 0 ? Number(internal.dmgSize) : 0,
    notes: internal.notes || '',
    publishedAt: internal.publishedAt ?? null,
    checkedAt: internal.checkedAt,
    downloading: Boolean(internal.downloading),
  };
  if (internal.error) {
    out.error = internal.error;
  }
  return out;
}

async function inspectLatestReleaseInternal({ force = false, apiUrl = '' } = {}) {
  const currentVersion = getCurrentAppVersion();
  const targetApiUrl = getEffectiveApiUrl(apiUrl);
  const now = Date.now();

  if (!force && cachedResult && cachedApiKey === targetApiUrl && now - cachedAt < CACHE_TTL_MS) {
    const hasUpdate = cachedResult.noReleaseYet ? false : compareSemver(cachedResult.latestVersion, currentVersion) > 0;
    return { ...cachedResult, currentVersion, hasUpdate, downloading: downloadInFlight };
  }

  const checkedAt = new Date().toISOString();
  const testLoopbackOrigin = resolveLoopbackTestOrigin(targetApiUrl);

  try {
    const { notFound, data } = await fetchReleaseJson(targetApiUrl);
    if (notFound || !data || data.draft || data.prerelease) {
      const result = {
        ok: true,
        currentVersion,
        latestVersion: currentVersion,
        hasUpdate: false,
        noReleaseYet: true,
        dmgUrl: '',
        dmgName: '',
        dmgSize: 0,
        dmgSha256: '',
        notes: '',
        publishedAt: null,
        checkedAt,
      };
      cachedResult = result;
      cachedAt = now;
      cachedApiKey = targetApiUrl;
      return { ...result, downloading: downloadInFlight };
    }

    const parsedLatest = parseSemver(data.tag_name || data.name || '');
    if (!parsedLatest) {
      return {
        ok: false,
        currentVersion,
        latestVersion: currentVersion,
        hasUpdate: false,
        noReleaseYet: false,
        dmgUrl: '',
        dmgName: '',
        dmgSize: 0,
        dmgSha256: '',
        notes: '',
        publishedAt: null,
        checkedAt,
        downloading: downloadInFlight,
        error: '检查更新失败：远端版本号格式无效',
      };
    }
    const latestVersion = parsedLatest.normalized;
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

    const rawTagName = String(data.tag_name || '').trim();
    const assets = Array.isArray(data.assets) ? data.assets : [];
    let dmgUrl = '';
    let dmgName = '';
    let dmgSize = 0;
    let dmgSha256 = '';
    for (const asset of assets) {
      const candidateUrl = String(asset?.browser_download_url || '').trim();
      if (isAllowedDmgDownloadUrl(candidateUrl, { testLoopbackOrigin, expectedTag: rawTagName })) {
        dmgUrl = candidateUrl;
        dmgName = path.posix.basename(new URL(candidateUrl).pathname);
        const rawSize = Number(asset?.size);
        if (Number.isFinite(rawSize) && rawSize > 0) {
          dmgSize = rawSize;
        }
        const rawDigest = String(asset?.digest || '').trim();
        const dm = rawDigest.match(/^sha256:([0-9a-f]{64})$/i);
        if (dm) {
          dmgSha256 = dm[1].toLowerCase();
        }
        break;
      }
    }

    const result = {
      ok: true,
      currentVersion,
      latestVersion,
      hasUpdate,
      noReleaseYet: false,
      dmgUrl,
      dmgName,
      dmgSize,
      dmgSha256,
      notes: sanitizePublicNotes(data.body),
      publishedAt: data.published_at ? String(data.published_at) : null,
      checkedAt,
    };
    cachedResult = result;
    cachedAt = now;
    cachedApiKey = targetApiUrl;
    return { ...result, downloading: downloadInFlight };
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      noReleaseYet: false,
      dmgUrl: '',
      dmgName: '',
      dmgSize: 0,
      dmgSha256: '',
      notes: '',
      publishedAt: null,
      checkedAt,
      downloading: downloadInFlight,
      error: `检查更新失败：${sanitizePublicError(err?.message)}`,
    };
  }
}

export async function checkForAppUpdate({ force = false, apiUrl = '' } = {}) {
  const internal = await inspectLatestReleaseInternal({ force, apiUrl });
  return toPublicUpdateInfo(internal);
}

function policyError(message, statusCode = 502) {
  const err = new Error(message);
  err.noCurlFallback = true;
  err.statusCode = statusCode;
  return err;
}

function validateDownloadHopUrl(rawUrl, { testLoopbackOrigin = '' } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw policyError('下载地址格式非法');
  }
  if (parsed.username || parsed.password) {
    throw policyError('下载重定向地址包含非法凭据段');
  }
  if (testLoopbackOrigin) {
    if (parsed.origin !== testLoopbackOrigin) throw policyError('下载重定向域名不在安全白名单内');
  } else {
    const hostLower = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || parsed.port || !ALLOWED_REDIRECT_HOSTS.has(hostLower)) {
      const safeHostLabel = /github|zhengyazhao/i.test(hostLower) ? '非安全协议地址' : parsed.hostname;
      throw policyError(`下载重定向域名不在安全白名单内：${safeHostLabel}`);
    }
  }
  return parsed;
}

function isNetworkFallbackEligible(err) {
  if (!err || err.noCurlFallback) return false;
  const fsCodes = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOENT', 'ENOTDIR', 'EEXIST', 'EISDIR']);
  if (err.code && fsCodes.has(err.code)) return false;
  return true;
}

async function streamDownloadWithValidatedRedirects(initialUrl, partPath, { testLoopbackOrigin = '' } = {}) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop < 5; hop += 1) {
    validateDownloadHopUrl(currentUrl, { testLoopbackOrigin });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180_000);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetch(currentUrl, {
        headers: { 'User-Agent': 'DevDesk-AI-Updater' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (REDIRECT_CODES.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        const loc = res.headers.get('location');
        if (!loc) throw policyError('下载重定向缺少 Location 头');
        currentUrl = new URL(loc, currentUrl).toString();
        validateDownloadHopUrl(currentUrl, { testLoopbackOrigin });
        continue;
      }
      if (HTML_TYPE.test(res.headers.get('content-type'))) {
        await res.body?.cancel().catch(() => {});
        throw policyError('下载安装包失败，服务返回了 HTML 页面');
      }
      if (res.status !== 200 || !res.body) {
        throw policyError(`下载安装包失败（HTTP ${res.status}）`);
      }

      let total = 0;
      const out = fs.createWriteStream(partPath, { flags: 'wx', mode: 0o644 });
      try {
        await pipeline(
          Readable.fromWeb(res.body),
          async function* enforceSizeCap(source) {
            for await (const chunk of source) {
              total += chunk.length;
              if (total > MAX_DMG_BYTES) {
                throw policyError('安装包体积超出 200MB 安全上限，已中止下载');
              }
              yield chunk;
            }
          },
          out
        );
      } catch (pipeErr) {
        if (!isNetworkFallbackEligible(pipeErr)) {
          pipeErr.noCurlFallback = true;
        }
        throw pipeErr;
      }

      if (total === 0) {
        throw policyError('下载的安装包为空文件');
      }
      return total;
    } finally {
      clearTimeout(timer);
    }
  }
  throw policyError('下载重定向次数过多');
}

// macOS 代理环境下逐跳校验白名单的 curl 回退（严禁使用 -L 盲跟重定向）
async function curlDownloadWithValidatedRedirects(initialUrl, partPath) {
  let currentUrl = initialUrl;
  const hdrPath = `${partPath}.hdr`;
  try {
    for (let hop = 0; hop < 5; hop += 1) {
      validateDownloadHopUrl(currentUrl);
      try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(hdrPath, { force: true }); } catch { /* ignore */ }

      const { stdout } = await execFileAsync(
        '/usr/bin/curl',
        [
          '-q', '--proto', '=https',
          '--max-redirs', '0',
          '--max-filesize', String(MAX_DMG_BYTES),
          '-sS',
          '--max-time', '180',
          '-D', hdrPath,
          '-o', partPath,
          '-w', '%{http_code}',
          currentUrl,
        ],
        { timeout: 185_000 }
      ).catch((curlErr) => {
        if (curlErr?.code === 63) {
          throw policyError('安装包体积超出 200MB 安全上限，已中止下载');
        }
        throw new Error('下载安装包网络连接失败，请检查本机网络或代理设置');
      });

      const code = Number(String(stdout || '').trim());
      const headers = lastHeaders(fs.readFileSync(hdrPath, 'utf8'));
      if (REDIRECT_CODES.has(code)) {
        const loc = headers.get('location');
        if (!loc) throw policyError('下载重定向缺少 Location 头');
        currentUrl = new URL(loc, currentUrl).toString();
        validateDownloadHopUrl(currentUrl);
        continue;
      }
      if (HTML_TYPE.test(headers.get('content-type'))) throw policyError('下载安装包失败，服务返回了 HTML 页面');
      if (code === 200) {
        return;
      }
      throw policyError(`下载安装包失败（HTTP ${code || '未知'}）`);
    }
    throw policyError('下载重定向次数过多');
  } finally {
    try { fs.rmSync(hdrPath, { force: true }); } catch { /* ignore */ }
  }
}

// 原子落盘且不覆盖用户下载目录已有同名文件（避免干扰已挂载 DMG）
function commitPartToUniquePath(partPath, destDir, safeFileName) {
  const stem = safeFileName.slice(0, -4);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidateName = attempt === 0 ? safeFileName : `${stem}-${attempt}.dmg`;
    const candidatePath = path.join(destDir, candidateName);
    try {
      fs.linkSync(partPath, candidatePath);
      fs.unlinkSync(partPath);
      return { finalName: candidateName, finalPath: candidatePath };
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        continue;
      }
      if (err && (err.code === 'EXDEV' || err.code === 'ENOTSUP' || err.code === 'EPERM')) {
        try {
          fs.copyFileSync(partPath, candidatePath, fs.constants.COPYFILE_EXCL);
          fs.unlinkSync(partPath);
          return { finalName: candidateName, finalPath: candidatePath };
        } catch (copyErr) {
          if (copyErr && copyErr.code === 'EEXIST') continue;
          throw copyErr;
        }
      }
      throw err;
    }
  }
  throw policyError('下载目录存在过多同名安装包，请先清理旧文件');
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

export async function downloadLatestUpdateDmg({ apiUrl = '', downloadsDir = '', revealInFinder = true, expectedVersion = '' } = {}) {
  if (downloadInFlight) {
    const err = new Error('安装包正在下载中，请稍候');
    err.statusCode = 409;
    throw err;
  }

  downloadInFlight = true;
  let partPath = '';
  try {
    const targetApiUrl = getEffectiveApiUrl(apiUrl);
    const testLoopbackOrigin = resolveLoopbackTestOrigin(targetApiUrl);
    const internal = await inspectLatestReleaseInternal({ force: true, apiUrl: targetApiUrl });
    if (!internal.ok) {
      const err = new Error(internal.error || '检查更新失败，无法获取安装包');
      err.statusCode = 502;
      throw err;
    }
    if (!internal.hasUpdate) {
      return {
        ok: true,
        downloaded: false,
        upToDate: true,
        currentVersion: internal.currentVersion,
      };
    }
    const cleanExpectedVer = String(expectedVersion || '').trim();
    if (cleanExpectedVer && compareSemver(internal.latestVersion, cleanExpectedVer) !== 0) {
      const err = new Error(
        `远端最新版本已变更为 v${internal.latestVersion}（你确认的是 v${cleanExpectedVer.replace(/^[vV]/, '')}），请核对更新说明后重新下载`
      );
      err.statusCode = 409;
      throw err;
    }
    const isRealMacEnv = revealInFinder && process.platform === 'darwin' && !process.env.DEVDESK_TEST_DOWNLOADS_DIR && !downloadsDir;
    if (!internal.dmgUrl || !isAllowedDmgDownloadUrl(internal.dmgUrl, { testLoopbackOrigin })) {
      const err = new Error('新版本安装包正在准备中，请稍后再试');
      err.statusCode = 404;
      throw err;
    }

    const safeFileName = path.posix.basename(new URL(internal.dmgUrl).pathname);
    if (!SAFE_DMG_NAME_RE.test(safeFileName) || safeFileName.startsWith('.')) {
      throw policyError('安装包文件名校验未通过');
    }

    const destDir = downloadsDir || process.env.DEVDESK_TEST_DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads');
    fs.mkdirSync(destDir, { recursive: true });
    partPath = path.join(destDir, `.${safeFileName}.${process.pid}.${Date.now()}.part`);

    try {
      await streamDownloadWithValidatedRedirects(internal.dmgUrl, partPath, { testLoopbackOrigin });
    } catch (fetchErr) {
      // 仅在底层网络连接失败且非策略拦截时，才回退逐跳白名单校验的 curl
      if (
        isNetworkFallbackEligible(fetchErr) &&
        process.platform === 'darwin' &&
        !testLoopbackOrigin &&
        fs.existsSync('/usr/bin/curl')
      ) {
        await curlDownloadWithValidatedRedirects(internal.dmgUrl, partPath);
      } else {
        throw fetchErr;
      }
    }

    const stat = fs.statSync(partPath);
    if (!stat.size || stat.size > MAX_DMG_BYTES) {
      throw policyError('下载文件大小校验异常');
    }
    if (internal.dmgSize > 0 && stat.size !== internal.dmgSize) {
      throw policyError(`安装包字节大小与官方清单不一致（预期 ${internal.dmgSize}，实际 ${stat.size}），已中止落盘`);
    }
    if (internal.dmgSha256) {
      const actualSha256 = await computeFileSha256(partPath);
      if (actualSha256 !== internal.dmgSha256) {
        throw policyError('安装包 SHA-256 完整性摘要校验未通过，已中止落盘');
      }
    }
    const { finalName, finalPath } = commitPartToUniquePath(partPath, destDir, safeFileName);
    partPath = '';

    if (isRealMacEnv) {
      execFile('open', ['-R', finalPath], () => {});
    }

    return {
      ok: true,
      downloaded: true,
      latestVersion: internal.latestVersion,
      fileName: finalName,
      savedPath: finalPath,
      bytes: stat.size,
    };
  } finally {
    downloadInFlight = false;
    if (partPath && fs.existsSync(partPath)) {
      try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
    }
  }
}
