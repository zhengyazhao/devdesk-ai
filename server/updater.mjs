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

export const GITHUB_REPO = 'zhengyazhao/devdesk-ai';
export const DEFAULT_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const FALLBACK_RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases`;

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

export function isAllowedReleasePageUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    if (u.hostname.toLowerCase() !== 'github.com') return false;
    return u.pathname === `/${GITHUB_REPO}/releases` || u.pathname.startsWith(`/${GITHUB_REPO}/releases/`);
  } catch {
    return false;
  }
}

export function isAllowedDmgDownloadUrl(rawUrl, { testLoopbackOrigin = '', expectedTag = '' } = {}) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.username || u.password) return false;
    const baseName = path.posix.basename(u.pathname);
    if (!SAFE_DMG_NAME_RE.test(baseName) || baseName.startsWith('.')) return false;

    if (testLoopbackOrigin && u.origin === testLoopbackOrigin) {
      return true;
    }
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return false;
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

async function fetchReleaseJson(apiUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'DevDesk-AI-Updater',
      },
      signal: controller.signal,
    });
    if (res.status === 404) {
      return { notFound: true, data: null };
    }
    if (!res.ok) {
      throw new Error(`GitHub Release 接口返回 HTTP ${res.status}`);
    }
    return { notFound: false, data: await res.json() };
  } catch (err) {
    // macOS 本机配置了终端/系统代理而 Node fetch 直连超时时，仅对官方 HTTPS GitHub API 回退系统 curl（读取精确 HTTP 状态码）
    if (process.platform === 'darwin' && apiUrl === DEFAULT_RELEASE_API && fs.existsSync('/usr/bin/curl')) {
      const { stdout } = await execFileAsync(
        '/usr/bin/curl',
        [
          '--proto', '=https',
          '--proto-redir', '=https',
          '-sSL',
          '--max-time', '8',
          '-H', 'Accept: application/vnd.github+json',
          '-H', 'User-Agent: DevDesk-AI-Updater',
          '-w', '\n__HTTP_CODE__:%{http_code}',
          apiUrl,
        ],
        { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }
      ).catch(() => {
        throw err;
      });
      const idx = stdout.lastIndexOf('__HTTP_CODE__:');
      const code = idx >= 0 ? Number(stdout.slice(idx + '__HTTP_CODE__:'.length).trim()) : 0;
      const body = idx >= 0 ? stdout.slice(0, idx).trim() : stdout.trim();
      if (code === 404) return { notFound: true, data: null };
      if (code >= 200 && code < 300 && body) {
        return { notFound: false, data: JSON.parse(body) };
      }
      if (code > 0) {
        throw new Error(`GitHub Release 接口返回 HTTP ${code}`);
      }
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForAppUpdate({ force = false, apiUrl = '' } = {}) {
  const currentVersion = getCurrentAppVersion();
  const targetApiUrl = getEffectiveApiUrl(apiUrl);
  const now = Date.now();

  if (!force && cachedResult && cachedApiKey === targetApiUrl && now - cachedAt < CACHE_TTL_MS) {
    return { ...cachedResult, currentVersion, downloading: downloadInFlight };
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
        releaseUrl: FALLBACK_RELEASES_PAGE,
        dmgUrl: '',
        dmgName: '',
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
        releaseUrl: FALLBACK_RELEASES_PAGE,
        dmgUrl: '',
        dmgName: '',
        notes: '',
        publishedAt: null,
        checkedAt,
        downloading: downloadInFlight,
        error: '检查更新失败：远端 Release 版本号格式无效',
      };
    }
    const latestVersion = parsedLatest.normalized;
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const rawReleaseUrl = String(data.html_url || '').trim();
    const releaseUrl = isAllowedReleasePageUrl(rawReleaseUrl) ? rawReleaseUrl : FALLBACK_RELEASES_PAGE;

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
      releaseUrl,
      dmgUrl,
      dmgName,
      dmgSize,
      dmgSha256,
      notes: String(data.body || '').trim().slice(0, 2000),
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
      releaseUrl: FALLBACK_RELEASES_PAGE,
      dmgUrl: '',
      dmgName: '',
      notes: '',
      publishedAt: null,
      checkedAt,
      downloading: downloadInFlight,
      error: `检查更新失败：${String(err?.message || '网络不可达').slice(0, 140)}`,
    };
  }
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
  const isTestLoopback = Boolean(testLoopbackOrigin && parsed.origin === testLoopbackOrigin);
  if (!isTestLoopback) {
    if (parsed.protocol !== 'https:' || !ALLOWED_REDIRECT_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw policyError(`下载重定向域名不在安全白名单内：${parsed.hostname}`);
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
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw policyError('下载重定向缺少 Location 头');
        currentUrl = new URL(loc, currentUrl).toString();
        validateDownloadHopUrl(currentUrl, { testLoopbackOrigin });
        continue;
      }
      if (!res.ok || !res.body) {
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
          '--proto', '=https',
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
      if (code >= 300 && code < 400) {
        const rawHeaders = fs.existsSync(hdrPath) ? fs.readFileSync(hdrPath, 'utf8') : '';
        const match = rawHeaders.match(/^location:\s*(.+)$/im);
        const loc = match ? match[1].trim() : '';
        if (!loc) throw policyError('下载重定向缺少 Location 头');
        currentUrl = new URL(loc, currentUrl).toString();
        validateDownloadHopUrl(currentUrl);
        continue;
      }
      if (code >= 200 && code < 300) {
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
    const info = await checkForAppUpdate({ force: true, apiUrl: targetApiUrl });
    if (!info.ok) {
      const err = new Error(info.error || '检查更新失败，无法获取下载地址');
      err.statusCode = 502;
      throw err;
    }
    if (!info.hasUpdate) {
      return {
        ok: true,
        downloaded: false,
        upToDate: true,
        currentVersion: info.currentVersion,
        releaseUrl: info.releaseUrl,
      };
    }
    const cleanExpectedVer = String(expectedVersion || '').trim();
    if (cleanExpectedVer && compareSemver(info.latestVersion, cleanExpectedVer) !== 0) {
      const err = new Error(
        `远端最新版本已变更为 v${info.latestVersion}（你确认的是 v${cleanExpectedVer.replace(/^[vV]/, '')}），请核对更新说明后重新下载`
      );
      err.statusCode = 409;
      throw err;
    }
    const isRealMacEnv = revealInFinder && process.platform === 'darwin' && !process.env.DEVDESK_TEST_DOWNLOADS_DIR && !downloadsDir;
    if (!info.dmgUrl || !isAllowedDmgDownloadUrl(info.dmgUrl, { testLoopbackOrigin })) {
      const safeReleaseUrl = isAllowedReleasePageUrl(info.releaseUrl) ? info.releaseUrl : FALLBACK_RELEASES_PAGE;
      let openedInBrowser = false;
      if (isRealMacEnv) {
        execFile('open', [safeReleaseUrl], () => {});
        openedInBrowser = true;
      }
      return {
        ok: true,
        downloaded: false,
        openedInBrowser,
        releaseUrl: safeReleaseUrl,
        latestVersion: info.latestVersion,
      };
    }

    const safeFileName = path.posix.basename(new URL(info.dmgUrl).pathname);
    if (!SAFE_DMG_NAME_RE.test(safeFileName) || safeFileName.startsWith('.')) {
      throw policyError('安装包文件名校验未通过');
    }

    const destDir = downloadsDir || process.env.DEVDESK_TEST_DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads');
    fs.mkdirSync(destDir, { recursive: true });
    partPath = path.join(destDir, `.${safeFileName}.${process.pid}.${Date.now()}.part`);

    try {
      await streamDownloadWithValidatedRedirects(info.dmgUrl, partPath, { testLoopbackOrigin });
    } catch (fetchErr) {
      // 仅在底层网络连接失败且非策略拦截时，才回退逐跳白名单校验的 curl
      if (
        isNetworkFallbackEligible(fetchErr) &&
        process.platform === 'darwin' &&
        !testLoopbackOrigin &&
        fs.existsSync('/usr/bin/curl')
      ) {
        await curlDownloadWithValidatedRedirects(info.dmgUrl, partPath);
      } else {
        throw fetchErr;
      }
    }

    const stat = fs.statSync(partPath);
    if (!stat.size || stat.size > MAX_DMG_BYTES) {
      throw policyError('下载文件大小校验异常');
    }
    if (info.dmgSize > 0 && stat.size !== info.dmgSize) {
      throw policyError(`安装包字节大小与官方清单不一致（预期 ${info.dmgSize}，实际 ${stat.size}），已中止落盘`);
    }
    if (info.dmgSha256) {
      const actualSha256 = await computeFileSha256(partPath);
      if (actualSha256 !== info.dmgSha256) {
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
      latestVersion: info.latestVersion,
      fileName: finalName,
      savedPath: finalPath,
      bytes: stat.size,
      releaseUrl: info.releaseUrl,
    };
  } finally {
    downloadInFlight = false;
    if (partPath && fs.existsSync(partPath)) {
      try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
    }
  }
}
