'use strict';

const fs = require('fs');
const path = require('path');
const { resolveAntigravityPath } = require('./paths.js');

const BUNDLED_PRICING_PATH = path.join(__dirname, 'pricing.json');

let _bundledGeminiModels = null;
let _dynamicCacheState = { path: null, mtimeMs: -1, models: null };

function isValidPriceEntry(entry) {
  return Boolean(
    entry &&
    typeof entry === 'object' &&
    typeof entry.input === 'number' && Number.isFinite(entry.input) && entry.input >= 0 &&
    typeof entry.output === 'number' && Number.isFinite(entry.output) && entry.output >= 0 &&
    typeof entry.cacheRead === 'number' && Number.isFinite(entry.cacheRead) && entry.cacheRead >= 0
  );
}

function loadBundledGeminiModels() {
  if (_bundledGeminiModels !== null) return _bundledGeminiModels;
  try {
    const raw = JSON.parse(fs.readFileSync(BUNDLED_PRICING_PATH, 'utf8'));
    _bundledGeminiModels = (raw && typeof raw.models === 'object' && !Array.isArray(raw.models))
      ? raw.models
      : {};
  } catch {
    _bundledGeminiModels = {};
  }
  return _bundledGeminiModels;
}

function loadDynamicGeminiModels() {
  try {
    const cachePath = resolveAntigravityPath('agy-hud-pricing-cache.json');
    const stat = fs.statSync(cachePath);
    if (_dynamicCacheState.path === cachePath && _dynamicCacheState.mtimeMs === stat.mtimeMs) {
      return _dynamicCacheState.models;
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const models = (raw && typeof raw.models === 'object' && !Array.isArray(raw.models))
      ? raw.models
      : null;
    _dynamicCacheState = { path: cachePath, mtimeMs: stat.mtimeMs, models };
    return models;
  } catch {
    return null;
  }
}

function getEffectiveGeminiTable() {
  const base = loadBundledGeminiModels();
  const dyn = loadDynamicGeminiModels();
  return dyn ? { ...base, ...dyn } : base;
}

/**
 * Resolve a Gemini model display name or ID against synced `runtime/pricing.json`
 * (overlaid with `agy-hud-pricing-cache.json` when present).
 *
 * @param {string} modelNameOrId
 * @returns {{ key: string, pricing: { input: number, output: number, cacheRead: number } }|null}
 */
function resolveGeminiPricingMatch(modelNameOrId) {
  const raw = String(modelNameOrId || '').trim();
  if (!raw) return null;
  if (!/gemini|\b(?:argon|carbon|neon|hydrogen)\b/i.test(raw)) return null;

  const models = getEffectiveGeminiTable();

  // Normalize display names ("Gemini 4 Neon (XHigh)", "Gemini 3.8 Flash(M)", "Orchestrator (Neon)") -> canonical slug
  let slug = raw
    .replace(/^(?:vertex_ai|google|gemini)\//i, '')
    .split(':')[0]
    .split('@')[0]
    .replace(/\s*\((?:xhigh|extra-low|high|medium|low|thinking|xh|h|m|l|th)\)\s*/gi, ' ')
    .replace(/\s+(?:preview|experimental|beta)\s*$/i, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (!slug.startsWith('gemini-')) {
    const elemMatch = /\b(argon|carbon|neon|hydrogen)\b/i.exec(raw);
    if (elemMatch) {
      slug = `gemini-4-${elemMatch[1].toLowerCase()}`;
    } else {
      return null;
    }
  }

  if (slug === 'gemini-pro-agent' || slug === 'gemini-pro') {
    slug = 'gemini-3.1-pro';
  }

  const tryKey = (candidate) => {
    const entry = models[candidate];
    if (isValidPriceEntry(entry)) {
      return {
        key: candidate,
        pricing: { input: entry.input, output: entry.output, cacheRead: entry.cacheRead },
      };
    }
    return null;
  };

  let hit = tryKey(slug);
  if (hit) return hit;

  // Strip date suffix (-20260501) and known agy routing/tier suffixes iteratively.
  let cur = slug.replace(/-\d{8}$/, '');
  for (let i = 0; i < 6; i++) {
    hit = tryKey(cur);
    if (hit) return hit;

    const stripped = cur.replace(
      /-(?:xhigh|extra-low|high|medium|low|thinking|tiered|agent|sonar|preview|latest|customtools)$/,
      ''
    );
    if (stripped !== cur) {
      cur = stripped;
      continue;
    }

    // Handle numbered element iterations e.g. gemini-4-neon2 -> gemini-4-neon
    const deNumbered = cur.replace(/^(gemini-\d+(?:\.\d+)?-[a-z]+)\d+$/, '$1');
    if (deNumbered !== cur) {
      cur = deNumbered;
      continue;
    }

    // Handle minor .0 e.g. gemini-4.0-flash -> gemini-4-flash
    const deZeroed = cur.replace(/^gemini-(\d+)\.0-/, 'gemini-$1-');
    if (deZeroed !== cur) {
      cur = deZeroed;
      continue;
    }
    break;
  }

  // Element codename inside composite internal IDs (e.g. "gemini-pro-orchestrator-neon")
  const innerElem = /\b(argon|carbon|neon|hydrogen)\b/i.exec(cur);
  if (innerElem) {
    const elemHit = tryKey(`gemini-4-${innerElem[1].toLowerCase()}`);
    if (elemHit) return elemHit;
  }

  // Safe family-level fallback for brand-new unreleased Gemini versions and internal worker IDs
  // (e.g. "Gemini 4 Krypton", "gemini-flash-worker-agy") before upstream adds them:
  // never let an unreleased Gemini 4 codename fall to the $0.075 floor price.
  if (/^gemini-4(?:-|$)/.test(cur)) {
    if (/flash-lite|lite/.test(cur)) {
      return tryKey('gemini-3.5-flash-lite') || tryKey('gemini-flash-lite-latest');
    }
    if (/flash/.test(cur)) {
      return tryKey('gemini-3.8-flash') || tryKey('gemini-flash-latest');
    }
    const carbonFallback = tryKey('gemini-4-carbon');
    if (carbonFallback) {
      return { key: cur, pricing: carbonFallback.pricing };
    }
  }
  if (/^gemini-(?:\d+(?:\.\d+)?-)?flash-lite/.test(cur)) {
    return tryKey('gemini-3.5-flash-lite') || tryKey('gemini-flash-lite-latest');
  }
  if (/^gemini-(?:\d+(?:\.\d+)?-)?flash/.test(cur)) {
    return tryKey('gemini-3.8-flash') || tryKey('gemini-flash-latest');
  }
  if (/^gemini-(?:\d+(?:\.\d+)?-)?pro/.test(cur)) {
    return tryKey('gemini-3.1-pro') || tryKey('gemini-pro-latest');
  }

  return null;
}

// Fallback pricing per 1,000,000 tokens (USD) for non-Gemini families & offline safety
const MODEL_PRICING = [
  {
    pattern: /opus/i,
    input: 15.00,
    output: 75.00,
    cacheRead: 1.50,
  },
  {
    pattern: /sonnet/i,
    input: 3.00,
    output: 15.00,
    cacheRead: 0.30,
  },
  {
    pattern: /haiku/i,
    input: 0.80,
    output: 4.00,
    cacheRead: 0.08,
  },
  {
    pattern: /neon/i,
    input: 3.00,
    output: 15.00,
    cacheRead: 0.15,
  },
  {
    pattern: /argon/i,
    input: 4.00,
    output: 20.00,
    cacheRead: 0.20,
  },
  {
    pattern: /carbon/i,
    input: 4.00,
    output: 20.00,
    cacheRead: 0.20,
  },
  {
    pattern: /hydrogen/i,
    input: 1.50,
    output: 7.50,
    cacheRead: 0.075,
  },
  {
    pattern: /pro/i,
    input: 2.00,
    output: 12.00,
    cacheRead: 0.20,
  },
  {
    pattern: /flash/i,
    input: 0.75,
    output: 3.75,
    cacheRead: 0.075,
  },
  {
    pattern: /gpt-?4/i,
    input: 2.50,
    output: 10.00,
    cacheRead: 1.25,
  },
  {
    pattern: /gpt/i,
    input: 0.50,
    output: 2.00,
    cacheRead: 0.125,
  },
];

const DEFAULT_PRICING = {
  input: 0.075,
  output: 0.30,
  cacheRead: 0.01875,
};

function getModelPricing(modelNameOrId) {
  const geminiMatch = resolveGeminiPricingMatch(modelNameOrId);
  if (geminiMatch) return geminiMatch.pricing;

  const modelStr = String(modelNameOrId || '');
  return MODEL_PRICING.find(p => p.pattern.test(modelStr)) || DEFAULT_PRICING;
}

function isBedrockModelId(id) {
  return typeof id === 'string' && (id.startsWith('anthropic.') || id.startsWith('us.anthropic.') || id.startsWith('eu.anthropic.'));
}

function isVertexModelId(id) {
  return typeof id === 'string' && (id.startsWith('claude-') && id.includes('@'));
}

function isRoutedModelId(id) {
  return isBedrockModelId(id) || isVertexModelId(id);
}

/**
 * Native session cost reported directly by agy/Claude CLI.
 *
 * @param {Object} agyData
 * @param {Object} [options]
 * @returns {number|null}
 */
function getNativeCostUsd(agyData, options = {}) {
  const cost = agyData?.cost?.total_cost_usd ?? agyData?.cost?.total_usd ?? agyData?.total_usd;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    return null;
  }
  const modelId = agyData?.model?.id || '';
  const routed = isRoutedModelId(modelId);
  if (routed && (!options?.allowRoutedCost || cost === 0)) {
    return null;
  }
  return cost;
}

function firstFiniteToken(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return undefined;
}

/**
 * Extracts normalized cumulative token counts from an agyData/transcript usage object.
 *
 * @param {Object} tokens
 * @returns {{ rawIn: number, uncachedIn: number, out: number, cacheRead: number, cacheWrite: number, hasTotalIn: boolean }|null}
 */
function extractTokenSnapshot(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;

  const cu = tokens.current_usage && typeof tokens.current_usage === 'object'
    ? tokens.current_usage
    : null;

  const cacheRead = firstFiniteToken(
    cu?.cache_read_input_tokens,
    tokens.cache_read_input_tokens,
    tokens.cache_read_tokens
  ) ?? 0;
  const cacheWrite = firstFiniteToken(
    cu?.cache_creation_input_tokens,
    tokens.cache_creation_input_tokens
  ) ?? 0;
  const cacheTotal = cacheRead + cacheWrite;

  const totalIn = firstFiniteToken(tokens.total_input_tokens);
  const hasTotalIn = totalIn !== undefined;
  const uncachedIn = hasTotalIn
    ? Math.max(0, totalIn - cacheTotal)
    : (firstFiniteToken(tokens.input_tokens, cu?.input_tokens) ?? 0);
  const rawIn = hasTotalIn ? totalIn : uncachedIn;

  const out = firstFiniteToken(
    tokens.total_output_tokens,
    tokens.output_tokens,
    cu?.output_tokens
  ) ?? 0;

  return {
    rawIn,
    uncachedIn,
    out,
    cacheRead,
    cacheWrite,
    hasTotalIn,
  };
}

/**
 * Calculates incremental USD cost for monotonic token deltas between two snapshots,
 * pricing ONLY newly observed tokens at the active model's rate so in-session model
 * switches never retroactively reprice past turns or freeze on cheaper models.
 *
 * @param {string} modelNameOrId
 * @param {Object|null} prevSnap
 * @param {Object} currSnap
 * @returns {{ deltaCost: number, nextTokens: Object }|null}
 */
function calculateTokenDeltaCost(modelNameOrId, prevSnap, currSnap) {
  if (!currSnap || typeof currSnap !== 'object') return null;

  const pricing = getModelPricing(modelNameOrId);
  if (!prevSnap || typeof prevSnap !== 'object') {
    const initialCost = (
      (currSnap.uncachedIn / 1_000_000) * pricing.input +
      (currSnap.cacheWrite / 1_000_000) * pricing.input +
      (currSnap.out / 1_000_000) * pricing.output +
      (currSnap.cacheRead / 1_000_000) * pricing.cacheRead
    );
    return {
      deltaCost: Number.isFinite(initialCost) && initialCost >= 0 ? initialCost : 0,
      nextTokens: {
        rawIn: currSnap.rawIn,
        out: currSnap.out,
        cacheRead: currSnap.cacheRead,
        cacheWrite: currSnap.cacheWrite,
        hasTotalIn: Boolean(currSnap.hasTotalIn),
      },
    };
  }

  const cumRawIn = Math.max(prevSnap.rawIn || 0, currSnap.rawIn || 0);
  const cumOut = Math.max(prevSnap.out || 0, currSnap.out || 0);
  const rawCacheReadMax = Math.max(prevSnap.cacheRead || 0, currSnap.cacheRead || 0);
  const cumCacheRead = currSnap.hasTotalIn ? Math.min(cumRawIn, rawCacheReadMax) : rawCacheReadMax;
  const rawCacheWriteMax = Math.max(prevSnap.cacheWrite || 0, currSnap.cacheWrite || 0);
  const cumCacheWrite = currSnap.hasTotalIn
    ? Math.min(Math.max(0, cumRawIn - cumCacheRead), rawCacheWriteMax)
    : rawCacheWriteMax;

  const dRawIn = Math.max(0, cumRawIn - (prevSnap.rawIn || 0));
  const dCacheRead = Math.max(0, cumCacheRead - (prevSnap.cacheRead || 0));
  const dCacheWrite = Math.max(0, cumCacheWrite - (prevSnap.cacheWrite || 0));
  const dUncachedIn = currSnap.hasTotalIn
    ? Math.max(0, dRawIn - dCacheRead - dCacheWrite)
    : dRawIn;
  const dOut = Math.max(0, cumOut - (prevSnap.out || 0));

  const deltaCost = (
    (dUncachedIn / 1_000_000) * pricing.input +
    (dCacheWrite / 1_000_000) * pricing.input +
    (dOut / 1_000_000) * pricing.output +
    (dCacheRead / 1_000_000) * pricing.cacheRead
  );

  return {
    deltaCost: Number.isFinite(deltaCost) && deltaCost > 0 ? deltaCost : 0,
    nextTokens: {
      rawIn: cumRawIn,
      out: cumOut,
      cacheRead: cumCacheRead,
      cacheWrite: cumCacheWrite,
      hasTotalIn: Boolean(currSnap.hasTotalIn),
    },
  };
}

/**
 * Calculates estimated cost from token counts and model pricing.
 * Aligns cached vs uncached input token billing with renderer.js:
 * when `total_input_tokens` (session cumulative) is present, cached tokens
 * from `current_usage` or top-level fields are subtracted so they are not
 * double-billed at the uncached input rate.
 *
 * @param {string} modelNameOrId
 * @param {Object} tokens
 * @returns {number|null}
 */
function calculateTokenCost(modelNameOrId, tokens) {
  const snap = extractTokenSnapshot(tokens);
  if (!snap) return null;

  const pricing = getModelPricing(modelNameOrId);
  const cost = (
    (snap.uncachedIn / 1_000_000) * pricing.input +
    (snap.cacheWrite / 1_000_000) * pricing.input +
    (snap.out / 1_000_000) * pricing.output +
    (snap.cacheRead / 1_000_000) * pricing.cacheRead
  );

  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * Returns session cost: native cost when available, or calculates from token usage.
 *
 * @param {Object} agyData
 * @param {Object} [state]
 * @param {Object} [options]
 * @returns {number|null}
 */
function getSessionCostUsd(agyData, state = null, options = {}) {
  const modelId = agyData?.model?.id || '';
  if (isRoutedModelId(modelId) && !options?.allowRoutedCost) {
    return null;
  }

  const native = getNativeCostUsd(agyData, options);
  if (native !== null) {
    return native;
  }

  if (
    state?.transcriptTotals &&
    typeof state.transcriptTotals.costUsd === 'number' &&
    Number.isFinite(state.transcriptTotals.costUsd) &&
    state.transcriptTotals.costUsd >= 0 &&
    state.transcriptTotals.stepsWithUsage > 0
  ) {
    return state.transcriptTotals.costUsd;
  }

  const modelName = agyData?.model?.display_name || modelId;
  const usage = agyData?.context_window || state?.usage;
  if (!usage) return null;

  return calculateTokenCost(modelName, usage);
}

/**
 * Formats a USD amount according to standard tiered decimal rules.
 *
 * @param {number} amount
 * @returns {string}
 */
function formatUsd(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount >= 1) return `$${amount.toFixed(2)}`;
  if (amount >= 0.1) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(4)}`;
}

module.exports = {
  MODEL_PRICING,
  DEFAULT_PRICING,
  resolveGeminiPricingMatch,
  getModelPricing,
  getNativeCostUsd,
  extractTokenSnapshot,
  calculateTokenDeltaCost,
  calculateTokenCost,
  getSessionCostUsd,
  formatUsd,
  isBedrockModelId,
  isVertexModelId,
  isRoutedModelId,
};
