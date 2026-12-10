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

module.exports = {
  ANSI_COLORS,
  DEFAULT_THRESHOLDS,
  DEFAULT_COLUMN_WIDTH,
  QUOTA_CHROME_WIDTH,
  TIER_ABBREVS,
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
