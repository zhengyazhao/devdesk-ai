import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const CACHE_TTL_MS = 10 * 60 * 1000;

const DEFAULT_AGY_MODEL = 'gemini-4-carbon-medium';
const FALLBACK_AGY_MODELS = [
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
];

const DEFAULT_CODEX_MODEL = 'gpt-6.3-astra';
const FALLBACK_CODEX_MODELS = [
  { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra' },
];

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

const agyCache = new Map();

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

function cloneFamilies(families) {
  return (Array.isArray(families) ? families : []).map((f) => ({
    id: f.id,
    label: f.label,
    defaultLevel: f.defaultLevel,
    levels: (Array.isArray(f.levels) ? f.levels : []).map((lv) => ({ ...lv })),
  }));
}

function cloneResult(res) {
  const out = {
    defaultModel: res.defaultModel,
    source: res.source,
    models: (res.models || []).map((m) => ({ id: m.id, label: m.label })),
    families: cloneFamilies(res.families),
  };
  if (res.defaultReasoningEffort !== undefined) {
    out.defaultReasoningEffort = res.defaultReasoningEffort;
  }
  return out;
}

/**
 * 将 AGY 扁平模型列表按尾部推理强度后缀聚合为三级 family 结构。
 */
export function buildAgyFamilies(models = []) {
  const ordered = [];
  const grouped = new Map();

  for (const m of Array.isArray(models) ? models : []) {
    if (!m || !m.id) continue;
    const match = String(m.id).match(AGY_LEVEL_SUFFIX_RE);
    if (!match) {
      ordered.push({
        id: m.id,
        label: m.label || m.id,
        defaultLevel: 'default',
        levels: [{ level: 'default', label: '默认', modelId: m.id }],
      });
      continue;
    }

    const familyId = match[1];
    const level = match[2].toLowerCase();
    const baseLabel = String(m.label || m.id).replace(AGY_LABEL_SUFFIX_RE, '').trim() || familyId;

    let fam = grouped.get(familyId);
    if (!fam) {
      fam = {
        id: familyId,
        label: baseLabel,
        defaultLevel: 'medium',
        levels: [],
      };
      grouped.set(familyId, fam);
      ordered.push(fam);
    }

    if (!fam.levels.some((lv) => lv.level === level)) {
      fam.levels.push({
        level,
        label: EFFORT_LABELS[level] || level,
        modelId: m.id,
      });
    }
  }

  for (const fam of grouped.values()) {
    fam.levels.sort((a, b) => {
      const ia = EFFORT_ORDER.indexOf(a.level);
      const ib = EFFORT_ORDER.indexOf(b.level);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    fam.defaultLevel = fam.levels.some((lv) => lv.level === 'medium')
      ? 'medium'
      : (fam.levels[0]?.level || 'medium');
  }

  return ordered;
}

function normalizeCodexReasoningLevels(rawLevels) {
  if (!Array.isArray(rawLevels) || rawLevels.length === 0) {
    return [...CODEX_ALLOWED_EFFORTS];
  }
  const seen = new Set();
  const result = [];
  for (const entry of rawLevels) {
    const raw = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' ? entry.effort : '');
    const normalized = String(raw || '').trim().toLowerCase();
    if (!CODEX_ALLOWED_EFFORTS.includes(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  if (result.length === 0) {
    return [...CODEX_ALLOWED_EFFORTS];
  }
  result.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  return result;
}

/**
 * 将 Codex 模型列表及支持的推理强度构建为三级 family 结构。
 */
export function buildCodexFamilies(cachedList = [], fallbackModels = [], defaultReasoningEffort = 'medium') {
  const sourceList = Array.isArray(cachedList) && cachedList.length > 0
    ? cachedList
    : (Array.isArray(fallbackModels) ? fallbackModels : []);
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
        : (availableLevels[0] || 'medium'),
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

/**
 * 调用本机 agy models 获取可用模型列表，带 10 分钟缓存与兜底。
 */
export async function listAgyModels(agyBin = 'agy', { force = false } = {}) {
  const bin = String(agyBin || 'agy').trim() || 'agy';
  const cached = agyCache.get(bin);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cloneResult(cached.data);
  }

  try {
    const { stdout } = await execFileAsync(bin, ['models'], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });
    const models = parseAgyModelsOutput(stdout);
    if (models.length > 0) {
      const data = {
        defaultModel: DEFAULT_AGY_MODEL,
        source: 'cli',
        models,
        families: buildAgyFamilies(models),
      };
      agyCache.set(bin, { fetchedAt: Date.now(), data });
      return cloneResult(data);
    }
  } catch {
    // 失败时回退内置兜底列表
  }

  const fallbackModels = FALLBACK_AGY_MODELS.map((m) => ({ ...m }));
  return {
    defaultModel: DEFAULT_AGY_MODEL,
    source: 'fallback',
    models: fallbackModels,
    families: buildAgyFamilies(fallbackModels),
  };
}

function readCodexTopConfig(configPath) {
  let model = '';
  let reasoningEffort = 'medium';
  try {
    const text = fs.readFileSync(configPath, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      // 进入任意 section 后停止，仅解析顶层字段
      if (line.startsWith('[')) break;
      const modelMatch = line.match(/^model\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/);
      if (modelMatch) {
        const candidate = (modelMatch[1] ?? modelMatch[2] ?? '').trim();
        if (isValidModelId(candidate)) model = candidate;
        continue;
      }
      const effortMatch = line.match(/^model_reasoning_effort\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/);
      if (effortMatch) {
        const candidate = (effortMatch[1] ?? effortMatch[2] ?? '').trim().toLowerCase();
        if (isValidReasoningEffort(candidate)) reasoningEffort = candidate;
      }
    }
  } catch {
    // 配置文件不存在或不可读时使用默认值
  }
  return { model, reasoningEffort };
}

function readCodexCachedModels(cachePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.models) ? raw.models : []);
    const seen = new Set();
    const models = [];
    const cachedList = [];

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (item.visibility === 'hide') continue;
      const id = String(item.slug || item.id || item.name || '').trim();
      if (!isValidModelId(id) || seen.has(id)) continue;
      const label = String(item.display_name || item.slug || item.id || item.name || id).trim() || id;
      const supportedReasoningLevels = normalizeCodexReasoningLevels(item.supported_reasoning_levels);
      seen.add(id);
      models.push({ id, label });
      cachedList.push({
        slug: id,
        display_name: label,
        supported_reasoning_levels: supportedReasoningLevels,
      });
    }

    return { models, cachedList };
  } catch {
    return { models: [], cachedList: [] };
  }
}

/**
 * 读取本机 Codex 配置与模型缓存，缺失或解析失败时返回内置兜底列表。
 */
export async function listCodexModels({
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
} = {}) {
  const { model: configuredDefault, reasoningEffort: defaultReasoningEffort } = readCodexTopConfig(
    path.join(codexHome, 'config.toml')
  );
  const { models: cachedModels, cachedList } = readCodexCachedModels(
    path.join(codexHome, 'models_cache.json')
  );
  const source = cachedModels.length > 0 ? 'cache' : 'fallback';
  const fallbackModels = FALLBACK_CODEX_MODELS.map((m) => ({ ...m }));
  const models = cachedModels.length > 0 ? cachedModels : fallbackModels;
  const families = buildCodexFamilies(cachedList, fallbackModels, defaultReasoningEffort);

  const defaultModel = configuredDefault
    || (models.some((m) => m.id === DEFAULT_CODEX_MODEL) ? DEFAULT_CODEX_MODEL : (models[0]?.id || DEFAULT_CODEX_MODEL));

  return { defaultModel, defaultReasoningEffort, source, models, families };
}

/**
 * 并行汇总所有引擎的可用模型，并应用配置中的合法默认模型覆盖。
 */
export async function listAllEngineModels(cfg = {}, { force = false, codexHome } = {}) {
  const agyBin = cfg?.engines?.agy || 'agy';
  const [agy, codex] = await Promise.all([
    listAgyModels(agyBin, { force }),
    listCodexModels({ codexHome }),
  ]);

  const agyOverride = typeof cfg?.defaultModels?.agy === 'string' ? cfg.defaultModels.agy.trim() : '';
  const codexOverride = typeof cfg?.defaultModels?.codex === 'string' ? cfg.defaultModels.codex.trim() : '';

  if (isValidModelId(agyOverride)) {
    agy.defaultModel = agyOverride;
  }
  if (isValidModelId(codexOverride)) {
    codex.defaultModel = codexOverride;
  }

  return { agy, codex };
}
