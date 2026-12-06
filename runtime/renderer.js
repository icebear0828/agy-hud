'use strict';

const { execFileSync } = require('child_process');
const { supportsUnicode } = require('./encoding.js');
const {
  ANSI_COLORS,
  DEFAULT_THRESHOLDS,
  DEFAULT_COLUMN_WIDTH,
  QUOTA_CHROME_WIDTH,
  abbreviateDisplayName,
  simplifyModelName,
  compactModelName,
  modelNamesMatch,
  modelIncludesCacheInInput,
  calculateTurnCacheMetrics,
  formatTurnCacheBadge,
  sanitizeTerminalText,
  formatTokens,
  formatDuration,
  formatQuotaPercent,
} = require('./renderer/format.js');
const {
  LANGUAGE_TEXT,
  resolveLanguage,
} = require('./renderer/lang.js');
const { createQuotaRenderers } = require('./renderer/quota-render.js');
const { pickCriticalWindow, classifyQuotaWindow, isObservationExpired } = require('./quota/models.js');
const { getSessionCostUsd, formatUsd } = require('./cost.js');
const { getCostTotals } = require('./daily-cost.js');
const { getOutputSpeed } = require('./speed.js');
const { getQuotaCapacityEstimates, resolveQuotaBucket } = require('./quota-capacity.js');

const ANSI_STRIP_RE = /\x1b\[[0-9;]*m/g;

function visibleWidth(str) {
  if (!str) return 0;
  const plain = str.replace(ANSI_STRIP_RE, '');
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

/** Detect live terminal width even when stdin/stdout are piped by agy. */
function detectColumns(agyData, display) {
  if (typeof display?.maxWidth === 'number' && display.maxWidth > 20) return display.maxWidth;
  const fromPayload = Number(
    agyData?.terminal_width ||
    agyData?.terminal?.columns ||
    agyData?.columns ||
    0
  );
  if (fromPayload > 20) return Math.max(40, fromPayload - 4);
  const fromEnv = Number(process.env.COLUMNS || 0);
  if (fromEnv > 20) return fromEnv;
  if (process.stdout && process.stdout.columns > 20) return Math.max(40, process.stdout.columns - 4);
  if (process.platform === 'darwin' || process.platform === 'linux') {
    try {
      const flag = process.platform === 'darwin' ? ['-f', '/dev/tty', 'size'] : ['-F', '/dev/tty', 'size'];
      const out = execFileSync('/bin/stty', flag, { encoding: 'utf8', timeout: 150, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const cols = Number(out.split(/\s+/)[1]);
      if (cols > 20) return Math.max(40, cols - 4);
    } catch {}
  }
  return 132;
}

function joinAdaptive(parts, sep, maxCols) {
  const valid = parts.filter(Boolean);
  if (valid.length === 0) return '';
  if (!maxCols) return valid.join(sep);
  const sepW = visibleWidth(sep);
  const lines = [];
  let cur = [];
  let curW = 0;
  for (const part of valid) {
    const pw = visibleWidth(part);
    if (cur.length > 0 && curW + sepW + pw > maxCols) {
      lines.push(cur.join(sep));
      cur = [part];
      curW = pw;
    } else {
      curW += (cur.length > 0 ? sepW : 0) + pw;
      cur.push(part);
    }
  }
  if (cur.length > 0) lines.push(cur.join(sep));
  return lines.join('\n');
}

function truncateText(str, maxLen, ellipsis = '…') {
  if (!str || str.length <= maxLen) return str || '';
  const keep = Math.max(1, maxLen - ellipsis.length);
  return str.slice(0, keep) + ellipsis;
}

function formatPlanLabel(plan, compact = true) {
  if (!plan || !compact) return plan;
  const trimmed = plan.trim();
  if (/^google\s+ai\s+ultra$/i.test(trimmed)) return 'Ultra';
  if (/^google\s+ai\s+pro$/i.test(trimmed)) return 'Pro';
  if (/^google\s+ai\s+plus$/i.test(trimmed)) return 'Plus';
  if (/^gemini\s+code\s+assist\s+enterprise$/i.test(trimmed)) return 'Enterprise';
  if (/^gemini\s+code\s+assist\s+standard$/i.test(trimmed)) return 'Standard';
  return trimmed;
}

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

function extractProviderWindows(data, now = Date.now()) {
  const isImageModel = (q) => Boolean((q?.id && q.id.includes('image')) || (q?.displayName && q.displayName.toLowerCase().includes('image')));
  const pw = {
    Google: { fiveHour: null, weekly: null },
    Claude: { fiveHour: null, weekly: null },
    Argon: { fiveHour: null, weekly: null },
  };
  for (const q of data || []) {
    if (!q || isImageModel(q)) continue;
    const isArgon = /argon/i.test(q.id || q.displayName);
    const isGoogle = !isArgon && (q.modelProvider === 'MODEL_PROVIDER_GOOGLE' || /gemini/i.test(q.id || q.displayName));
    const isClaude = q.modelProvider === 'MODEL_PROVIDER_ANTHROPIC' || /claude/i.test(q.id || q.displayName) || /gpt/i.test(q.id || q.displayName);
    const key = isArgon ? 'Argon' : isGoogle ? 'Google' : isClaude ? 'Claude' : null;
    if (!key) continue;

    const hasValidFiveHour = Boolean(q.windows?.fiveHour && !isObservationExpired(q.windows.fiveHour, now));
    const hasValidWeekly = Boolean(q.windows?.weekly && !isObservationExpired(q.windows.weekly, now));

    if (hasValidFiveHour) {
      const cur = pw[key].fiveHour;
      const win = q.windows.fiveHour;
      if (!cur || (win.observedAt || 0) > (cur.observedAt || 0) ||
          ((win.observedAt || 0) === (cur.observedAt || 0) && win.remainingFraction < cur.remainingFraction)) {
        pw[key].fiveHour = win;
      }
    }
    if (hasValidWeekly) {
      const cur = pw[key].weekly;
      const win = q.windows.weekly;
      if (!cur || (win.observedAt || 0) > (cur.observedAt || 0) ||
          ((win.observedAt || 0) === (cur.observedAt || 0) && win.remainingFraction < cur.remainingFraction)) {
        pw[key].weekly = win;
      }
    }
    if (q.resetTime && !hasValidFiveHour && !hasValidWeekly) {
      const winType = classifyQuotaWindow(q.resetTime, now);
      if (winType === 'fiveHour' && (!pw[key].fiveHour || q.remainingFraction < pw[key].fiveHour.remainingFraction)) {
        pw[key].fiveHour = { remainingFraction: q.remainingFraction, resetTime: q.resetTime };
      } else if (winType === 'weekly' && (!pw[key].weekly || q.remainingFraction < pw[key].weekly.remainingFraction)) {
        pw[key].weekly = { remainingFraction: q.remainingFraction, resetTime: q.resetTime };
      }
    } else if (!q.resetTime && !q.windows?.fiveHour && !q.windows?.weekly) {
      if (!pw[key].fiveHour && key !== 'Argon') pw[key].fiveHour = { remainingFraction: q.remainingFraction, resetTime: null };
      if (!pw[key].weekly) pw[key].weekly = { remainingFraction: q.remainingFraction, resetTime: null };
    }
  }
  const applyAuthWindow = (currentWin, authWin) => {
    if (!authWin || isObservationExpired(authWin, now)) return currentWin;
    if (!authWin.resetTime && currentWin?.resetTime && !isObservationExpired(currentWin, now)) {
      return { ...authWin, resetTime: currentWin.resetTime };
    }
    return authWin;
  };
  const pq = data?.providerQuota;
  if (pq && typeof pq === 'object') {
    pw.Google.fiveHour = applyAuthWindow(pw.Google.fiveHour, pq.google?.fiveHour);
    pw.Google.weekly = applyAuthWindow(pw.Google.weekly, pq.google?.weekly);
    pw.Claude.fiveHour = applyAuthWindow(pw.Claude.fiveHour, pq.claude?.fiveHour);
    pw.Claude.weekly = applyAuthWindow(pw.Claude.weekly, pq.claude?.weekly);
    pw.Argon.fiveHour = applyAuthWindow(pw.Argon.fiveHour, pq.argon?.fiveHour);
    pw.Argon.weekly = applyAuthWindow(pw.Argon.weekly, pq.argon?.weekly);
  }
  return pw;
}

/**
 * Renders the HUD string for the status line using native ANSI escape codes.
 * Falls back to ASCII when the terminal can't render box-drawing / Nerd Font
 * glyphs (detected via encoding.js, override via env or config.display.unicode).
 *
 * @param {Object} state
 * @param {Object} agyData
 * @param {Object} config
 * @param {Array}  quotaData  — from quota.js getQuota()
 * @param {string} tierName
 * @param {Object} updateInfo — local cache info about updates
 * @returns {string}
 */
function renderHUD(state, agyData, config, quotaData, tierName, updateInfo) {
  const display = config?.display || {};
  const useNerd = display.useNerdFonts === true;

  // Explicit env overrides take precedence over config.display.unicode,
  // followed by config.display.unicode, then runtime terminal detection.
  let unicode;
  if (process.env.AGY_HUD_FORCE_ASCII === '1') {
    unicode = false;
  } else if (process.env.AGY_HUD_FORCE_UNICODE === '1') {
    unicode = true;
  } else if (typeof display.unicode === 'boolean') {
    unicode = display.unicode;
  } else {
    unicode = supportsUnicode();
  }

  const showGitBranch = display.showGitBranch !== false;
  const showTokenBar = display.showTokenBar !== false;
  const showBreadcrumbs = display.showBreadcrumbs !== false;
  const showCurrentDir = display.showCurrentDir !== false;
  const showUsername = display.showUsername === true;
  const showTurnCacheHitRate = display.showTurnCacheHitRate === true;
  const showImageQuota = display.showImageQuota === true;
  const showQuotaCapacity = display.showQuotaCapacity !== false;
  const showQuotaBudget = display.showQuotaBudget !== false;
  const showCost = display.showCost === true;
  const showDailyCost = display.showDailyCost === true;
  const showWeeklyCost = display.showWeeklyCost === true;
  const showSpeed = display.showSpeed === true;
  const quotaStyle = display.quotaStyle || 'table';
  const isAdaptive = quotaStyle === 'adaptive';
  const isCompact = quotaStyle === 'compact';
  const showModeBadges = display.showModeBadges !== false;
  const showRuntimeBadges = display.showRuntimeBadges !== false;
  const compactPlanName = display.compactPlanName !== false;
  const text = LANGUAGE_TEXT[resolveLanguage(config)];

  // ANSI escape sequences
  const reset = '\x1b[0m';
  const bold = '\x1b[1m';
  const dim = '\x1b[2m';

  const getThemeColor = (key, defaultColor) => {
    const theme = config?.theme && typeof config.theme === 'object' ? config.theme : null;
    const name = theme?.[key] || defaultColor;
    return ANSI_COLORS[name] || ANSI_COLORS[defaultColor];
  };

  const primaryColor = getThemeColor('primary', 'green');
  const secondaryColor = getThemeColor('secondary', 'gray');
  const warningColor = getThemeColor('warning', 'yellow');
  const criticalColor = getThemeColor('critical', 'red');

  const gray = secondaryColor;
  const blue = ANSI_COLORS.blue;
  const magenta = ANSI_COLORS.magenta;
  const yellow = warningColor;
  const cyan = ANSI_COLORS.cyan;
  const green = primaryColor;
  const red = criticalColor;

  const warnThresh = typeof config?.thresholds?.warning === 'number'
    ? config.thresholds.warning
    : DEFAULT_THRESHOLDS.warning;
  const critThresh = typeof config?.thresholds?.critical === 'number'
    ? config.thresholds.critical
    : DEFAULT_THRESHOLDS.critical;

  const columnWidth = typeof display.columnWidth === 'number'
    ? display.columnWidth
    : DEFAULT_COLUMN_WIDTH;
  const nameWidth = Math.max(10, columnWidth - QUOTA_CHROME_WIDTH);

  // Box-drawing glyphs with ASCII fallback
  const glyph = unicode
    ? { bar: '█', empty: '░', vbar: '│', hbar: '─', ellipsis: '…' }
    : { bar: '#', empty: '-', vbar: '|', hbar: '-', ellipsis: '...' };

  // Icons: Nerd Font > emoji > plain ASCII
  let branchIcon, planIcon, stepIcon, taskIcon, tokenIcon, ctxIcon, modelIcon;
  if (useNerd) {
    branchIcon = ' ';
    planIcon = '󰌢 ';
    stepIcon = ' ';
    taskIcon = ' ';
    tokenIcon = '󰚩 ';
    ctxIcon = '󱔐 ';
    modelIcon = '󰚗 ';
  } else if (unicode) {
    branchIcon = '⎇ ';
    planIcon = '❖ ';
    stepIcon = '⚡ ';
    taskIcon = '✓ ';
    tokenIcon = '⚿ ';
    ctxIcon = '⛁ ';
    modelIcon = '🤖 ';
  } else {
    branchIcon = '[B] ';
    planIcon = '[P] ';
    stepIcon = '[S] ';
    taskIcon = '[T] ';
    tokenIcon = '[Tk] ';
    ctxIcon = '[C] ';
    modelIcon = '[M] ';
  }

  // Override via config.icons if present — strip control/escape sequences first
  if (config && config.icons) {
    const sanitizeIcon = (v) => sanitizeTerminalText(v, 8);
    if (config.icons.branch !== undefined) branchIcon = sanitizeIcon(config.icons.branch);
    if (config.icons.plan !== undefined) planIcon = sanitizeIcon(config.icons.plan);
    if (config.icons.step !== undefined) stepIcon = sanitizeIcon(config.icons.step);
    if (config.icons.task !== undefined) taskIcon = sanitizeIcon(config.icons.task);
    if (config.icons.token !== undefined) tokenIcon = sanitizeIcon(config.icons.token);
    if (config.icons.ctx !== undefined) ctxIcon = sanitizeIcon(config.icons.ctx);
    if (config.icons.model !== undefined) modelIcon = sanitizeIcon(config.icons.model);
  }

  const branchName = `${blue}${branchIcon}${sanitizeTerminalText(state.branch || 'unknown', 80)}${reset}`;

  // Data extraction
  const usage = agyData?.context_window || {};
  const totalInput = usage.total_input_tokens || 0;
  const totalOutput = usage.total_output_tokens || 0;
  const rawCtxPercent = usage.used_percentage;
  const ctxPercent = Number.isFinite(rawCtxPercent)
    ? Math.min(100, Math.max(0, rawCtxPercent))
    : 0;
  const plan = sanitizeTerminalText(tierName || agyData?.plan_tier || 'Free', 80);

  // Extract model information
  const rawModelName = agyData?.model?.display_name || agyData?.model?.id || 'Unknown Model';
  const modelName = sanitizeTerminalText(simplifyModelName(rawModelName), 80);

  const createProgressBar = (percent, color, width = 10, isUsage = true) => {
    const safePercent = Number.isFinite(percent)
      ? Math.min(100, Math.max(0, percent))
      : 0;
    const completed = Math.min(width, Math.max(0, Math.round((safePercent / 100) * width)));
    const remaining = Math.max(0, width - completed);

    // Auto-color based on usage vs remaining
    let finalColor = color;
    if (isUsage) {
      if (safePercent > critThresh * 100) finalColor = red;
      else if (safePercent > warnThresh * 100) finalColor = yellow;
    } else {
      if (safePercent <= (1 - critThresh) * 100) finalColor = red;
      else if (safePercent <= (1 - warnThresh) * 100) finalColor = yellow;
      else finalColor = green;
    }

    return `${finalColor}[${glyph.bar.repeat(completed)}${glyph.empty.repeat(remaining)}]${reset}`;
  };

  const truncateAndPad = (str, width) => {
    if (str.length > width) {
      const ellipsis = glyph.ellipsis;
      if (width <= ellipsis.length) return ellipsis.slice(0, Math.max(0, width));
      return str.substring(0, width - ellipsis.length) + ellipsis;
    }
    return str.padEnd(width, ' ');
  };

  const divider = ` ${gray}${glyph.vbar}${reset} `;

  // Layer 1: identity + status
  const line1Parts = [
    `${green}${modelName}${reset}`,
    `${magenta}${plan}${reset}`,
  ];
  if (showGitBranch) line1Parts.unshift(branchName);
  const currentDir = sanitizeTerminalText(state.currentDir || '', 80);
  if (showCurrentDir && currentDir) {
    line1Parts.unshift(`${blue}${currentDir}${reset}`);
  }
  const username = sanitizeTerminalText(display.username || state.username || '', 80);
  if (showUsername && username) {
    line1Parts.unshift(`${cyan}${username}${reset}`);
  }
  // Cost tracking & formatting
  let sevenDayResetAt = null;
  if (quotaData?.providerQuota?.google?.weekly?.resetTime) {
    sevenDayResetAt = quotaData.providerQuota.google.weekly.resetTime;
  } else if (Array.isArray(quotaData)) {
    const weeklyQ = quotaData.find(q => q.windows?.weekly?.resetTime);
    if (weeklyQ) sevenDayResetAt = weeklyQ.windows.weekly.resetTime;
  }

  const costTotals = state?.costTotals ?? ((showCost || showDailyCost || showWeeklyCost)
    ? getCostTotals(agyData, { allowRoutedCost: display.showRoutedCost, sevenDayResetAt }, undefined, state)
    : null);
  const sessionCost = showCost
    ? (costTotals?.sessionUsd ?? getSessionCostUsd(agyData, state, { allowRoutedCost: display.showRoutedCost }))
    : null;

  const costSegments = [
    sessionCost !== null ? `${text.costLabel} ${formatUsd(sessionCost)}` : null,
    showDailyCost && costTotals ? `${text.todayLabel} ${formatUsd(costTotals.todayUsd)}` : null,
    showWeeklyCost && costTotals?.weekUsd != null ? `${text.weekLabel} ${formatUsd(costTotals.weekUsd)}` : null,
  ].filter(Boolean);

  if (costSegments.length > 0) {
    line1Parts.push(`${gray}${costSegments.join(' | ')}${reset}`);
  }

  // Token speed calculation & formatting
  const outputSpeed = state?.outputSpeed !== undefined
    ? state.outputSpeed
    : (showSpeed ? getOutputSpeed(agyData, null, state) : null);

  if (showSpeed && outputSpeed !== null && Number.isFinite(outputSpeed)) {
    line1Parts.push(`${gray}${text.outLabel}: ${outputSpeed.toFixed(1)} ${text.tokPerSec}${reset}`);
  }

  if (updateInfo && updateInfo.updateAvailable) {
    const updateIcon = unicode ? '⟳' : '[UP]';
    const safeVersion = sanitizeTerminalText(updateInfo.latestVersion, 40);
    if (safeVersion) {
      line1Parts.push(`${yellow}${updateIcon} v${safeVersion}${reset}`);
    }
  }
  const line1 = line1Parts.join(divider);

  const firstNumber = (...values) => values.find(value => Number.isFinite(value));
  const agyCurrentUsage = usage.current_usage || {};
  const transcriptUsage = state?.usage || {};
  const transcriptCurrentUsage = transcriptUsage.current_usage || {};
  const cacheRead = firstNumber(
    agyCurrentUsage.cache_read_input_tokens,
    usage.cache_read_input_tokens,
    transcriptCurrentUsage.cache_read_input_tokens,
    transcriptUsage.cache_read_input_tokens
  ) ?? 0;
  const cacheWrite = firstNumber(
    agyCurrentUsage.cache_creation_input_tokens,
    usage.cache_creation_input_tokens,
    transcriptCurrentUsage.cache_creation_input_tokens,
    transcriptUsage.cache_creation_input_tokens
  ) ?? 0;
  const cacheTotal = cacheRead + cacheWrite;

  let inTokens = firstNumber(
    agyCurrentUsage.input_tokens,
    transcriptCurrentUsage.input_tokens
  );
  if (inTokens === undefined) {
    inTokens = Math.max(0, totalInput - cacheTotal);
  } else if (inTokens >= cacheTotal && modelIncludesCacheInInput(rawModelName)) {
    inTokens = Math.max(0, inTokens - cacheTotal);
  }
  const outTokens = totalOutput;

  const hasCacheTelemetry = candidate => candidate && typeof candidate === 'object' && (
    Object.hasOwn(candidate, 'cache_read_input_tokens') ||
    Object.hasOwn(candidate, 'cache_creation_input_tokens')
  );
  const hasCompleteTurnCacheUsage = candidate => candidate && typeof candidate === 'object' &&
    Number.isFinite(candidate.input_tokens) && candidate.input_tokens >= 0 &&
    Number.isFinite(candidate.cache_read_input_tokens) && candidate.cache_read_input_tokens >= 0 &&
    (candidate.cache_creation_input_tokens === undefined || (Number.isFinite(candidate.cache_creation_input_tokens) && candidate.cache_creation_input_tokens >= 0));
  const turnUsageCandidates = [
    agyCurrentUsage,
    usage,
    transcriptCurrentUsage,
    transcriptUsage,
    state?.transcriptTotals?.lastTurn,
  ];
  const turnUsage = turnUsageCandidates.find(hasCompleteTurnCacheUsage);
  const turnCacheMetrics = turnUsage
    ? calculateTurnCacheMetrics(turnUsage, rawModelName)
    : turnUsageCandidates.some(hasCacheTelemetry) ? { available: false } : null;

  // Apply cache smoothing adaption to absorb CLI truncation/fluctuation bugs,
  // or prefer authoritative cumulative session totals from transcript.jsonl when present.
  let displayCache = cacheTotal;
  let displayIn = inTokens;
  let displayOut = outTokens;
  let isCacheSmoothApplied = false;

  if (state?.transcriptTotals && state.transcriptTotals.stepsWithUsage > 0) {
    displayIn = Math.max(0, Number(state.transcriptTotals.uncachedIn) || 0);
    displayCache = Math.max(
      0,
      (Number(state.transcriptTotals.cacheRead) || 0) + (Number(state.transcriptTotals.cacheWrite) || 0)
    );
    displayOut = Math.max(outTokens, Number(state.transcriptTotals.out) || 0);
  } else {
    const maxHistCache = state.maxHistoricalCache || 0;
    if (cacheTotal === 0 && maxHistCache > 10000 && inTokens >= maxHistCache * 0.9) {
      displayCache = maxHistCache;
      displayIn = Math.max(0, inTokens - maxHistCache);
      isCacheSmoothApplied = true;
    }
  }

  const tokenTotal = displayIn + displayOut + displayCache;

  // Compact token format: Tokens 150k (in: 127k, out: 23k, cache: Xk)
  const detailParts = [`in: ${formatTokens(displayIn)}`, `out: ${formatTokens(displayOut)}`];
  if (displayCache > 0) {
    const cacheLabel = isCacheSmoothApplied ? `${formatTokens(displayCache)}*` : formatTokens(displayCache);
    detailParts.push(`cache: ${cacheLabel}`);
  }
  const tokenParts = isCompact
    ? formatTokens(tokenTotal)
    : `${formatTokens(tokenTotal)} ${gray}(${reset}${detailParts.join(', ')}${gray})${reset}`;
  const tokenPrefix = tokenIcon === '[Tk] ' ? 'Tokens' : `${tokenIcon}Tokens`;
  const tokensStr = `${cyan}${tokenPrefix} ${tokenParts}${reset}`;
  const ctxBar = createProgressBar(ctxPercent, cyan, 10, true);
  const ctxPctStr = `${Math.round(ctxPercent)}%`;
  const ctxStr = `${cyan}${ctxIcon}${formatTokens(totalInput)}/${formatTokens(usage.context_window_size || 0)}${reset} ${ctxBar} ${cyan}${ctxPctStr}${reset}`;

  // Quota capacity & USD budget estimate (5h & weekly)
  const quotaCapacity = (!showQuotaCapacity && !showQuotaBudget)
    ? null
    : (state?.quotaCapacity !== undefined
      ? state.quotaCapacity
      : getQuotaCapacityEstimates(agyData, state, quotaData, {
          minDeltaQ: display.quotaCapacityMinDelta,
          tierName,
          quotaSource: state?.quotaSource || 'cache',
        }));

  // ─── Adaptive 2-Row Layout (opt-in via quotaStyle: "adaptive") ──────────────
  // Row 1 (pure text): [Model ◑ tier] [mode] │ dir git:(branch) │ Plan │ runtime │ Tokens ...
  // Row 2 (unified gauge strip): Context ████░░ 44% │ Google 5h/wk │ Claude 5h/wk │ Argon
  // Row 3 (optional pure text): ≈ Budget │ ≈ Est (when calibrated/ready)
  // Keeping all progress bars on a single horizontal row avoids vertical block fusion
  // in terminals with box-drawing shaders (e.g. cmux).
  if (isAdaptive) {
    const cols = detectColumns(agyData, display);
    const brightBlue = '\x1b[94m';
    const brightMagenta = '\x1b[95m';
    const sep = ` ${dim}${glyph.vbar}${reset} `;
    const dot = ` ${dim}${unicode ? '·' : '.'}${reset} `;

    const smoothBar = (percent, color, width = 8, isUsage = true) => {
      const safePct = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
      const completed = Math.min(width, Math.max(0, Math.round((safePct / 100) * width)));
      const remaining = Math.max(0, width - completed);
      let finalColor = color;
      if (isUsage) {
        if (safePct >= critThresh * 100) finalColor = red;
        else if (safePct >= warnThresh * 100) finalColor = yellow;
      } else {
        if (safePct <= (1 - critThresh) * 100) finalColor = red;
        else if (safePct <= (1 - warnThresh) * 100) finalColor = yellow;
      }
      return `${finalColor}${glyph.bar.repeat(completed)}${dim}${glyph.empty.repeat(remaining)}${reset}`;
    };

    const r1 = [];
    if (showUsername && username) r1.push(`${dim}${username}${reset}`);

    const mMatch = /^(.+?)\s*\(([^)]+)\)$/.exec(rawModelName.trim());
    const modelBadge = mMatch
      ? `${cyan}[${sanitizeTerminalText(stripGeminiPrefix(mMatch[1].trim()), 50)} ${unicode ? '◑ ' : ''}${sanitizeTerminalText(mMatch[2].trim().toLowerCase(), 20)}]${reset}`
      : `${cyan}[${sanitizeTerminalText(stripGeminiPrefix(modelName), 50)}]${reset}`;

    const identityParts = [modelBadge];
    if (showModeBadges) {
      const cycleMode = sanitizeTerminalText(agyData?.cycle_mode || '', 24);
      if (cycleMode) {
        const modeColor = cycleMode === 'plan' ? yellow
          : cycleMode === 'auto' ? green
          : cycleMode === 'accept-edits' ? magenta
          : dim;
        identityParts.push(`${modeColor}[${cycleMode}]${reset}`);
      }
      if (agyData?.sandbox?.enabled === true) {
        identityParts.push(`${cyan}[sandbox]${reset}`);
      }
      const agentName = sanitizeTerminalText(agyData?.agent?.name || '', 24);
      if (agentName) {
        identityParts.push(`${brightMagenta}@${agentName}${reset}`);
      }
      const vimMode = sanitizeTerminalText(agyData?.vim?.mode || '', 16);
      if (vimMode) {
        identityParts.push(`${dim}[${vimMode}]${reset}`);
      }
    }
    r1.push(identityParts.join(' '));

    const adaptiveDir = truncateText(currentDir, 36, glyph.ellipsis);
    const adaptiveBranch = truncateText(sanitizeTerminalText(state.branch || '', 80), 28, glyph.ellipsis);
    const dirIcon = useNerd ? '󰉋 ' : '';
    const branchPart = showGitBranch && adaptiveBranch
      ? (useNerd
          ? `${magenta} ${cyan}${adaptiveBranch}${reset}`
          : `${magenta}git:(${cyan}${adaptiveBranch}${magenta})${reset}`)
      : '';
    const wsParts = [];
    if (showCurrentDir && adaptiveDir) wsParts.push(`${yellow}${dirIcon}${adaptiveDir}${reset}`);
    if (branchPart) wsParts.push(branchPart);
    if (wsParts.length > 0) r1.push(wsParts.join(' '));

    const displayPlan = formatPlanLabel(plan, compactPlanName);
    if (displayPlan && displayPlan !== 'Free') {
      r1.push(`${brightMagenta}${displayPlan}${reset}`);
    }

    if (showRuntimeBadges) {
      const rt = [];
      const runningSubs = Array.isArray(agyData?.subagents)
        ? agyData.subagents.filter(s => s && s.status === 'running').length
        : 0;
      if (runningSubs > 0) rt.push(`${cyan}${runningSubs} ${runningSubs === 1 ? 'agent' : 'agents'}${reset}`);
      const taskCount = Number(agyData?.task_count || 0);
      if (taskCount > 0) rt.push(`${yellow}${taskCount} bg${reset}`);
      const artifactCount = Number(agyData?.artifact_count || 0);
      if (artifactCount > 0) rt.push(`${dim}${artifactCount} art${reset}`);
      const pendingInputs = Number(agyData?.pending_input_count || 0);
      if (pendingInputs > 0) rt.push(`${yellow}${pendingInputs} queued${reset}`);
      if (agyData?.tool_confirmation_pending === true) rt.push(`${yellow}confirm?${reset}`);
      if (rt.length > 0) r1.push(rt.join(dot));
    }

    if (showTokenBar && tokenTotal > 0) {
      if (cols >= 128) {
        r1.push(`${dim}Tokens${reset} ${formatTokens(tokenTotal)} ${dim}(${detailParts.join(', ')})${reset}`);
      } else {
        r1.push(`${dim}Tokens${reset} ${formatTokens(tokenTotal)}`);
      }
    }

    if (showTurnCacheHitRate && turnCacheMetrics && turnCacheMetrics.available && !isCacheSmoothApplied) {
      const cacheBadge = formatTurnCacheBadge(
        turnCacheMetrics,
        text.cacheLabel,
        { green, cyan, yellow, gray, reset, bold: '', dim },
        true,
        display.cacheHitThresholds
      );
      r1.push(cacheBadge);
    }

    if (sessionCost !== null && sessionCost >= 0.01) {
      r1.push(`${dim}${text.costLabel} ${formatUsd(sessionCost)}${reset}`);
    }
    if (showDailyCost && costTotals && costTotals.todayUsd >= 0.01) {
      r1.push(`${dim}${text.todayLabel} ${formatUsd(costTotals.todayUsd)}${reset}`);
    }
    if (showWeeklyCost && costTotals && costTotals.weekUsd != null && costTotals.weekUsd >= 0.01) {
      r1.push(`${dim}${text.weekLabel} ${formatUsd(costTotals.weekUsd)}${reset}`);
    }
    if (showSpeed && outputSpeed !== null && Number.isFinite(outputSpeed) && outputSpeed > 0) {
      r1.push(`${dim}${text.outLabel}: ${outputSpeed.toFixed(1)} ${text.tokPerSec}${reset}`);
    }

    if (showBreadcrumbs && cols >= 145) {
      const mem = Array.isArray(state.breadcrumbs) && state.breadcrumbs.length > 0
        ? state.breadcrumbs.slice(-1)[0]
        : state.memoryFile;
      if (mem) r1.push(`${dim}${sanitizeTerminalText(mem, 24)}${reset}`);
    }
    if (updateInfo && updateInfo.updateAvailable) {
      const safeVersion = sanitizeTerminalText(updateInfo.latestVersion, 40);
      if (safeVersion) r1.push(`${yellow}${unicode ? '↑' : '[UP] '}v${safeVersion}${reset}`);
    }

    // Row 2: Unified gauge strip
    const ctxBarW = cols >= 164 ? 9 : cols >= 138 ? 7 : cols >= 100 ? 6 : 5;
    const pctRound = Math.round(ctxPercent);
    const ctxColor = pctRound >= critThresh * 100 ? red : pctRound >= warnThresh * 100 ? yellow : green;
    const ctxWindowSize = usage.context_window_size || 0;
    const capStr = ctxWindowSize > 0
      ? ` ${dim}(${formatTokens(totalInput)}/${formatTokens(ctxWindowSize)})${reset}`
      : totalInput > 0 ? ` ${dim}(${formatTokens(totalInput)})${reset}` : '';
    const exceeds200kStr = showRuntimeBadges && agyData?.exceeds_200k_tokens === true
      ? ` ${yellow}>200k${reset}`
      : '';
    const ctxGauge = `${dim}Context${reset} ${smoothBar(ctxPercent, green, ctxBarW, true)} ${ctxColor}${pctRound}%${reset}${capStr}${exceeds200kStr}`;

    const gauges = [ctxGauge];
    const hasAdaptiveQuota = Boolean(quotaData?.providerQuota);
    if (quotaData && (quotaData.length > 0 || hasAdaptiveQuota)) {
      const now = Date.now();
      const pw = extractProviderWindows(quotaData, now);
      const qBarW = cols >= 168 ? 7 : cols >= 142 ? 5 : cols >= 124 ? 4 : 0;

      const fmtWin = (winLabel, win, barColorBase) => {
        const w = win || { remainingFraction: 1.0, resetTime: null };
        const pct = formatQuotaPercent(w.remainingFraction);
        const c = pct <= (1 - critThresh) * 100 ? red : pct <= (1 - warnThresh) * 100 ? yellow : barColorBase;
        let rst = '';
        if (w.resetTime) {
          const resetMs = new Date(w.resetTime).getTime();
          if (Number.isFinite(resetMs) && resetMs > 0) {
            const secs = Math.max(0, Math.round((resetMs - now) / 1000));
            const formatted = secs > 0 ? formatDuration(secs) : '';
            if (formatted) rst = ` ${dim}(${formatted})${reset}`;
          }
        }
        const bar = qBarW > 0 ? `${smoothBar(pct, barColorBase, qBarW, false)} ` : '';
        return `${dim}${winLabel}${reset} ${bar}${c}${pct}%${reset}${rst}`;
      };

      gauges.push(`${cyan}Google${reset} ${fmtWin('5h', pw.Google.fiveHour, brightBlue)}${dot}${fmtWin('wk', pw.Google.weekly, brightBlue)}`);
      gauges.push(`${brightMagenta}Claude${reset} ${fmtWin('5h', pw.Claude.fiveHour, green)}${dot}${fmtWin('wk', pw.Claude.weekly, green)}`);
      if (pw.Argon.weekly || pw.Argon.fiveHour) {
        gauges.push(`${yellow}Argon${reset} ${fmtWin('wk', pw.Argon.weekly || pw.Argon.fiveHour, cyan)}`);
      }
    } else if (quotaData && quotaData.unavailableReason) {
      const reason = sanitizeTerminalText(text.quotaReasons[quotaData.unavailableReason] || quotaData.unavailableReason);
      gauges.push(`${yellow}${text.quotaUnavailable}:${reset} ${dim}${reason}${reset}`);
    }

    const r3 = [];
    if (quotaCapacity && (showQuotaBudget || showQuotaCapacity)) {
      const { renderQuotaBudgetLine: renderBudget, renderQuotaCapacityLine: renderCap } = createQuotaRenderers({
        colors: { cyan, reset, gray, red, yellow, green, dim },
        glyph,
        thresholds: { warnThresh, critThresh },
        nameWidth,
        divider,
        createProgressBar,
        truncateAndPad,
        text,
        unicode,
      });
      if (showQuotaBudget) {
        const budgetLine = renderBudget(quotaCapacity, { allowCalibrating: !showQuotaCapacity });
        if (budgetLine) r3.push(budgetLine.trimStart());
      }
      if (showQuotaCapacity) {
        const capLine = renderCap(quotaCapacity);
        if (capLine) r3.push(capLine.trimStart());
      }
    }

    return [
      joinAdaptive(r1, sep, cols),
      joinAdaptive(gauges, sep, cols),
      r3.length > 0 ? joinAdaptive(r3, sep, cols) : '',
    ].filter(Boolean).join('\n');
  }

  // In compact mode, find current model's quota and append to line 2
  let currentModelQuota = null;
  if (isCompact && quotaData && (quotaData.length > 0 || quotaData.providerQuota)) {
    const rawName = agyData?.model?.display_name || '';
    const modelId = agyData?.model?.id || '';

    // 1) Exact / normalized match.
    if (Array.isArray(quotaData) && quotaData.length > 0) {
      currentModelQuota = quotaData.find(q =>
        (modelId && q.id === modelId) ||
        q.displayName === rawName ||
        simplifyModelName(q.displayName) === modelName ||
        modelNamesMatch(q.displayName, rawName)
      );
    }

    // 2) Family + tier fallback for cross-generation matching.
    if (!currentModelQuota && Array.isArray(quotaData) && quotaData.length > 0 && (rawName || modelName)) {
      const extractFamilyAndTier = (name) => {
        const s = String(name).toLowerCase();
        let family = '';
        if (s.includes('argon')) family = 'argon';
        else if (s.includes('carbon')) family = 'carbon';
        else if (s.includes('neon')) family = 'neon';
        else if (s.includes('hydrogen')) family = 'hydrogen';
        else if (s.includes('flash')) family = 'flash';
        else if (s.includes('pro')) family = 'pro';
        else if (s.includes('sonnet')) family = 'sonnet';
        else if (s.includes('opus')) family = 'opus';
        else if (s.includes('haiku')) family = 'haiku';
        else if (s.includes('gpt')) family = 'gpt';

        let tier = '';
        if (s.includes('high') || s.includes('(h)') || s.includes('thinking') || s.includes('(th)')) tier = 'high';
        else if (s.includes('medium') || s.includes('(m)') || s.includes('tiered')) tier = 'medium';
        else if (s.includes('low') || s.includes('(l)') || s.includes('extra-low') || s.includes('lite')) tier = 'low';

        return { family, tier };
      };

      const current = extractFamilyAndTier(rawName || modelName);
      if (current.family) {
        currentModelQuota = quotaData.find(q => {
          const target = extractFamilyAndTier(q.displayName || q.id);
          return target.family === current.family && current.tier && target.tier === current.tier;
        }) || quotaData.find(q => {
          const target = extractFamilyAndTier(q.displayName || q.id);
          return target.family === current.family;
        });
      }
    }

    // 3) Shared provider-bucket fallback when active model (e.g. Gemini 4 Carbon)
    // is omitted from fetchAvailableModels but shares providerQuota / bucket models.
    if (!currentModelQuota && (modelId || rawName)) {
      const bucket = resolveQuotaBucket({ id: modelId, displayName: rawName });
      const pBucket = bucket ? quotaData?.providerQuota?.[bucket] : null;
      if (pBucket && (pBucket.fiveHour || pBucket.weekly)) {
        const fallbackWin = pBucket.fiveHour || pBucket.weekly;
        currentModelQuota = {
          id: modelId || rawName,
          displayName: rawName || modelId,
          remainingFraction: fallbackWin.remainingFraction,
          resetTime: fallbackWin.resetTime || null,
          windows: pBucket,
        };
      } else if (bucket && Array.isArray(quotaData)) {
        currentModelQuota = quotaData.find(q => q && resolveQuotaBucket(q) === bucket) || null;
      }
    }
  }

  // Layer 2: resource consumption
  const line2Parts = [];
  if (showTokenBar) line2Parts.push(tokensStr);
  if (showTurnCacheHitRate && (turnCacheMetrics || isCacheSmoothApplied)) {
    const cacheBadge = formatTurnCacheBadge(
      isCacheSmoothApplied ? null : turnCacheMetrics,
      text.cacheLabel,
      { green, cyan, yellow, gray, reset, bold, dim },
      isCompact,
      display.cacheHitThresholds
    );
    line2Parts.push(cacheBadge);
  }
  line2Parts.push(ctxStr);
  if (isCompact && currentModelQuota) {
    const critical = pickCriticalWindow(currentModelQuota.windows, Date.now()) || currentModelQuota;
    const pct = formatQuotaPercent(critical.remainingFraction);
    const pctColor = pct <= (1 - critThresh) * 100 ? red : pct <= (1 - warnThresh) * 100 ? yellow : green;
    let timeStr = '';
    const resetTime = critical.resetTime || currentModelQuota.resetTime;
    if (resetTime) {
      const resetMs = new Date(resetTime).getTime();
      if (Number.isFinite(resetMs)) {
        const secsLeft = Math.max(0, Math.round((resetMs - Date.now()) / 1000));
        const formatted = formatDuration(secsLeft);
        if (formatted) timeStr = ` ${gray}~${formatted}${reset}`;
      }
    }
    let compactEstSuffix = '';
    if (quotaCapacity) {
      const targetWin = (critical.window && quotaCapacity[critical.window]?.status === 'ready')
        ? quotaCapacity[critical.window]
        : (quotaCapacity.critical?.status === 'ready'
          ? quotaCapacity.critical
          : (quotaCapacity.fiveHour?.status === 'ready'
            ? quotaCapacity.fiveHour
            : (quotaCapacity.weekly?.status === 'ready' ? quotaCapacity.weekly : null)));
      if (targetWin) {
        const star = targetWin.isPrior ? '*' : '';
        const compactParts = [];
        if (showQuotaBudget && typeof targetWin.totalUsd === 'number' && Number.isFinite(targetWin.totalUsd)) {
          const remUsdPart = (targetWin.exhausted || targetWin.remainingUsd === 0)
            ? `${red}$0${gray}`
            : `~${formatUsd(targetWin.remainingUsd)}`;
          const budgetStar = !showQuotaCapacity ? star : '';
          compactParts.push(`${remUsdPart}/${formatUsd(targetWin.totalUsd)}${budgetStar}`);
        }
        if (showQuotaCapacity && typeof targetWin.totalTokens === 'number' && Number.isFinite(targetWin.totalTokens)) {
          const remTokPart = (targetWin.exhausted || targetWin.remainingTokens === 0)
            ? `${red}0${gray}`
            : `~${formatTokens(targetWin.remainingTokens || 0)}`;
          compactParts.push(`${remTokPart}/${formatTokens(targetWin.totalTokens || 0)}${star}`);
        }
        if (compactParts.length > 0) {
          const sep = unicode ? ' · ' : ', ';
          compactEstSuffix = ` ${gray}(${compactParts.join(sep)})${reset}`;
        }
      }
    }
    line2Parts.push(`${pctColor}${text.quotaLabel}: ${pct}%${reset}${timeStr}${compactEstSuffix}`);
  }

  // Render Image Quota or rate limit exhaustion status
  const imageExhausted = state.imageExhausted;
  let isImageExhaustedDisplayed = false;
  if (imageExhausted && imageExhausted.resetTime) {
    const resetMs = new Date(imageExhausted.resetTime).getTime();
    const secsLeft = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - Date.now()) / 1000)) : 0;
    if (secsLeft > 0) {
      const pad = (n) => String(n).padStart(2, '0');
      const h = Math.floor(secsLeft / 3600);
      const m = Math.floor((secsLeft % 3600) / 60);
      const countdownStr = `${pad(h)}h${pad(m)}m`;
      const icon = unicode ? '⚠️ ' : '[!] ';
      line2Parts.push(`${red}${icon}${text.imageQuotaExhausted} (${text.resetsIn}: ${countdownStr})${reset}`);
      isImageExhaustedDisplayed = true;
    }
  }

  if (!isImageExhaustedDisplayed && showImageQuota) {
    const imgQ = quotaData && quotaData.find(q => (q.id && q.id.includes('image')) || (q.displayName && q.displayName.toLowerCase().includes('image')));
    if (imgQ) {
      const pct = formatQuotaPercent(imgQ.remainingFraction);
      const pctColor = pct <= (1 - critThresh) * 100 ? red : pct <= (1 - warnThresh) * 100 ? yellow : green;
      const bar = createProgressBar(pct, pctColor, 10, false);
      const imgIcon = unicode ? '🖼️ ' : '[IMG] ';
      let timeStr = '';
      if (imgQ.resetTime) {
        const resetMs = new Date(imgQ.resetTime).getTime();
        if (Number.isFinite(resetMs)) {
          const secsLeft = Math.max(0, Math.round((resetMs - Date.now()) / 1000));
          const formatted = formatDuration(secsLeft);
          if (secsLeft > 0 && formatted) timeStr = ` ${gray}~${formatted}${reset}`;
        }
      }
      line2Parts.push(`${cyan}${imgIcon}${text.imageQuotaLabel}: ${bar} ${pctColor}${pct}%${reset}${timeStr}`);
    }
  }

  const line2 = line2Parts.join(divider);

  // Layer 3: project metadata (non-zero items only)
  const metaParts = [];
  const breadcrumbCount = typeof display.breadcrumbCount === 'number'
    ? Math.max(0, Math.floor(display.breadcrumbCount))
    : 3;
  if (showBreadcrumbs && breadcrumbCount > 0) {
    if (Array.isArray(state.breadcrumbs) && state.breadcrumbs.length > 0) {
      for (const item of state.breadcrumbs.filter(Boolean).slice(-breadcrumbCount)) {
        metaParts.push(`${gray}${sanitizeTerminalText(item)}${reset}`);
      }
    } else if (state.memoryFile) {
      metaParts.push(`${gray}1 ${sanitizeTerminalText(state.memoryFile)}${reset}`);
    }
  }
  const rulesCount = state.rulesCount || 0;
  const mcpCount = state.mcpCount || 0;
  const hooksCount = state.hooksCount || 0;
  if (rulesCount > 0) metaParts.push(`${gray}${rulesCount} ${text.rulesLabel}${reset}`);
  if (mcpCount > 0) metaParts.push(`${gray}${mcpCount} ${text.mcpsLabel}${reset}`);
  if (hooksCount > 0) metaParts.push(`${gray}${hooksCount} ${text.hooksLabel}${reset}`);
  const line3 = metaParts.length > 0 ? metaParts.join(divider) : '';

  const {
    renderQuotaColumn,
    renderProviderQuotaTable,
    renderCompactQuotaLine,
    renderQuotaBudgetLine,
    renderQuotaCapacityLine,
  } = createQuotaRenderers({
    colors: { cyan, reset, gray, red, yellow, green, dim },
    glyph,
    thresholds: { warnThresh, critThresh },
    nameWidth,
    divider,
    createProgressBar,
    truncateAndPad,
    text,
    unicode,
  });

  // Build quota lines
  let quotaLines = '';
  const hasProviderQuota = Boolean(quotaData?.providerQuota && (!isCompact && quotaStyle !== 'models'));
  if (quotaData && (quotaData.length > 0 || hasProviderQuota)) {
    const now = Date.now();
    if (isCompact) {
      quotaLines = `\n${renderCompactQuotaLine(quotaData, now)}`;
    } else if (quotaStyle === 'models') {
      const isImageModel = (q) => (q.id && q.id.includes('image')) || (q.displayName && q.displayName.toLowerCase().includes('image'));
      const tableQuota = quotaData.filter(q => !isImageModel(q));
      const cols = tableQuota.map(q => renderQuotaColumn(q, now));

      const rows = [];
      for (let i = 0; i < cols.length; i += 2) {
        const col1 = cols[i];
        const col2 = cols[i + 1];
        if (col2) {
          rows.push(`  ${col1} ${gray}${glyph.vbar}${reset} ${col2}`);
        } else {
          rows.push(`  ${col1}`);
        }
      }
      const dividerLine = `  ${gray}${glyph.hbar.repeat(columnWidth * 2 + 3)}${reset}`;
      quotaLines = `\n${dividerLine}\n` + rows.join('\n') + `\n${dividerLine}`;
      if (showQuotaBudget) {
        const budgetLine = renderQuotaBudgetLine(quotaCapacity, { allowCalibrating: !showQuotaCapacity });
        if (budgetLine) quotaLines += `\n${budgetLine}`;
      }
      if (showQuotaCapacity) {
        const capLine = renderQuotaCapacityLine(quotaCapacity);
        if (capLine) quotaLines += `\n${capLine}`;
      }
    } else {
      quotaLines = `\n${renderProviderQuotaTable(quotaData, now)}`;
      if (showQuotaBudget) {
        const budgetLine = renderQuotaBudgetLine(quotaCapacity, { allowCalibrating: !showQuotaCapacity });
        if (budgetLine) quotaLines += `\n${budgetLine}`;
      }
      if (showQuotaCapacity) {
        const capLine = renderQuotaCapacityLine(quotaCapacity);
        if (capLine) quotaLines += `\n${capLine}`;
      }
    }
  } else if (quotaData && quotaData.unavailableReason) {
    const dividerLine = `  ${gray}${glyph.hbar.repeat(columnWidth * 2 + 3)}${reset}`;
    const reason = sanitizeTerminalText(text.quotaReasons[quotaData.unavailableReason] || quotaData.unavailableReason);
    quotaLines = `\n${dividerLine}\n  ${yellow}${text.quotaUnavailable}:${reset} ${gray}${reason}${reset}\n${dividerLine}`;
  } else if (quotaData && quotaData.length === 0) {
    const dividerLine = `  ${gray}${glyph.hbar.repeat(columnWidth * 2 + 3)}${reset}`;
    quotaLines = `\n${dividerLine}\n  ${gray}${text.quotaLoading}${glyph.ellipsis}${reset}\n${dividerLine}`;
  }

  const lines = [line1, line2];
  if (line3) lines.push(line3);
  return lines.join('\n') + quotaLines;
}

module.exports = {
  renderHUD,
  abbreviateDisplayName,
  compactModelName,
  formatQuotaPercent,
};
