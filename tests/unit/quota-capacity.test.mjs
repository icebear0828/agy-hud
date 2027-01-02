import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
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
} from '../../runtime/quota-capacity.js';
import { getModelPricing } from '../../runtime/cost.js';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-qcap-'));
}

function makeQuotaData(now, { google5h, googleWeek, claude5h, claudeWeek, argon5h, argonWeek } = {}) {
  const arr = [];
  const pq = {};
  if (google5h !== undefined || googleWeek !== undefined) {
    pq.google = {};
    if (google5h !== undefined) {
      pq.google.fiveHour = typeof google5h === 'number'
        ? { remainingFraction: google5h, resetTime: new Date(now + 4 * 3600_000).toISOString() }
        : google5h;
    }
    if (googleWeek !== undefined) {
      pq.google.weekly = typeof googleWeek === 'number'
        ? { remainingFraction: googleWeek, resetTime: new Date(now + 6 * 86400_000).toISOString() }
        : googleWeek;
    }
  }
  if (claude5h !== undefined || claudeWeek !== undefined) {
    pq.claude = {};
    if (claude5h !== undefined) {
      pq.claude.fiveHour = typeof claude5h === 'number'
        ? { remainingFraction: claude5h, resetTime: new Date(now + 4 * 3600_000).toISOString() }
        : claude5h;
    }
    if (claudeWeek !== undefined) {
      pq.claude.weekly = typeof claudeWeek === 'number'
        ? { remainingFraction: claudeWeek, resetTime: new Date(now + 6 * 86400_000).toISOString() }
        : claudeWeek;
    }
  }
  if (argon5h !== undefined || argonWeek !== undefined) {
    pq.argon = {};
    if (argon5h !== undefined) {
      pq.argon.fiveHour = typeof argon5h === 'number'
        ? { remainingFraction: argon5h, resetTime: new Date(now + 4 * 3600_000).toISOString() }
        : argon5h;
    }
    if (argonWeek !== undefined) {
      pq.argon.weekly = typeof argonWeek === 'number'
        ? { remainingFraction: argonWeek, resetTime: new Date(now + 6 * 86400_000).toISOString() }
        : argonWeek;
    }
  }
  arr.providerQuota = pq;
  return arr;
}

describe('quota-capacity / helpers & bucket resolution', () => {
  test('resolveQuotaBucket maps argon, google, claude, and excludes image models', () => {
    assert.equal(resolveQuotaBucket({ id: 'gemini-4-argon', displayName: 'Gemini 4 Argon (Medium)', modelProvider: 'MODEL_PROVIDER_GOOGLE' }), 'argon');
    assert.equal(resolveQuotaBucket({ id: 'gemini-3.5-flash-high', displayName: 'Gemini 3.5 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE' }), 'google');
    assert.equal(resolveQuotaBucket({ id: 'gemini-3.1-pro-low', displayName: 'Gemini 3.1 Pro (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE' }), 'google');
    assert.equal(resolveQuotaBucket({ id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6 (Thinking)', modelProvider: 'MODEL_PROVIDER_ANTHROPIC' }), 'claude');
    assert.equal(resolveQuotaBucket({ id: 'claude-opus-4-6-thinking', displayName: 'Claude Opus 4.6 (Thinking)' }), 'claude');
    assert.equal(resolveQuotaBucket({ id: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)', modelProvider: 'MODEL_PROVIDER_OPENAI' }), 'claude');
    assert.equal(resolveQuotaBucket({ id: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', modelProvider: 'MODEL_PROVIDER_GOOGLE' }), null);
    assert.equal(resolveQuotaBucket(''), null);
  });

  test('resolveModelPricingKey identifies canonical Gemini entries from pricing.json plus Claude/GPT families', () => {
    assert.equal(resolveModelPricingKey('claude-opus-4-6'), 'opus');
    assert.equal(resolveModelPricingKey('Claude Sonnet 4.6'), 'sonnet');
    assert.equal(resolveModelPricingKey('claude-haiku-4'), 'haiku');
    assert.equal(resolveModelPricingKey('gemini-4-argon'), 'gemini-4-argon');
    assert.equal(resolveModelPricingKey('Gemini 4 Carbon (High)'), 'gemini-4-carbon');
    assert.equal(resolveModelPricingKey('gemini-4-carbon-high'), 'gemini-4-carbon');
    assert.equal(resolveModelPricingKey('Gemini 4 Neon (XHigh)'), 'gemini-4-neon');
    assert.equal(resolveModelPricingKey('Gemini 4 Hydrogen (XHigh)'), 'gemini-4-hydrogen');
    assert.equal(resolveModelPricingKey('gemini-3.1-pro-high'), 'gemini-3.1-pro');
    assert.equal(resolveModelPricingKey('gemini-3.5-flash-low'), 'gemini-3.5-flash');
    assert.equal(resolveModelPricingKey('gemini-3.8-flash-tiered'), 'gemini-3.8-flash');
    assert.equal(resolveModelPricingKey('gpt-4o'), 'gpt4');
    assert.equal(resolveModelPricingKey('gpt-oss-120b-medium'), 'gpt');
    assert.equal(resolveModelPricingKey('unknown-model'), 'default');
  });

  test('extractSessionTokens respects cache-in-input semantics', () => {
    const t = extractSessionTokens({
      model: { id: 'claude-sonnet-4-6' },
      context_window: {
        total_input_tokens: 100_000,
        total_output_tokens: 20_000,
        current_usage: { cache_read_input_tokens: 90_000 },
      },
    });
    assert.equal(t.totalIn, 100_000);
    assert.equal(t.cache, 90_000);
    assert.equal(t.uncachedIn, 10_000);
    assert.equal(t.out, 20_000);
    assert.equal(t.rawTotal, 120_000);
    assert.equal(t.includesCache, true);
  });

  test('computeWeightedUnits and computeUnitsPerToken are consistent', () => {
    const units = computeWeightedUnits({ uncachedIn: 10_000, out: 20_000, cache: 90_000 }, 'sonnet');
    const mix = { in: 10 / 120, out: 20 / 120, cache: 90 / 120 };
    const perTok = computeUnitsPerToken(mix, 'sonnet');
    assert.ok(Math.abs(units - perTok * 120_000) < 1e-12);
  });

  test('getQuotaCapacityLedgerPath uses rootDir when provided', () => {
    const p = getQuotaCapacityLedgerPath('/tmp/custom-root');
    assert.equal(p, path.join('/tmp/custom-root', 'quota-capacity.json'));
  });
});

describe('quota-capacity / core math & model switching', () => {
  test('single-model exact cancellation: 120k tokens / 0.10 deltaQ = 1.2M total exactly', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const deps = { rootDir: () => dir, now: () => t0 };
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      // Turn 0: baseline at 100%
      getQuotaCapacityEstimates(
        {
          session_id: 's1',
          model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        state,
        makeQuotaData(t0, { claude5h: 1.0, claudeWeek: 1.0 }),
        {},
        deps
      );

      // Turn 1: burn 120k tokens (10k uncached in, 90k cache read, 20k out) and drop 10%
      const est = getQuotaCapacityEstimates(
        {
          session_id: 's1',
          model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' },
          context_window: {
            total_input_tokens: 100_000,
            total_output_tokens: 20_000,
            current_usage: { cache_read_input_tokens: 90_000 },
          },
        },
        state,
        makeQuotaData(t0, { claude5h: 0.90, claudeWeek: 0.98 }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );

      assert.equal(est.bucket, 'claude');
      assert.equal(est.modelName, 'Sonnet 4.6');
      assert.equal(est.fiveHour.status, 'ready');
      assert.equal(est.fiveHour.confidence, 'high');
      assert.equal(est.fiveHour.totalTokens, 1_200_000);
      assert.equal(est.fiveHour.remainingTokens, 1_080_000);
      assert.equal(est.weekly.status, 'ready');
      assert.equal(est.weekly.totalTokens, 6_000_000);
      assert.equal(est.weekly.remainingTokens, 5_880_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('shared-bucket model switch: Sonnet -> Opus scales capacity by exact 5x', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      const sonnetEst = getQuotaCapacityEstimates(
        {
          session_id: 's1',
          model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' },
          context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000, current_usage: { cache_read_input_tokens: 90_000 } },
        },
        state,
        makeQuotaData(t0, { claude5h: 0.90 }),
        {},
        { rootDir: () => dir, now: () => t0 + 5_000 }
      );

      // Switch to Opus in a fresh session (no new tokens yet)
      const opusEst = getQuotaCapacityEstimates(
        {
          session_id: 's2',
          model: { id: 'claude-opus-4-6-thinking', display_name: 'Claude Opus 4.6 (Thinking)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        { accountKey: 'acct-1', sessionStartedAt: t0 + 10_000 },
        makeQuotaData(t0, { claude5h: 0.90 }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );

      assert.equal(sonnetEst.fiveHour.totalTokens, 1_200_000);
      assert.equal(opusEst.fiveHour.totalTokens, 240_000); // exact 5x ratio
      assert.equal(opusEst.fiveHour.remainingTokens, 216_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('shared-bucket model switch: Gemini 3.8 Flash -> Gemini 3.1 Pro scales capacity by upstream pricing ratio', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-3.8-flash-tiered' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      const flashEst = getQuotaCapacityEstimates(
        {
          session_id: 's1',
          model: { id: 'gemini-3.8-flash-tiered', display_name: 'Gemini 3.8 Flash (High)' },
          context_window: { total_input_tokens: 400_000, total_output_tokens: 100_000, current_usage: { cache_read_input_tokens: 300_000 } },
        },
        state,
        makeQuotaData(t0, { google5h: 0.95 }),
        {},
        { rootDir: () => dir, now: () => t0 + 5_000 }
      );

      const proEst = getQuotaCapacityEstimates(
        {
          session_id: 's2',
          model: { id: 'gemini-3.1-pro-high', display_name: 'Gemini 3.1 Pro (High)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        { accountKey: 'acct-1', sessionStartedAt: t0 + 10_000 },
        makeQuotaData(t0, { google5h: 0.95 }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );

      const flashRate = getModelPricing('Gemini 3.8 Flash (High)');
      const proRate = getModelPricing('Gemini 3.1 Pro (High)');
      const flashBurnUsd = 0.1 * flashRate.input + 0.1 * flashRate.output + 0.3 * flashRate.cacheRead;
      const proBurnUsd = 0.1 * proRate.input + 0.1 * proRate.output + 0.3 * proRate.cacheRead;

      assert.equal(flashEst.fiveHour.totalTokens, 10_000_000);
      assert.ok(proEst.fiveHour.totalTokens < flashEst.fiveHour.totalTokens / 2.5);
      assert.equal(proEst.fiveHour.totalTokens, Math.round(10_000_000 * (flashBurnUsd / proBurnUsd)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('dedicated argon isolation & cross-bucket isolation', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      // Initialize all 3 buckets
      getQuotaCapacityEstimates(
        { session_id: 's-g', model: { id: 'gemini-3.5-flash-high' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: 1.0, claude5h: 1.0, argonWeek: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Burn Google Flash
      const gEst = getQuotaCapacityEstimates(
        { session_id: 's-g', model: { id: 'gemini-3.5-flash-high' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        state,
        makeQuotaData(t0, { google5h: 0.90, claude5h: 1.0, argonWeek: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 + 1_000 }
      );
      assert.equal(gEst.fiveHour.status, 'ready');

      // Claude and Argon must remain completely isolated (idle)
      const cEst = getQuotaCapacityEstimates(
        { session_id: 's-c', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: 0.90, claude5h: 1.0, argonWeek: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 + 2_000 }
      );
      assert.equal(cEst.fiveHour.status, 'idle');

      const aEst0 = getQuotaCapacityEstimates(
        { session_id: 's-a', model: { id: 'gemini-4-argon' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: 0.90, claude5h: 1.0, argonWeek: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 + 3_000 }
      );
      assert.equal(aEst0.weekly.status, 'idle');

      // Burn Argon separately -> exact cancellation on argon bucket
      const aEst1 = getQuotaCapacityEstimates(
        { session_id: 's-a', model: { id: 'gemini-4-argon', display_name: 'Gemini 4 Argon (Medium)' }, context_window: { total_input_tokens: 50_000, total_output_tokens: 10_000 } },
        state,
        makeQuotaData(t0, { google5h: 0.90, claude5h: 1.0, argonWeek: 0.95 }),
        {},
        { rootDir: () => dir, now: () => t0 + 4_000 }
      );
      assert.equal(aEst1.bucket, 'argon');
      assert.equal(aEst1.weekly.status, 'ready');
      assert.equal(aEst1.weekly.totalTokens, 1_200_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cache-heavy (90% cacheRead) weighting reduces unitsPerToken dramatically vs uncached', () => {
    const cacheHeavy = computeUnitsPerToken({ in: 0.05, out: 0.05, cache: 0.90 }, 'sonnet');
    const uncached = computeUnitsPerToken({ in: 0.50, out: 0.50, cache: 0.00 }, 'sonnet');
    assert.ok(cacheHeavy < uncached / 5, `expected cache-heavy ${cacheHeavy} << uncached ${uncached}`);
  });
});

describe('quota-capacity / cache-lag, external burn & noise floor', () => {
  for (const [window, key, hours] of [['fiveHour', 'google5h', 5], ['weekly', 'googleWeek', 168]]) {
    test(`${window} accepts a same-cycle provider top-up without counting pending spend twice`, () => {
      const dir = makeTmpDir();
      try {
        const t0 = 1_700_000_000_000;
        const resetTime = new Date(t0 + hours * 3600_000).toISOString();
        const tick = (seconds, remainingFraction, input, observedAt = t0 + seconds * 1000) =>
          getQuotaCapacityEstimates(
            { session_id: 's1', model: { id: 'gemini-4-neon-xhigh' }, context_window: { total_input_tokens: input, total_output_tokens: 0 } },
            { accountKey: 'acct', sessionStartedAt: t0 },
            makeQuotaData(t0, { [key]: { remainingFraction, resetTime, observedAt } }),
            {},
            { rootDir: () => dir, now: () => t0 + seconds * 1000 }
          )[window];

        tick(0, 0.83, 0);
        const base = tick(10, 0.78, 5_000_000);
        // The guard uses the original observation time, even when replayed later.
        assert.equal(tick(130, 0.99, 5_100_000).remainingFraction, 0.78);
        assert.equal(tick(180, 0.99, 5_100_000, t0 + 30_000).remainingFraction, 0.78);
        const restored = tick(190, 0.99, 5_100_000);
        assert.equal(restored.remainingFraction, 0.99);
        assert.equal(restored.remainingUsd, base.totalUsd * 0.99);
        assert.equal(restored.remainingTokens, 99_000_000);
        assert.equal(restored.observedDeltaQ, base.observedDeltaQ);

        const next = tick(200, 0.98, 6_100_000);
        assert.equal(next.totalUsd, base.totalUsd);
        assert.equal(next.remainingTokens, 98_000_000);
        const ledger = JSON.parse(fs.readFileSync(getQuotaCapacityLedgerPath(dir), 'utf8'));
        const win = ledger.accounts.acct.buckets.google.windows[window];
        assert.equal(win.observedRawTokens, 6_000_000);
        assert.equal(win.byModel['gemini-4-neon'].in, 6_000_000);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('legacy ledgers wait for a timestamped provider reading before accepting a top-up', () => {
    const t0 = 1_700_000_000_000;
    const resetTime = new Date(t0 + 6 * 86400_000).toISOString();
    const win = { resetMs: Date.parse(resetTime), lastRemaining: 0.78, liveUnits: 0 };
    const ledger = { version: 4, accounts: { acct: {
      lastSeenAt: t0, buckets: { google: { windows: { weekly: win } } },
    } } };
    const tick = (now, data) => foldObservationIntoLedger(ledger, {
      now, accountKey: 'acct', bucketWindows: extractBucketWindows(data, now),
    });
    const topUp = { remainingFraction: 0.99, resetTime, observedAt: t0 };
    tick(t0, makeQuotaData(t0, { googleWeek: topUp }));
    assert.equal(win.lastRemaining, 0.78);
    const later = t0 + 180_000;
    tick(later, makeQuotaData(later, { googleWeek: { remainingFraction: 0.99, resetTime } }));
    tick(later, [{ id: 'gemini-4-neon', windows: { weekly: { ...topUp, observedAt: later } } }]);
    assert.equal(win.lastRemaining, 0.78);
    tick(later, makeQuotaData(later, { googleWeek: { ...topUp, observedAt: later } }));
    assert.equal(win.lastRemaining, 0.99);
  });

  test('cache-lag matched-endpoint sampling avoids overestimation and subtracts unreconciled units', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      // Baseline at 1.0
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Turn 1: burn 60k tokens, cache lags (quota STILL 1.0)
      const lag1 = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 50_000, total_output_tokens: 10_000 } },
        state,
        makeQuotaData(t0, { claude5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 + 1_000 }
      );
      assert.equal(lag1.fiveHour.status, 'idle');

      // Turn 2: burn another 60k tokens (120k cumulative), quota refreshes to 0.90
      const synced = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        state,
        makeQuotaData(t0, { claude5h: 0.90 }),
        {},
        { rootDir: () => dir, now: () => t0 + 2_000 }
      );
      assert.equal(synced.fiveHour.totalTokens, 1_200_000);
      assert.equal(synced.fiveHour.remainingTokens, 1_080_000);

      // Turn 3: burn another 60k tokens while cache lags (quota still 0.90)
      // Total stays 1.2M (no inflation!), remaining smoothly drops by 60k -> 1.02M
      const lag2 = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 150_000, total_output_tokens: 30_000 } },
        state,
        makeQuotaData(t0, { claude5h: 0.90 }),
        {},
        { rootDir: () => dir, now: () => t0 + 3_000 }
      );
      assert.equal(lag2.fiveHour.totalTokens, 1_200_000);
      assert.equal(lag2.fiveHour.remainingTokens, 1_020_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('external zero-token burn advances lastRemaining without polluting observedDeltaQ', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // External IDE drops quota 1.0 -> 0.70 while this CLI session burned 0 tokens
      const afterExternal = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 0.70 }),
        {},
        { rootDir: () => dir, now: () => t0 + 1_000 }
      );
      assert.equal(afterExternal.fiveHour.status, 'idle');
      assert.equal(afterExternal.fiveHour.observedDeltaQ, 0);

      // Now burn 120k tokens and drop 0.70 -> 0.60 (dQ = 0.10) -> total must still be 1.2M, remaining 720k
      const calibrated = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        state,
        makeQuotaData(t0, { claude5h: 0.60 }),
        {},
        { rootDir: () => dir, now: () => t0 + 2_000 }
      );
      assert.equal(calibrated.fiveHour.status, 'ready');
      assert.equal(calibrated.fiveHour.totalTokens, 1_200_000);
      assert.equal(calibrated.fiveHour.remainingTokens, 720_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('noise floor: <2% 5h calibrates; fine weekly ready at >=1% while coarse weekly requires >=2%', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      // 1. Sub-percent weekly precision (0.9950 -> 0.9830, dQ = 0.012 >= 0.01) + 5h dQ = 0.012 (< 0.02)
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 0.9950, claudeWeek: 0.9950 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );
      const estFine = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 10_000, total_output_tokens: 2_000 } },
        state,
        makeQuotaData(t0, { claude5h: 0.9830, claudeWeek: 0.9830 }),
        {},
        { rootDir: () => dir, now: () => t0 + 1_000 }
      );
      assert.equal(estFine.fiveHour.status, 'calibrating');
      assert.equal(estFine.fiveHour.minDeltaQ, MIN_DELTA_Q_5H);
      assert.equal(estFine.weekly.status, 'ready');
      assert.equal(estFine.weekly.minDeltaQ, MIN_DELTA_Q_WEEKLY);

      // 2. Coarse weekly (1.00 -> 0.99, integer percent only, dQ = 0.01 < 0.02) -> calibrating
      const dir2 = makeTmpDir();
      try {
        getQuotaCapacityEstimates(
          { session_id: 's2', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
          state,
          makeQuotaData(t0, { claudeWeek: 1.0 }),
          {},
          { rootDir: () => dir2, now: () => t0 }
        );
        const estCoarse = getQuotaCapacityEstimates(
          { session_id: 's2', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 10_000, total_output_tokens: 2_000 } },
          state,
          makeQuotaData(t0, { claudeWeek: 0.99 }),
          {},
          { rootDir: () => dir2, now: () => t0 + 1_000 }
        );
        assert.equal(estCoarse.weekly.status, 'calibrating');
        assert.equal(estCoarse.weekly.minDeltaQ, MIN_DELTA_Q_5H);

        // With custom minDeltaQ override = 0.005 -> ready
        const estCustom = getQuotaCapacityEstimates(
          { session_id: 's2', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 10_000, total_output_tokens: 2_000 } },
          state,
          makeQuotaData(t0, { claudeWeek: 0.99 }),
          { minDeltaQ: 0.005 },
          { rootDir: () => dir2, now: () => t0 + 2_000 }
        );
        assert.equal(estCustom.weekly.status, 'ready');
      } finally {
        fs.rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('quota-capacity / rollover, jitter, priors & shrinkage blending', () => {
  test('detectWindowRollover handles resetTime shift, remainingFraction jump, deadline, and jitter immunity', () => {
    const now = 1_700_000_000_000;
    const prev5h = { resetMs: now + 3 * 3600_000, lastRemaining: 0.50 };

    // Small resetTime jitter (<= 5m) and small upward jitter (<= 0.02): NOT a rollover
    assert.equal(detectWindowRollover(prev5h, { resetTime: new Date(prev5h.resetMs + 4 * 60_000).toISOString(), remainingFraction: 0.51 }, 'fiveHour', now), false);
    // ResetTime shifted > 5m: rollover
    assert.equal(detectWindowRollover(prev5h, { resetTime: new Date(prev5h.resetMs + 6 * 60_000).toISOString(), remainingFraction: 0.50 }, 'fiveHour', now), true);
    // Remaining jumped > +0.02 WITH SAME resetTime: stale multi-terminal reading, NOT a rollover!
    assert.equal(detectWindowRollover(prev5h, { resetTime: new Date(prev5h.resetMs).toISOString(), remainingFraction: 0.55 }, 'fiveHour', now), false);
    // Remaining jumped > +0.02 WITHOUT resetTime: fallback rollover detection still works
    assert.equal(detectWindowRollover(prev5h, { resetTime: null, remainingFraction: 0.55 }, 'fiveHour', now), true);
    // Now past prevResetMs: rollover
    assert.equal(detectWindowRollover(prev5h, { resetTime: new Date(prev5h.resetMs).toISOString(), remainingFraction: 0.50 }, 'fiveHour', prev5h.resetMs + 1000), true);

    // Weekly jitter tolerance is 30m
    const prevWeek = { resetMs: now + 5 * 86400_000, lastRemaining: 0.80 };
    assert.equal(detectWindowRollover(prevWeek, { resetTime: new Date(prevWeek.resetMs + 25 * 60_000).toISOString(), remainingFraction: 0.80 }, 'weekly', now), false);
    assert.equal(detectWindowRollover(prevWeek, { resetTime: new Date(prevWeek.resetMs + 35 * 60_000).toISOString(), remainingFraction: 0.80 }, 'weekly', now), true);
  });

  test('rollover archives EMA prior (alpha = 0.4), serves prior immediately, and applies shrinkage < 5%', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };
      const reset1 = new Date(t0 + 5 * 3600_000).toISOString();
      const reset2 = new Date(t0 + 10 * 3600_000).toISOString();
      const reset3 = new Date(t0 + 15 * 3600_000).toISOString();

      // Cycle 1: 120k tokens / 0.10 = 1.2M total
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: { remainingFraction: 1.0, resetTime: reset1 } }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        state,
        makeQuotaData(t0, { claude5h: { remainingFraction: 0.90, resetTime: reset1 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 1_000 }
      );

      // Rollover to Cycle 2 (no tokens burned yet post-reset): serves prior with isPrior=true
      const postReset = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        state,
        makeQuotaData(t0 + 6 * 3600_000, { claude5h: { remainingFraction: 1.0, resetTime: reset2 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 6 * 3600_000 }
      );
      assert.equal(postReset.fiveHour.status, 'ready');
      assert.equal(postReset.fiveHour.confidence, 'prior');
      assert.equal(postReset.fiveHour.isPrior, true);
      assert.equal(postReset.fiveHour.totalTokens, 1_200_000);
      assert.equal(postReset.fiveHour.remainingTokens, 1_200_000);

      // Early Cycle 2 burn: 2.5% (dQ = 0.025 < 0.05) at 2x rate (60k / 0.025 = 2.4M live vs 1.2M prior)
      // Shrinkage weight w = 0.025 / 0.05 = 0.5 -> blended = 0.5 * 2.4M + 0.5 * 1.2M = 1.8M
      const blended = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 150_000, total_output_tokens: 30_000 } },
        state,
        makeQuotaData(t0 + 6 * 3600_000, { claude5h: { remainingFraction: 0.975, resetTime: reset2 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 6 * 3600_000 + 1_000 }
      );
      assert.equal(blended.fiveHour.confidence, 'high');
      assert.equal(blended.fiveHour.isPrior, false);
      assert.equal(blended.fiveHour.totalTokens, 1_800_000);

      // Rollover to Cycle 3 -> EMA prior = 0.4 * 2.4M + 0.6 * 1.2M = 1.68M
      const cycle3 = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 150_000, total_output_tokens: 30_000 } },
        state,
        makeQuotaData(t0 + 11 * 3600_000, { claude5h: { remainingFraction: 1.0, resetTime: reset3 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 11 * 3600_000 }
      );
      assert.equal(cycle3.fiveHour.isPrior, true);
      assert.equal(cycle3.fiveHour.totalTokens, 1_680_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('quota-capacity / multi-session, resumed-session, regression, multi-account & persistence', () => {
  test('multi-session summing + new-session vs resumed-session baselining + regressive token clamping', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const reset1 = new Date(t0 + 5 * 3600_000).toISOString(); // openedAt = t0

      // Session 1 starts inside window, baselines at 0 -> burns 60k (dQ = 0.05)
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        { accountKey: 'acct-1', sessionStartedAt: t0 + 1000 },
        makeQuotaData(t0, { claude5h: { remainingFraction: 1.0, resetTime: reset1 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 1_000 }
      );
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 50_000, total_output_tokens: 10_000 } },
        { accountKey: 'acct-1', sessionStartedAt: t0 + 1000 },
        makeQuotaData(t0, { claude5h: { remainingFraction: 0.95, resetTime: reset1 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 2_000 }
      );

      // Regressive token report on s1 (drops from 50k to 20k): clamped, no negative delta
      const afterRegress = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 20_000, total_output_tokens: 5_000 } },
        { accountKey: 'acct-1', sessionStartedAt: t0 + 1000 },
        makeQuotaData(t0, { claude5h: { remainingFraction: 0.95, resetTime: reset1 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 3_000 }
      );
      assert.equal(afterRegress.fiveHour.totalTokens, 1_200_000);

      // Resumed old session (started 2 days BEFORE openedAt) with 500k historical tokens:
      // Must be baselined at 500k (delta = 0), NOT inject 500k into current window!
      const afterResume = getQuotaCapacityEstimates(
        { session_id: 's-old', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 400_000, total_output_tokens: 100_000 } },
        { accountKey: 'acct-1', sessionStartedAt: t0 - 2 * 86400_000 },
        makeQuotaData(t0, { claude5h: { remainingFraction: 0.95, resetTime: reset1 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 4_000 }
      );
      assert.equal(afterResume.fiveHour.totalTokens, 1_200_000);

      // Brand-new session s2 started INSIDE window (sessionStartedAt >= openedAt) already showing 60k on first sighting + 0.05 drop
      // Total across s1 (60k) + s2 (60k) = 120k / 0.10 = 1.2M
      const afterNewSess = getQuotaCapacityEstimates(
        { session_id: 's2', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 50_000, total_output_tokens: 10_000 } },
        { accountKey: 'acct-1', sessionStartedAt: t0 + 5_000 },
        makeQuotaData(t0, { claude5h: { remainingFraction: 0.90, resetTime: reset1 } }),
        {},
        { rootDir: () => dir, now: () => t0 + 6_000 }
      );
      assert.equal(afterNewSess.fiveHour.totalTokens, 1_200_000);
      assert.equal(afterNewSess.fiveHour.remainingTokens, 1_080_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('multi-account switching & tier-change prior invalidation', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const reset1 = new Date(t0 + 5 * 3600_000).toISOString();
      const reset2 = new Date(t0 + 10 * 3600_000).toISOString();

      // Account A calibrates and rolls over -> creates prior
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        { accountKey: 'alice@example.com', sessionStartedAt: t0 },
        makeQuotaData(t0, { claude5h: { remainingFraction: 1.0, resetTime: reset1 } }),
        { tierName: 'Google AI Pro' },
        { rootDir: () => dir, now: () => t0 }
      );
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        { accountKey: 'alice@example.com', sessionStartedAt: t0 },
        makeQuotaData(t0, { claude5h: { remainingFraction: 0.90, resetTime: reset1 } }),
        { tierName: 'Google AI Pro' },
        { rootDir: () => dir, now: () => t0 + 1_000 }
      );
      const alicePrior = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        { accountKey: 'alice@example.com', sessionStartedAt: t0 },
        makeQuotaData(t0 + 6 * 3600_000, { claude5h: { remainingFraction: 1.0, resetTime: reset2 } }),
        { tierName: 'Google AI Pro' },
        { rootDir: () => dir, now: () => t0 + 6 * 3600_000 }
      );
      assert.equal(alicePrior.fiveHour.isPrior, true);

      // Account B is completely isolated (idle, does NOT see Alice's prior)
      const bobEst = getQuotaCapacityEstimates(
        { session_id: 's-bob', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        { accountKey: 'bob@example.com', sessionStartedAt: t0 + 6 * 3600_000 },
        makeQuotaData(t0 + 6 * 3600_000, { claude5h: { remainingFraction: 1.0, resetTime: reset2 } }),
        { tierName: 'Google AI Pro' },
        { rootDir: () => dir, now: () => t0 + 6 * 3600_000 + 1_000 }
      );
      assert.equal(bobEst.fiveHour.status, 'idle');

      // Verify raw email is never persisted in ledger JSON
      const ledgerText = fs.readFileSync(getQuotaCapacityLedgerPath(dir), 'utf8');
      assert.doesNotMatch(ledgerText, /alice@example\.com/);
      assert.doesNotMatch(ledgerText, /bob@example\.com/);

      // Alice upgrades tier -> Google AI Ultra invalidates prior immediately
      const aliceUpgraded = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 100_000, total_output_tokens: 20_000 } },
        { accountKey: 'alice@example.com', sessionStartedAt: t0 },
        makeQuotaData(t0 + 6 * 3600_000, { claude5h: { remainingFraction: 1.0, resetTime: reset2 } }),
        { tierName: 'Google AI Ultra' },
        { rootDir: () => dir, now: () => t0 + 6 * 3600_000 + 2_000 }
      );
      assert.equal(aliceUpgraded.fiveHour.status, 'idle');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('corrupt JSON recovery, 30s write throttle, exhausted 0%, and expired/unavailable guards', () => {
    const dir = makeTmpDir();
    try {
      const ledgerPath = getQuotaCapacityLedgerPath(dir);
      fs.writeFileSync(ledgerPath, '{corrupt json!!!', 'utf8');

      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-1', sessionStartedAt: t0 };

      // Corrupt JSON recovers cleanly
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );
      const mtime1 = fs.statSync(ledgerPath).mtimeMs;
      assert.equal(mtime1, t0);

      // Timestamp-only repeat within 30s is throttled (mtime unchanged)
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );
      assert.equal(fs.statSync(ledgerPath).mtimeMs, t0);

      // After > WRITE_THROTTLE_MS (30s), timestamp-only refresh writes
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { claude5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 + WRITE_THROTTLE_MS + 1_000 }
      );
      assert.equal(fs.statSync(ledgerPath).mtimeMs, t0 + WRITE_THROTTLE_MS + 1_000);

      // Exhausted 0% -> remainingTokens = 0, exhausted = true, totalTokens still computed
      const exhausted = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 500_000, total_output_tokens: 100_000 } },
        state,
        makeQuotaData(t0, { claude5h: 0.0 }),
        {},
        { rootDir: () => dir, now: () => t0 + WRITE_THROTTLE_MS + 2_000 }
      );
      assert.equal(exhausted.fiveHour.status, 'ready');
      assert.equal(exhausted.fiveHour.remainingTokens, 0);
      assert.equal(exhausted.fiveHour.totalTokens, 600_000);
      assert.equal(exhausted.fiveHour.exhausted, true);

      // Unavailable quota returns null without mutating
      const unavail = [];
      Object.defineProperty(unavail, 'unavailableReason', { value: 'not_logged_in', enumerable: false });
      assert.equal(extractBucketWindows(unavail, t0), null);
      assert.equal(getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'claude-sonnet-4-6' }, context_window: { total_input_tokens: 600_000, total_output_tokens: 100_000 } },
        state,
        unavail,
        {},
        { rootDir: () => dir, now: () => t0 + WRITE_THROTTLE_MS + 3_000 }
      ), null);

      // Expired observation returns null
      const expiredQuota = makeQuotaData(t0, { claude5h: { remainingFraction: 0.5, resetTime: new Date(t0 - 10_000).toISOString() } });
      assert.equal(extractBucketWindows(expiredQuota, t0), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prunes sessions older than 8 days and enforces caps (10 accounts / 50 sessions)', () => {
    const t0 = 1_700_000_000_000;
    const ledger = { version: 1, accounts: {} };
    for (let i = 0; i < 12; i++) {
      ledger.accounts[`acct-${i}`] = {
        tier: 'Pro',
        lastSeenAt: t0 - i * 1000,
        sessions: {},
        buckets: {},
      };
    }
    for (let s = 0; s < 55; s++) {
      ledger.accounts['acct-0'].sessions[`s-${s}`] = {
        totalIn: 100,
        out: 10,
        cache: 0,
        modelKey: 'sonnet',
        ts: t0 - s * 1000,
      };
    }
    // Add an expired 9-day-old session
    ledger.accounts['acct-0'].sessions['s-expired'] = {
      totalIn: 100,
      out: 10,
      cache: 0,
      modelKey: 'sonnet',
      ts: t0 - 9 * 86400_000,
    };

    const res = foldObservationIntoLedger(ledger, {
      now: t0,
      accountKey: 'acct-0',
      bucket: 'claude',
      modelKey: 'sonnet',
      modelNameOrId: 'claude-sonnet-4-6',
      sessionId: 's-new',
      tokens: { totalIn: 0, out: 0, cache: 0, includesCache: true },
      bucketWindows: null,
    });

    assert.equal(Object.keys(res.ledger.accounts).length, 10);
    assert.equal(res.ledger.accounts['acct-0'].sessions['s-expired'], undefined);
    assert.ok(Object.keys(res.ledger.accounts['acct-0'].sessions).length <= 51);
  });

  test('resolveActiveTokenMix follows 4-level fallback priority', () => {
    const win = {
      byModel: {
        sonnet: { in: 2000, out: 2000, cache: 6000 },
      },
    };
    // 1. Active model in window
    const m1 = resolveActiveTokenMix(win, 'sonnet');
    assert.ok(Math.abs(m1.cache - 0.6) < 1e-9);

    // 2. Same-family session mix when model not yet in window
    const m2 = resolveActiveTokenMix(win, 'opus', { modelKey: 'opus', uncachedIn: 500, out: 500, cache: 1000 });
    assert.ok(Math.abs(m2.cache - 0.5) < 1e-9);

    // 3. Bucket window aggregate when active model & session both < 1000
    const m3 = resolveActiveTokenMix(win, 'opus', { modelKey: 'opus', uncachedIn: 100, out: 0, cache: 0 });
    assert.ok(Math.abs(m3.cache - 0.6) < 1e-9);

    // 4. Default coding-agent mix when everything < 1000
    const m4 = resolveActiveTokenMix({ byModel: {} }, 'opus', null);
    assert.deepEqual(m4, { in: 0.15, out: 0.15, cache: 0.70 });
  });

  test('estimateWindowCapacity handles null/idle gracefully', () => {
    const est = estimateWindowCapacity(null, null, 'sonnet', null, 'fiveHour');
    assert.equal(est.status, 'idle');
    assert.equal(est.remainingTokens, null);
    assert.equal(est.totalTokens, null);
  });

  test('Gemini 4 Carbon, Neon, and Hydrogen scale accurately using upstream Gemini pricing (Neon = 2/3 of Carbon, Hydrogen = 4/3 of Carbon)', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-carbon', sessionStartedAt: t0 };

      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Burn 600k tokens on Carbon ($2/$10/$0.10) -> 6% drop -> Carbon total = 10M
      const carbonEst = getQuotaCapacityEstimates(
        {
          session_id: 's1',
          model: { id: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)' },
          context_window: { total_input_tokens: 480_000, total_output_tokens: 120_000, current_usage: { cache_read_input_tokens: 360_000 } },
        },
        state,
        makeQuotaData(t0, { google5h: 0.94 }),
        {},
        { rootDir: () => dir, now: () => t0 + 5_000 }
      );
      assert.equal(carbonEst.bucket, 'google');
      assert.equal(carbonEst.modelKey, 'gemini-4-carbon');
      assert.equal(carbonEst.modelName, 'Gemini 4 Carbon');
      assert.equal(carbonEst.fiveHour.totalTokens, 10_000_000);

      // Switch to Neon ($3/$15/$0.15 = exact 1.5x Carbon) -> total scales to 2/3 (6,666,667), NOT 15x higher!
      const neonEst = getQuotaCapacityEstimates(
        {
          session_id: 's2',
          model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        { accountKey: 'acct-carbon', sessionStartedAt: t0 + 10_000 },
        makeQuotaData(t0, { google5h: 0.94 }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );
      assert.equal(neonEst.modelName, 'Gemini 4 Neon');
      assert.equal(neonEst.fiveHour.totalTokens, Math.round(10_000_000 / 1.5));

      // Switch to Hydrogen ($1.5/$7.5/$0.075 = exact 0.75x Carbon) -> total scales to 4/3 (13,333,333)
      const hydrogenEst = getQuotaCapacityEstimates(
        {
          session_id: 's3',
          model: { id: 'gemini-4-hydrogen-xhigh', display_name: 'Gemini 4 Hydrogen (XHigh)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        { accountKey: 'acct-carbon', sessionStartedAt: t0 + 15_000 },
        makeQuotaData(t0, { google5h: 0.94 }),
        {},
        { rootDir: () => dir, now: () => t0 + 15_000 }
      );
      assert.equal(hydrogenEst.modelName, 'Gemini 4 Hydrogen');
      assert.equal(hydrogenEst.fiveHour.totalTokens, Math.round(10_000_000 / 0.75));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('v1 ledger on disk with default-priced Google Carbon usage migrates cleanly to v2 without 16.67x shrinkage', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_795_904_000_000;
      const weeklyReset = new Date(t0 + 4 * 86400_000).toISOString();
      // Construct a v1 ledger matching real pre-fix Carbon sessions (recorded under 'default' Flash pricing)
      const v1Ledger = {
        version: 1,
        accounts: {
          'acct-v1': {
            tier: 'Google AI Ultra',
            lastSeenAt: t0 - 1000,
            sessions: {
              's-carbon': { totalIn: 1_391_643, out: 857_206, cache: 1_075_693, modelKey: 'default', ts: t0 - 1000 },
            },
            buckets: {
              google: {
                prior: { weekly: 1.888 }, // Polluted v1 prior
                windows: {
                  weekly: {
                    resetMs: Date.parse(weeklyReset),
                    openedAt: Date.parse(weeklyReset) - 7 * 86400_000,
                    lastRemaining: 0.532845,
                    hasSubPercentPrecision: true,
                    liveUnits: 0.30102729375,
                    lastTickUnits: 0.30102729375,
                    observedUnits: 0.30102729375,
                    observedDeltaQ: 0.02307686,
                    observedRawTokens: 2_248_849,
                    pendingRawTokens: 0,
                    byModel: {
                      default: { in: 315_950, out: 857_206, cache: 1_075_693 },
                    },
                    pendingByModel: {},
                  },
                },
              },
            },
          },
        },
      };
      fs.writeFileSync(getQuotaCapacityLedgerPath(dir), JSON.stringify(v1Ledger));

      const est = getQuotaCapacityEstimates(
        {
          session_id: 's-new',
          model: { id: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        { accountKey: 'acct-v1', sessionStartedAt: t0 },
        makeQuotaData(t0, { googleWeek: { remainingFraction: 0.532845, resetTime: weeklyReset } }),
        { tierName: 'Google AI Ultra' },
        { rootDir: () => dir, now: () => t0 }
      );

      // 2,248,849 raw tokens / 0.02307686 deltaQ = ~97,450,389 tokens (NOT shrunk to 3.1M or 52.6M!)
      assert.equal(est.weekly.status, 'ready');
      assert.ok(est.weekly.totalTokens > 95_000_000 && est.weekly.totalTokens < 100_000_000, `expected ~97.45M, got ${est.weekly.totalTokens}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('estimateWindowCapacity exposes model-invariant remainingUsd and totalUsd across Carbon -> Neon -> Hydrogen -> Flash switches', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const state = { accountKey: 'acct-usd', sessionStartedAt: t0 };

      // Initialize at 100%
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-4-carbon-high' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: 1.0, googleWeek: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Burn $10.00 on Carbon (e.g. 5M uncached input * $2/M = $10.00) over a 5% drop on 5h and 1.25% drop on weekly
      const carbonRate = getModelPricing('gemini-4-carbon-high');
      const expectedBurnUsd = 5 * carbonRate.input;
      const expectedTotal5hUsd = expectedBurnUsd / 0.05;
      const expectedRem5hUsd = expectedTotal5hUsd * 0.95;

      const carbonEst = getQuotaCapacityEstimates(
        {
          session_id: 's1',
          model: { id: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)' },
          context_window: { total_input_tokens: 5_000_000, total_output_tokens: 0 },
        },
        state,
        makeQuotaData(t0, { google5h: 0.95, googleWeek: 0.9875 }),
        {},
        { rootDir: () => dir, now: () => t0 + 5_000 }
      );

      assert.equal(carbonEst.fiveHour.totalUsd, expectedTotal5hUsd);
      assert.equal(carbonEst.fiveHour.remainingUsd, expectedRem5hUsd);

      // Switch across Neon, Hydrogen, and 3.8 Flash with wildly different cache mixes:
      // totalUsd and remainingUsd MUST remain 100% identical!
      for (const [id, name, cacheTokens] of [
        ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)', 900_000],
        ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)', 500_000],
        ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)', 0],
      ]) {
        const switchedEst = getQuotaCapacityEstimates(
          {
            session_id: `s-${id}`,
            model: { id, display_name: name },
            context_window: {
              total_input_tokens: 1_000_000,
              total_output_tokens: 50_000,
              current_usage: { cache_read_input_tokens: cacheTokens },
            },
          },
          { accountKey: 'acct-usd', sessionStartedAt: t0 - 3 * 3600_000 }, // started before window openedAt (t0 - 2h) so 0 initial credit
          makeQuotaData(t0, { google5h: 0.95, googleWeek: 0.9875 }),
          {},
          { rootDir: () => dir, now: () => t0 + 10_000 }
        );
        assert.equal(switchedEst.fiveHour.totalUsd, expectedTotal5hUsd, `totalUsd must stay invariant on ${name}`);
        assert.equal(switchedEst.fiveHour.remainingUsd, expectedRem5hUsd, `remainingUsd must stay invariant on ${name}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('state.transcriptTotals tracks cumulative multi-turn and post-compaction tokens without freezing when context_window shrinks', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const carbonRate = getModelPricing('gemini-4-carbon-high');

      // Initial sighting at 0
      getQuotaCapacityEstimates(
        { session_id: 's-compact', model: { id: 'gemini-4-carbon-high' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        { accountKey: 'acct-c', sessionStartedAt: t0 },
        makeQuotaData(t0, { google5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Before compaction: context_window is 450k, transcriptTotals has 200k uncached + 2M cache + 50k out
      const cost1 = (200_000 * carbonRate.input + 2_000_000 * carbonRate.cacheRead + 50_000 * carbonRate.output) / 1e6;
      getQuotaCapacityEstimates(
        { session_id: 's-compact', model: { id: 'gemini-4-carbon-high' }, context_window: { total_input_tokens: 450_000, total_output_tokens: 50_000 } },
        {
          accountKey: 'acct-c',
          sessionStartedAt: t0,
          transcriptTotals: {
            stepsWithUsage: 10,
            uncachedIn: 200_000,
            cacheRead: 2_000_000,
            cacheWrite: 0,
            out: 50_000,
            costUsd: cost1,
            byBucket: { google: { uncachedIn: 200_000, cacheRead: 2_000_000, cacheWrite: 0, out: 50_000, costUsd: cost1 } },
          },
        },
        makeQuotaData(t0, { google5h: 0.97 }),
        {},
        { rootDir: () => dir, now: () => t0 + 5_000 }
      );

      // After /compact: context_window SHRINKS to 120k, while transcriptTotals advances to 400k uncached + 4M cache + 100k out!
      const cost2 = (400_000 * carbonRate.input + 4_000_000 * carbonRate.cacheRead + 100_000 * carbonRate.output) / 1e6;
      const est = getQuotaCapacityEstimates(
        { session_id: 's-compact', model: { id: 'gemini-4-carbon-high' }, context_window: { total_input_tokens: 120_000, total_output_tokens: 100_000 } },
        {
          accountKey: 'acct-c',
          sessionStartedAt: t0,
          transcriptTotals: {
            stepsWithUsage: 20,
            uncachedIn: 400_000,
            cacheRead: 4_000_000,
            cacheWrite: 0,
            out: 100_000,
            costUsd: cost2,
            byBucket: { google: { uncachedIn: 400_000, cacheRead: 4_000_000, cacheWrite: 0, out: 100_000, costUsd: cost2 } },
          },
        },
        makeQuotaData(t0, { google5h: 0.94 }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );

      // Total observed cost2 over 0.06 drop -> totalUsd === cost2 / 0.06
      assert.equal(est.fiveHour.status, 'ready');
      assert.equal(est.fiveHour.totalUsd.toFixed(2), (cost2 / 0.06).toFixed(2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cold-start backfill seeds bucket.prior once from brain transcripts when >= 5% of window is consumed', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const carbonRate = getModelPricing('gemini-4-carbon-high');
      const convDir = path.join(dir, 'brain', 'conv-seed', '.system_generated', 'logs');
      fs.mkdirSync(convDir, { recursive: true });
      fs.writeFileSync(path.join(convDir, 'transcript.jsonl'), [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0 - 3600_000).toISOString(),
          model: 'gemini-4-carbon-high',
          input_tokens: 5_000_000,
          cache_read_tokens: 50_000_000,
          output_tokens: 500_000,
        }),
        '',
      ].join('\n'));

      const est = getQuotaCapacityEstimates(
        {
          session_id: 's-cold',
          model: { id: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        { accountKey: 'acct-seed', sessionStartedAt: t0 },
        makeQuotaData(t0, { google5h: 0.90, googleWeek: 0.50 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      const expectedBurn = (5_000_000 * carbonRate.input + 50_000_000 * carbonRate.cacheRead + 500_000 * carbonRate.output) / 1e6;
      assert.equal(est.fiveHour.status, 'ready');
      assert.equal(est.fiveHour.isPrior, true);
      assert.equal(est.fiveHour.totalUsd.toFixed(2), (expectedBurn / 0.10).toFixed(2));
      assert.equal(est.weekly.status, 'ready');
      assert.equal(est.weekly.isPrior, true);
      assert.equal(est.weekly.totalUsd.toFixed(2), (expectedBurn / 0.50).toFixed(2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('upgrading a non-zero pre-transcript session watermark does not dump historical session cost into current tick', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const carbonRate = getModelPricing('gemini-4-carbon-high');

      // Simulate pre-existing session recorded without transcriptTotals (legacy context_window watermark)
      getQuotaCapacityEstimates(
        {
          session_id: 's-legacy-active',
          model: { id: 'gemini-4-carbon-high' },
          context_window: { total_input_tokens: 0, total_output_tokens: 0 },
        },
        { accountKey: 'acct-up', sessionStartedAt: t0 },
        makeQuotaData(t0, { google5h: 1.0 }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );
      getQuotaCapacityEstimates(
        {
          session_id: 's-legacy-active',
          model: { id: 'gemini-4-carbon-high' },
          context_window: { total_input_tokens: 200_000, total_output_tokens: 50_000, current_usage: { cache_read_input_tokens: 180_000 } },
        },
        { accountKey: 'acct-up', sessionStartedAt: t0 },
        makeQuotaData(t0, { google5h: 0.97 }),
        {},
        { rootDir: () => dir, now: () => t0 + 5_000 }
      );

      // First render AFTER upgrade has full 100-turn historical transcriptTotals ($8.00) on a tiny 0.01 quota drop:
      // Must watermark at $8.00 without crediting historical $7.44 into this 0.01 tick!
      getQuotaCapacityEstimates(
        {
          session_id: 's-legacy-active',
          model: { id: 'gemini-4-carbon-high' },
          context_window: { total_input_tokens: 205_000, total_output_tokens: 52_000 },
        },
        {
          accountKey: 'acct-up',
          sessionStartedAt: t0,
          transcriptTotals: {
            stepsWithUsage: 100,
            uncachedIn: 1_000_000,
            cacheRead: 30_000_000,
            cacheWrite: 0,
            out: 300_000,
            costUsd: 8.0,
            byBucket: { google: { uncachedIn: 1_000_000, cacheRead: 30_000_000, cacheWrite: 0, out: 300_000, costUsd: 8.0 } },
          },
        },
        makeQuotaData(t0, { google5h: 0.96 }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );

      // Next real turn adds +$1.00 over 0.02 drop
      const est = getQuotaCapacityEstimates(
        {
          session_id: 's-legacy-active',
          model: { id: 'gemini-4-carbon-high' },
          context_window: { total_input_tokens: 210_000, total_output_tokens: 60_000 },
        },
        {
          accountKey: 'acct-up',
          sessionStartedAt: t0,
          transcriptTotals: {
            stepsWithUsage: 101,
            uncachedIn: 1_500_000,
            cacheRead: 30_000_000,
            cacheWrite: 0,
            out: 300_000,
            costUsd: 9.0,
            byBucket: { google: { uncachedIn: 1_500_000, cacheRead: 30_000_000, cacheWrite: 0, out: 300_000, costUsd: 9.0 } },
          },
        },
        makeQuotaData(t0, { google5h: 0.94 }),
        {},
        { rootDir: () => dir, now: () => t0 + 15_000 }
      );

      const initialTurnUsd = (20_000 * carbonRate.input + 180_000 * carbonRate.cacheRead + 50_000 * carbonRate.output) / 1e6;
      // Observed: initialTurnUsd over 0.03 + $1.00 over 0.02 = (initialTurnUsd + 1.0) / 0.05 (~$31/5h, NOT $200+ spike!)
      assert.equal(est.fiveHour.totalUsd.toFixed(2), ((initialTurnUsd + 1.0) / 0.05).toFixed(2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('background swarm/subagent brain transcripts fold into liveUnits before quota ticks without double-counting foreground session', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const neonRate = getModelPricing('gemini-4-neon-xhigh');
      const reset5h = new Date(t0 + 5 * 3600_000).toISOString();
      const resetWeek = new Date(t0 + 7 * 86400_000).toISOString();

      const writeBrain = (convId, entries, mtimeMs) => {
        const d = path.join(dir, 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(d, { recursive: true });
        const p = path.join(d, 'transcript.jsonl');
        fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
        fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
      };

      const parentId = 'parent-swarm-1';
      const worker1Id = 'worker-swarm-1';
      const worker2Id = 'worker-swarm-2';

      // Baseline at t0 (100% remaining, parent exists with 0 tokens)
      writeBrain(parentId, [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString() }], t0);
      getQuotaCapacityEstimates(
        { session_id: parentId, model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' } },
        { accountKey: 'acct-swarm', sessionStartedAt: t0 },
        makeQuotaData(t0, {
          google5h: { remainingFraction: 1.0, resetTime: reset5h },
          googleWeek: { remainingFraction: 1.0, resetTime: resetWeek },
        }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Parent burns 100k input ($0.30); two swarm workers burn 2M + 1.9M input ($6.00 + $5.70) = $12.00 total!
      // Server 5h drops 4% (1.00 -> 0.96), weekly drops 1% (1.00 -> 0.99).
      // True 5h cap = $12.00 / 0.04 = $300.00 (NOT $0.30 / 0.04 = $7.50!).
      writeBrain(parentId, [
        { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 + 2_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 + 2_000);
      writeBrain(worker1Id, [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 + 3_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 2_000_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 + 3_000);
      writeBrain(worker2Id, [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 + 4_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 1_900_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 + 4_000);

      const expectedTotalBurn = 4.0 * neonRate.input; // $12.00
      const est = getQuotaCapacityEstimates(
        { session_id: parentId, model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' } },
        {
          accountKey: 'acct-swarm',
          sessionStartedAt: t0,
          transcriptTotals: {
            stepsWithUsage: 3,
            uncachedIn: 4_000_000,
            cacheRead: 0,
            cacheWrite: 0,
            out: 0,
            costUsd: expectedTotalBurn,
            byBucket: { google: { uncachedIn: 4_000_000, cacheRead: 0, cacheWrite: 0, out: 0, costUsd: expectedTotalBurn } },
            own: {
              stepsWithUsage: 1,
              uncachedIn: 100_000,
              cacheRead: 0,
              cacheWrite: 0,
              out: 0,
              costUsd: 0.1 * neonRate.input,
              byBucket: { google: { uncachedIn: 100_000, cacheRead: 0, cacheWrite: 0, out: 0, costUsd: 0.1 * neonRate.input } },
            },
          },
        },
        makeQuotaData(t0, {
          google5h: { remainingFraction: 0.96, resetTime: reset5h },
          googleWeek: { remainingFraction: 0.9875, resetTime: resetWeek },
        }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );

      assert.equal(est.fiveHour.status, 'ready');
      assert.equal(est.fiveHour.totalUsd.toFixed(2), (expectedTotalBurn / 0.04).toFixed(2));
      assert.equal(est.weekly.status, 'ready');
      assert.equal(est.weekly.totalUsd.toFixed(2), (expectedTotalBurn / 0.0125).toFixed(2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('stale multi-terminal higher remainingFraction with identical resetTime never triggers false rollover or poisons prior', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const reset5h = new Date(t0 + 5 * 3600_000).toISOString();
      const state = { accountKey: 'acct-multi-term', sessionStartedAt: t0 };

      // Baseline at 1.00
      getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-4-neon-xhigh' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: { remainingFraction: 1.0, resetTime: reset5h } }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Burn $15 (5M uncached Neon input) over 5% drop -> true 5h totalUsd = $300
      const est1 = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-4-neon-xhigh' }, context_window: { total_input_tokens: 5_000_000, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: { remainingFraction: 0.95, resetTime: reset5h } }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );
      assert.equal(est1.fiveHour.totalUsd.toFixed(2), '300.00');

      // Idle terminal reports stale 0.99 (+4% > UPWARD_JITTER_TOLERANCE) with IDENTICAL reset5h!
      const afterStale = getQuotaCapacityEstimates(
        { session_id: 's-idle', model: { id: 'gemini-4-neon-xhigh' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        { accountKey: 'acct-multi-term', sessionStartedAt: t0 },
        makeQuotaData(t0, { google5h: { remainingFraction: 0.99, resetTime: reset5h } }),
        {},
        { rootDir: () => dir, now: () => t0 + 15_000 }
      );
      // Must NOT roll over, wipe observedUnits, or change totalUsd!
      assert.equal(afterStale.fiveHour.isPrior, false);
      assert.equal(afterStale.fiveHour.totalUsd.toFixed(2), '300.00');

      // Next active terminal reports 0.94 (real 1% drop) with +$3.00 spend -> MUST stay $300.00 (NOT collapse to $60 from fake 5% drop!)
      const afterActive = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-4-neon-xhigh' }, context_window: { total_input_tokens: 6_000_000, total_output_tokens: 0 } },
        state,
        makeQuotaData(t0, { google5h: { remainingFraction: 0.94, resetTime: reset5h } }),
        {},
        { rootDir: () => dir, now: () => t0 + 20_000 }
      );
      assert.equal(afterActive.fiveHour.totalUsd.toFixed(2), '300.00');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('extractSessionTokens returns zero instead of leaking Claude transcriptTotals into Google bucket', () => {
    const tokens = extractSessionTokens(
      { model: { id: 'gemini-4-neon-xhigh' } },
      {
        transcriptTotals: {
          stepsWithUsage: 176,
          uncachedIn: 1_527_927,
          cacheRead: 30_556_055,
          cacheWrite: 0,
          out: 128_161,
          costUsd: 78.365,
          byBucket: {
            claude: {
              uncachedIn: 1_527_927,
              cacheRead: 30_556_055,
              cacheWrite: 0,
              out: 128_161,
              costUsd: 78.365,
            },
          },
        },
      },
      'gemini-4-neon-xhigh'
    );
    assert.equal(tokens.totalIn, 0);
    assert.equal(tokens.out, 0);
    assert.equal(tokens.cache, 0);
    assert.equal(tokens.costUsd, 0);
  });

  test('v3 -> v4 migration clears poisoned priors and recalibrates from brain transcripts including subagents', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const neonRate = getModelPricing('gemini-4-neon-xhigh');
      const reset5h = new Date(t0 + 3 * 3600_000).toISOString(); // openedAt = t0 - 2h
      const resetWeek = new Date(t0 + 5 * 86400_000).toISOString();

      const writeBrain = (convId, entries, mtimeMs) => {
        const d = path.join(dir, 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(d, { recursive: true });
        const p = path.join(d, 'transcript.jsonl');
        fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
        fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
      };

      // $30 fg + $30 swarm = $60 spent in this 5h window (15% used -> true 5h cap = $400)
      writeBrain('fg-v3', [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 - 3600_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 10_000_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 - 3600_000);
      writeBrain('swarm-v3', [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 - 1800_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 10_000_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 - 1800_000);

      // Write poisoned v3 ledger (like user's real disk: prior=$19.28, observedUnits=$1.58 over 3.77%)
      const v3Ledger = {
        version: 3,
        accounts: {
          'acct-v3': {
            tier: 'Google AI Ultra',
            lastSeenAt: t0 - 5000,
            sessions: {},
            buckets: {
              google: {
                prior: { fiveHour: 19.28, weekly: 28.57 },
                windows: {
                  fiveHour: {
                    resetMs: Date.parse(reset5h),
                    openedAt: Date.parse(reset5h) - 5 * 3600_000,
                    lastRemaining: 0.85,
                    hasSubPercentPrecision: true,
                    liveUnits: 2.48,
                    lastTickUnits: 1.58,
                    observedUnits: 1.58,
                    observedDeltaQ: 0.0377,
                    observedRawTokens: 6_000_000,
                    pendingRawTokens: 0,
                    byModel: { 'gemini-4-neon': { in: 100_000, out: 10_000, cache: 5_890_000 } },
                    pendingByModel: {},
                  },
                  weekly: {
                    resetMs: Date.parse(resetWeek),
                    openedAt: Date.parse(resetWeek) - 7 * 86400_000,
                    lastRemaining: 0.90,
                    hasSubPercentPrecision: true,
                    liveUnits: 10,
                    lastTickUnits: 10,
                    observedUnits: 10,
                    observedDeltaQ: 0.10,
                    observedRawTokens: 10_000_000,
                    pendingRawTokens: 0,
                    byModel: { 'gemini-4-neon': { in: 1_000_000, out: 100_000, cache: 8_900_000 } },
                    pendingByModel: {},
                  },
                },
              },
            },
          },
        },
      };
      fs.writeFileSync(getQuotaCapacityLedgerPath(dir), JSON.stringify(v3Ledger));

      const est = getQuotaCapacityEstimates(
        { session_id: 'fg-v3', model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' } },
        { accountKey: 'acct-v3', sessionStartedAt: t0 - 3600_000 },
        makeQuotaData(t0, {
          google5h: { remainingFraction: 0.85, resetTime: reset5h },
          googleWeek: { remainingFraction: 0.90, resetTime: resetWeek },
        }),
        { tierName: 'Google AI Ultra' },
        { rootDir: () => dir, now: () => t0 }
      );

      const expectedBurn = 20.0 * neonRate.input; // $60
      assert.equal(est.fiveHour.status, 'ready');
      assert.equal(est.fiveHour.isPrior, true);
      assert.equal(est.fiveHour.totalUsd.toFixed(2), (expectedBurn / 0.15).toFixed(2));
      assert.equal(est.weekly.status, 'ready');
      assert.equal(est.weekly.totalUsd.toFixed(2), (expectedBurn / 0.10).toFixed(2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('switching accounts watermarks brainFiles so Account A brain spend never leaks into Account B', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const reset5h = new Date(t0 + 5 * 3600_000).toISOString();

      const writeBrain = (convId, entries, mtimeMs) => {
        const d = path.join(dir, 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(d, { recursive: true });
        const p = path.join(d, 'transcript.jsonl');
        fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
        fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
      };

      // Account A starts cleanly at t0
      getQuotaCapacityEstimates(
        { session_id: 's-a', model: { id: 'gemini-4-neon-xhigh' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        { accountKey: 'alice@example.com', sessionStartedAt: t0 },
        makeQuotaData(t0, { google5h: { remainingFraction: 1.0, resetTime: reset5h } }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Account A runs a huge $30 swarm worker
      writeBrain('alice-swarm', [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 + 5_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 10_000_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 + 5_000);

      // Switch to Account B (already at 0.90) — must watermark alice-swarm WITHOUT crediting $30 into Account B!
      const bobEst = getQuotaCapacityEstimates(
        { session_id: 's-b', model: { id: 'gemini-4-neon-xhigh' }, context_window: { total_input_tokens: 0, total_output_tokens: 0 } },
        { accountKey: 'bob@example.com', sessionStartedAt: t0 + 10_000 },
        makeQuotaData(t0, { google5h: { remainingFraction: 0.90, resetTime: reset5h } }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );
      assert.equal(bobEst.fiveHour.status, 'idle');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('background Claude swarm worker spawned during Google foreground session credits Claude bucket without polluting Google bucket', () => {
    const dir = makeTmpDir();
    try {
      const t0 = 1_700_000_000_000;
      const reset5h = new Date(t0 + 5 * 3600_000).toISOString();
      const neonRate = getModelPricing('gemini-4-neon-xhigh');
      const sonnetRate = getModelPricing('claude-sonnet-4-6');

      const writeBrain = (convId, entries, mtimeMs) => {
        const d = path.join(dir, 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(d, { recursive: true });
        const p = path.join(d, 'transcript.jsonl');
        fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
        fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
      };

      // Baseline at 100% for both Google and Claude
      writeBrain('fg-google', [{ step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString() }], t0);
      getQuotaCapacityEstimates(
        { session_id: 'fg-google', model: { id: 'gemini-4-neon-xhigh' } },
        { accountKey: 'acct-mix', sessionStartedAt: t0 },
        makeQuotaData(t0, {
          google5h: { remainingFraction: 1.0, resetTime: reset5h },
          claude5h: { remainingFraction: 1.0, resetTime: reset5h },
        }),
        {},
        { rootDir: () => dir, now: () => t0 }
      );

      // Google foreground burns 1M Neon input ($3.00 -> 3% Google drop -> $100 Google cap)
      // Background Claude worker burns 2M Sonnet input ($6.00 -> 10% Claude drop -> $60 Claude cap)
      writeBrain('fg-google', [
        { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString() },
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 + 2_000).toISOString(), model: 'gemini-4-neon-xhigh', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 + 2_000);
      writeBrain('sub-claude', [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0 + 3_000).toISOString(), model: 'claude-sonnet-4-6', input_tokens: 2_000_000, cache_read_tokens: 0, output_tokens: 0 },
      ], t0 + 3_000);

      const googleEst = getQuotaCapacityEstimates(
        { session_id: 'fg-google', model: { id: 'gemini-4-neon-xhigh' } },
        { accountKey: 'acct-mix', sessionStartedAt: t0 },
        makeQuotaData(t0, {
          google5h: { remainingFraction: 0.97, resetTime: reset5h },
          claude5h: { remainingFraction: 0.90, resetTime: reset5h },
        }),
        {},
        { rootDir: () => dir, now: () => t0 + 10_000 }
      );
      assert.equal(googleEst.fiveHour.totalUsd.toFixed(2), ((1.0 * neonRate.input) / 0.03).toFixed(2));

      // Switching HUD view to Claude immediately shows the calibrated Claude budget!
      const claudeEst = getQuotaCapacityEstimates(
        { session_id: 'fg-google', model: { id: 'claude-sonnet-4-6' } },
        { accountKey: 'acct-mix', sessionStartedAt: t0 },
        makeQuotaData(t0, {
          google5h: { remainingFraction: 0.97, resetTime: reset5h },
          claude5h: { remainingFraction: 0.90, resetTime: reset5h },
        }),
        {},
        { rootDir: () => dir, now: () => t0 + 12_000 }
      );
      assert.equal(claudeEst.bucket, 'claude');
      assert.equal(claudeEst.fiveHour.status, 'ready');
      assert.equal(claudeEst.fiveHour.totalUsd.toFixed(2), ((2.0 * sonnetRate.input) / 0.10).toFixed(2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detectWindowRollover rejects premature synthetic 100%/now+7d blip and ledger self-heals poisoned 100% weekly window without corrupting calibration', () => {
    const dir = makeTmpDir();
    try {
      const now = Date.parse('2026-12-10T04:23:12Z');
      const realWeekReset = '2026-12-12T21:52:26Z';
      const syntheticWeekReset = '2026-12-17T04:23:12Z';
      const reset5h = '2026-12-10T06:07:33Z';

      // 1. Unit check: premature 1.0 / now+7d while active consumed cycle still has 2.7d left is NOT a rollover
      const prevConsumedWeek = { resetMs: Date.parse(realWeekReset), lastRemaining: 0.4655 };
      assert.equal(
        detectWindowRollover(prevConsumedWeek, { remainingFraction: 1.0, resetTime: syntheticWeekReset }, 'weekly', now),
        false,
        'premature synthetic 100%/now+7d blip must not roll over active consumed window'
      );

      // 2. End-to-end ledger healing: start from a poisoned v4 quota-capacity.json (like user disk state
      //    with weekly resetMs=Dec 17, lastRemaining=1.0, liveUnits=$6.61, prior.weekly=$2046.77)
      const ledgerPath = path.join(dir, 'quota-capacity.json');
      fs.writeFileSync(ledgerPath, JSON.stringify({
        version: 4,
        lastAccountKey: 'acct-heal',
        accounts: {
          'acct-heal': {
            tier: 'Google AI Ultra',
            lastSeenAt: now,
            sessions: {},
            brainFiles: {},
            brainScanAt: now,
            buckets: {
              google: {
                prior: { fiveHour: 445.08, weekly: 2046.77 },
                windows: {
                  fiveHour: {
                    resetMs: Date.parse(reset5h),
                    openedAt: Date.parse(reset5h) - 5 * 3600_000,
                    lastRemaining: 0.8228,
                    hasSubPercentPrecision: true,
                    liveUnits: 12.5,
                    lastTickUnits: 11.8,
                    observedUnits: 11.8,
                    observedDeltaQ: 0.0138,
                    observedRawTokens: 50_000_000,
                    pendingRawTokens: 0,
                    byModel: { 'gemini-4-neon': { in: 7_000_000, out: 1_400_000, cache: 270_000_000 } },
                    pendingByModel: {},
                  },
                  weekly: {
                    resetMs: Date.parse(syntheticWeekReset),
                    openedAt: now,
                    lastRemaining: 1.0,
                    hasSubPercentPrecision: false,
                    liveUnits: 6.61,
                    lastTickUnits: 0,
                    observedUnits: 0,
                    observedDeltaQ: 0,
                    observedRawTokens: 0,
                    pendingRawTokens: 28_000_000,
                    byModel: {},
                    pendingByModel: { 'gemini-4-neon': { in: 450_000, out: 70_000, cache: 27_000_000 } },
                  },
                },
              },
            },
          },
        },
      }));

      // Real non-expired weekly reading (46.58% / Dec 12) returns:
      // Must reset weekly window cleanly to Dec 12, preserve prior ($2046.77), and NOT treat 1.0 -> 0.4658
      // as a 53.4% drop for $6.61 ($12.37 total)!
      const est = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' } },
        { accountKey: 'acct-heal', sessionStartedAt: now - 3600_000 },
        makeQuotaData(now + 60_000, {
          google5h: { remainingFraction: 0.8228, resetTime: reset5h },
          googleWeek: { remainingFraction: 0.46586826, resetTime: realWeekReset },
        }),
        { tierName: 'Google AI Ultra' },
        { rootDir: () => dir, now: () => now + 60_000 }
      );

      assert.equal(est.weekly.status, 'ready');
      assert.equal(est.weekly.isPrior, true, 'must keep prior calibration instead of corrupting with bogus 53% deltaQ');
      assert.equal(est.weekly.totalUsd.toFixed(2), '2046.77');
      assert.ok(est.weekly.remainingUsd > 900 && est.weekly.remainingUsd < 1000, `expected ~$953 remaining, got ${est.weekly.remainingUsd}`);

      const saved = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      assert.equal(saved.accounts['acct-heal'].buckets.google.windows.weekly.resetMs, Date.parse(realWeekReset));
      assert.equal(saved.accounts['acct-heal'].buckets.google.windows.weekly.observedDeltaQ, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ledger self-heals a poisoned consumed far-future weekly window without corrupting prior, while still rejecting stale earlier cycle at rollover boundary', () => {
    const dir = makeTmpDir();
    try {
      const now = Date.parse('2026-12-26T19:52:37Z');
      const poisonedWeekReset = '2026-12-30T22:15:00Z';
      const realWeekReset = '2026-12-26T21:52:26Z';
      const reset5h = '2026-12-26T23:33:00Z';
      const ledgerPath = path.join(dir, 'quota-capacity.json');

      // Mirror real disk state: poisoned Dec 30 weekly window with 69.7% remaining, $0.06 observed
      // over 26.46% bogus deltaQ, and $262.65 stuck pending.
      fs.writeFileSync(ledgerPath, JSON.stringify({
        version: 4,
        lastAccountKey: 'acct-consumed-heal',
        accounts: {
          'acct-consumed-heal': {
            tier: 'Google AI Ultra',
            lastSeenAt: now,
            sessions: {},
            brainFiles: {},
            brainScanAt: now,
            buckets: {
              google: {
                prior: { fiveHour: 196.77, weekly: 2046.77 },
                windows: {
                  fiveHour: {
                    resetMs: Date.parse(reset5h),
                    openedAt: Date.parse(reset5h) - 5 * 3600_000,
                    lastRemaining: 0.90,
                    hasSubPercentPrecision: true,
                    liveUnits: 20,
                    lastTickUnits: 20,
                    observedUnits: 20,
                    observedDeltaQ: 0.10,
                    observedRawTokens: 40_000_000,
                    pendingRawTokens: 0,
                    byModel: { 'gemini-4-neon': { in: 5_000_000, out: 500_000, cache: 34_500_000 } },
                    pendingByModel: {},
                  },
                  weekly: {
                    resetMs: Date.parse(poisonedWeekReset),
                    openedAt: Date.parse(poisonedWeekReset) - 7 * 86400_000,
                    lastRemaining: 0.6971624,
                    hasSubPercentPrecision: true,
                    liveUnits: 262.65,
                    lastTickUnits: 0.06239,
                    observedUnits: 0.06239,
                    observedDeltaQ: 0.2646144,
                    observedRawTokens: 2_320_609,
                    pendingRawTokens: 632_223_543,
                    byModel: { default: { in: 183_346, out: 30_471, cache: 2_106_792 } },
                    pendingByModel: {},
                  },
                },
              },
            },
          },
        },
      }));

      const est = getQuotaCapacityEstimates(
        { session_id: 's1', model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' } },
        { accountKey: 'acct-consumed-heal', sessionStartedAt: now - 3600_000 },
        makeQuotaData(now + 10_000, {
          google5h: { remainingFraction: 0.90, resetTime: reset5h },
          googleWeek: { remainingFraction: 0.83199048, resetTime: realWeekReset },
        }),
        { tierName: 'Google AI Ultra' },
        { rootDir: () => dir, now: () => now + 10_000 }
      );

      assert.equal(est.weekly.status, 'ready');
      assert.equal(est.weekly.isPrior, true);
      assert.equal(est.weekly.totalUsd.toFixed(2), '2046.77', 'poisoned $0.06/26% window must NOT overwrite prior.weekly');

      const saved = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      const savedWeek = saved.accounts['acct-consumed-heal'].buckets.google.windows.weekly;
      assert.equal(savedWeek.resetMs, Date.parse(realWeekReset));
      assert.equal(savedWeek.lastRemaining, 0.83199048);
      assert.equal(savedWeek.observedDeltaQ, 0);
      assert.equal(savedWeek.pendingRawTokens, 0);

      // Genuine rollover at boundary: at Dec 26 21:50Z, a real new cycle (Jan 2 21:52:26Z, 0.95)
      // must NOT be reverted by a stale lagging reading from Dec 26 21:52:26Z!
      const boundaryNow = Date.parse('2026-12-26T21:50:00Z');
      const nextWeekReset = '2027-01-02T21:52:26Z';
      saved.accounts['acct-consumed-heal'].buckets.google.windows.weekly = {
        resetMs: Date.parse(nextWeekReset),
        openedAt: Date.parse(nextWeekReset) - 7 * 86400_000,
        lastRemaining: 0.95,
        hasSubPercentPrecision: true,
        liveUnits: 100,
        lastTickUnits: 100,
        observedUnits: 100,
        observedDeltaQ: 0.05,
        observedRawTokens: 10_000_000,
        pendingRawTokens: 0,
        byModel: {},
        pendingByModel: {},
      };
      fs.writeFileSync(ledgerPath, JSON.stringify(saved));

      getQuotaCapacityEstimates(
        { session_id: 's-lag', model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' } },
        { accountKey: 'acct-consumed-heal', sessionStartedAt: boundaryNow - 3600_000 },
        makeQuotaData(boundaryNow, {
          google5h: { remainingFraction: 0.90, resetTime: reset5h },
          googleWeek: { remainingFraction: 0.83, resetTime: realWeekReset },
        }),
        { tierName: 'Google AI Ultra' },
        { rootDir: () => dir, now: () => boundaryNow }
      );

      const afterLag = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      assert.equal(afterLag.accounts['acct-consumed-heal'].buckets.google.windows.weekly.resetMs, Date.parse(nextWeekReset));
      assert.equal(afterLag.accounts['acct-consumed-heal'].buckets.google.windows.weekly.lastRemaining, 0.95);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
