'use strict';

const path = require('path');

const ANSI_COLORS = {
  gray: '\x1b[90m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  red: '\x1b[31m',
};

const DEFAULT_THRESHOLDS = {
  warning: 0.7,
  critical: 0.9,
};

const DEFAULT_COLUMN_WIDTH = 40;
const QUOTA_CHROME_WIDTH = 21;

const TIER_ABBREVS = { Thinking: 'Th', XHigh: 'XH', High: 'H', Medium: 'M', Low: 'L' };

const ABBREVIATION_RULES = [
  [/^Gemini ([\d.]+) ([A-Za-z][A-Za-z0-9-]*(?: Lite)?) \((\w+)\)/, (_, ver, fam, tier) =>
    `Gemini ${ver} ${fam}(${TIER_ABBREVS[tier] || tier[0]})`],
  [/^Claude (\w+) ([\d.]+) \((\w+)\)/, (_, fam, ver, tier) =>
    `${fam} ${ver}(${TIER_ABBREVS[tier] || tier[0]})`],
  [/^GPT-OSS (.+?) \(\w+\)/, (_, spec) => `GPT-OSS ${spec}`],
];

function abbreviateDisplayName(name) {
  for (const [re, replacer] of ABBREVIATION_RULES) {
    const m = re.exec(name);
    if (m) return name.replace(re, replacer);
  }
  return name;
}

function simplifyModelName(name) {
  if (!name) return '';
  return abbreviateDisplayName(name);
}

const COMPACT_NAME_RULES = [
  [/^Gemini [\d.]+ (Flash|Pro|Argon|Carbon|Neon|Hydrogen).*/i, (_, fam) => fam[0].toUpperCase() + fam.slice(1).toLowerCase()],
  [/^Claude (\w+) [\d.]+ \((\w+)\)/i, (_, fam) => fam],
  [/^GPT-OSS .*/i, () => 'GPT'],
  [/gemini-.*argon/i, () => 'Argon'],
  [/gemini-.*carbon/i, () => 'Carbon'],
  [/gemini-.*neon/i, () => 'Neon'],
  [/gemini-.*hydrogen/i, () => 'Hydrogen'],
  [/gemini-.*flash/i, () => 'Flash'],
  [/gemini-.*pro/i, () => 'Pro'],
  [/claude-.*sonnet/i, () => 'Sonnet'],
  [/claude-.*opus/i, () => 'Opus'],
  [/claude-.*haiku/i, () => 'Haiku'],
  [/gpt/i, () => 'GPT'],
];

function compactModelName(displayName) {
  if (!displayName || typeof displayName !== 'string') return '';
  for (const [re, replacer] of COMPACT_NAME_RULES) {
    const m = re.exec(displayName);
    if (m) return replacer(...m);
  }
  return displayName.slice(0, 6);
}

function normalizeModelMatchValue(value) {
  if (!value) return '';
  return simplifyModelName(value)
    .replace(/\s+(preview|experimental|beta|latest)$/i, '')
    .trim()
    .toLowerCase();
}

function modelNamesMatch(left, right) {
  const a = normalizeModelMatchValue(left);
  const b = normalizeModelMatchValue(right);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
}

function modelIncludesCacheInInput(nameOrId) {
  if (!nameOrId) return false;
  const name = nameOrId.toLowerCase();
  return name.includes('claude') || name.includes('sonnet') || name.includes('opus') ||
    name.includes('haiku') || name.includes('gpt') || name.includes('deepseek') ||
    name.includes('gemini');
}

function normalizeTokenCount(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** Calculate a per-turn cache hit rate with self-adaptive total prompt resolution. */
function calculateTurnCacheMetrics(usage) {
  if (!usage || typeof usage !== 'object') return null;

  const cacheRead = normalizeTokenCount(usage.cache_read_input_tokens);
  const cacheWrite = normalizeTokenCount(usage.cache_creation_input_tokens) ?? 0;
  const input = normalizeTokenCount(usage.input_tokens);

  if (cacheRead === null || input === null) return { available: false };

  const cacheTotal = cacheRead + cacheWrite;
  const totalPrompt = input >= cacheTotal ? input : input + cacheTotal;
  if (totalPrompt === 0) return { available: false };

  return {
    cacheRead,
    totalPrompt,
    hitRate: Math.min(100, Math.max(0, (cacheRead / totalPrompt) * 100)),
    available: true,
  };
}

/**
 * Format a token count into "1.2M", "150k", or "42" (compact).
 * Boundary thresholds use 999950 / 999.5 so the rounding never spits out
 * spike values like "1000k" (regression covered by a unit test).
 */
function formatTokens(n) {
  if (n >= 999950000) {
    const val = n / 1000000000;
    let str = val.toFixed(1);
    if (str.endsWith('.0')) str = str.slice(0, -2);
    return str + 'B';
  }
  if (n >= 999950) {
    const val = n / 1000000;
    let str = val.toFixed(1);
    if (str.endsWith('.0')) str = str.slice(0, -2);
    if (str === '1000') return '1B';
    return str + 'M';
  }
  if (n >= 999.5) {
    const val = n / 1000;
    let str = val.toFixed(1);
    if (str.endsWith('.0')) str = str.slice(0, -2);
    if (str === '1000') return '1M';
    return str + 'k';
  }
  return Math.round(n).toString();
}

function formatTurnCacheBadge(metrics, label, colors, isCompact, thresholds = {}) {
  const palette = colors || {};
  const reset = palette.reset || '';
  const dim = palette.dim || '';
  const safeLabel = label || 'cache';

  if (!metrics || metrics.available === false) {
    return `${palette.gray || ''}${dim}${safeLabel} --${reset}`;
  }

  const levels = thresholds && typeof thresholds === 'object' ? thresholds : {};
  const excellent = Number.isFinite(levels.excellent) ? levels.excellent : 80;
  const partial = Number.isFinite(levels.partial) ? levels.partial : 50;
  const hitRate = Number.isFinite(metrics.hitRate)
    ? Math.min(100, Math.max(0, metrics.hitRate))
    : 0;

  let style;
  if (hitRate >= excellent) {
    style = `${palette.green || palette.cyan || ''}${palette.bold || ''}`;
  } else if (hitRate >= partial) {
    style = palette.yellow || '';
  } else if (hitRate > 0) {
    style = `${palette.yellow || ''}${dim}`;
  } else {
    style = `${palette.gray || ''}${dim}`;
  }

  const absolute = isCompact
    ? ''
    : ` (${formatTokens(normalizeTokenCount(metrics.cacheRead) ?? 0)}/${formatTokens(normalizeTokenCount(metrics.totalPrompt) ?? 0)})`;
  return `${style}${safeLabel} ${hitRate.toFixed(1)}%${absolute}${reset}`;
}

/** Format seconds into "XhYm" / "Ym" / "now" (compact). */
function formatDuration(secs) {
  if (!Number.isFinite(secs)) return '';
  if (secs <= 0) return 'now';
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d >= 10) return `${d}d`;
  if (d > 0) return `${d}d${h}h`;
  if (h >= 10) return `${h}h`;
  if (h > 0) return `${h}h${m}m`;
  return `${m}m`;
}

function sanitizeTerminalText(value, maxLength = 120) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/\x1b\][^\x07]*?(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, maxLength);
}

/**
 * Format remainingFraction into an integer percentage.
 * Clamps non-100% values (e.g. 0.9953883) to at most 99% so that
 * fractional usage does not get rounded up to 100% and look stuck.
 */
function formatQuotaPercent(fraction) {
  if (fraction === undefined || fraction === null || Number.isNaN(fraction)) return 0;
  if (fraction >= 1) return 100;
  if (fraction <= 0) return 0;
  return Math.min(99, Math.max(0, Math.floor(fraction * 100)));
}

/**
 * Strip the leading "Gemini " prefix from a model display name.
 * For "Gemini <ver> <rest>", keeps "<ver> <rest>" when <rest> starts with
 * pro/flash/ultra/nano (case-insensitive), otherwise returns "<rest>".
 */
function stripGeminiPrefix(base) {
  const trimmed = String(base || '').trim();
  const match = /^Gemini\s+([\d.]+)\s+(.+)$/i.exec(trimmed);
  if (match) {
    const ver = match[1];
    const rest = match[2].trim();
    if (/^(pro|flash|ultra|nano)\b/i.test(rest)) {
      return `${ver} ${rest}`;
    }
    return rest;
  }
  return trimmed.replace(/^Gemini\s+/i, '').trim() || trimmed;
}

/**
 * Shorten known subscription plan names when compact mode is enabled.
 */
function formatPlanLabel(plan, compact = true) {
  if (!plan || typeof plan !== 'string' || !compact) return plan;
  const trimmed = plan.trim();
  if (/^google\s+ai\s+ultra$/i.test(trimmed)) return 'Ultra';
  if (/^google\s+ai\s+pro$/i.test(trimmed)) return 'Pro';
  if (/^google\s+ai\s+plus$/i.test(trimmed)) return 'Plus';
  if (/^gemini\s+code\s+assist\s+enterprise$/i.test(trimmed)) return 'Enterprise';
  if (/^gemini\s+code\s+assist\s+standard$/i.test(trimmed)) return 'Standard';
  return trimmed;
}

/**
 * Truncate str to at most maxLen characters ending with ellipsis.
 */
function truncateText(str, maxLen, ellipsis = '…') {
  if (!str) return '';
  const text = String(str);
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen) || maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  const suffix = typeof ellipsis === 'string' ? ellipsis : '…';
  if (maxLen <= suffix.length) {
    return suffix.slice(0, maxLen);
  }
  return text.slice(0, maxLen - suffix.length) + suffix;
}

/**
 * Format compact Git working-tree status indicators (`+*? ↑2↓1`, ASCII `+*? ^2v1`).
 * Returns `''` when disabled, missing, or clean with zero ahead/behind counts.
 *
 * @param {{ staged?: boolean, modified?: boolean, untracked?: boolean, ahead?: number, behind?: number }|null|undefined} gitStatus
 * @param {{ showGitStatus?: boolean, unicode?: boolean, colors?: Object }} [options]
 * @returns {string}
 */
function formatGitStatusSuffix(gitStatus, { showGitStatus = true, unicode = true, colors = {} } = {}) {
  if (!showGitStatus || !gitStatus || typeof gitStatus !== 'object') return '';
  const palette = colors && typeof colors === 'object' ? colors : {};
  const green = palette.green ?? palette.primary ?? ANSI_COLORS.green;
  const yellow = palette.yellow ?? palette.warning ?? ANSI_COLORS.yellow;
  const cyan = palette.cyan ?? ANSI_COLORS.cyan;
  const dim = palette.dim ?? '\x1b[2m';
  const reset = palette.reset ?? '\x1b[0m';

  let flags = '';
  if (gitStatus.staged) flags += `${green}+${reset}`;
  if (gitStatus.modified) flags += `${yellow}*${reset}`;
  if (gitStatus.untracked) flags += `${dim}?${reset}`;

  const ahead = Number(gitStatus.ahead);
  const behind = Number(gitStatus.behind);
  const ab = [];
  if (Number.isFinite(ahead) && ahead > 0) {
    ab.push(`${cyan}${unicode ? '↑' : '^'}${Math.floor(ahead)}${reset}`);
  }
  if (Number.isFinite(behind) && behind > 0) {
    ab.push(`${yellow}${unicode ? '↓' : 'v'}${Math.floor(behind)}${reset}`);
  }

  return flags + (ab.length > 0 ? ` ${ab.join('')}` : '');
}

/**
 * Format additional workspace entries for inline display, disambiguating
 * duplicate basenames with their parent directory name (`parent/base`).
 *
 * @param {string|null|undefined} primaryCwd
 * @param {string|null|undefined} currentDirName
 * @param {string[]|null|undefined} addedDirs
 * @param {Object<string, string>|null} [addedDirBranches=null]
 * @returns {Array<{ dir: string, label: string, branch: string|null }>}
 */
function formatAddedDirEntries(primaryCwd, currentDirName, addedDirs, addedDirBranches = null) {
  if (!Array.isArray(addedDirs) || addedDirs.length === 0) return [];
  const counts = new Map();
  const primaryBase = currentDirName || (primaryCwd ? path.basename(primaryCwd) : '');
  if (primaryBase) counts.set(primaryBase, 1);

  const normalized = addedDirs.filter(d => typeof d === 'string' && d.trim());
  for (const dir of normalized) {
    const base = path.basename(dir) || dir;
    counts.set(base, (counts.get(base) || 0) + 1);
  }

  return normalized.map(dir => {
    const base = path.basename(dir) || dir;
    let label = base;
    if ((counts.get(base) || 0) > 1) {
      const parent = path.basename(path.dirname(dir));
      if (parent) label = `${parent}/${base}`;
    }
    const branch = addedDirBranches && typeof addedDirBranches[dir] === 'string'
      ? addedDirBranches[dir]
      : null;
    return { dir, label, branch };
  });
}

function normalizeMaxAddedDirs(value, fallback = 2) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Build individual formatted additional workspace badge strings (`+dir(branch)` + optional `+N`)
 * with tight truncation caps and terminal escape sanitization.
 *
 * @param {Array<{ dir?: string, label: string, branch?: string|null }>} entries
 * @param {{ maxAddedDirs?: number, maxLabelLen?: number, maxBranchLen?: number, ellipsis?: string, colors?: Object }} [options]
 * @returns {string[]}
 */
function formatAddedDirBadges(entries, {
  maxAddedDirs = 2,
  maxLabelLen = 24,
  maxBranchLen = 18,
  ellipsis = '…',
  colors = {},
} = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const limit = normalizeMaxAddedDirs(maxAddedDirs, 2);
  if (limit === 0) return [];

  const palette = colors && typeof colors === 'object' ? colors : {};
  const green = palette.green ?? palette.primary ?? ANSI_COLORS.green;
  const blue = palette.blue ?? ANSI_COLORS.blue;
  const gray = palette.gray ?? palette.secondary ?? ANSI_COLORS.gray;
  const reset = palette.reset ?? '\x1b[0m';

  const rendered = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const cleanLabel = sanitizeTerminalText(entry.label || '', 80).trim();
    if (!cleanLabel) continue;
    const safeLabel = truncateText(cleanLabel, maxLabelLen, ellipsis);
    const cleanBranch = entry.branch ? sanitizeTerminalText(entry.branch, 80).trim() : '';
    const safeBranch = cleanBranch
      ? `${gray}(${truncateText(cleanBranch, maxBranchLen, ellipsis)})${reset}`
      : '';
    rendered.push(`${green}+${blue}${safeLabel}${reset}${safeBranch}`);
  }
  if (rendered.length === 0) return [];

  const visible = rendered.slice(0, limit);
  if (rendered.length > limit) {
    visible.push(`${gray}+${rendered.length - limit}${reset}`);
  }
  return visible;
}

/**
 * Render formatted additional workspace entries inline (`+dir(branch) +N`)
 * with tight truncation caps and terminal escape sanitization.
 *
 * @param {Array<{ dir?: string, label: string, branch?: string|null }>} entries
 * @param {{ maxAddedDirs?: number, maxLabelLen?: number, maxBranchLen?: number, ellipsis?: string, colors?: Object }} [options]
 * @returns {string}
 */
function formatAddedDirsInline(entries, options = {}) {
  return formatAddedDirBadges(entries, options).join(' ');
}

const COMPACT_EFFORT_ABBREVS = {
  xhigh: 'xh',
  high: 'h',
  medium: 'm',
  low: 'l',
  minimal: 'min',
  thinking: 'th',
};

/**
 * Merge partial Orchestrator `{ planner, executor }` configs in priority order
 * (first non-empty string per role wins).
 *
 * @param {...(Object|null|undefined)} sources
 * @returns {{ planner: string|null, executor: string|null }|null}
 */
function mergeOrchestratorConfig(...sources) {
  let planner = null;
  let executor = null;
  for (const src of sources) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    if (!planner && typeof src.planner === 'string' && src.planner.trim()) {
      planner = src.planner.trim();
    }
    if (!executor && typeof src.executor === 'string' && src.executor.trim()) {
      executor = src.executor.trim();
    }
    if (planner && executor) break;
  }
  return (planner || executor) ? { planner, executor } : null;
}

/**
 * Match Orchestrator router model display names or composite internal IDs
 * (e.g. "Orchestrator (Neon)", "orchestrator", "gemini-pro-orchestrator-neon").
 *
 * @param {string|null|undefined} name
 * @returns {boolean}
 */
function isOrchestratorModelName(name) {
  return /(?:^|[^a-z0-9])orchestrator(?:$|[^a-z0-9])/i.test(String(name || '').trim());
}

/**
 * Check whether an agyData.model object (or raw name string) represents an Orchestrator router model.
 * Inspects both `model.display_name` and `model.id`, falling back to `fallbackName`.
 *
 * @param {Object|string|null|undefined} model
 * @param {string} [fallbackName='']
 * @returns {boolean}
 */
function isOrchestratorModel(model, fallbackName = '') {
  if (typeof model === 'string') {
    if (model.trim()) return isOrchestratorModelName(model);
    return isOrchestratorModelName(fallbackName);
  }
  if (model && typeof model === 'object') {
    const displayName = typeof model.display_name === 'string' ? model.display_name.trim() : '';
    const modelId = typeof model.id === 'string' ? model.id.trim() : '';
    if (isOrchestratorModelName(displayName) || isOrchestratorModelName(modelId)) {
      return true;
    }
    if (!displayName && !modelId && fallbackName) {
      return isOrchestratorModelName(fallbackName);
    }
    return false;
  }
  return isOrchestratorModelName(fallbackName);
}

function stripModelProviderPrefix(value) {
  return sanitizeTerminalText(String(value || ''), 120)
    .trim()
    .replace(/^(?:vertex_ai|google|gemini|anthropic|openai)\//i, '')
    .replace(/^(?:us|eu|global)\.(?:anthropic|google|openai)\./i, '')
    .toLowerCase();
}

function normalizeModelKey(value) {
  return stripModelProviderPrefix(value).replace(/[^a-z0-9]+/g, '');
}

function tokenizeModelName(value) {
  return stripModelProviderPrefix(value)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isTokenPrefix(longer, shorter) {
  if (shorter.length === 0 || longer.length < shorter.length) return false;
  for (let i = 0; i < shorter.length; i++) {
    if (longer[i] !== shorter[i]) return false;
  }
  return true;
}

/**
 * Extract coarse model family, minor version (if present), and effort/reasoning tier
 * from a display name or internal model ID.
 *
 * @param {string|null|undefined} name
 * @returns {{ family: string, version: string, tier: string }}
 */
function extractModelFamilyAndTier(name) {
  const s = sanitizeTerminalText(String(name || ''), 120).toLowerCase();
  if (!s.trim()) return { family: '', version: '', tier: '' };

  let family = '';
  if (s.includes('argon')) family = 'argon';
  else if (s.includes('carbon')) family = 'carbon';
  else if (s.includes('neon')) family = 'neon';
  else if (s.includes('hydrogen')) family = 'hydrogen';
  else if (/flash[\s_-]*lite/.test(s)) family = 'flash-lite';
  else if (s.includes('flash')) family = 'flash';
  else if (/(?:^|[^a-z0-9])pro(?:$|[^a-z0-9])/.test(s)) family = 'pro';
  else if (/(?:^|[^a-z0-9])ultra(?:$|[^a-z0-9])/.test(s)) family = 'ultra';
  else if (/(?:^|[^a-z0-9])nano(?:$|[^a-z0-9])/.test(s)) family = 'nano';
  else if (s.includes('sonnet')) family = 'sonnet';
  else if (s.includes('opus')) family = 'opus';
  else if (s.includes('haiku')) family = 'haiku';
  else if (s.includes('gpt') && /(?:^|[^a-z0-9])mini(?:$|[^a-z0-9])/.test(s)) family = 'gpt-mini';
  else if (s.includes('gpt') && /(?:^|[^a-z0-9])oss(?:$|[^a-z0-9])/.test(s)) family = 'gpt-oss';
  else if (s.includes('gpt')) family = 'gpt';

  const verMatch = /(?:^|[^a-z0-9])(\d+)\.(\d+)(?:$|[^a-z0-9])/.exec(s)
    || /(?:^|[^a-z0-9])([1-9])-(\d)(?:$|[^a-z0-9])/.exec(s);
  const version = verMatch ? `${verMatch[1]}.${verMatch[2]}` : '';

  let tier = '';
  if (/(?:^|[^a-z0-9])(?:xhigh|extra[\s_-]*high)(?:$|[^a-z0-9])|\(xh\)/i.test(s)) tier = 'xhigh';
  else if (/(?:^|[^a-z0-9])thinking(?:$|[^a-z0-9])|\(th\)/i.test(s)) tier = 'thinking';
  else if (/(?:^|[^a-z0-9])high(?:$|[^a-z0-9])|\(h\)/i.test(s)) tier = 'high';
  else if (/(?:^|[^a-z0-9])(?:medium|tiered)(?:$|[^a-z0-9])|\(m\)/i.test(s)) tier = 'medium';
  else if (/(?:^|[^a-z0-9])extra[\s_-]*low(?:$|[^a-z0-9])/i.test(s)) tier = 'extra-low';
  else if (/(?:^|[^a-z0-9])minimal(?:$|[^a-z0-9])|\(min\)/i.test(s)) tier = 'minimal';
  else if (/(?:^|[^a-z0-9])low(?:$|[^a-z0-9])|\(l\)/i.test(s)) tier = 'low';

  return { family, version, tier };
}

function pickUnambiguousRole(matchesPlanner, matchesExecutor) {
  if (matchesPlanner && matchesExecutor) return { resolved: true, role: null, tied: true };
  if (matchesPlanner) return { resolved: true, role: 'planner', tied: false };
  if (matchesExecutor) return { resolved: true, role: 'executor', tied: false };
  return { resolved: false, role: null, tied: false };
}

/**
 * Determine whether `lastModel` corresponds unambiguously to the Orchestrator `planner`
 * or `executor` role. Uses multi-pass matching (exact normalized key -> exact normalized
 * display name -> token-boundary prefix with specificity & family/version/tier guards ->
 * family+tier -> compatible family) and returns `null` whenever roles are identical,
 * ambiguous, or have conflicting families/versions/tiers.
 *
 * @param {string} plannerRaw
 * @param {string} executorRaw
 * @param {string|null|undefined} lastModel
 * @returns {'planner'|'executor'|null}
 */
function resolveOrchestratorActiveRole(plannerRaw, executorRaw, lastModel) {
  const plannerClean = sanitizeTerminalText(String(plannerRaw || ''), 120).trim();
  const executorClean = sanitizeTerminalText(String(executorRaw || ''), 120).trim();
  const activeClean = sanitizeTerminalText(String(lastModel || ''), 120).trim();

  const plannerKey = normalizeModelKey(plannerClean);
  const executorKey = normalizeModelKey(executorClean);
  const activeKey = normalizeModelKey(activeClean);
  if (!activeKey || !plannerKey || !executorKey || plannerKey === executorKey) {
    return null;
  }

  // Pass 1: exact normalized key equality
  const exact = pickUnambiguousRole(activeKey === plannerKey, activeKey === executorKey);
  if (exact.resolved) return exact.role;

  const activeMeta = extractModelFamilyAndTier(activeClean);
  const plannerMeta = extractModelFamilyAndTier(plannerClean);
  const executorMeta = extractModelFamilyAndTier(executorClean);
  const sameRoleVariant = Boolean(
    plannerMeta.family &&
    plannerMeta.family === executorMeta.family &&
    (!plannerMeta.version || !executorMeta.version || plannerMeta.version === executorMeta.version)
  );

  const isRoleCompatible = (roleMeta) => {
    if (activeMeta.family && roleMeta.family && activeMeta.family !== roleMeta.family) {
      return false;
    }
    if (activeMeta.version && roleMeta.version && activeMeta.version !== roleMeta.version) {
      return false;
    }
    if (activeMeta.tier) {
      if (roleMeta.tier && roleMeta.tier !== activeMeta.tier) return false;
      if (!roleMeta.tier && sameRoleVariant) return false;
    }
    return true;
  };

  // Pass 2: exact normalized display-name equality (guarded by family/version/tier
  // compatibility so abbreviations like (Medium)/(Minimal)->(M) or stripped GPT-OSS tiers never collide)
  const activeDisplay = normalizeModelMatchValue(activeClean);
  const plannerDisplay = normalizeModelMatchValue(plannerClean);
  const executorDisplay = normalizeModelMatchValue(executorClean);
  if (activeDisplay) {
    const displayMatch = pickUnambiguousRole(
      Boolean(plannerDisplay) && activeDisplay === plannerDisplay && isRoleCompatible(plannerMeta),
      Boolean(executorDisplay) && activeDisplay === executorDisplay && isRoleCompatible(executorMeta)
    );
    if (displayMatch.resolved) return displayMatch.role;
  }

  // Pass 3: token-boundary prefix match (respecting family/version/tier compatibility and
  // preferring the longer/more-specific matched prefix, e.g. GPT-5 Mini over GPT-5)
  const activeTokens = tokenizeModelName(activeClean);
  const plannerTokens = tokenizeModelName(plannerClean);
  const executorTokens = tokenizeModelName(executorClean);

  const prefixScore = (roleTokens, roleMeta) => {
    if (!isRoleCompatible(roleMeta)) return 0;
    if (isTokenPrefix(activeTokens, roleTokens)) return roleTokens.length;
    if (isTokenPrefix(roleTokens, activeTokens)) return activeTokens.length;
    return 0;
  };

  const plannerScore = prefixScore(plannerTokens, plannerMeta);
  const executorScore = prefixScore(executorTokens, executorMeta);
  if (plannerScore > 0 || executorScore > 0) {
    if (plannerScore > executorScore) return 'planner';
    if (executorScore > plannerScore) return 'executor';
    if (activeMeta.family && activeMeta.tier) {
      const familyTier = pickUnambiguousRole(
        plannerMeta.family === activeMeta.family && plannerMeta.tier === activeMeta.tier && isRoleCompatible(plannerMeta),
        executorMeta.family === activeMeta.family && executorMeta.tier === activeMeta.tier && isRoleCompatible(executorMeta)
      );
      if (familyTier.resolved) return familyTier.role;
    }
    return null;
  }

  // Pass 4: family + tier match for non-prefix internal model IDs (guarded by version compatibility)
  if (!activeMeta.family) return null;
  if (activeMeta.tier) {
    const familyTier = pickUnambiguousRole(
      plannerMeta.family === activeMeta.family && plannerMeta.tier === activeMeta.tier && isRoleCompatible(plannerMeta),
      executorMeta.family === activeMeta.family && executorMeta.tier === activeMeta.tier && isRoleCompatible(executorMeta)
    );
    if (familyTier.resolved) return familyTier.role;
  }

  // Pass 5: unambiguous family-only match (e.g. gemini-pro-agent <-> Gemini 3.1 Pro (High)),
  // rejecting roles whose family, version, or explicit tier contradicts lastModel.
  const familyOnly = pickUnambiguousRole(
    plannerMeta.family === activeMeta.family && isRoleCompatible(plannerMeta),
    executorMeta.family === activeMeta.family && isRoleCompatible(executorMeta)
  );
  if (familyOnly.resolved) return familyOnly.role;

  return null;
}

function shortenOrchestratorModelBase(base) {
  const trimmed = String(base || '').trim();
  if (/^Gemini\b/i.test(trimmed)) return stripGeminiPrefix(trimmed);
  const claudeMatch = /^Claude\s+(.+)$/i.exec(trimmed);
  if (claudeMatch) return claudeMatch[1].trim();
  return trimmed;
}

function formatOrchestratorPart(rawName, { unicode = true, compactEffort = false } = {}) {
  const trimmed = sanitizeTerminalText(String(rawName || '').trim(), 60).trim();
  if (!trimmed) return '';
  const match = /^(.+?)\s*\(([^)]+)\)$/.exec(trimmed);
  if (!match) {
    return sanitizeTerminalText(shortenOrchestratorModelBase(trimmed), 24).trim();
  }
  const shortBase = sanitizeTerminalText(shortenOrchestratorModelBase(match[1]), 24).trim();
  if (!shortBase) return '';
  const effort = match[2].trim().toLowerCase();
  if (!effort) return shortBase;
  if (compactEffort) {
    const shortEff = COMPACT_EFFORT_ABBREVS[effort] || effort;
    return `${shortBase}(${shortEff})`;
  }
  return `${shortBase} ${unicode ? '◑ ' : ''}${effort}`;
}

/**
 * Format an Orchestrator dual-model badge (`[Planner → Executor]`) with active-role
 * highlighting based on the last resolved model observed in `transcript.jsonl`.
 *
 * @param {{ orchestrator?: { planner?: string|null, executor?: string|null }|null, lastModel?: string|null, unicode?: boolean, compactEffort?: boolean, color?: string, dim?: string, reset?: string, prefix?: string }} params
 * @returns {string|null}
 */
function formatOrchestratorBadge({
  orchestrator,
  lastModel = null,
  unicode = true,
  compactEffort = false,
  color = ANSI_COLORS.green,
  dim = '\x1b[2m',
  reset = '\x1b[0m',
  prefix = '',
} = {}) {
  if (!orchestrator || typeof orchestrator !== 'object') return null;
  const plannerRaw = typeof orchestrator.planner === 'string' ? orchestrator.planner.trim() : '';
  const executorRaw = typeof orchestrator.executor === 'string' ? orchestrator.executor.trim() : '';
  if (!plannerRaw && !executorRaw) return null;

  const plannerText = formatOrchestratorPart(plannerRaw, { unicode, compactEffort });
  const executorText = formatOrchestratorPart(executorRaw, { unicode, compactEffort });
  if (!plannerText && !executorText) return null;

  const safePrefix = prefix ? sanitizeTerminalText(prefix, 8) : '';
  if (plannerText && !executorText) return `${color}${safePrefix}[${plannerText}]${reset}`;
  if (!plannerText && executorText) return `${color}${safePrefix}[${executorText}]${reset}`;

  const activeRole = resolveOrchestratorActiveRole(plannerRaw, executorRaw, lastModel);
  const arrow = unicode ? (compactEffort ? '→' : ' → ') : (compactEffort ? '->' : ' -> ');

  if (activeRole === 'planner') {
    return `${color}${safePrefix}[${plannerText}${reset}${dim}${arrow}${reset}${color}${dim}${executorText}${reset}${color}]${reset}`;
  }
  if (activeRole === 'executor') {
    return `${color}${safePrefix}[${reset}${color}${dim}${plannerText}${reset}${dim}${arrow}${reset}${color}${executorText}]${reset}`;
  }
  return `${color}${safePrefix}[${plannerText}${reset}${dim}${arrow}${reset}${color}${executorText}]${reset}`;
}

module.exports = {
  ANSI_COLORS,
  DEFAULT_THRESHOLDS,
  DEFAULT_COLUMN_WIDTH,
  QUOTA_CHROME_WIDTH,
  TIER_ABBREVS,
  COMPACT_EFFORT_ABBREVS,
  abbreviateDisplayName,
  simplifyModelName,
  compactModelName,
  stripGeminiPrefix,
  formatPlanLabel,
  truncateText,
  formatGitStatusSuffix,
  normalizeMaxAddedDirs,
  formatAddedDirEntries,
  formatAddedDirBadges,
  formatAddedDirsInline,
  isOrchestratorModelName,
  isOrchestratorModel,
  mergeOrchestratorConfig,
  normalizeModelKey,
  extractModelFamilyAndTier,
  resolveOrchestratorActiveRole,
  shortenOrchestratorModelBase,
  formatOrchestratorPart,
  formatOrchestratorBadge,
  normalizeModelMatchValue,
  modelNamesMatch,
  modelIncludesCacheInInput,
  calculateTurnCacheMetrics,
  formatTurnCacheBadge,
  sanitizeTerminalText,
  formatTokens,
  formatDuration,
  formatQuotaPercent,
};
