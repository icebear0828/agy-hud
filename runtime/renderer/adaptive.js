'use strict';

const childProcess = require('child_process');
const {
  resolveProviderWindows,
  visibleColumnWidth,
  createQuotaRenderers,
} = require('./quota-render.js');
const {
  stripGeminiPrefix,
  formatPlanLabel,
  truncateText,
  sanitizeTerminalText,
  formatTokens,
  formatDuration,
  formatQuotaPercent,
  formatTurnCacheBadge,
  formatGitStatusSuffix,
  normalizeMaxAddedDirs,
  formatAddedDirEntries,
  formatAddedDirBadges,
  isOrchestratorModel,
  mergeOrchestratorConfig,
  formatOrchestratorBadge,
} = require('./format.js');
const { resolveSafeExecutable } = require('../paths.js');
const { isValidResetTime } = require('../quota/models.js');
const { formatUsd } = require('../cost.js');

const DEFAULT_COLUMNS = 132;
const MIN_CLAMPED_COLUMNS = 40;
const TERMINAL_MARGIN = 4;

function parsePositiveColumns(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 20 ? Math.floor(n) : null;
}

/**
 * Detect live terminal width even when stdin/stdout are piped by agy.
 *
 * Priority:
 *  1. display.maxWidth (finite number > 20, exact floor)
 *  2. agyData.terminal_width / agyData.terminal.columns / agyData.columns (clamped with -4 margin)
 *  3. env.COLUMNS (clamped with -4 margin)
 *  4. stdoutColumns (clamped with -4 margin)
 *  5. POSIX stty size resolved via resolveSafeExecutable('stty') (clamped with -4 margin)
 *  6. Fallback 132
 *
 * @param {Object|null|undefined} agyData
 * @param {Object|null|undefined} display
 * @param {Object} [deps]
 * @returns {number}
 */
function detectColumns(agyData, display, deps = {}) {
  if (
    typeof display?.maxWidth === 'number' &&
    Number.isFinite(display.maxWidth) &&
    display.maxWidth > 20
  ) {
    return Math.floor(display.maxWidth);
  }

  const {
    env = process.env,
    stdoutColumns = process.stdout?.columns,
    platform = process.platform,
    resolveExecutable = resolveSafeExecutable,
    execFileSync = childProcess.execFileSync,
  } = deps || {};

  const fromPayload =
    parsePositiveColumns(agyData?.terminal_width) ??
    parsePositiveColumns(agyData?.terminal?.columns) ??
    parsePositiveColumns(agyData?.columns);
  if (fromPayload !== null) {
    return Math.max(MIN_CLAMPED_COLUMNS, fromPayload - TERMINAL_MARGIN);
  }

  const fromEnv = parsePositiveColumns(env?.COLUMNS);
  if (fromEnv !== null) {
    return Math.max(MIN_CLAMPED_COLUMNS, fromEnv - TERMINAL_MARGIN);
  }

  const fromStdout = parsePositiveColumns(stdoutColumns);
  if (fromStdout !== null) {
    return Math.max(MIN_CLAMPED_COLUMNS, fromStdout - TERMINAL_MARGIN);
  }

  if (platform === 'darwin' || platform === 'linux') {
    try {
      const sttyPath = typeof resolveExecutable === 'function'
        ? resolveExecutable('stty')
        : null;
      if (sttyPath) {
        const args = platform === 'darwin'
          ? ['-f', '/dev/tty', 'size']
          : ['-F', '/dev/tty', 'size'];
        const out = String(execFileSync(sttyPath, args, {
          encoding: 'utf8',
          timeout: 150,
          stdio: ['ignore', 'pipe', 'ignore'],
        }) || '').trim();
        const cols = parsePositiveColumns(out.split(/\s+/)[1]);
        if (cols !== null) {
          return Math.max(MIN_CLAMPED_COLUMNS, cols - TERMINAL_MARGIN);
        }
      }
    } catch {}
  }

  return DEFAULT_COLUMNS;
}

/**
 * Join rendered HUD segments across wrapped lines respecting visible terminal column width.
 *
 * @param {Array<string>} parts
 * @param {string} sep
 * @param {number} maxCols
 * @returns {string}
 */
function joinAdaptive(parts, sep, maxCols) {
  const valid = (Array.isArray(parts) ? parts : []).filter(Boolean);
  if (valid.length === 0) return '';
  if (!maxCols || !Number.isFinite(maxCols) || maxCols <= 0) {
    return valid.join(sep);
  }

  const sepW = visibleColumnWidth(sep);
  const lines = [];
  let cur = [];
  let curW = 0;

  for (const part of valid) {
    const pw = visibleColumnWidth(part);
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

/**
 * Render the opt-in adaptive 2-row (+ optional Row 3) HUD layout:
 * - Row 1 (pure text): identity, modes, workspace/git, plan, runtime counters, tokens, cache, costs, speed, project meta, update
 * - Row 2 (unified horizontal gauge strip): context gauge, provider quotas, image quota / 429 exhaustion, diagnostics
 * - Row 3 (optional pure text): Budget ($) & Capacity (Est)
 *
 * @param {Object} ctx
 * @returns {string}
 */
function renderAdaptiveHUD(ctx) {
  const {
    state,
    agyData,
    config,
    quotaData,
    updateInfo,
    display = {},
    unicode,
    useNerd,
    text,
    colors,
    thresholds,
    glyph,
    nameWidth,
    divider,
    createProgressBar,
    truncateAndPad,
    flags = {},
    metrics = {},
    columnDeps,
  } = ctx;

  const {
    reset,
    dim,
    gray,
    blue,
    magenta,
    yellow,
    cyan,
    green,
    red,
  } = colors;
  const { warnThresh, critThresh } = thresholds;
  const warnUsePct = Math.round(warnThresh * 10000) / 100;
  const critUsePct = Math.round(critThresh * 10000) / 100;
  const warnRemPct = Math.round((1 - warnThresh) * 10000) / 100;
  const critRemPct = Math.round((1 - critThresh) * 10000) / 100;

  const showGitBranch = flags.showGitBranch !== false;
  const showGitStatus = flags.showGitStatus !== false;
  const showTokenBar = flags.showTokenBar !== false;
  const showBreadcrumbs = flags.showBreadcrumbs !== false;
  const showCurrentDir = flags.showCurrentDir !== false;
  const showAddedDirs = flags.showAddedDirs !== false;
  const showAddedDirBranches = flags.showAddedDirBranches !== false;
  const showUsername = flags.showUsername === true;
  const showTurnCacheHitRate = flags.showTurnCacheHitRate === true;
  const showOrchestratorModels = flags.showOrchestratorModels !== false;
  const showImageQuota = flags.showImageQuota === true;
  const showQuotaCapacity = flags.showQuotaCapacity !== false;
  const showQuotaBudget = flags.showQuotaBudget !== false;
  const showCost = flags.showCost === true;
  const showDailyCost = flags.showDailyCost === true;
  const showWeeklyCost = flags.showWeeklyCost === true;
  const showSpeed = flags.showSpeed === true;
  const showModeBadges = flags.showModeBadges !== false;
  const showRuntimeBadges = flags.showRuntimeBadges !== false;
  const compactPlanName = flags.compactPlanName !== false;

  const {
    usage = {},
    totalInput = 0,
    ctxPercent = 0,
    plan = 'Free',
    rawModelName = 'Unknown Model',
    modelName = 'Unknown Model',
    orchestratorInfo: precomputedOrchestratorInfo,
    currentDir = '',
    addedEntries: precomputedAddedEntries,
    maxAddedDirs = normalizeMaxAddedDirs(display.maxAddedDirs, 2),
    username = '',
    costTotals = null,
    sessionCost = null,
    outputSpeed = null,
    turnCacheMetrics = null,
    isCacheSmoothApplied = false,
    tokenTotal = 0,
    detailParts = [],
    quotaCapacity = null,
  } = metrics;

  const cols = detectColumns(agyData, display, columnDeps);
  const allowNerd = Boolean(useNerd && unicode);
  const sep = ` ${gray}${glyph.vbar}${reset} `;
  const dot = ` ${gray}${unicode ? '·' : '.'}${reset} `;

  const smoothBar = (percent, color, width = 8, isUsage = true) => {
    const safePct = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
    const completed = Math.min(width, Math.max(0, Math.round((safePct / 100) * width)));
    const remaining = Math.max(0, width - completed);
    let finalColor = color;
    if (isUsage) {
      if (safePct >= critUsePct) finalColor = red;
      else if (safePct >= warnUsePct) finalColor = yellow;
    } else {
      if (safePct <= critRemPct) finalColor = red;
      else if (safePct <= warnRemPct) finalColor = yellow;
    }
    const filledStr = completed > 0 ? `${finalColor}${glyph.bar.repeat(completed)}` : '';
    const emptyStr = remaining > 0 ? `${gray}${glyph.empty.repeat(remaining)}` : '';
    return `${filledStr}${emptyStr}${reset}`;
  };

  // ─── Row 1: Pure text metadata (no bar glyphs) ─────────────────────────────
  const r1 = [];
  const safeUsername = sanitizeTerminalText(username || '', 80);
  if (showUsername && safeUsername) {
    r1.push(`${gray}${safeUsername}${reset}`);
  }

  const customModelIcon = config?.icons?.model !== undefined
    ? sanitizeTerminalText(config.icons.model, 8)
    : '';
  const orchestratorInfo = !showOrchestratorModels
    ? null
    : (precomputedOrchestratorInfo !== undefined
      ? precomputedOrchestratorInfo
      : (isOrchestratorModel(agyData?.model, rawModelName)
        ? mergeOrchestratorConfig(agyData?.orchestrator, state?.orchestrator)
        : null));
  const orchBadge = orchestratorInfo
    ? formatOrchestratorBadge({
        orchestrator: orchestratorInfo,
        lastModel: state?.lastModel || null,
        unicode,
        compactEffort: false,
        color: cyan,
        dim,
        reset,
        prefix: customModelIcon,
      })
    : null;
  const mMatch = !orchBadge ? /^(.+?)\s*\(([^)]+)\)$/.exec(String(rawModelName || '').trim()) : null;
  let modelBadge;
  if (orchBadge) {
    modelBadge = orchBadge;
  } else if (mMatch) {
    const baseName = sanitizeTerminalText(stripGeminiPrefix(mMatch[1].trim()), 50);
    const tierPart = sanitizeTerminalText(mMatch[2].trim().toLowerCase(), 20);
    modelBadge = tierPart
      ? `${cyan}${customModelIcon}[${baseName} ${unicode ? '◑ ' : ''}${tierPart}]${reset}`
      : `${cyan}${customModelIcon}[${baseName}]${reset}`;
  } else {
    modelBadge = `${cyan}${customModelIcon}[${sanitizeTerminalText(stripGeminiPrefix(modelName), 50)}]${reset}`;
  }

  const identityParts = [modelBadge];
  if (showModeBadges) {
    const cycleMode = sanitizeTerminalText(agyData?.cycle_mode || '', 24).trim();
    if (cycleMode) {
      const modeColor = cycleMode === 'plan' ? yellow
        : cycleMode === 'auto' ? green
        : cycleMode === 'accept-edits' ? magenta
        : gray;
      identityParts.push(`${modeColor}[${cycleMode}]${reset}`);
    }
    if (agyData?.sandbox?.enabled === true) {
      identityParts.push(`${cyan}[sandbox]${reset}`);
    }
    const agentName = sanitizeTerminalText(agyData?.agent?.name || '', 24).trim();
    if (agentName) {
      identityParts.push(`${magenta}@${agentName}${reset}`);
    }
    const vimMode = sanitizeTerminalText(agyData?.vim?.mode || '', 16).trim();
    if (vimMode) {
      identityParts.push(`${gray}[${vimMode}]${reset}`);
    }
  }
  r1.push(identityParts.join(' '));

  const safeDir = sanitizeTerminalText(currentDir || '', 80);
  const adaptiveDir = truncateText(safeDir, 36, glyph.ellipsis);
  const dirIcon = allowNerd ? '\u{f024b} ' : '';

  const rawBranch = typeof state?.branch === 'string'
    ? sanitizeTerminalText(state.branch, 80).trim()
    : '';
  const adaptiveBranch = rawBranch ? truncateText(rawBranch, 28, glyph.ellipsis) : '';

  const gitStatusSuffix = formatGitStatusSuffix(state?.gitStatus, {
    showGitStatus,
    unicode,
    colors: { green, yellow, cyan, dim, reset },
  });

  let branchPart = '';
  if (showGitBranch && adaptiveBranch) {
    if (config?.icons?.branch !== undefined) {
      const customBranchIcon = sanitizeTerminalText(config.icons.branch, 8);
      branchPart = customBranchIcon
        ? `${magenta}${customBranchIcon}${cyan}${adaptiveBranch}${reset}${gitStatusSuffix}`
        : `${cyan}${adaptiveBranch}${reset}${gitStatusSuffix}`;
    } else if (allowNerd) {
      branchPart = `${magenta}\u{e725} ${cyan}${adaptiveBranch}${reset}${gitStatusSuffix}`;
    } else {
      branchPart = `${magenta}git:(${cyan}${adaptiveBranch}${magenta})${reset}${gitStatusSuffix}`;
    }
  }

  const addedEntries = !showAddedDirs || maxAddedDirs <= 0
    ? []
    : (precomputedAddedEntries !== undefined
      ? precomputedAddedEntries
      : formatAddedDirEntries(state?.cwd, state?.currentDir, state?.addedDirs, showAddedDirBranches ? state?.addedDirBranches : null));
  const addedBadges = formatAddedDirBadges(addedEntries, {
    maxAddedDirs,
    maxLabelLen: cols < 96 ? 18 : 24,
    maxBranchLen: cols < 96 ? 14 : 18,
    ellipsis: glyph.ellipsis,
    colors: { green, blue, gray, reset },
  });

  const wsParts = [];
  if (showCurrentDir && adaptiveDir) {
    wsParts.push(`${blue}${dirIcon}${adaptiveDir}${reset}`);
  }
  if (branchPart) {
    wsParts.push(branchPart);
  }
  if (wsParts.length > 0) {
    r1.push(wsParts.join(' '));
  }
  if (addedBadges.length > 0) {
    // Pack added-dir badges into chunks fitting within `cols` so narrow terminals wrap cleanly.
    let chunk = '';
    let chunkW = 0;
    for (const badge of addedBadges) {
      const bw = visibleColumnWidth(badge);
      if (chunk && chunkW + 1 + bw > cols) {
        r1.push(chunk);
        chunk = badge;
        chunkW = bw;
      } else {
        chunk = chunk ? `${chunk} ${badge}` : badge;
        chunkW = chunkW ? chunkW + 1 + bw : bw;
      }
    }
    if (chunk) r1.push(chunk);
  }

  const displayPlan = formatPlanLabel(plan, compactPlanName);
  if (displayPlan && displayPlan !== 'Free') {
    const customPlanIcon = config?.icons?.plan !== undefined
      ? sanitizeTerminalText(config.icons.plan, 8)
      : '';
    r1.push(`${magenta}${customPlanIcon}${displayPlan}${reset}`);
  }

  if (showRuntimeBadges) {
    const rt = [];
    const runningSubs = Array.isArray(agyData?.subagents)
      ? agyData.subagents.filter(s => s && s.status === 'running').length
      : 0;
    if (runningSubs > 0) {
      const label = runningSubs === 1 ? (text.agentLabel || 'agent') : (text.agentsLabel || 'agents');
      rt.push(`${cyan}${runningSubs} ${label}${reset}`);
    }
    const taskCount = Number(agyData?.task_count || 0);
    if (Number.isFinite(taskCount) && taskCount > 0) {
      rt.push(`${yellow}${taskCount} ${text.bgLabel || 'bg'}${reset}`);
    }
    const artifactCount = Number(agyData?.artifact_count || 0);
    if (Number.isFinite(artifactCount) && artifactCount > 0) {
      rt.push(`${gray}${artifactCount} ${text.artLabel || 'art'}${reset}`);
    }
    const pendingInputs = Number(agyData?.pending_input_count || 0);
    if (Number.isFinite(pendingInputs) && pendingInputs > 0) {
      rt.push(`${yellow}${pendingInputs} ${text.queuedLabel || 'queued'}${reset}`);
    }
    if (agyData?.tool_confirmation_pending === true) {
      rt.push(`${yellow}${text.confirmLabel || 'confirm?'}${reset}`);
    }
    if (rt.length > 0) {
      r1.push(rt.join(dot));
    }
  }

  if (showTokenBar && tokenTotal > 0) {
    const customTokenIcon = config?.icons?.token !== undefined
      ? sanitizeTerminalText(config.icons.token, 8)
      : '';
    const tokensLabel = text.tokensLabel || 'Tokens';
    if (cols >= 128 && detailParts.length > 0) {
      r1.push(`${gray}${customTokenIcon}${tokensLabel}${reset} ${formatTokens(tokenTotal)} ${gray}(${detailParts.join(', ')})${reset}`);
    } else {
      r1.push(`${gray}${customTokenIcon}${tokensLabel}${reset} ${formatTokens(tokenTotal)}`);
    }
  }

  if (showTurnCacheHitRate && (turnCacheMetrics || isCacheSmoothApplied)) {
    const cacheBadge = formatTurnCacheBadge(
      isCacheSmoothApplied ? null : turnCacheMetrics,
      text.cacheLabel,
      { green, cyan, yellow, gray, reset, bold: '', dim },
      true,
      display.cacheHitThresholds
    );
    r1.push(cacheBadge);
  }

  if (showCost && sessionCost !== null) {
    r1.push(`${gray}${text.costLabel} ${formatUsd(sessionCost)}${reset}`);
  }
  if (showDailyCost && costTotals) {
    r1.push(`${gray}${text.todayLabel} ${formatUsd(costTotals.todayUsd)}${reset}`);
  }
  if (showWeeklyCost && costTotals?.weekUsd != null) {
    r1.push(`${gray}${text.weekLabel} ${formatUsd(costTotals.weekUsd)}${reset}`);
  }
  if (showSpeed && outputSpeed !== null && Number.isFinite(outputSpeed)) {
    r1.push(`${gray}${text.outLabel}: ${outputSpeed.toFixed(1)} ${text.tokPerSec}${reset}`);
  }

  const breadcrumbCount = typeof display.breadcrumbCount === 'number'
    ? Math.max(0, Math.floor(display.breadcrumbCount))
    : 3;
  if (showBreadcrumbs && breadcrumbCount > 0 && cols >= 145) {
    const mem = Array.isArray(state?.breadcrumbs) && state.breadcrumbs.length > 0
      ? state.breadcrumbs.filter(Boolean).slice(-1)[0]
      : state?.memoryFile;
    if (mem) {
      const safeMem = sanitizeTerminalText(mem, 24);
      if (safeMem) r1.push(`${gray}${safeMem}${reset}`);
    }
  }

  const metaCounts = [];
  const rulesCount = Number(state?.rulesCount || 0);
  const mcpCount = Number(state?.mcpCount || 0);
  const hooksCount = Number(state?.hooksCount || 0);
  if (Number.isFinite(rulesCount) && rulesCount > 0) {
    metaCounts.push(`${gray}${rulesCount} ${text.rulesLabel}${reset}`);
  }
  if (Number.isFinite(mcpCount) && mcpCount > 0) {
    metaCounts.push(`${gray}${mcpCount} ${text.mcpsLabel}${reset}`);
  }
  if (Number.isFinite(hooksCount) && hooksCount > 0) {
    metaCounts.push(`${gray}${hooksCount} ${text.hooksLabel}${reset}`);
  }
  if (metaCounts.length > 0) {
    r1.push(metaCounts.join(dot));
  }

  if (updateInfo && updateInfo.updateAvailable) {
    const safeVersion = sanitizeTerminalText(updateInfo.latestVersion, 40);
    if (safeVersion) {
      r1.push(`${yellow}${unicode ? '↑' : '[UP] '}v${safeVersion}${reset}`);
    }
  }

  // ─── Row 2: Single unified horizontal gauge strip ──────────────────────────
  const ctxBarW = cols >= 164 ? 9 : cols >= 138 ? 7 : cols >= 100 ? 6 : 5;
  const pctRound = Math.round(ctxPercent);
  const ctxColor = pctRound >= critUsePct ? red
    : pctRound >= warnUsePct ? yellow
    : green;
  const ctxWindowSize = usage?.context_window_size || 0;
  const capStr = ctxWindowSize > 0
    ? ` ${gray}(${formatTokens(totalInput)}/${formatTokens(ctxWindowSize)})${reset}`
    : totalInput > 0 ? ` ${gray}(${formatTokens(totalInput)})${reset}` : '';
  const exceeds200kStr = showRuntimeBadges && agyData?.exceeds_200k_tokens === true
    ? ` ${yellow}>200k${reset}`
    : '';
  const customCtxIcon = config?.icons?.ctx !== undefined
    ? sanitizeTerminalText(config.icons.ctx, 8)
    : '';
  const ctxLabel = text.contextLabel || 'Context';
  const ctxGauge = `${gray}${customCtxIcon}${ctxLabel}${reset} ${smoothBar(ctxPercent, green, ctxBarW, true)} ${ctxColor}${pctRound}%${reset}${capStr}${exceeds200kStr}`;

  const gauges = [ctxGauge];
  const now = Date.now();
  const hasAdaptiveQuota = Boolean(quotaData?.providerQuota);
  const qBarW = cols >= 168 ? 7 : cols >= 142 ? 5 : cols >= 124 ? 4 : 0;

  const fmtWin = (winLabel, win, barColorBase) => {
    const w = win || { remainingFraction: 1.0, resetTime: null };
    const pct = formatQuotaPercent(w.remainingFraction);
    const c = pct <= critRemPct ? red
      : pct <= warnRemPct ? yellow
      : barColorBase;
    let rst = '';
    if (isValidResetTime(w.resetTime)) {
      const resetMs = new Date(w.resetTime).getTime();
      const secs = Math.max(0, Math.round((resetMs - now) / 1000));
      const formatted = secs > 0 ? formatDuration(secs) : '';
      if (formatted) rst = ` ${gray}(${formatted})${reset}`;
    }
    const bar = qBarW > 0 ? `${smoothBar(pct, barColorBase, qBarW, false)} ` : '';
    return `${gray}${winLabel}${reset} ${bar}${c}${pct}%${reset}${rst}`;
  };

  if (quotaData && (quotaData.length > 0 || hasAdaptiveQuota)) {
    const pw = resolveProviderWindows(quotaData, now);
    const fiveLabel = text.fiveHourShort || '5h';
    const weekLabel = text.weekAbbr || 'wk';

    gauges.push(`${cyan}Google${reset} ${fmtWin(fiveLabel, pw.Google.fiveHour, green)}${dot}${fmtWin(weekLabel, pw.Google.weekly, green)}`);
    gauges.push(`${magenta}Claude${reset} ${fmtWin(fiveLabel, pw.Claude.fiveHour, green)}${dot}${fmtWin(weekLabel, pw.Claude.weekly, green)}`);

    if (pw.Argon.fiveHour && pw.Argon.weekly) {
      gauges.push(`${cyan}Argon${reset} ${fmtWin(fiveLabel, pw.Argon.fiveHour, green)}${dot}${fmtWin(weekLabel, pw.Argon.weekly, green)}`);
    } else if (pw.Argon.weekly) {
      gauges.push(`${cyan}Argon${reset} ${fmtWin(weekLabel, pw.Argon.weekly, green)}`);
    } else if (pw.Argon.fiveHour) {
      gauges.push(`${cyan}Argon${reset} ${fmtWin(fiveLabel, pw.Argon.fiveHour, green)}`);
    }
  } else if (quotaData && quotaData.unavailableReason) {
    const reason = sanitizeTerminalText(text.quotaReasons?.[quotaData.unavailableReason] || quotaData.unavailableReason);
    gauges.push(`${yellow}${text.quotaUnavailable}:${reset} ${gray}${reason}${reset}`);
  } else if (Array.isArray(quotaData) && quotaData.length === 0 && !hasAdaptiveQuota) {
    gauges.push(`${gray}${text.quotaLoading}${glyph.ellipsis}${reset}`);
  }

  // Image quota / 429 exhaustion parity
  const imageExhausted = state?.imageExhausted;
  let isImageExhaustedDisplayed = false;
  if (imageExhausted && isValidResetTime(imageExhausted.resetTime)) {
    const resetMs = new Date(imageExhausted.resetTime).getTime();
    const secsLeft = Math.max(0, Math.round((resetMs - now) / 1000));
    if (secsLeft > 0) {
      const pad = (n) => String(n).padStart(2, '0');
      const h = Math.floor(secsLeft / 3600);
      const m = Math.floor((secsLeft % 3600) / 60);
      const countdownStr = `${pad(h)}h${pad(m)}m`;
      const warnIcon = unicode ? '⚠️ ' : '[!] ';
      gauges.push(`${red}${warnIcon}${text.imageQuotaExhausted} (${text.resetsIn}: ${countdownStr})${reset}`);
      isImageExhaustedDisplayed = true;
    }
  }

  if (!isImageExhaustedDisplayed && showImageQuota && Array.isArray(quotaData)) {
    const imgQ = quotaData.find(q =>
      (q?.id && q.id.includes('image')) ||
      (q?.displayName && q.displayName.toLowerCase().includes('image'))
    );
    if (imgQ) {
      const pct = formatQuotaPercent(imgQ.remainingFraction);
      const pctColor = pct <= critRemPct ? red
        : pct <= warnRemPct ? yellow
        : green;
      const imgIcon = unicode ? '🖼️ ' : '[IMG] ';
      let timeStr = '';
      if (isValidResetTime(imgQ.resetTime)) {
        const resetMs = new Date(imgQ.resetTime).getTime();
        const secsLeft = Math.max(0, Math.round((resetMs - now) / 1000));
        const formatted = secsLeft > 0 ? formatDuration(secsLeft) : '';
        if (formatted) timeStr = ` ${gray}(${formatted})${reset}`;
      }
      const bar = qBarW > 0 ? `${smoothBar(pct, green, qBarW, false)} ` : '';
      gauges.push(`${cyan}${imgIcon}${text.imageQuotaLabel}${reset} ${bar}${pctColor}${pct}%${reset}${timeStr}`);
    }
  }

  // ─── Row 3: Optional pure text (Budget & Capacity) ─────────────────────────
  const r3 = [];
  if (quotaCapacity && (showQuotaBudget || showQuotaCapacity)) {
    const {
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
    if (showQuotaBudget) {
      const budgetLine = renderQuotaBudgetLine(quotaCapacity, { allowCalibrating: !showQuotaCapacity });
      if (budgetLine) r3.push(budgetLine.trimStart());
    }
    if (showQuotaCapacity) {
      const capLine = renderQuotaCapacityLine(quotaCapacity);
      if (capLine) r3.push(capLine.trimStart());
    }
  }

  return [
    joinAdaptive(r1, sep, cols),
    joinAdaptive(gauges, sep, cols),
    r3.length > 0 ? joinAdaptive(r3, sep, cols) : '',
  ].filter(Boolean).join('\n');
}

module.exports = {
  detectColumns,
  joinAdaptive,
  renderAdaptiveHUD,
};
