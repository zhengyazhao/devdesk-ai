import { codexCatalog, engineEnv, resolveEngine } from './engines.mjs';
import { statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
export const VALID_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};
const CODEX_ALLOWED_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const AGY_LEVEL_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;
const AGY_LABEL_SUFFIX_RE = /\s*\((?:low|medium|high|xhigh|max)\)\s*$/i;



/**
 * 校验模型 ID 格式，防止 CLI 参数注入。
 */
export function isValidModelId(id) {
  if (typeof id !== 'string') return false;
  if (id.startsWith('-')) return false;
  return MODEL_ID_RE.test(id);
}

/**
 * 校验推理强度值是否在允许列表中。
 */
export function isValidReasoningEffort(v) {
  if (typeof v !== 'string') return false;
  return VALID_REASONING_EFFORTS.includes(v.trim().toLowerCase());
}

/**
 * 校验模型 ID 是否与目标引擎兼容，拦截跨引擎残留导致的子进程启动即崩。
 */
export function isModelCompatibleWithEngine(engine, modelId) {
  const id = String(modelId || '').trim();
  if (!id) return true;
  if (!isValidModelId(id)) return false;
  if (engine === 'codex') {
    return !/^(?:gemini|claude)-/i.test(id);
  }
  if (engine === 'agy') {
    return !/^(?:gpt-|o[134](?:-|$)|codex-)/i.test(id);
  }
  return true;
}

/**
 * 将 AGY 扁平模型列表按尾部推理强度后缀聚合为三级 family 结构（同名无后缀与有后缀模型自动归并同一家族）。
 */
export function buildAgyFamilies(models = []) {
  const ordered = [];
  const grouped = new Map();

  for (const m of Array.isArray(models) ? models : []) {
    if (!m || !m.id) continue;
    const rawId = String(m.id);
    const match = rawId.match(AGY_LEVEL_SUFFIX_RE);
    const familyId = match ? match[1] : rawId;
    const level = match ? match[2].toLowerCase() : 'default';
    const baseLabel = match
      ? (String(m.label || rawId).replace(AGY_LABEL_SUFFIX_RE, '').trim() || familyId)
      : (m.label || rawId);

    let fam = grouped.get(familyId);
    if (!fam) {
      fam = {
        id: familyId,
        label: baseLabel,
        defaultLevel: match ? 'medium' : 'default',
        levels: [],
      };
      grouped.set(familyId, fam);
      ordered.push(fam);
    } else if (match && fam.label === fam.id && baseLabel !== familyId) {
      fam.label = baseLabel;
    }

    if (!fam.levels.some((lv) => lv.level === level)) {
      fam.levels.push({
        level,
        label: level === 'default' ? '默认' : (EFFORT_LABELS[level] || level),
        modelId: rawId,
      });
    }
  }

  const levelRank = (lv) => (lv === 'default' ? -1 : EFFORT_ORDER.indexOf(lv));
  for (const fam of grouped.values()) {
    fam.levels.sort((a, b) => {
      const ia = levelRank(a.level);
      const ib = levelRank(b.level);
      return (ia === -2 ? 999 : ia) - (ib === -2 ? 999 : ib);
    });
    fam.defaultLevel = fam.levels.some((lv) => lv.level === 'medium')
      ? 'medium'
      : (fam.levels.some((lv) => lv.level === 'default') ? 'default' : (fam.levels[0]?.level || 'medium'));
  }

  return ordered;
}

function normalizeCodexReasoningLevels(rawLevels) {
  if (!Array.isArray(rawLevels) || rawLevels.length === 0) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const entry of rawLevels) {
    const raw = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' ? entry.effort ?? entry.reasoningEffort : '');
    const normalized = String(raw || '').trim().toLowerCase();
    if (!CODEX_ALLOWED_EFFORTS.includes(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  result.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  return result;
}

/**
 * 将 Codex 模型列表及支持的推理强度构建为三级 family 结构。
 */
export function buildCodexFamilies(sourceList = [], defaultReasoningEffort = 'medium') {
  const preferredEffort = isValidReasoningEffort(defaultReasoningEffort)
    ? defaultReasoningEffort.trim().toLowerCase()
    : 'medium';

  const seen = new Set();
  const families = [];
  for (const item of sourceList) {
    if (!item || typeof item !== 'object') continue;
    if (item.visibility === 'hide') continue;
    const slug = String(item.slug || item.id || item.name || '').trim();
    if (!isValidModelId(slug) || seen.has(slug)) continue;
    const label = String(item.display_name || item.label || item.slug || item.id || item.name || slug).trim() || slug;
    const availableLevels = normalizeCodexReasoningLevels(
      item.supported_reasoning_levels ?? item.supportedReasoningLevels
    );
    seen.add(slug);
    families.push({
      id: slug,
      label,
      defaultLevel: availableLevels.includes(preferredEffort)
        ? preferredEffort
        : (preferredEffort === 'max' && availableLevels.includes('xhigh')
          ? 'xhigh'
          : (availableLevels.includes('medium') ? 'medium' : (availableLevels[0] || 'medium'))),
      levels: availableLevels.map((lv) => ({
        level: lv,
        label: EFFORT_LABELS[lv] || lv,
        modelId: slug,
        reasoningEffort: lv,
      })),
    });
  }

  return families;
}

function parseAgyModelsOutput(rawOutput) {
  const cleaned = String(rawOutput || '').replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const seen = new Set();
  const models = [];

  for (const rawLine of cleaned.split('\n')) {
    // 剥离 spinner 回车覆盖文本，只取最后一段有效内容
    const segments = rawLine.split('\r');
    const line = (segments[segments.length - 1] || '').trim();
    if (!line) continue;

    const match = line.match(/^(\S+)(?:\t+|\s{2,})(.+)$/);
    if (!match) continue;

    const id = match[1].trim();
    const label = match[2].trim();
    if (!isValidModelId(id) || seen.has(id)) continue;

    seen.add(id);
    models.push({ id, label: label || id });
  }

  return models;
}

const pending = new Map();
const rejected = new Map();
const empty = (status, message) => ({ status, message, source: 'none', defaultModel: '', models: [], families: [] });
const labels = { agy: 'AGY', codex: 'Codex' };

export function engineIssue(engine, raw) {
  const name = labels[engine];
  if (/model_not_found|model_not_in_accessible_catalog|model .*not (?:supported|available)|unknown model|invalid model/i.test(raw))
    return { code: 'model', message: '当前账号无法使用该模型，请切换模型或选择自动。' };
  if (/not logged in|please (?:log|sign) in|unauthorized|login required|authentication (?:required|failed)|invalid_grant|token has expired|需要登录/i.test(raw))
    return { code: 'login', message: name + ' 需要重新登录，请在终端执行 ' + engine + ' login 后重新检测。' };
  if (/quota|usage limit|rate_limit|resource_exhausted|额度已用尽/i.test(raw))
    return { code: 'quota', message: name + ' 额度不足或请求过于频繁，请稍后重试或切换模型。' };
  if (/reasoning[_ ]effort|unsupported effort/i.test(raw))
    return { code: 'effort', message: '当前模型不支持该推理强度，请改为自动。' };
  if (/ECONN|ENOTFOUND|ETIMEDOUT|network error|connection (?:failed|reset)|failed to connect|stream disconnected/i.test(raw))
    return { code: 'network', message: '无法连接 AI 服务，请检查网络或代理后重试。' };
  if (/ENOENT|EACCES|bad interpreter|env: node:|exec format error/i.test(raw))
    return { code: 'missing', message: '无法启动 ' + name + '，请检查程序路径、执行权限及 Node.js 环境。' };
}

export function rejectModel(engine, bin, id) {
  for (const [key, until] of rejected) if (until <= Date.now()) rejected.delete(key);
  if (id) rejected.set(engine + ':' + bin + ':' + id, Date.now() + 5 * 60_000);
}

const catalogs = new Map();
async function query(engine, bin, preferCache) {
  let rows, cached = false;
  if (engine === 'codex') {
    let key;
    const entries = await codexCatalog(bin, 30000, scope => {
      if (!scope) return;
      let file;
      try { file = statSync(bin); } catch { return; }
      key = [bin, file.ino, file.mtimeMs, scope].join(':');
      const hit = catalogs.get(key);
      if (preferCache && hit?.expires > Date.now()) {
        cached = true;
        return hit.entries;
      }
    });
    if (key && !cached) {
      for (const [k,v] of catalogs) if (v.expires <= Date.now() || v.bin === bin) catalogs.delete(k);
      catalogs.set(key, {bin, entries, expires:Date.now() + 300000});
    }
    rows = entries.map(m => ({ id: m.model || m.id, label: m.displayName || m.model || m.id,
      supportedReasoningLevels: m.supportedReasoningEfforts, preferred: m.defaultReasoningEffort }));
  } else {
    const { stdout } = await execFileAsync(bin, ['models'], { env: engineEnv(bin), timeout: 30000, maxBuffer: 1024 * 1024 });
    if (engineIssue(engine, stdout)?.code === 'login') throw new Error('login');
    rows = parseAgyModelsOutput(stdout);
  }
  return { cached, rows: rows.filter(m => isValidModelId(m.id) && isModelCompatibleWithEngine(engine, m.id)) };
}

async function inspectOnce(engine, configured, { force = false, resetRejected = false, preferCache = false } = {}) {
  const bin = resolveEngine(engine, configured);
  if (!bin) return empty('missing', '未找到 ' + labels[engine] + ' CLI，请安装或选择程序。');
  const key = engine + ':' + bin;
  if (resetRejected) for (const id of rejected.keys()) if (id.startsWith(key + ':')) rejected.delete(id);
  const probeKey = key + (preferCache ? ':cached' : ':live');
  if (force || !pending.has(probeKey)) {
    const probe = query(engine, bin, preferCache).finally(() => { if (pending.get(probeKey) === probe) pending.delete(probeKey); });
    pending.set(probeKey, probe);
  }
  try {
    const { rows, cached } = await pending.get(probeKey);
    const visible = rows.filter(m => !(rejected.get(key + ':' + m.id) > Date.now()));
    const models = visible.map(({ id, label }) => ({ id, label }));
    const families = engine === 'agy' ? buildAgyFamilies(models)
      : visible.flatMap(row => buildCodexFamilies([row], row.preferred));
    return { cached, source: 'cli', status: 'ready', message: models.length ? '已连接 · ' + models.length + ' 个模型' : '没有可选模型，仅可使用本机自动模式',
      models, families, defaultModel: '' };
  } catch (err) {
    if (err.message === 'timeout' || err.killed) return empty('timeout', '模型列表检测超时，可继续使用自动模式。');
    const issue = engineIssue(engine, err.message === 'login' ? 'login required' : (err.stderr || err.message));
    if (issue) return empty(issue.code, issue.message);
    if (err.message === 'missing') return empty('missing', '无法启动，请检查程序路径。');
    if (err.message === 'unsupported' && engine === 'codex') {
      try {
        const { stdout } = await execFileAsync(bin, ['exec', '--help'], { env: engineEnv(bin), timeout: 4000 });
        if (!stdout.includes('--ephemeral')) return empty('upgrade', 'Codex CLI 版本过旧，请升级或选择新版程序。');
      } catch { return empty('upgrade', '无法运行 Codex，请检查版本与安装路径。'); }
    }
    return empty('unknown', '模型列表暂不可用，可继续使用自动模式。');
  }
}

export async function inspectEngine(engine, configured, options = {}) {
  const started = Date.now();
  const bin = resolveEngine(engine, configured);
  const version = bin.endsWith('/' + engine)
    ? execFileAsync(bin, ['--version'], { env:engineEnv(bin), timeout:3000, maxBuffer:8192 })
      .then(({stdout}) => stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0]).catch(() => undefined)
    : undefined;
  let detectedVersion;
  version?.then(value => { detectedVersion = value; });
  const probe = async () => {
    let attempts = 1;
    let result = await inspectOnce(engine, bin, options);
    if (['network','timeout'].includes(result.status)) {
      attempts++;
      result = await inspectOnce(engine, bin, {...options, preferCache:false, resetRejected:false});
    }
    return {...result, attempts, version:await version, elapsedMs:Date.now()-started};
  };
  if (!options.automatic) return probe();
  // The native automatic mode does not need a model list.
  let timer;
  try {
    return await Promise.race([probe(), new Promise(resolve => {
      timer = setTimeout(() => resolve({...empty('pending','模型列表更新中，可继续使用自动模式。'),
        attempts:1, version:detectedVersion, elapsedMs:Date.now()-started}), 3000);
    })]);
  } finally { clearTimeout(timer); }
}

export async function listAllEngineModels(cfg = {}, options = {}) {
  const result = {};
  const engines = ['agy','codex'].includes(options.engine) ? [options.engine] : ['agy','codex'];
  await Promise.all(engines.map(async engine => {
    const catalog = await inspectEngine(engine, cfg.engines?.[engine], options);
    const preferred = cfg.defaultModels?.[engine];
    if (preferred && catalog.models.some(m => m.id === preferred)) catalog.defaultModel = preferred;
    result[engine] = catalog;
  }));
  return result;
}

export function checkSelection(catalog, model, effort) {
  if (['missing', 'login', 'upgrade'].includes(catalog.status)) return { code: catalog.status, message: catalog.message };
  if (!model) return;
  if (!catalog.models.some(m => m.id === model))
    return { code: 'model', message: '当前目录无法确认该模型，请重新检测或选择自动。' };
  const family = catalog.families.find(f => f.id === model);
  if (effort && family && !family.levels.some(l => l.reasoningEffort === effort))
    return { code: 'effort', message: '该模型不支持所选强度，请选择自动。' };
}
