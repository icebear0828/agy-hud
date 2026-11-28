import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  convertUpstreamPrice,
  normalizeGeminiModelKey,
  isRelevantGeminiModel,
  mergeGeminiPricing,
  formatPricingJSON,
  runSync,
} from '../../scripts/sync-pricing.mjs';
import { getModelPricing } from '../../runtime/cost.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..', '..');

test('convertUpstreamPrice scales per-token costs to per-million with 10% cache fallback', () => {
  const withCache = convertUpstreamPrice({
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 0.00000015,
  });
  assert.deepEqual(withCache, { input: 3, output: 15, cacheRead: 0.15 });

  const withoutCache = convertUpstreamPrice({
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
  });
  assert.deepEqual(withoutCache, { input: 2, output: 10, cacheRead: 0.2 });
});

test('normalizeGeminiModelKey strips provider prefixes and @/: tags', () => {
  assert.equal(normalizeGeminiModelKey('gemini/gemini-4-neon'), 'gemini-4-neon');
  assert.equal(normalizeGeminiModelKey('vertex_ai/gemini-4-carbon@default'), 'gemini-4-carbon');
  assert.equal(normalizeGeminiModelKey('google/gemini-3.8-flash:0'), 'gemini-3.8-flash');
});

test('isRelevantGeminiModel only accepts Gemini chat models and filters non-Gemini / TTS / audio / image noise', () => {
  assert.equal(isRelevantGeminiModel('gemini/gemini-4-neon', { mode: 'chat', input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 }), true);
  assert.equal(isRelevantGeminiModel('gemini-4-carbon', { mode: 'chat', input_cost_per_token: 0.000002, output_cost_per_token: 0.00001 }), true);
  assert.equal(isRelevantGeminiModel('gemini-3.8-flash', { mode: 'chat', input_cost_per_token: 0.0000006, output_cost_per_token: 0.000004 }), true);

  // Reject non-Gemini families (Claude, GPT, DeepSeek)
  assert.equal(isRelevantGeminiModel('claude-opus-5-5', { mode: 'chat', input_cost_per_token: 0.000015, output_cost_per_token: 0.000075 }), false);
  assert.equal(isRelevantGeminiModel('gpt-4o', { mode: 'chat', input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001 }), false);
  assert.equal(isRelevantGeminiModel('deepseek-chat', { mode: 'chat', input_cost_per_token: 0.00000027, output_cost_per_token: 0.0000011 }), false);

  // Reject TTS / native-audio / live / image / embedding / cyber-permissive / zero-output classifiers
  assert.equal(isRelevantGeminiModel('gemini-3.1-flash-tts', { mode: 'chat', input_cost_per_token: 0.000002, output_cost_per_token: 0.00004 }), false);
  assert.equal(isRelevantGeminiModel('gemini-2.5-flash-native-audio', { mode: 'chat', input_cost_per_token: 0.0000005, output_cost_per_token: 0.000002 }), false);
  assert.equal(isRelevantGeminiModel('gemini-3.8-live', { mode: 'chat', input_cost_per_token: 0.00000075, output_cost_per_token: 0.0000045 }), false);
  assert.equal(isRelevantGeminiModel('gemini-3.1-flash-image', { mode: 'image_generation', input_cost_per_token: 0.000001, output_cost_per_token: 0.000004 }), false);
  assert.equal(isRelevantGeminiModel('gemini-4-carbon-cyber-permissive', { mode: 'chat', input_cost_per_token: 0.000004, output_cost_per_token: 0.00002 }), false);
  assert.equal(isRelevantGeminiModel('gemini-decision-1', { mode: 'chat', input_cost_per_token: 0.0000001, output_cost_per_token: 0 }), false);
});

test('mergeGeminiPricing adds new Gemini models, updates changed upstream rates, and sorts deterministically', () => {
  const current = {
    models: {
      'gemini-4-carbon': { input: 1.25, output: 5, cacheRead: 0.3125 },
    },
  };
  const upstream = {
    'vertex_ai/gemini-4-carbon': {
      mode: 'chat',
      input_cost_per_token: 0.000002,
      output_cost_per_token: 0.00001,
      cache_read_input_token_cost: 0.0000001,
    },
    'gemini/gemini-4-neon': {
      mode: 'chat',
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      cache_read_input_token_cost: 0.00000015,
    },
    'anthropic/claude-sonnet-4-6': {
      mode: 'chat',
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
    },
  };

  const { merged, addedCount, updatedCount } = mergeGeminiPricing(current, upstream);
  assert.equal(addedCount, 1);
  assert.equal(updatedCount, 1);
  assert.deepEqual(merged.models['gemini-4-carbon'], { input: 2, output: 10, cacheRead: 0.1 });
  assert.deepEqual(merged.models['gemini-4-neon'], { input: 3, output: 15, cacheRead: 0.15 });
  assert.equal(merged.models['claude-sonnet-4-6'], undefined);

  const formatted = formatPricingJSON(merged);
  assert.ok(formatted.indexOf('"gemini-4-carbon"') < formatted.indexOf('"gemini-4-neon"'));
  assert.ok(formatted.endsWith('\n'));
});

test('dynamic agy-hud-pricing-cache.json overrides bundled Gemini pricing at runtime', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-dyn-price-'));
  const prevDataDir = process.env.AGY_HUD_DATA_DIR;
  try {
    process.env.AGY_HUD_DATA_DIR = tmpDir;
    fs.writeFileSync(path.join(tmpDir, 'agy-hud-pricing-cache.json'), JSON.stringify({
      models: {
        'gemini-4-xenon': { input: 4.5, output: 22.5, cacheRead: 0.45 },
      },
    }));
    const p = getModelPricing('Gemini 4 Xenon (XHigh)');
    assert.deepEqual(p, { input: 4.5, output: 22.5, cacheRead: 0.45 });
  } finally {
    if (prevDataDir === undefined) delete process.env.AGY_HUD_DATA_DIR;
    else process.env.AGY_HUD_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sync-pricing GitHub workflow exists with daily schedule, Node24 action env, and Gemini sync command', () => {
  const workflowPath = path.join(projectRoot, '.github', 'workflows', 'sync-pricing.yml');
  assert.equal(fs.existsSync(workflowPath), true, '.github/workflows/sync-pricing.yml must exist');
  const content = fs.readFileSync(workflowPath, 'utf8');

  assert.match(content, /^name:\s*Sync Gemini Pricing/m);
  assert.match(content, /cron:\s*'0 2 \* \* \*'/);
  assert.match(content, /workflow_dispatch:/);
  assert.match(content, /FORCE_JAVASCRIPT_ACTIONS_TO_NODE24:\s*'true'/);
  assert.match(content, /actions\/checkout@v6/);
  assert.match(content, /actions\/setup-node@v6/);
  assert.match(content, /node scripts\/sync-pricing\.mjs/);
  assert.match(content, /runtime\/pricing\.json/);
});

test('runSync falls back to secondary upstream URL when primary fails', async () => {
  const http = await import('node:http');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-sync-fallback-'));
  const pricingPath = path.join(tmpDir, 'pricing.json');

  const server = http.createServer((req, res) => {
    if (req.url === '/fail') {
      res.statusCode = 502;
      res.end('bad gateway');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      'gemini/gemini-4-neon': {
        mode: 'chat',
        input_cost_per_token: 0.000003,
        output_cost_per_token: 0.000015,
        cache_read_input_token_cost: 0.00000015,
      },
    }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const res = await runSync({
      upstreamUrls: [`http://127.0.0.1:${port}/fail`, `http://127.0.0.1:${port}/ok`],
      pricingPath,
      maxAttempts: 1,
    });
    assert.equal(res.changed, true);
    assert.equal(res.addedCount, 1);
    const written = JSON.parse(fs.readFileSync(pricingPath, 'utf8'));
    assert.deepEqual(written.models['gemini-4-neon'], { input: 3, output: 15, cacheRead: 0.15 });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
