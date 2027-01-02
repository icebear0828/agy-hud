'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveAntigravityPath } = require('./paths.js');
const costModule = require('./cost.js');
const {
  classifyQuotaWindow,
  isObservationExpired,
} = require('./quota/models.js');
const {
  simplifyModelName,
  modelIncludesCacheInInput,
} = require('./renderer/format.js');
const {
  scanBrainTranscriptSteps,
  scanBrainTranscriptsIncremental,
} = require('./parser.js');

const LEDGER_VERSION = 4;
const MIN_DELTA_Q_5H = 0.02;
const MIN_DELTA_Q_WEEKLY = 0.01;
const MIN_OBSERVED_TOKENS = 1000;
const WRITE_THROTTLE_MS = 30_000;
const SESSION_TTL_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_ACCOUNTS = 10;
const MAX_SESSIONS_PER_ACCOUNT = 50;
const MAX_BRAIN_FILES_PER_ACCOUNT = 500;
const PRIOR_EMA_ALPHA = 0.4;
const SHRINKAGE_THRESHOLD_DELTA_Q = 0.05;
const UPWARD_JITTER_TOLERANCE = 0.02;
const SAME_CYCLE_MONOTONIC_TTL_MS = 2 * 60 * 1000; // Match mergeProviderQuota's stale-reading guard.

const WINDOW_DURATION_MS = {
  fiveHour: 5 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

const WINDOW_JITTER_MS = {
  fiveHour: 5 * 60 * 1000,
  weekly: 30 * 60 * 1000,
};

const DEFAULT_TOKEN_MIX = {
  in: 0.15,
  out: 0.15,
  cache: 0.70,
};

// Fallback pricing per 1,000,000 tokens (USD), matching runtime/cost.js + argon/gpt.
const FALLBACK_MODEL_PRICING = [
  { key: 'opus',   pattern: /opus/i,   input: 15.00, output: 75.00, cacheRead: 1.50 },
  { key: 'sonnet', pattern: /sonnet/i, input: 3.00,  output: 15.00, cacheRead: 0.30 },
  { key: 'haiku',  pattern: /haiku/i,  input: 0.80,  output: 4.00,  cacheRead: 0.08 },
  { key: 'argon',  pattern: /argon/i,  input: 3.00,  output: 18.00, cacheRead: 0.30 },
  { key: 'neon',   pattern: /neon/i,   input: 3.00,  output: 15.00, cacheRead: 0.15 },
  { key: 'carbon', pattern: /carbon/i, input: 2.00,  output: 10.00, cacheRead: 0.10 },
  { key: 'hydrogen', pattern: /hydrogen/i, input: 1.50, output: 7.50, cacheRead: 0.075 },
  { key: 'pro',    pattern: /pro/i,    input: 2.00,  output: 12.00, cacheRead: 0.20 },
  { key: 'flash',  pattern: /flash/i,  input: 0.60,  output: 4.00,  cacheRead: 0.06 },
  { key: 'gpt4',   pattern: /gpt-?4/i, input: 2.50,  output: 10.00, cacheRead: 1.25 },
  { key: 'gpt',    pattern: /gpt/i,    input: 0.50,  output: 2.00,  cacheRead: 0.125 },
];

const FALLBACK_DEFAULT_PRICING = {
  key: 'default',
  input: 0.075,
  output: 0.30,
  cacheRead: 0.01875,
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function firstNonNegFinite(...values) {
  for (const value of values) {
    if (isNonNegFinite(value)) return value;
  }
  return undefined;
}

function clamp(min, max, value) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function parseResetMs(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function hasSubPercentPrecision(remainingFraction) {
  if (!Number.isFinite(remainingFraction)) return false;
  const pct = remainingFraction * 100;
  return Math.abs(pct - Math.round(pct)) > 1e-4;
}

function fallbackGetModelPricing(modelNameOrId) {
  const modelStr = String(modelNameOrId || '');
  return FALLBACK_MODEL_PRICING.find(p => p.pattern.test(modelStr)) || FALLBACK_DEFAULT_PRICING;
}

function getEffectiveModelPricing(modelNameOrId) {
  if (typeof costModule.getModelPricing === 'function') {
    const p = costModule.getModelPricing(modelNameOrId);
    if (p && isNonNegFinite(p.input) && isNonNegFinite(p.output) && isNonNegFinite(p.cacheRead)) {
      return p;
    }
  }
  return fallbackGetModelPricing(modelNameOrId);
}

/**
 * Resolve the normalized pricing family key for a model name or ID.
 * @param {string|Object} modelNameOrId
 * @returns {string}
 */
function resolveModelPricingKey(modelNameOrId) {
  const raw = typeof modelNameOrId === 'string'
    ? modelNameOrId
    : (modelNameOrId?.id || modelNameOrId?.display_name || modelNameOrId?.displayName || '');
  if (typeof costModule.resolveGeminiPricingMatch === 'function') {
    const geminiMatch = costModule.resolveGeminiPricingMatch(raw);
    if (geminiMatch && geminiMatch.key) return geminiMatch.key;
  }
  const entry = FALLBACK_MODEL_PRICING.find(p => p.pattern.test(String(raw)));
  return entry ? entry.key : 'default';
}

/**
 * Resolve the quota bucket ('argon' | 'google' | 'claude' | null) for a model or quota entry.
 * Mirrors cloud.js:233-236 and quota-render.js:81-84 identically. Image models return null.
 *
 * @param {string|Object} modelOrQuota
 * @returns {'argon'|'google'|'claude'|null}
 */
function resolveQuotaBucket(modelOrQuota) {
  if (!modelOrQuota) return null;
  const id = typeof modelOrQuota === 'string' ? modelOrQuota : String(modelOrQuota.id || '');
  const displayName = typeof modelOrQuota === 'string'
    ? modelOrQuota
    : String(modelOrQuota.displayName || modelOrQuota.display_name || '');
  const modelProvider = typeof modelOrQuota === 'object' ? (modelOrQuota.modelProvider || '') : '';

  if (/image/i.test(id) || /image/i.test(displayName)) return null;

  const isArgon = /argon/i.test(id) || /argon/i.test(displayName);
  if (isArgon) return 'argon';

  const isGoogle = modelProvider === 'MODEL_PROVIDER_GOOGLE'
    || /gemini/i.test(id)
    || /gemini/i.test(displayName);
  if (isGoogle) return 'google';

  const isClaude = modelProvider === 'MODEL_PROVIDER_ANTHROPIC'
    || modelProvider === 'MODEL_PROVIDER_OPENAI'
    || /claude|sonnet|opus|haiku|gpt/i.test(id)
    || /claude|sonnet|opus|haiku|gpt/i.test(displayName);
  if (isClaude) return 'claude';

  return null;
}

function getQuotaCapacityLedgerPath(rootDir = null) {
  if (rootDir) return path.join(rootDir, 'quota-capacity.json');
  return resolveAntigravityPath('quota-capacity.json');
}

/**
 * Extract current observed cumulative session tokens, honoring cache-in-input semantics.
 *
 * @param {Object} agyData
 * @param {Object|null} state
 * @param {string|null} modelNameOrId
 * @returns {{ totalIn: number, out: number, cache: number, uncachedIn: number, rawTotal: number, includesCache: boolean }}
 */
function extractSessionTokens(agyData, state = null, modelNameOrId = null) {
  const model = modelNameOrId ?? agyData?.model?.id ?? agyData?.model?.display_name ?? '';
  if (state?.transcriptTotals && state.transcriptTotals.stepsWithUsage > 0) {
    const src = state.transcriptTotals.own || state.transcriptTotals;
    const activeBucket = resolveQuotaBucket(model || agyData?.model);
    const byBucket = src.byBucket;
    const hasBucketMap = isObject(byBucket) && Object.keys(byBucket).length > 0;
    const bt = (activeBucket && hasBucketMap)
      ? (byBucket[activeBucket] || { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, out: 0, costUsd: 0 })
      : src;
    const uncachedIn = Math.max(0, (Number(bt.uncachedIn) || 0) + (Number(bt.cacheWrite) || 0));
    const cache = Math.max(0, Number(bt.cacheRead) || 0);
    const out = Math.max(0, Number(bt.out) || 0);
    const totalIn = uncachedIn + cache;
    const costUsd = typeof bt.costUsd === 'number' && Number.isFinite(bt.costUsd) && bt.costUsd >= 0
      ? bt.costUsd
      : null;
    return {
      totalIn,
      out,
      cache,
      uncachedIn,
      rawTotal: uncachedIn + cache + out,
      includesCache: true,
      fromTranscript: true,
      costUsd,
    };
  }

  const usage = agyData?.context_window || {};
  const agyCurrent = usage.current_usage || {};
  const transcriptUsage = state?.usage || {};
  const transcriptCurrent = transcriptUsage.current_usage || {};

  const totalIn = firstNonNegFinite(
    usage.total_input_tokens,
    transcriptUsage.total_input_tokens,
    agyCurrent.input_tokens,
    transcriptCurrent.input_tokens
  ) ?? 0;

  const out = firstNonNegFinite(
    usage.total_output_tokens,
    transcriptUsage.total_output_tokens,
    agyCurrent.output_tokens,
    transcriptCurrent.output_tokens
  ) ?? 0;

  const rawCacheRead = firstNonNegFinite(
    agyCurrent.cache_read_input_tokens,
    usage.cache_read_input_tokens,
    transcriptCurrent.cache_read_input_tokens,
    transcriptUsage.cache_read_input_tokens
  ) ?? 0;

  const includesCache = modelIncludesCacheInInput(model);
  const cache = includesCache ? Math.min(totalIn, rawCacheRead) : rawCacheRead;
  const uncachedIn = includesCache ? Math.max(0, totalIn - cache) : totalIn;
  const rawTotal = uncachedIn + cache + out;

  return {
    totalIn,
    out,
    cache,
    uncachedIn,
    rawTotal,
    includesCache,
  };
}

/**
 * Compute deterministic cost-weighted spend units for token deltas using a single pricing source.
 *
 * @param {{ uncachedIn?: number, in?: number, dUncachedIn?: number, out?: number, dOut?: number, cache?: number, dCache?: number }} deltas
 * @param {string} modelNameOrId
 * @returns {number}
 */
function computeWeightedUnits(deltas, modelNameOrId) {
  if (!deltas || typeof deltas !== 'object') return 0;
  const p = getEffectiveModelPricing(modelNameOrId);
  const dUncachedIn = Math.max(0, Number(deltas.uncachedIn ?? deltas.dUncachedIn ?? deltas.in ?? 0) || 0);
  const dOut = Math.max(0, Number(deltas.out ?? deltas.dOut ?? 0) || 0);
  const dCache = Math.max(0, Number(deltas.cache ?? deltas.dCache ?? 0) || 0);

  const units = (dUncachedIn * p.input + dOut * p.output + dCache * p.cacheRead) / 1_000_000;
  return Number.isFinite(units) && units > 0 ? units : 0;
}

/**
 * Compute weighted spend units per raw token for a given token mix and active model.
 *
 * @param {{ in: number, out: number, cache: number }} mix
 * @param {string} modelNameOrId
 * @returns {number}
 */
function computeUnitsPerToken(mix, modelNameOrId) {
  const m = isObject(mix) ? mix : DEFAULT_TOKEN_MIX;
  const rawIn = Math.max(0, Number(m.in) || 0);
  const rawOut = Math.max(0, Number(m.out) || 0);
  const rawCache = Math.max(0, Number(m.cache) || 0);
  const sum = rawIn + rawOut + rawCache;

  const normalized = sum > 0
    ? { in: rawIn / sum, out: rawOut / sum, cache: rawCache / sum }
    : DEFAULT_TOKEN_MIX;

  const p = getEffectiveModelPricing(modelNameOrId);
  const unitsPerTok = (
    normalized.in * p.input +
    normalized.out * p.output +
    normalized.cache * p.cacheRead
  ) / 1_000_000;

  return Number.isFinite(unitsPerTok) && unitsPerTok > 0 ? unitsPerTok : 0;
}

function normalizeMixCounts(counts) {
  if (!isObject(counts)) return null;
  const cIn = Math.max(0, Number(counts.in ?? counts.uncachedIn ?? 0) || 0);
  const cOut = Math.max(0, Number(counts.out ?? 0) || 0);
  const cCache = Math.max(0, Number(counts.cache ?? 0) || 0);
  const total = cIn + cOut + cCache;
  if (total < MIN_OBSERVED_TOKENS) return null;
  return {
    in: cIn / total,
    out: cOut / total,
    cache: cCache / total,
  };
}

/**
 * Resolve active-model token mix with 4-level fallback priority:
 *   1. windowState.byModel[activeModelKey] if >= 1000 tokens
 *   2. current session mix if same model family and >= 1000 tokens
 *   3. bucket window aggregate mix if >= 1000 tokens
 *   4. default coding-agent mix { in: 0.15, out: 0.15, cache: 0.70 }
 *
 * @param {Object|null} windowState
 * @param {string} activeModelKey
 * @param {Object|null} [sessionTokens]
 * @returns {{ in: number, out: number, cache: number }}
 */
function resolveActiveTokenMix(windowState, activeModelKey, sessionTokens = null) {
  const key = activeModelKey || 'default';

  // 1. Observed mix for active model in this window
  const modelMix = normalizeMixCounts(windowState?.byModel?.[key]);
  if (modelMix) return modelMix;

  // 2. Current session mix if same model family
  if (isObject(sessionTokens)) {
    const sessKey = sessionTokens.modelKey || resolveModelPricingKey(sessionTokens.model || '');
    if (!sessionTokens.modelKey || sessKey === key) {
      const sessMix = normalizeMixCounts({
        in: sessionTokens.uncachedIn ?? sessionTokens.in ?? 0,
        out: sessionTokens.out ?? 0,
        cache: sessionTokens.cache ?? 0,
      });
      if (sessMix) return sessMix;
    }
  }

  // 3. Bucket window aggregate mix across all models in this window
  if (isObject(windowState?.byModel)) {
    let aggIn = 0;
    let aggOut = 0;
    let aggCache = 0;
    for (const counts of Object.values(windowState.byModel)) {
      if (!isObject(counts)) continue;
      aggIn += Math.max(0, Number(counts.in ?? 0) || 0);
      aggOut += Math.max(0, Number(counts.out ?? 0) || 0);
      aggCache += Math.max(0, Number(counts.cache ?? 0) || 0);
    }
    const bucketMix = normalizeMixCounts({ in: aggIn, out: aggOut, cache: aggCache });
    if (bucketMix) return bucketMix;
  }

  // 4. Default coding-agent token mix
  return { ...DEFAULT_TOKEN_MIX };
}

/**
 * Extract active non-expired quota windows per bucket from effectiveQuotaData.
 * Mirrors providerQuota precedence and model fallback in quota-render.js.
 *
 * @param {Array|Object|null} quotaData
 * @param {number} [now]
 * @returns {{ google: { fiveHour: Object|null, weekly: Object|null }, claude: { fiveHour: Object|null, weekly: Object|null }, argon: { fiveHour: Object|null, weekly: Object|null } }|null}
 */
function extractBucketWindows(quotaData, now = Date.now()) {
  if (!quotaData || quotaData.unavailableReason) return null;

  const buckets = {
    google: { fiveHour: null, weekly: null },
    claude: { fiveHour: null, weekly: null },
    argon: { fiveHour: null, weekly: null },
  };
  let hasAny = false;

  const mergeModelWin = (bucketKey, winType, win) => {
    if (!win || !Number.isFinite(win.remainingFraction)) return;
    if (isObservationExpired(win, now)) return;
    const normalized = {
      remainingFraction: clamp(0, 1, win.remainingFraction),
      resetTime: win.resetTime || null,
      observedAt: Number.isFinite(win.observedAt) ? win.observedAt : now,
    };
    const cur = buckets[bucketKey][winType];
    if (
      !cur ||
      normalized.observedAt > (cur.observedAt || 0) ||
      (normalized.observedAt === (cur.observedAt || 0) && normalized.remainingFraction < cur.remainingFraction)
    ) {
      buckets[bucketKey][winType] = normalized;
      hasAny = true;
    }
  };

  if (Array.isArray(quotaData)) {
    for (const q of quotaData) {
      if (!q) continue;
      const bucketKey = resolveQuotaBucket(q);
      if (!bucketKey) continue;

      if (q.windows?.fiveHour) mergeModelWin(bucketKey, 'fiveHour', q.windows.fiveHour);
      if (q.windows?.weekly) mergeModelWin(bucketKey, 'weekly', q.windows.weekly);

      if (!q.windows?.fiveHour && !q.windows?.weekly && q.resetTime && Number.isFinite(q.remainingFraction)) {
        const winType = classifyQuotaWindow(q.resetTime, now);
        if (winType) {
          mergeModelWin(bucketKey, winType, {
            remainingFraction: q.remainingFraction,
            resetTime: q.resetTime,
            observedAt: now,
          });
        }
      }
    }
  }

  // Authoritative providerQuota overrides per-model windows.
  const pq = quotaData.providerQuota;
  if (isObject(pq)) {
    for (const bucketKey of ['google', 'claude', 'argon']) {
      const pBucket = pq[bucketKey];
      if (!isObject(pBucket)) continue;
      for (const winType of ['fiveHour', 'weekly']) {
        const win = pBucket[winType];
        if (!win || !Number.isFinite(win.remainingFraction)) continue;
        if (isObservationExpired(win, now)) continue;
        buckets[bucketKey][winType] = {
          remainingFraction: clamp(0, 1, win.remainingFraction),
          resetTime: win.resetTime || null,
          observedAt: Number.isFinite(win.observedAt) ? win.observedAt : now,
          providerObservedAt: win.observedAt,
        };
        hasAny = true;
      }
    }
  }

  return hasAny ? buckets : null;
}

/**
 * Detect whether a quota window has rolled over to a new cycle.
 *
 * @param {Object|null} prevWindow
 * @param {Object|null} newReading
 * @param {'fiveHour'|'weekly'} windowType
 * @param {number} [now]
 * @returns {boolean}
 */
function detectWindowRollover(prevWindow, newReading, windowType, now = Date.now()) {
  if (!prevWindow || !newReading) return false;

  const jitterMs = WINDOW_JITTER_MS[windowType] || WINDOW_JITTER_MS.fiveHour;
  const prevResetMs = parseResetMs(prevWindow.resetMs ?? prevWindow.resetTime);
  const newResetMs = parseResetMs(newReading.resetTime);

  if (prevResetMs !== null && now >= prevResetMs) {
    return true;
  }

  const prevRem = prevWindow.lastRemaining;
  const currRem = newReading.remainingFraction;
  const prevIsConsumed = Number.isFinite(prevRem) && prevRem < 1 - 1e-6;
  const currIsFull = Number.isFinite(currRem) && currRem >= 1 - 1e-6;

  if (prevResetMs !== null && newResetMs !== null) {
    if ((newResetMs - prevResetMs) > jitterMs) {
      // Reject transient synthetic `1.0 / far-future` readings while the active
      // consumed window still has > jitterMs remaining before expiry.
      if (prevIsConsumed && currIsFull && prevResetMs > now + jitterMs) {
        return false;
      }
      return true;
    }
    // Same quota cycle (resetTime unchanged within jitter, or stale earlier resetTime):
    // a higher remainingFraction comes from a stale terminal/cache, NOT a window rollover.
    return false;
  }

  if (Number.isFinite(prevRem) && Number.isFinite(currRem) && currRem > prevRem + UPWARD_JITTER_TOLERANCE) {
    return true;
  }

  return false;
}

function resolveMinDeltaQ(windowType, win, options = {}) {
  const override = options?.minDeltaQ ?? options?.quotaCapacityMinDelta;
  if (typeof override === 'number' && Number.isFinite(override) && override > 0 && override < 1) {
    return override;
  }
  if (windowType === 'weekly') {
    return win?.hasSubPercentPrecision ? MIN_DELTA_Q_WEEKLY : MIN_DELTA_Q_5H;
  }
  return MIN_DELTA_Q_5H;
}

function createEmptyWindowState(reading, windowType, now) {
  const resetMs = parseResetMs(reading.resetTime);
  const durationMs = WINDOW_DURATION_MS[windowType] || WINDOW_DURATION_MS.fiveHour;
  const openedAt = resetMs !== null ? resetMs - durationMs : now;
  const currRem = clamp(0, 1, reading.remainingFraction);
  return {
    resetMs,
    openedAt,
    lastRemaining: currRem,
    lastRemainingAt: reading.observedAt ?? now,
    hasSubPercentPrecision: hasSubPercentPrecision(currRem),
    liveUnits: 0,
    lastTickUnits: 0,
    observedUnits: 0,
    observedDeltaQ: 0,
    observedRawTokens: 0,
    pendingRawTokens: 0,
    byModel: {},
    pendingByModel: {},
  };
}

function addModelCounts(targetMap, modelKey, dIn, dOut, dCache) {
  if (dIn <= 0 && dOut <= 0 && dCache <= 0) return;
  if (!isObject(targetMap[modelKey])) {
    targetMap[modelKey] = { in: 0, out: 0, cache: 0 };
  }
  targetMap[modelKey].in += dIn;
  targetMap[modelKey].out += dOut;
  targetMap[modelKey].cache += dCache;
}

function flushPendingModels(win) {
  if (!isObject(win.pendingByModel)) return;
  if (!isObject(win.byModel)) win.byModel = {};
  for (const [mKey, counts] of Object.entries(win.pendingByModel)) {
    if (!isObject(counts)) continue;
    addModelCounts(
      win.byModel,
      mKey,
      Math.max(0, Number(counts.in) || 0),
      Math.max(0, Number(counts.out) || 0),
      Math.max(0, Number(counts.cache) || 0)
    );
  }
  win.pendingByModel = {};
}

function archiveWindowPrior(bucket, windowType, prevWin, options = {}) {
  if (!prevWin) return;
  const minDeltaQ = resolveMinDeltaQ(windowType, prevWin, options);
  if (
    prevWin.observedDeltaQ >= minDeltaQ &&
    prevWin.observedRawTokens >= MIN_OBSERVED_TOKENS &&
    prevWin.observedUnits > 0
  ) {
    const liveCapUnits = prevWin.observedUnits / prevWin.observedDeltaQ;
    if (Number.isFinite(liveCapUnits) && liveCapUnits > 0) {
      if (!isObject(bucket.prior)) bucket.prior = {};
      const existingPrior = bucket.prior[windowType];
      if (typeof existingPrior === 'number' && Number.isFinite(existingPrior) && existingPrior > 0) {
        bucket.prior[windowType] = PRIOR_EMA_ALPHA * liveCapUnits + (1 - PRIOR_EMA_ALPHA) * existingPrior;
      } else {
        bucket.prior[windowType] = liveCapUnits;
      }
    }
  }
}

function normalizeAccountKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) return 'default';
  const trimmed = rawKey.trim();
  if (trimmed.includes('@')) {
    return crypto.createHash('sha256').update(trimmed.toLowerCase()).digest('hex').slice(0, 16);
  }
  return trimmed;
}

function pruneAccountAndSessions(ledger, now) {
  let pruned = false;
  if (!isObject(ledger.accounts)) {
    ledger.accounts = {};
    return false;
  }

  for (const account of Object.values(ledger.accounts)) {
    if (!isObject(account)) continue;
    if (isObject(account.sessions)) {
      const entries = Object.entries(account.sessions);
      for (const [sid, s] of entries) {
        if (!isObject(s) || !isNonNegFinite(s.ts) || now - s.ts > SESSION_TTL_MS) {
          delete account.sessions[sid];
          pruned = true;
        }
      }
      const remaining = Object.entries(account.sessions);
      if (remaining.length > MAX_SESSIONS_PER_ACCOUNT) {
        remaining.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
        const keep = new Set(remaining.slice(0, MAX_SESSIONS_PER_ACCOUNT).map(([id]) => id));
        for (const [sid] of remaining) {
          if (!keep.has(sid)) {
            delete account.sessions[sid];
            pruned = true;
          }
        }
      }
    }
    if (isObject(account.brainFiles)) {
      const bfEntries = Object.entries(account.brainFiles);
      for (const [cid, bf] of bfEntries) {
        if (!isObject(bf) || !isNonNegFinite(bf.ts) || now - bf.ts > SESSION_TTL_MS) {
          delete account.brainFiles[cid];
          pruned = true;
        }
      }
      const bfRemaining = Object.entries(account.brainFiles);
      if (bfRemaining.length > MAX_BRAIN_FILES_PER_ACCOUNT) {
        bfRemaining.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
        const keep = new Set(bfRemaining.slice(0, MAX_BRAIN_FILES_PER_ACCOUNT).map(([id]) => id));
        for (const [cid] of bfRemaining) {
          if (!keep.has(cid)) {
            delete account.brainFiles[cid];
            pruned = true;
          }
        }
      }
    }
  }

  const accountEntries = Object.entries(ledger.accounts);
  if (accountEntries.length > MAX_ACCOUNTS) {
    accountEntries.sort((a, b) => (b[1]?.lastSeenAt || 0) - (a[1]?.lastSeenAt || 0));
    const keep = new Set(accountEntries.slice(0, MAX_ACCOUNTS).map(([k]) => k));
    for (const [k] of accountEntries) {
      if (!keep.has(k)) {
        delete ledger.accounts[k];
        pruned = true;
      }
    }
  }

  return pruned;
}

function summarizeBrainConv(conv) {
  const buckets = {};
  if (Array.isArray(conv?.steps)) {
    for (const st of conv.steps) {
      if (!st || !st.bucket) continue;
      if (!buckets[st.bucket]) {
        buckets[st.bucket] = { costUsd: 0, byModel: {} };
      }
      const b = buckets[st.bucket];
      b.costUsd += isNonNegFinite(st.costUsd) ? st.costUsd : 0;
      const mKey = resolveModelPricingKey(st.model || '');
      const dIn = (isNonNegFinite(st.uncachedIn) ? st.uncachedIn : 0) + (isNonNegFinite(st.cacheWrite) ? st.cacheWrite : 0);
      const dOut = isNonNegFinite(st.out) ? st.out : 0;
      const dCache = isNonNegFinite(st.cacheRead) ? st.cacheRead : 0;
      addModelCounts(b.byModel, mKey, dIn, dOut, dCache);
    }
  }
  return {
    mtimeMs: isNonNegFinite(conv?.mtimeMs) ? conv.mtimeMs : 0,
    size: isNonNegFinite(conv?.size) ? conv.size : 0,
    firstTs: isNonNegFinite(conv?.firstTs) ? conv.firstTs : (isNonNegFinite(conv?.lastTs) ? conv.lastTs : 0),
    ts: isNonNegFinite(conv?.lastTs) ? conv.lastTs : 0,
    buckets,
  };
}

function aggregateBucketStepsSince(steps, bucketKey, minTs) {
  let costUsd = 0;
  let rawTokens = 0;
  const byModel = {};
  if (Array.isArray(steps)) {
    for (const st of steps) {
      if (!st || st.bucket !== bucketKey) continue;
      if (minTs > 0 && (st.ts === null || st.ts === undefined || st.ts < minTs)) continue;
      const c = isNonNegFinite(st.costUsd) ? st.costUsd : 0;
      const dIn = (isNonNegFinite(st.uncachedIn) ? st.uncachedIn : 0) + (isNonNegFinite(st.cacheWrite) ? st.cacheWrite : 0);
      const dOut = isNonNegFinite(st.out) ? st.out : 0;
      const dCache = isNonNegFinite(st.cacheRead) ? st.cacheRead : 0;
      costUsd += c;
      rawTokens += dIn + dOut + dCache;
      const mKey = resolveModelPricingKey(st.model || '');
      addModelCounts(byModel, mKey, dIn, dOut, dCache);
    }
  }
  const modelDeltas = Object.entries(byModel).map(([mKey, counts]) => ({
    mKey,
    dIn: counts.in,
    dOut: counts.out,
    dCache: counts.cache,
  }));
  return { costUsd, rawTokens, modelDeltas };
}

/**
 * Pure ledger state-transition function: folds a single observation into the ledger.
 *
 * @param {Object|null} ledger
 * @param {Object} observation
 * @returns {{ ledger: Object, changed: boolean, accountKey: string, bucket: string|null, modelKey: string }}
 */
function foldObservationIntoLedger(ledger, observation) {
  const now = Number.isFinite(observation?.now) ? observation.now : Date.now();
  const nextLedger = isObject(ledger) && isObject(ledger.accounts)
    ? ledger
    : { version: LEDGER_VERSION, accounts: {} };
  let changed = !isObject(ledger) || !isObject(ledger.accounts);
  if (nextLedger.version !== LEDGER_VERSION) {
    nextLedger.version = LEDGER_VERSION;
    changed = true;
  }

  if (pruneAccountAndSessions(nextLedger, now)) {
    changed = true;
  }

  const accountKey = normalizeAccountKey(observation?.accountKey);
  const switchedAccount = Boolean(nextLedger.lastAccountKey && nextLedger.lastAccountKey !== accountKey);
  if (nextLedger.lastAccountKey !== accountKey) {
    nextLedger.lastAccountKey = accountKey;
    changed = true;
  }
  if (!isObject(nextLedger.accounts[accountKey])) {
    nextLedger.accounts[accountKey] = {
      tier: null,
      lastSeenAt: now,
      sessions: {},
      brainFiles: {},
      brainScanAt: null,
      buckets: {},
    };
    changed = true;
  }
  const account = nextLedger.accounts[accountKey];
  if (!isObject(account.sessions)) account.sessions = {};
  if (!isObject(account.brainFiles)) account.brainFiles = {};
  if (!isObject(account.buckets)) account.buckets = {};
  account.lastSeenAt = now;

  // Tier change invalidates priors immediately.
  const tier = typeof observation?.tier === 'string' && observation.tier.trim()
    ? observation.tier.trim()
    : null;
  if (tier) {
    if (account.tier && account.tier !== tier) {
      for (const b of Object.values(account.buckets)) {
        if (isObject(b)) b.prior = {};
      }
      account.tier = tier;
      changed = true;
    } else if (!account.tier) {
      account.tier = tier;
      changed = true;
    }
  }

  const bucketKey = observation?.bucket || null;
  const modelKey = observation?.modelKey || 'default';
  const modelNameOrId = observation?.modelNameOrId || modelKey;
  const bucketWindows = observation?.bucketWindows || null;
  const options = observation?.options || {};

  // 1. Ensure windows exist & process rollovers across all observed buckets first.
  const windowNewlyCreated = {};
  if (isObject(bucketWindows)) {
    for (const [bKey, wins] of Object.entries(bucketWindows)) {
      if (!isObject(wins)) continue;
      if (!wins.fiveHour && !wins.weekly) continue;
      if (!isObject(account.buckets[bKey])) {
        account.buckets[bKey] = { prior: {}, windows: {} };
        changed = true;
      }
      const bucketState = account.buckets[bKey];
      if (!isObject(bucketState.windows)) bucketState.windows = {};
      if (!isObject(bucketState.prior)) bucketState.prior = {};

      for (const winType of ['fiveHour', 'weekly']) {
        const reading = wins[winType];
        if (!reading || !Number.isFinite(reading.remainingFraction)) continue;
        const prevWin = bucketState.windows[winType];
        const jitterMs = WINDOW_JITTER_MS[winType] || WINDOW_JITTER_MS.fiveHour;
        const durationMs = WINDOW_DURATION_MS[winType] || WINDOW_DURATION_MS.fiveHour;
        const prevResetMs = prevWin ? parseResetMs(prevWin.resetMs ?? prevWin.resetTime) : null;
        const newResetMs = parseResetMs(reading.resetTime);
        const isEarlierNonExpiredReset = Boolean(
          prevWin &&
          prevResetMs !== null &&
          newResetMs !== null &&
          newResetMs > now &&
          newResetMs < prevResetMs - jitterMs
        );
        const isStaleEarlierAtRollover = Boolean(
          isEarlierNonExpiredReset &&
          Number.isFinite(prevWin.lastRemaining) &&
          prevWin.lastRemaining < 1 - 1e-6 &&
          newResetMs <= now + jitterMs &&
          (prevResetMs - newResetMs) >= (durationMs - jitterMs) &&
          prevResetMs <= now + durationMs + jitterMs
        );
        const shouldHealBackwardReset = isEarlierNonExpiredReset && !isStaleEarlierAtRollover;

        if (!prevWin || shouldHealBackwardReset) {
          bucketState.windows[winType] = createEmptyWindowState(reading, winType, now);
          windowNewlyCreated[`${bKey}:${winType}`] = true;
          changed = true;
        } else if (detectWindowRollover(prevWin, reading, winType, now)) {
          archiveWindowPrior(bucketState, winType, prevWin, options);
          bucketState.windows[winType] = createEmptyWindowState(reading, winType, now);
          windowNewlyCreated[`${bKey}:${winType}`] = true;
          changed = true;
        } else {
          // Update sub-percent precision flag if observed.
          if (hasSubPercentPrecision(reading.remainingFraction) && !prevWin.hasSubPercentPrecision) {
            prevWin.hasSubPercentPrecision = true;
            changed = true;
          }
          // Refresh resetMs within jitter tolerance if previously missing.
          if (prevWin.resetMs === null && newResetMs !== null) {
            prevWin.resetMs = newResetMs;
            prevWin.openedAt = newResetMs - (WINDOW_DURATION_MS[winType] || WINDOW_DURATION_MS.fiveHour);
            changed = true;
          }
        }
      }
    }
  }

  // 2a. Incremental brain transcript sync: fold background /swarm, /boost, subagent,
  // and concurrent-terminal usage across ALL buckets BEFORE quota-tick sampling.
  const brainSync = observation?.brainSync || null;
  if (brainSync && brainSync.hasBrainDir && Array.isArray(brainSync.changed)) {
    const prevScanAt = (typeof account.brainScanAt === 'number' && Number.isFinite(account.brainScanAt) && account.brainScanAt > 0)
      ? account.brainScanAt
      : null;
    const isFirstScan = prevScanAt === null;

    for (const conv of brainSync.changed) {
      if (!conv || !conv.convId) continue;
      const prevFile = isObject(account.brainFiles[conv.convId]) ? account.brainFiles[conv.convId] : null;
      const nextSummary = summarizeBrainConv(conv);

      if (!switchedAccount) {
        for (const [bKey, currB] of Object.entries(nextSummary.buckets)) {
          const bucketState = account.buckets[bKey];
          if (!isObject(bucketState?.windows)) continue;

          if (prevFile) {
            const prevB = isObject(prevFile.buckets?.[bKey]) ? prevFile.buckets[bKey] : null;
            const prevCost = isNonNegFinite(prevB?.costUsd) ? prevB.costUsd : 0;
            const rawDCost = Math.max(0, currB.costUsd - prevCost);
            if (rawDCost <= 0) continue;

            const modelDeltas = [];
            let totalDRaw = 0;
            for (const [mKey, currM] of Object.entries(currB.byModel)) {
              const prevM = isObject(prevB?.byModel?.[mKey]) ? prevB.byModel[mKey] : null;
              const dIn = Math.max(0, (currM.in || 0) - (prevM?.in || 0));
              const dOut = Math.max(0, (currM.out || 0) - (prevM?.out || 0));
              const dCache = Math.max(0, (currM.cache || 0) - (prevM?.cache || 0));
              const dRaw = dIn + dOut + dCache;
              if (dRaw > 0) {
                modelDeltas.push({ mKey, dIn, dOut, dCache });
                totalDRaw += dRaw;
              }
            }

            for (const winType of ['fiveHour', 'weekly']) {
              const win = bucketState.windows[winType];
              if (!win) continue;
              const isNewWin = Boolean(windowNewlyCreated[`${bKey}:${winType}`]);
              if (isNewWin && win.lastRemaining < 1.0) continue;

              let creditUsd = rawDCost;
              let creditRaw = totalDRaw;
              let creditModels = modelDeltas;
              if (Number.isFinite(win.openedAt) && prevFile.ts < win.openedAt && Array.isArray(conv.steps)) {
                const winSteps = aggregateBucketStepsSince(conv.steps, bKey, win.openedAt);
                creditUsd = Math.min(rawDCost, winSteps.costUsd);
                creditRaw = Math.min(totalDRaw, winSteps.rawTokens);
                creditModels = winSteps.modelDeltas;
              }
              if (creditUsd > 0) {
                win.liveUnits += creditUsd;
                win.pendingRawTokens = (win.pendingRawTokens || 0) + creditRaw;
                if (!isObject(win.pendingByModel)) win.pendingByModel = {};
                for (const md of creditModels) {
                  addModelCounts(win.pendingByModel, md.mKey, md.dIn, md.dOut, md.dCache);
                }
                changed = true;
              }
            }
          } else {
            for (const winType of ['fiveHour', 'weekly']) {
              const win = bucketState.windows[winType];
              if (!win) continue;
              const isNewWin = Boolean(windowNewlyCreated[`${bKey}:${winType}`]);
              if (isFirstScan && win.lastRemaining < 1.0) continue;
              if (isNewWin && win.lastRemaining < 1.0) continue;

              const winOpen = Number.isFinite(win.openedAt) ? win.openedAt : 0;
              const startedInsideWin = Number.isFinite(nextSummary.firstTs) && nextSummary.firstTs >= winOpen;
              const minStepTs = (prevScanAt !== null && !startedInsideWin)
                ? Math.max(winOpen, prevScanAt)
                : winOpen;

              const prevLegacySess = isObject(account.sessions[conv.convId]) ? account.sessions[conv.convId] : null;
              const legacyAlreadyCredited = (prevLegacySess && bKey === bucketKey && isNonNegFinite(prevLegacySess.costUsd))
                ? prevLegacySess.costUsd
                : 0;

              const winSteps = Array.isArray(conv.steps)
                ? aggregateBucketStepsSince(conv.steps, bKey, minStepTs)
                : { costUsd: currB.costUsd, rawTokens: 0, modelDeltas: [] };
              const creditUsd = Math.max(0, winSteps.costUsd - legacyAlreadyCredited);
              if (creditUsd > 0) {
                win.liveUnits += creditUsd;
                win.pendingRawTokens = (win.pendingRawTokens || 0) + winSteps.rawTokens;
                if (!isObject(win.pendingByModel)) win.pendingByModel = {};
                for (const md of winSteps.modelDeltas) {
                  addModelCounts(win.pendingByModel, md.mKey, md.dIn, md.dOut, md.dCache);
                }
                changed = true;
              }
            }
          }
        }
      }

      account.brainFiles[conv.convId] = nextSummary;
      changed = true;
    }

    if (account.brainScanAt === null || account.brainScanAt === undefined || brainSync.changed.length > 0 || switchedAccount) {
      account.brainScanAt = now;
      changed = true;
    }
  }

  // 2b. Monotonic per-session token delta extraction & attribution to active bucket's windows
  // (skipped when this sessionId is already tracked authoritatively by brainSync to prevent double-counting).
  const rawSessionId = observation?.sessionId;
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
  const tokens = observation?.tokens || null;
  const sessionStartedAt = Number.isFinite(observation?.sessionStartedAt)
    ? observation.sessionStartedAt
    : null;
  const sessionCoveredByBrain = Boolean(
    sessionId &&
    brainSync?.hasBrainDir &&
    brainSync.presentConvIds instanceof Set &&
    brainSync.presentConvIds.has(sessionId)
  );

  if (sessionId && isObject(tokens) && !sessionCoveredByBrain) {
    const prevSess = account.sessions[sessionId];
    const includesCache = Boolean(tokens.includesCache);
    const obsTotalIn = Math.max(0, Number(tokens.totalIn) || 0);
    const obsOut = Math.max(0, Number(tokens.out) || 0);
    const obsCache = Math.max(0, Number(tokens.cache) || 0);
    const obsCostUsd = typeof tokens.costUsd === 'number' && Number.isFinite(tokens.costUsd) && tokens.costUsd >= 0
      ? tokens.costUsd
      : null;

    if (!prevSess) {
      const cumTotalIn = obsTotalIn;
      const cumOut = obsOut;
      const cumCache = includesCache ? Math.min(cumTotalIn, obsCache) : obsCache;

      account.sessions[sessionId] = {
        totalIn: cumTotalIn,
        out: cumOut,
        cache: cumCache,
        modelKey,
        ts: now,
        ...(tokens.fromTranscript ? { fromTranscript: true, costUsd: obsCostUsd ?? 0 } : {}),
      };
      changed = true;

      // Resumed-session guard: only attribute 0 -> current if sessionStartedAt >= win.openedAt
      // AND (window already existed OR window started at 100% remaining).
      const dCache = cumCache;
      const dUncachedIn = includesCache ? Math.max(0, cumTotalIn - dCache) : cumTotalIn;
      const dOut = cumOut;
      const dRawTotal = dUncachedIn + dCache + dOut;

      if (bucketKey && dRawTotal > 0 && isObject(account.buckets[bucketKey]?.windows)) {
        const dUnits = obsCostUsd !== null
          ? obsCostUsd
          : computeWeightedUnits({ uncachedIn: dUncachedIn, out: dOut, cache: dCache }, modelNameOrId);
        for (const winType of ['fiveHour', 'weekly']) {
          const win = account.buckets[bucketKey].windows[winType];
          if (!win) continue;
          const isNewWin = Boolean(windowNewlyCreated[`${bucketKey}:${winType}`]);
          const startedInsideWindow = sessionStartedAt !== null && Number.isFinite(win.openedAt) && sessionStartedAt >= win.openedAt;
          const canCreditInitial = startedInsideWindow && (!isNewWin || win.lastRemaining >= 1.0);
          if (canCreditInitial && dUnits > 0) {
            win.liveUnits += dUnits;
            win.pendingRawTokens = (win.pendingRawTokens || 0) + dRawTotal;
            if (!isObject(win.pendingByModel)) win.pendingByModel = {};
            addModelCounts(win.pendingByModel, modelKey, dUncachedIn, dOut, dCache);
            changed = true;
          }
        }
      }
    } else {
      const cumTotalIn = Math.max(prevSess.totalIn || 0, obsTotalIn);
      const cumOut = Math.max(prevSess.out || 0, obsOut);
      const cumCache = includesCache
        ? Math.min(cumTotalIn, Math.max(prevSess.cache || 0, obsCache))
        : Math.max(prevSess.cache || 0, obsCache);

      // Upgrading an active session from a non-zero single-turn context_window watermark
      // to cumulative transcriptTotals: record the current watermark without dumping
      // historical turns into the current quota tick.
      const hadNonZeroLegacy = !prevSess.fromTranscript && (
        (prevSess.totalIn || 0) > 0 ||
        (prevSess.out || 0) > 0 ||
        (prevSess.cache || 0) > 0
      );

      if (tokens.fromTranscript && hadNonZeroLegacy) {
        prevSess.totalIn = cumTotalIn;
        prevSess.out = cumOut;
        prevSess.cache = cumCache;
        prevSess.modelKey = modelKey;
        prevSess.fromTranscript = true;
        prevSess.costUsd = obsCostUsd ?? 0;
        prevSess.ts = now;
        changed = true;
      } else {
        const dRawIn = Math.max(0, cumTotalIn - (prevSess.totalIn || 0));
        const dCache = includesCache
          ? Math.min(dRawIn, Math.max(0, cumCache - (prevSess.cache || 0)))
          : Math.max(0, cumCache - (prevSess.cache || 0));
        const dUncachedIn = includesCache ? Math.max(0, dRawIn - dCache) : dRawIn;
        const dOut = Math.max(0, cumOut - (prevSess.out || 0));
        const dRawTotal = dUncachedIn + dCache + dOut;

        let dUnitsOverride = null;
        if (tokens.fromTranscript && obsCostUsd !== null) {
          const prevCost = typeof prevSess.costUsd === 'number' && Number.isFinite(prevSess.costUsd)
            ? prevSess.costUsd
            : 0;
          dUnitsOverride = Math.max(0, obsCostUsd - prevCost);
          if (!prevSess.fromTranscript || obsCostUsd > (prevSess.costUsd || 0)) {
            prevSess.fromTranscript = true;
            prevSess.costUsd = Math.max(prevSess.costUsd || 0, obsCostUsd);
            changed = true;
          }
        }

        if (dRawTotal > 0 || prevSess.modelKey !== modelKey) {
          prevSess.totalIn = cumTotalIn;
          prevSess.out = cumOut;
          prevSess.cache = cumCache;
          prevSess.modelKey = modelKey;
          changed = true;
        }
        prevSess.ts = now;

        const effectiveDUnits = dUnitsOverride !== null
          ? dUnitsOverride
          : computeWeightedUnits({ uncachedIn: dUncachedIn, out: dOut, cache: dCache }, modelNameOrId);

        if (bucketKey && (dRawTotal > 0 || effectiveDUnits > 0) && isObject(account.buckets[bucketKey]?.windows)) {
          for (const winType of ['fiveHour', 'weekly']) {
            const win = account.buckets[bucketKey].windows[winType];
            if (!win) continue;
            if (effectiveDUnits > 0) {
              win.liveUnits += effectiveDUnits;
              win.pendingRawTokens = (win.pendingRawTokens || 0) + dRawTotal;
              if (!isObject(win.pendingByModel)) win.pendingByModel = {};
              addModelCounts(win.pendingByModel, modelKey, dUncachedIn, dOut, dCache);
              changed = true;
            }
          }
        }
      }
    }
  }

  // 3. Matched-endpoint quota-tick sampling across all observed buckets.
  if (isObject(bucketWindows)) {
    for (const [bKey, wins] of Object.entries(bucketWindows)) {
      if (!isObject(wins) || !isObject(account.buckets[bKey]?.windows)) continue;
      for (const winType of ['fiveHour', 'weekly']) {
        const reading = wins[winType];
        const win = account.buckets[bKey].windows[winType];
        if (!reading || !win || !Number.isFinite(reading.remainingFraction)) continue;
        if (windowNewlyCreated[`${bKey}:${winType}`]) continue;

        // Skip readings whose resetTime belongs to a different cycle (e.g. rejected premature
        // synthetic 1.0/now+7d blip or stale earlier-cycle reading) so we never compute dQ
        // across mismatched cycles.
        const winResetMs = parseResetMs(win.resetMs ?? win.resetTime);
        const readingResetMs = parseResetMs(reading.resetTime);
        const jitterMs = WINDOW_JITTER_MS[winType] || WINDOW_JITTER_MS.fiveHour;
        if (winResetMs !== null && readingResetMs !== null && Math.abs(readingResetMs - winResetMs) > jitterMs) {
          continue;
        }

        const currRemaining = clamp(0, 1, reading.remainingFraction);
        const dQ = win.lastRemaining - currRemaining;
        if (win.lastRemainingAt == null) {
          // Older ledgers need a baseline before accepting an upward adjustment.
          win.lastRemainingAt = now;
          changed = true;
        }

        if (dQ > 0) {
          const tickUnits = Math.max(0, (win.liveUnits || 0) - (win.lastTickUnits || 0));
          if (tickUnits > 0) {
            win.observedUnits = (win.observedUnits || 0) + tickUnits;
            win.observedDeltaQ = (win.observedDeltaQ || 0) + dQ;
            win.observedRawTokens = (win.observedRawTokens || 0) + (win.pendingRawTokens || 0);
            win.pendingRawTokens = 0;
            flushPendingModels(win);
            win.lastTickUnits = win.liveUnits;
          }
          // Always advance lastRemaining (external burn when tickUnits === 0 does not pollute observedDeltaQ).
          win.lastRemaining = currRemaining;
          win.lastRemainingAt = reading.observedAt ?? now;
          changed = true;
        } else if (
          dQ < 0 && winResetMs !== null && readingResetMs === winResetMs &&
          Number.isFinite(reading.providerObservedAt) &&
          reading.providerObservedAt - win.lastRemainingAt > SAME_CYCLE_MONOTONIC_TTL_MS
        ) {
          // A top-up masks the pending spend. Keep calibrated samples and start the next tick here.
          win.lastRemaining = currRemaining;
          win.lastRemainingAt = reading.providerObservedAt;
          win.lastTickUnits = win.liveUnits;
          win.pendingRawTokens = 0;
          win.pendingByModel = {};
          changed = true;
        }
      }
    }
  }

  return {
    ledger: nextLedger,
    changed,
    accountKey,
    bucket: bucketKey,
    modelKey,
  };
}

/**
 * Compute remaining and total token capacity estimates for a single window.
 *
 * @param {Object|null} win
 * @param {number|null} priorCapUnits
 * @param {string} activeModelKey
 * @param {Object|null} sessionTokens
 * @param {'fiveHour'|'weekly'} windowType
 * @param {Object} [options]
 * @returns {Object}
 */
function estimateWindowCapacity(win, priorCapUnits, activeModelKey, sessionTokens = null, windowType = 'fiveHour', options = {}) {
  const minDeltaQ = resolveMinDeltaQ(windowType, win, options);
  if (!win || !Number.isFinite(win.lastRemaining)) {
    return {
      status: 'idle',
      confidence: 'none',
      isPrior: false,
      remainingTokens: null,
      totalTokens: null,
      remainingUsd: null,
      totalUsd: null,
      capacityUnits: null,
      observedDeltaQ: 0,
      minDeltaQ,
      remainingFraction: null,
      exhausted: false,
    };
  }

  const currRemaining = clamp(0, 1, win.lastRemaining);
  const observedDeltaQ = Math.max(0, Number(win.observedDeltaQ) || 0);
  const observedUnits = Math.max(0, Number(win.observedUnits) || 0);
  const observedRawTokens = Math.max(0, Number(win.observedRawTokens) || 0);

  const hasLive = observedDeltaQ >= minDeltaQ && observedRawTokens >= MIN_OBSERVED_TOKENS && observedUnits > 0;
  const hasPrior = typeof priorCapUnits === 'number' && Number.isFinite(priorCapUnits) && priorCapUnits > 0;

  if (!hasLive && !hasPrior) {
    if (observedDeltaQ > 0) {
      return {
        status: 'calibrating',
        confidence: 'none',
        isPrior: false,
        remainingTokens: null,
        totalTokens: null,
        remainingUsd: null,
        totalUsd: null,
        capacityUnits: null,
        observedDeltaQ,
        minDeltaQ,
        remainingFraction: currRemaining,
        exhausted: currRemaining <= 0,
      };
    }
    return {
      status: 'idle',
      confidence: 'none',
      isPrior: false,
      remainingTokens: null,
      totalTokens: null,
      remainingUsd: null,
      totalUsd: null,
      capacityUnits: null,
      observedDeltaQ: 0,
      minDeltaQ,
      remainingFraction: currRemaining,
      exhausted: currRemaining <= 0,
    };
  }

  let capacityUnits;
  let confidence;
  let isPrior;

  if (hasLive) {
    const liveCapUnits = observedUnits / observedDeltaQ;
    if (hasPrior && observedDeltaQ < SHRINKAGE_THRESHOLD_DELTA_Q) {
      const w = observedDeltaQ / SHRINKAGE_THRESHOLD_DELTA_Q;
      capacityUnits = w * liveCapUnits + (1 - w) * priorCapUnits;
    } else {
      capacityUnits = liveCapUnits;
    }
    confidence = 'high';
    isPrior = false;
  } else {
    capacityUnits = priorCapUnits;
    confidence = 'prior';
    isPrior = true;
  }

  const unreconciledUnits = Math.max(0, (win.liveUnits || 0) - (win.lastTickUnits || 0));
  const estTotalUsd = capacityUnits;
  const estRemainingUsd = currRemaining <= 0
    ? 0
    : clamp(0, estTotalUsd, Math.max(0, capacityUnits * currRemaining - unreconciledUnits));

  const modelForPricing = options?.modelNameOrId || activeModelKey;
  const mix = resolveActiveTokenMix(win, activeModelKey, sessionTokens);
  const unitsPerTok = computeUnitsPerToken(mix, modelForPricing);
  if (!Number.isFinite(unitsPerTok) || unitsPerTok <= 0) {
    return {
      status: 'idle',
      confidence: 'none',
      isPrior: false,
      remainingTokens: null,
      totalTokens: null,
      remainingUsd: null,
      totalUsd: null,
      capacityUnits: null,
      observedDeltaQ,
      minDeltaQ,
      remainingFraction: currRemaining,
      exhausted: currRemaining <= 0,
    };
  }

  const estTotalTokens = capacityUnits / unitsPerTok;
  const estRemainingTokens = currRemaining <= 0
    ? 0
    : clamp(0, estTotalTokens, estRemainingUsd / unitsPerTok);

  return {
    status: 'ready',
    confidence,
    isPrior,
    remainingTokens: Math.round(estRemainingTokens),
    totalTokens: Math.round(estTotalTokens),
    remainingUsd: Math.round(estRemainingUsd * 10000) / 10000,
    totalUsd: Math.round(estTotalUsd * 10000) / 10000,
    capacityUnits,
    observedDeltaQ,
    minDeltaQ,
    remainingFraction: currRemaining,
    exhausted: currRemaining <= 0,
  };
}

function recomputeMapUnits(modelMap) {
  if (!isObject(modelMap)) return 0;
  let total = 0;
  for (const [mKey, counts] of Object.entries(modelMap)) {
    if (!isObject(counts)) continue;
    total += computeWeightedUnits({
      uncachedIn: counts.in,
      out: counts.out,
      cache: counts.cache,
    }, mKey);
  }
  return total;
}

function migrateV1Ledger(raw) {
  if (!isObject(raw) || raw.version !== 1 || !isObject(raw.accounts)) return raw;
  raw.version = LEDGER_VERSION;

  for (const account of Object.values(raw.accounts)) {
    if (!isObject(account)) continue;
    let hadDefaultModel = false;
    if (isObject(account.sessions)) {
      for (const sess of Object.values(account.sessions)) {
        if (isObject(sess) && sess.modelKey === 'default') {
          hadDefaultModel = true;
        }
      }
    }

    const googleBucket = account.buckets?.google;
    if (!isObject(googleBucket)) continue;

    if (isObject(googleBucket.windows)) {
      for (const winType of ['fiveHour', 'weekly']) {
        const win = googleBucket.windows[winType];
        if (!isObject(win)) continue;
        const hasDefaultObserved = isObject(win.byModel?.default);
        const hasDefaultPending = isObject(win.pendingByModel?.default);
        if (!hasDefaultObserved && !hasDefaultPending) continue;

        hadDefaultModel = true;
        if (hasDefaultObserved) {
          const def = win.byModel.default;
          addModelCounts(
            win.byModel,
            'carbon',
            Math.max(0, Number(def.in) || 0),
            Math.max(0, Number(def.out) || 0),
            Math.max(0, Number(def.cache) || 0)
          );
          delete win.byModel.default;
        }
        if (hasDefaultPending) {
          const pDef = win.pendingByModel.default;
          addModelCounts(
            win.pendingByModel,
            'carbon',
            Math.max(0, Number(pDef.in) || 0),
            Math.max(0, Number(pDef.out) || 0),
            Math.max(0, Number(pDef.cache) || 0)
          );
          delete win.pendingByModel.default;
        }

        const obsUnits = recomputeMapUnits(win.byModel);
        const pendUnits = recomputeMapUnits(win.pendingByModel);
        win.observedUnits = obsUnits;
        win.lastTickUnits = obsUnits;
        win.liveUnits = obsUnits + pendUnits;
      }
    }

    if (hadDefaultModel) {
      googleBucket.prior = {};
    }
  }

  return raw;
}

const V2_TO_V3_KEY_MAP = {
  carbon: 'gemini-4-carbon',
  argon: 'gemini-4-argon',
  neon: 'gemini-4-neon',
  hydrogen: 'gemini-4-hydrogen',
  pro: 'gemini-3.1-pro',
  flash: 'gemini-3.8-flash',
};

function rekeyModelMapToV3(modelMap) {
  if (!isObject(modelMap)) return false;
  let changed = false;
  for (const [oldKey, canonicalKey] of Object.entries(V2_TO_V3_KEY_MAP)) {
    if (!isObject(modelMap[oldKey])) continue;
    const counts = modelMap[oldKey];
    addModelCounts(
      modelMap,
      canonicalKey,
      Math.max(0, Number(counts.in) || 0),
      Math.max(0, Number(counts.out) || 0),
      Math.max(0, Number(counts.cache) || 0)
    );
    delete modelMap[oldKey];
    changed = true;
  }
  return changed;
}

function migrateV2Ledger(raw) {
  if (!isObject(raw) || raw.version !== 2 || !isObject(raw.accounts)) return raw;
  raw.version = LEDGER_VERSION;

  for (const account of Object.values(raw.accounts)) {
    if (!isObject(account)) continue;
    if (isObject(account.sessions)) {
      for (const sess of Object.values(account.sessions)) {
        if (isObject(sess) && V2_TO_V3_KEY_MAP[sess.modelKey]) {
          sess.modelKey = V2_TO_V3_KEY_MAP[sess.modelKey];
        }
      }
    }

    if (!isObject(account.buckets)) continue;
    for (const bKey of ['google', 'argon']) {
      const bucket = account.buckets[bKey];
      if (!isObject(bucket)) continue;

      // Clear v2 priors stored under legacy hardcoded unit scales
      bucket.prior = {};

      if (!isObject(bucket.windows)) continue;
      for (const winType of ['fiveHour', 'weekly']) {
        const win = bucket.windows[winType];
        if (!isObject(win)) continue;
        const minDeltaQ = resolveMinDeltaQ(winType, win);
        if ((win.observedDeltaQ || 0) < minDeltaQ) {
          // Clear uncalibrated partial single-turn skew so brain backfill or live v3 ticks start clean
          win.byModel = {};
          win.pendingByModel = {};
          win.liveUnits = 0;
          win.lastTickUnits = 0;
          win.observedUnits = 0;
          win.observedDeltaQ = 0;
          win.observedRawTokens = 0;
          win.pendingRawTokens = 0;
          continue;
        }
        const obsChanged = rekeyModelMapToV3(win.byModel);
        const pendChanged = rekeyModelMapToV3(win.pendingByModel);
        if (obsChanged || pendChanged || isObject(win.byModel)) {
          const obsUnits = recomputeMapUnits(win.byModel);
          const pendUnits = recomputeMapUnits(win.pendingByModel);
          if (obsUnits > 0 || pendUnits > 0) {
            win.observedUnits = obsUnits;
            win.lastTickUnits = obsUnits;
            win.liveUnits = obsUnits + pendUnits;
          }
        }
      }
    }
  }

  return raw;
}

function migrateV3Ledger(raw, rootDir = null) {
  if (!isObject(raw) || raw.version !== 3 || !isObject(raw.accounts)) return raw;
  raw.version = LEDGER_VERSION;

  const hasBrainDir = Boolean(rootDir && fs.existsSync(path.join(rootDir, 'brain')));

  for (const account of Object.values(raw.accounts)) {
    if (!isObject(account)) continue;
    if (!isObject(account.brainFiles)) account.brainFiles = {};
    account.brainScanAt = null;

    if (!hasBrainDir || !isObject(account.buckets)) continue;

    // Reset v3 priors and window accumulators polluted by missing subagents and
    // multi-terminal false rollovers so brain/ backfill immediately recalibrates cleanly.
    for (const bucket of Object.values(account.buckets)) {
      if (!isObject(bucket)) continue;
      bucket.prior = {};
      if (!isObject(bucket.windows)) continue;
      for (const winType of ['fiveHour', 'weekly']) {
        const win = bucket.windows[winType];
        if (!isObject(win)) continue;
        win.liveUnits = 0;
        win.lastTickUnits = 0;
        win.observedUnits = 0;
        win.observedDeltaQ = 0;
        win.observedRawTokens = 0;
        win.pendingRawTokens = 0;
        win.byModel = {};
        win.pendingByModel = {};
        delete win.backfillAttempted;
      }
    }
  }

  return raw;
}

function readLedger(ledgerPath, rootDir = null) {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (!isObject(raw) || !isObject(raw.accounts)) {
      return null;
    }
    const effectiveRoot = rootDir || path.dirname(ledgerPath);
    let migrated = raw;
    if (migrated.version === 1) {
      migrated = migrateV1Ledger(migrated);
      migrated.version = 2;
    }
    if (migrated.version === 2) {
      migrated = migrateV2Ledger(migrated);
      migrated.version = 3;
    }
    if (migrated.version === 3) {
      migrated = migrateV3Ledger(migrated, effectiveRoot);
    }
    if (migrated.version !== LEDGER_VERSION) {
      return null;
    }
    return migrated;
  } catch {
    return null;
  }
}

function isThrottled(ledgerPath, now) {
  try {
    return now - fs.statSync(ledgerPath).mtimeMs <= WRITE_THROTTLE_MS;
  } catch {
    return false;
  }
}

function writeLedger(ledgerPath, ledger, now) {
  const tmpPath = `${ledgerPath}.${process.pid}.${now}.tmp`;
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, ledgerPath);
    try {
      fs.utimesSync(ledgerPath, new Date(now), new Date(now));
    } catch {}
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
  }
}

function formatCapacityModelLabel(rawModelName) {
  if (!rawModelName) return '';
  return simplifyModelName(String(rawModelName))
    .replace(/\((?:Th|XH|H|M|L)\)\s*$/i, '')
    .trim();
}

function maybeBackfillBucketPriorsFromBrain(bucketState, bucketKey, rootDir, options = {}) {
  if (!isObject(bucketState) || !isObject(bucketState.windows) || !rootDir) return false;
  if (!isObject(bucketState.prior)) bucketState.prior = {};

  const targets = [];
  for (const winType of ['fiveHour', 'weekly']) {
    const win = bucketState.windows[winType];
    if (!isObject(win) || win.backfillAttempted) continue;
    const hasPrior = typeof bucketState.prior[winType] === 'number' && bucketState.prior[winType] > 0;
    const minDeltaQ = resolveMinDeltaQ(winType, win, options);
    const hasLive = (win.observedDeltaQ || 0) >= minDeltaQ && (win.observedRawTokens || 0) >= MIN_OBSERVED_TOKENS;
    const usedFraction = Number.isFinite(win.lastRemaining) ? 1 - clamp(0, 1, win.lastRemaining) : 0;
    if (!hasPrior && !hasLive && usedFraction >= 0.05 && Number.isFinite(win.openedAt)) {
      targets.push({ winType, win, usedFraction });
    }
  }

  if (targets.length === 0) return false;

  let changed = false;
  for (const t of targets) {
    t.win.backfillAttempted = true;
    changed = true;
  }

  const earliestOpen = Math.min(...targets.map(t => t.win.openedAt));
  const scanned = scanBrainTranscriptSteps(rootDir, earliestOpen);
  if (scanned.length === 0) return changed;

  for (const { winType, win, usedFraction } of targets) {
    let winCostUsd = 0;
    let winRawTokens = 0;
    const mixMap = {};
    for (const conv of scanned) {
      for (const st of conv.steps) {
        if (st.bucket !== bucketKey) continue;
        if (st.ts === null || st.ts < win.openedAt) continue;
        winCostUsd += st.costUsd || 0;
        const stepRaw = (st.uncachedIn || 0) + (st.cacheWrite || 0) + (st.cacheRead || 0) + (st.out || 0);
        winRawTokens += stepRaw;
        const mKey = resolveModelPricingKey(st.model || '');
        addModelCounts(mixMap, mKey, (st.uncachedIn || 0) + (st.cacheWrite || 0), st.out || 0, st.cacheRead || 0);
      }
    }

    if (winRawTokens >= MIN_OBSERVED_TOKENS && winCostUsd > 0) {
      const estCapUsd = winCostUsd / usedFraction;
      if (Number.isFinite(estCapUsd) && estCapUsd > 0) {
        bucketState.prior[winType] = estCapUsd;
        win.byModel = mixMap;
        changed = true;
      }
    }
  }

  return changed;
}

const defaultDeps = {
  rootDir: () => resolveAntigravityPath(''),
  now: () => Date.now(),
};

/**
 * Top-level entry point: reads ledger, folds the current HUD observation,
 * persists atomically (with 30s throttle for timestamp-only writes), and returns
 * active-bucket 5h and weekly token capacity estimates.
 *
 * @param {Object} agyData
 * @param {Object} state
 * @param {Array|Object} quotaData
 * @param {Object} [options]
 * @param {Object} [deps]
 * @returns {Object|null}
 */
function getQuotaCapacityEstimates(agyData, state = null, quotaData = null, options = {}, deps = defaultDeps) {
  const now = typeof deps?.now === 'function' ? deps.now() : Date.now();
  const bucketWindows = extractBucketWindows(quotaData, now);
  if (!bucketWindows) return null;

  const rawModelId = agyData?.model?.id || '';
  const rawModelDisplay = agyData?.model?.display_name || '';
  const activeModelObj = (rawModelId || rawModelDisplay)
    ? { id: rawModelId, displayName: rawModelDisplay }
    : null;
  const activeBucket = resolveQuotaBucket(activeModelObj);
  if (!activeBucket) return null;

  const rawSessionId = agyData?.session_id || agyData?.conversation_id || state?.transcriptPath || '';
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
  const accountKeyInput = options?.accountKey ?? state?.accountKey ?? null;

  // Guard against synthetic renderer unit tests without session/account identity touching real user disk.
  if (!sessionId && !accountKeyInput && deps === defaultDeps) {
    return null;
  }

  const rootDir = typeof deps?.rootDir === 'function' ? deps.rootDir() : null;
  const ledgerPath = options?.ledgerPath || getQuotaCapacityLedgerPath(rootDir);
  const stored = readLedger(ledgerPath, rootDir);
  const normalizedAccountKey = normalizeAccountKey(accountKeyInput);
  const prevAccount = stored?.accounts?.[normalizedAccountKey] || null;
  const prevBrainFiles = prevAccount?.brainFiles || null;

  // Bound brain scan to the earliest active window open time (at most SESSION_TTL_MS ago)
  // so cold-start migration shares parser cache with daily-cost and skips pre-window archives.
  let earliestWinOpen = Infinity;
  for (const wins of Object.values(bucketWindows)) {
    if (!isObject(wins)) continue;
    for (const winType of ['fiveHour', 'weekly']) {
      const resetMs = parseResetMs(wins[winType]?.resetTime);
      if (resetMs !== null) {
        const opened = resetMs - (WINDOW_DURATION_MS[winType] || WINDOW_DURATION_MS.fiveHour);
        if (opened < earliestWinOpen) earliestWinOpen = opened;
      }
    }
  }
  const ttlFloor = Math.max(0, now - SESSION_TTL_MS);
  const brainMinMtime = Number.isFinite(earliestWinOpen)
    ? Math.max(ttlFloor, earliestWinOpen)
    : ttlFloor;
  const brainSync = rootDir
    ? scanBrainTranscriptsIncremental(rootDir, brainMinMtime, prevBrainFiles)
    : null;

  const modelForPricing = rawModelId || rawModelDisplay;
  const modelKey = resolveModelPricingKey(modelForPricing);
  const tokens = extractSessionTokens(agyData, state, modelForPricing);
  const tier = options?.tierName || agyData?.plan_tier || null;
  const sessionStartedAt = Number.isFinite(state?.sessionStartedAt)
    ? state.sessionStartedAt
    : (Number.isFinite(agyData?.session_started_at) ? agyData.session_started_at : null);

  const folded = foldObservationIntoLedger(stored, {
    now,
    accountKey: accountKeyInput,
    tier,
    bucket: activeBucket,
    modelKey,
    modelNameOrId: modelForPricing,
    sessionId,
    sessionStartedAt,
    tokens,
    bucketWindows,
    brainSync,
    options,
  });

  const account = folded.ledger.accounts[folded.accountKey];
  const bucketState = account?.buckets?.[activeBucket];
  const isSingleAccountMachine = Object.keys(folded.ledger.accounts).length <= 1;
  if (bucketState && isSingleAccountMachine && maybeBackfillBucketPriorsFromBrain(bucketState, activeBucket, rootDir, options)) {
    folded.changed = true;
  }

  if (folded.changed || !isThrottled(ledgerPath, now)) {
    writeLedger(ledgerPath, folded.ledger, now);
  }

  if (!bucketState) return null;

  const sessionMixInput = {
    modelKey,
    uncachedIn: tokens.uncachedIn,
    out: tokens.out,
    cache: tokens.cache,
  };

  const estOpts = { ...options, modelNameOrId: modelForPricing };
  const fiveHour = estimateWindowCapacity(
    bucketState.windows?.fiveHour || null,
    bucketState.prior?.fiveHour ?? null,
    modelKey,
    sessionMixInput,
    'fiveHour',
    estOpts
  );
  const weekly = estimateWindowCapacity(
    bucketState.windows?.weekly || null,
    bucketState.prior?.weekly ?? null,
    modelKey,
    sessionMixInput,
    'weekly',
    estOpts
  );

  // Determine critical window for compact-mode inline display.
  let criticalWindow = null;
  const hasFive = Number.isFinite(fiveHour.remainingFraction);
  const hasWeek = Number.isFinite(weekly.remainingFraction);
  if (hasFive && hasWeek) {
    criticalWindow = fiveHour.remainingFraction <= weekly.remainingFraction ? 'fiveHour' : 'weekly';
  } else if (hasFive) {
    criticalWindow = 'fiveHour';
  } else if (hasWeek) {
    criticalWindow = 'weekly';
  }

  const critical = criticalWindow === 'fiveHour'
    ? fiveHour
    : (criticalWindow === 'weekly' ? weekly : null);

  return {
    bucket: activeBucket,
    modelName: formatCapacityModelLabel(rawModelDisplay || rawModelId),
    modelKey,
    fiveHour,
    weekly,
    criticalWindow,
    critical,
  };
}

module.exports = {
  getQuotaCapacityLedgerPath,
  resolveQuotaBucket,
  resolveModelPricingKey,
  extractSessionTokens,
  computeWeightedUnits,
  computeUnitsPerToken,
  resolveActiveTokenMix,
  extractBucketWindows,
  detectWindowRollover,
  foldObservationIntoLedger,
  estimateWindowCapacity,
  getQuotaCapacityEstimates,
  MIN_DELTA_Q_5H,
  MIN_DELTA_Q_WEEKLY,
  WRITE_THROTTLE_MS,
};
