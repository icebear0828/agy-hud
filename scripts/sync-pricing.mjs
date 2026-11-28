import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_UPSTREAM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const FALLBACK_UPSTREAM_URL =
  'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json';

const EXCLUDED_MODES = new Set([
  'embedding',
  'rerank',
  'audio_transcription',
  'audio_speech',
  'image_generation',
  'moderation',
  'video_generation',
]);

// Filter out non-agent audio/TTS/live/classifier/internal-permissive noise so
// agent model normalization always hits canonical text/coding Gemini rates.
const EXCLUDED_GEMINI_KEY_RE =
  /(?:^|-)(?:tts|audio|image|embedding|live|gemma|decision|veo|imagen|chirp|lyria|learnlm|robotics)(?:-|$)|-cyber-permissive$/i;

export function roundPrice(num) {
  if (!num || Number.isNaN(num)) return 0;
  return Math.round((num + Number.EPSILON) * 10000) / 10000;
}

export function normalizeGeminiModelKey(rawKey) {
  let key = String(rawKey || '').trim();
  if (key.includes('/')) {
    const parts = key.split('/');
    key = parts[parts.length - 1];
  }
  if (key.includes(':')) {
    key = key.split(':')[0];
  }
  if (key.includes('@')) {
    key = key.split('@')[0];
  }
  return key.toLowerCase();
}

export function isRelevantGeminiModel(rawKey, entry) {
  if (!entry || typeof entry !== 'object') return false;
  const mode = entry.mode || 'chat';
  if (EXCLUDED_MODES.has(mode)) return false;

  const key = normalizeGeminiModelKey(rawKey);
  if (!key.startsWith('gemini-')) return false;
  if (EXCLUDED_GEMINI_KEY_RE.test(key)) return false;

  const inCost = Number(entry.input_cost_per_token) || 0;
  const outCost = Number(entry.output_cost_per_token) || 0;
  return inCost > 0 && outCost > 0;
}

export function convertUpstreamPrice(entry) {
  const input = roundPrice((Number(entry.input_cost_per_token) || 0) * 1e6);
  const output = roundPrice((Number(entry.output_cost_per_token) || 0) * 1e6);

  let cacheRead = 0;
  if (typeof entry.cache_read_input_token_cost === 'number' && entry.cache_read_input_token_cost >= 0) {
    cacheRead = roundPrice(entry.cache_read_input_token_cost * 1e6);
  } else if (input > 0) {
    cacheRead = roundPrice(input * 0.1);
  }

  return {
    input,
    output,
    cacheRead,
  };
}

export function mergeGeminiPricing(currentTable, upstreamData, options = {}) {
  const overwriteExisting = options.overwriteExisting !== false;
  const currentModels = currentTable?.models && typeof currentTable.models === 'object'
    ? currentTable.models
    : {};
  const mergedModels = { ...currentModels };

  // Prefer canonical unprefixed keys ("gemini-4-neon") over provider-prefixed duplicates
  // ("vertex_ai/gemini-4-neon") when both exist in upstreamData.
  const entries = Object.entries(upstreamData || {}).sort(([a], [b]) => {
    const aPrefixed = a.includes('/') || a.includes('@') || a.includes(':');
    const bPrefixed = b.includes('/') || b.includes('@') || b.includes(':');
    if (aPrefixed !== bPrefixed) return aPrefixed ? 1 : -1;
    return a.localeCompare(b);
  });

  const seenInUpstream = new Set();
  let addedCount = 0;
  let updatedCount = 0;

  for (const [rawKey, entry] of entries) {
    if (!isRelevantGeminiModel(rawKey, entry)) continue;

    const modelKey = normalizeGeminiModelKey(rawKey);
    if (seenInUpstream.has(modelKey)) continue;
    seenInUpstream.add(modelKey);

    const newPrice = convertUpstreamPrice(entry);
    const existing = mergedModels[modelKey];

    if (!existing) {
      mergedModels[modelKey] = newPrice;
      addedCount++;
    } else if (overwriteExisting) {
      const differs =
        Math.abs((existing.input || 0) - newPrice.input) > 0.0001 ||
        Math.abs((existing.output || 0) - newPrice.output) > 0.0001 ||
        Math.abs((existing.cacheRead || 0) - newPrice.cacheRead) > 0.0001;
      if (differs) {
        mergedModels[modelKey] = newPrice;
        updatedCount++;
      }
    }
  }

  return {
    merged: { models: mergedModels },
    addedCount,
    updatedCount,
  };
}

export function formatPricingJSON(table) {
  const sortedModels = {};
  const keys = Object.keys(table?.models || {}).sort();
  for (const k of keys) {
    sortedModels[k] = table.models[k];
  }
  return `${JSON.stringify({ models: sortedModels }, null, 2)}\n`;
}

async function fetchJsonWithRetry(url, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.json();
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

export async function runSync(options = {}) {
  const customUrl = options.upstreamUrl || process.env.PRICING_UPSTREAM_URL;
  const candidateUrls = Array.isArray(options.upstreamUrls) && options.upstreamUrls.length > 0
    ? options.upstreamUrls
    : (customUrl ? [customUrl] : [DEFAULT_UPSTREAM_URL, FALLBACK_UPSTREAM_URL]);
  const pricingPath =
    options.pricingPath ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../runtime/pricing.json');

  let upstreamData = options.upstreamData || null;
  if (!upstreamData) {
    let lastErr;
    for (const url of candidateUrls) {
      console.log(`Fetching upstream Gemini pricing from: ${url}`);
      try {
        upstreamData = await fetchJsonWithRetry(url, options.maxAttempts || 2);
        break;
      } catch (err) {
        lastErr = err;
        console.warn(`Upstream fetch failed (${url}): ${err.message}`);
      }
    }
    if (!upstreamData) {
      throw lastErr || new Error('Failed to fetch upstream pricing');
    }
  }

  let currentTable = { models: {} };
  if (fs.existsSync(pricingPath)) {
    currentTable = JSON.parse(fs.readFileSync(pricingPath, 'utf8'));
  }

  const { merged, addedCount, updatedCount } = mergeGeminiPricing(currentTable, upstreamData, options);
  console.log(`Sync results (Gemini only): ${addedCount} added, ${updatedCount} updated.`);

  const formatted = formatPricingJSON(merged);
  const previousRaw = fs.existsSync(pricingPath) ? fs.readFileSync(pricingPath, 'utf8') : '';
  if (formatted !== previousRaw) {
    fs.writeFileSync(pricingPath, formatted, 'utf8');
    console.log(`Updated pricing table written to: ${pricingPath}`);
    return { changed: true, addedCount, updatedCount };
  }

  console.log('Gemini pricing table is already up-to-date.');
  return { changed: false, addedCount: 0, updatedCount: 0 };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runSync().catch((err) => {
    console.error('Gemini pricing sync failed:', err);
    process.exit(1);
  });
}
