import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  getCostTotals,
  getDailyCostLedgerPath,
  DAILY_COST_WRITE_THROTTLE_MS,
} from '../../runtime/daily-cost.js';

let tempDir;

function deps(now) {
  return { rootDir: () => tempDir, now: () => now };
}

function localDateKey(now) {
  const date = new Date(now);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

function readLedger() {
  return JSON.parse(fs.readFileSync(getDailyCostLedgerPath(tempDir), 'utf8'));
}

const todayUsd = (...args) => getCostTotals(...args)?.todayUsd ?? null;
const NOON = new Date(2026, 6, 15, 12, 0, 0).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'agy-hud-daily-test-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

test('returns null when nothing has been recorded', () => {
  assert.equal(todayUsd({}, undefined, deps(NOON)), null);
  assert.equal(todayUsd({ session_id: 'a' }, undefined, deps(NOON)), null);
  assert.equal(todayUsd({ cost: { total_cost_usd: 1.5 } }, undefined, deps(NOON)), null);
  assert.equal(todayUsd({ session_id: 42, cost: { total_cost_usd: 1.5 } }, undefined, deps(NOON)), null);
});

test('first sighting records a baseline so only increments count', () => {
  const stdin = { session_id: 'a', cost: { total_cost_usd: 2.5 } };
  assert.equal(todayUsd(stdin, undefined, deps(NOON)), 0);

  stdin.cost.total_cost_usd = 4.0;
  assert.equal(todayUsd(stdin, undefined, deps(NOON + 1000)), 1.5);
});

test('total never regresses when stdin reports a lower cost', () => {
  const stdin = { session_id: 'a', cost: { total_cost_usd: 3.0 } };
  todayUsd(stdin, undefined, deps(NOON));
  stdin.cost.total_cost_usd = 5.0;
  assert.equal(todayUsd(stdin, undefined, deps(NOON + 1000)), 2.0);
  stdin.cost.total_cost_usd = 1.0;
  assert.equal(todayUsd(stdin, undefined, deps(NOON + 2000)), 2.0);
});

test('sums increments across sessions', () => {
  todayUsd({ session_id: 'a', cost: { total_cost_usd: 1.0 } }, undefined, deps(NOON));
  todayUsd({ session_id: 'a', cost: { total_cost_usd: 3.0 } }, undefined, deps(NOON + 1000));
  todayUsd({ session_id: 'b', cost: { total_cost_usd: 0.5 } }, undefined, deps(NOON + 2000));
  const total = todayUsd({ session_id: 'b', cost: { total_cost_usd: 1.5 } }, undefined, deps(NOON + 3000));
  assert.equal(total, 3.0);
});

test('day rollover carries active sessions with baseline reset to last total', () => {
  const yesterday = NOON - DAY_MS;
  todayUsd({ session_id: 'a', cost: { total_cost_usd: 1.0 } }, undefined, deps(yesterday));
  todayUsd({ session_id: 'a', cost: { total_cost_usd: 6.0 } }, undefined, deps(yesterday + 1000));

  // First render today: yesterday increment no longer counts in todayUsd
  assert.equal(todayUsd({ session_id: 'a', cost: { total_cost_usd: 6.0 } }, undefined, deps(NOON)), 0);
  assert.equal(readLedger().date, localDateKey(NOON));

  // The session keeps accruing today from its carried-over baseline
  assert.equal(todayUsd({ session_id: 'a', cost: { total_cost_usd: 7.25 } }, undefined, deps(NOON + 1000)), 1.25);
});

test('drops sessions unseen for more than 24 hours', () => {
  const twoDaysAgo = NOON - 2 * DAY_MS;
  todayUsd({ session_id: 'stale', cost: { total_cost_usd: 9.0 } }, undefined, deps(twoDaysAgo));

  assert.equal(todayUsd({ session_id: 'fresh', cost: { total_cost_usd: 0.5 } }, undefined, deps(NOON)), 0);
  assert.deepEqual(Object.keys(readLedger().sessions), ['fresh']);
});

test('recovers from a corrupt ledger file', () => {
  const ledgerPath = getDailyCostLedgerPath(tempDir);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, 'not json{');

  assert.equal(todayUsd({ session_id: 'a', cost: { total_cost_usd: 1.0 } }, undefined, deps(NOON)), 0);
  assert.equal(readLedger().date, localDateKey(NOON));
});

test('ignores malformed session entries in the ledger', () => {
  const ledgerPath = getDailyCostLedgerPath(tempDir);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify({
    date: localDateKey(NOON),
    sessions: {
      good: { baseline: 1.0, total: 2.5, ts: NOON - 1000 },
      bad: { baseline: 'x', total: -1, ts: null },
    },
  }));

  assert.equal(todayUsd({}, undefined, deps(NOON)), 1.5);
});

test('persists content changes immediately and throttles ts-only refreshes', () => {
  todayUsd({ session_id: 'a', cost: { total_cost_usd: 1.0 } }, undefined, deps(NOON));
  const ledgerPath = getDailyCostLedgerPath(tempDir);
  const firstMtime = fs.statSync(ledgerPath).mtimeMs;

  todayUsd({ session_id: 'a', cost: { total_cost_usd: 1.0 } }, undefined, deps(NOON + 1000));
  assert.equal(fs.statSync(ledgerPath).mtimeMs, firstMtime);

  todayUsd({ session_id: 'a', cost: { total_cost_usd: 2.0 } }, undefined, deps(NOON + 2000));
  assert.equal(readLedger().sessions.a.total, 2.0);

  todayUsd({ session_id: 'a', cost: { total_cost_usd: 2.0 } }, undefined, deps(NOON + DAILY_COST_WRITE_THROTTLE_MS + 3000));
  assert.equal(readLedger().sessions.a.ts, NOON + DAILY_COST_WRITE_THROTTLE_MS + 3000);
});

test('weekly total spans days and follows the quota window', () => {
  const opts = { sevenDayResetAt: new Date(NOON + 2 * DAY_MS) };
  const yesterday = NOON - DAY_MS;

  getCostTotals({ session_id: 'a', cost: { total_cost_usd: 1.0 } }, opts, deps(yesterday));
  getCostTotals({ session_id: 'a', cost: { total_cost_usd: 4.0 } }, opts, deps(yesterday + 1000));

  let totals = getCostTotals({ session_id: 'a', cost: { total_cost_usd: 6.0 } }, opts, deps(NOON));
  assert.equal(totals.todayUsd, 2.0);
  assert.equal(totals.weekUsd, 5.0);

  totals = getCostTotals({ session_id: 'b', cost: { total_cost_usd: 0.5 } }, opts, deps(NOON + DAY_MS + 1000));
  assert.equal(totals.todayUsd, 0);
  assert.equal(totals.weekUsd, 5.0);

  const next = { sevenDayResetAt: new Date(NOON + 8 * DAY_MS) };
  totals = getCostTotals({ session_id: 'b', cost: { total_cost_usd: 2.5 } }, next, deps(NOON + DAY_MS + 2000));
  assert.equal(totals.weekUsd, 2.0);
});

test('legacy ledger without week.start preserves active session weekly spend', () => {
  const ledgerPath = getDailyCostLedgerPath(tempDir);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify({
    date: localDateKey(NOON),
    sessions: {
      legacy: { baseline: 1.0, weekBaseline: 1.0, total: 3.5, ts: NOON - 10_000 },
    },
    // Legacy format without week.start (or week.start === 0)
    week: { start: 0, carry: 0 },
  }));

  const opts = { sevenDayResetAt: new Date(NOON + 2 * DAY_MS) };
  const totals = getCostTotals({}, opts, deps(NOON));
  assert.equal(totals.todayUsd, 2.5);
  assert.equal(totals.weekUsd, 2.5, 'legacy week.start === 0 must not wipe active week spend');
});

import { getModelPricing } from '../../runtime/cost.js';

test('computes token-based session cost even when state is null', () => {
  const flashRate = getModelPricing('gemini-3.8-flash');
  const baseStdin = {
    session_id: 'token-only',
    model: { id: 'gemini-3.8-flash' },
    context_window: {
      total_input_tokens: 100_000,
      total_output_tokens: 10_000,
    },
  };
  assert.equal(todayUsd(baseStdin, undefined, deps(NOON), null), 0);

  const nextStdin = {
    session_id: 'token-only',
    model: { id: 'gemini-3.8-flash' },
    context_window: {
      total_input_tokens: 200_000,
      total_output_tokens: 20_000,
    },
  };
  const expectedDelta = 0.1 * flashRate.input + 0.01 * flashRate.output;
  assert.equal(todayUsd(nextStdin, undefined, deps(NOON + 1000), null)?.toFixed(4), expectedDelta.toFixed(4));
});

test('in-session model switch cheap -> expensive prices only new token deltas, never historical tokens', () => {
  const opts = { sevenDayResetAt: new Date(NOON + 5 * DAY_MS) };
  const flashRate = getModelPricing('gemini-3.8-flash');

  // Start at 0 on Gemini 3.8 Flash
  getCostTotals({
    session_id: 'switch-up',
    model: { id: 'gemini-3.8-flash', display_name: 'Gemini 3.8 Flash (High)' },
    context_window: { total_input_tokens: 0, total_output_tokens: 0 },
  }, opts, deps(NOON));

  // Burn 1,000,000 input + 200,000 output on 3.8 Flash
  const flashTurnCost = 1.0 * flashRate.input + 0.2 * flashRate.output;
  let totals = getCostTotals({
    session_id: 'switch-up',
    model: { id: 'gemini-3.8-flash', display_name: 'Gemini 3.8 Flash (High)' },
    context_window: { total_input_tokens: 1_000_000, total_output_tokens: 200_000 },
  }, opts, deps(NOON + 1000));
  assert.equal(totals.todayUsd.toFixed(4), flashTurnCost.toFixed(4));
  assert.equal(totals.sessionUsd.toFixed(4), flashTurnCost.toFixed(4));

  // Switch model to Claude Opus 5.5 BEFORE sending any new message (0 delta tokens):
  // Must NOT reprice 1M + 200k historical tokens at Opus ($15/$75 -> $30.00)!
  totals = getCostTotals({
    session_id: 'switch-up',
    model: { id: 'claude-opus-5-5-high', display_name: 'Claude Opus 5.5 (High)' },
    context_window: { total_input_tokens: 1_000_000, total_output_tokens: 200_000 },
  }, opts, deps(NOON + 2000));
  assert.equal(totals.todayUsd.toFixed(4), flashTurnCost.toFixed(4));
  assert.equal(totals.sessionUsd.toFixed(4), flashTurnCost.toFixed(4));

  // Now send 10k uncached input + 5k output on Opus -> delta = $0.15 + $0.375 = $0.525
  const expectedAfterOpus = flashTurnCost + 0.525;
  totals = getCostTotals({
    session_id: 'switch-up',
    model: { id: 'claude-opus-5-5-high', display_name: 'Claude Opus 5.5 (High)' },
    context_window: { total_input_tokens: 1_010_000, total_output_tokens: 205_000 },
  }, opts, deps(NOON + 3000));
  assert.equal(totals.todayUsd.toFixed(4), expectedAfterOpus.toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), expectedAfterOpus.toFixed(4));
  assert.equal(totals.sessionUsd.toFixed(4), expectedAfterOpus.toFixed(4));
});

test('in-session model switch expensive -> cheap continues accruing deltas instead of freezing', () => {
  const opts = { sevenDayResetAt: new Date(NOON + 5 * DAY_MS) };
  const flashRate = getModelPricing('gemini-3.8-flash');

  // Start at 0 on Opus
  getCostTotals({
    session_id: 'switch-down',
    model: { id: 'claude-opus-5-5-high', display_name: 'Claude Opus 5.5 (High)' },
    context_window: { total_input_tokens: 0, total_output_tokens: 0 },
  }, opts, deps(NOON));

  // Burn 100k input + 50k output on Opus -> $1.50 + $3.75 = $5.25
  let totals = getCostTotals({
    session_id: 'switch-down',
    model: { id: 'claude-opus-5-5-high', display_name: 'Claude Opus 5.5 (High)' },
    context_window: { total_input_tokens: 100_000, total_output_tokens: 50_000 },
  }, opts, deps(NOON + 1000));
  assert.equal(totals.todayUsd.toFixed(4), '5.2500');

  // Switch down to Gemini 3.8 Flash and burn +100k input + +10k output
  const flashDelta = 0.1 * flashRate.input + 0.01 * flashRate.output;
  const expectedTotal = 5.25 + flashDelta;
  totals = getCostTotals({
    session_id: 'switch-down',
    model: { id: 'gemini-3.8-flash', display_name: 'Gemini 3.8 Flash (High)' },
    context_window: { total_input_tokens: 200_000, total_output_tokens: 60_000 },
  }, opts, deps(NOON + 2000));
  assert.equal(totals.todayUsd.toFixed(4), expectedTotal.toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), expectedTotal.toFixed(4));
  assert.equal(totals.sessionUsd.toFixed(4), expectedTotal.toFixed(4));
});

test('minor sevenDayResetAt jitter (<= 30m) does not wipe accumulated weekly spend', () => {
  const windowOpen = NOON - 2 * DAY_MS;
  const resetInitial = new Date(windowOpen + 7 * DAY_MS);
  // Session started 90 seconds after window opened
  const startTs = windowOpen + 90_000;

  getCostTotals({ session_id: 's1', cost: { total_cost_usd: 0 } }, { sevenDayResetAt: resetInitial }, deps(startTs));
  getCostTotals({ session_id: 's1', cost: { total_cost_usd: 2.50 } }, { sevenDayResetAt: resetInitial }, deps(startTs + 10_000));

  // Server reports resetTime +10m later -> windowStart shifts +10m past ledger.week.start, within 30m jitter tolerance
  const resetJittered = new Date(resetInitial.getTime() + 10 * 60_000);
  const totals = getCostTotals({ session_id: 's1', cost: { total_cost_usd: 2.50 } }, { sevenDayResetAt: resetJittered }, deps(NOON));
  assert.equal(totals.weekUsd, 2.50, 'minor resetTime jitter must not zero out weekly spend');
});

test('state.transcriptTotals accrues multi-turn and post-compaction spend accurately even when context_window shrinks', () => {
  const opts = { sevenDayResetAt: new Date(NOON + 5 * DAY_MS) };

  // Turn 1 started today inside the current week
  let totals = getCostTotals(
    {
      session_id: 'compacted-sess',
      model: { id: 'gemini-4-carbon-high' },
      context_window: { total_input_tokens: 400_000, total_output_tokens: 10_000 },
    },
    opts,
    deps(NOON),
    {
      transcriptTotals: {
        stepsWithUsage: 5,
        uncachedIn: 200_000,
        cacheRead: 1_800_000,
        cacheWrite: 0,
        out: 10_000,
        costUsd: 0.68,
        steps: [
          { ts: NOON - 10_000, costUsd: 0.68 },
        ],
      },
    }
  );
  assert.equal(totals.todayUsd.toFixed(4), '0.6800');
  assert.equal(totals.weekUsd.toFixed(4), '0.6800');
  assert.equal(totals.sessionUsd.toFixed(4), '0.6800');

  // Turn 2 after /compact: context_window.total_input_tokens SHRINKS from 400k to 120k,
  // while cumulative transcriptTotals.costUsd advances from $0.68 to $1.15!
  totals = getCostTotals(
    {
      session_id: 'compacted-sess',
      model: { id: 'gemini-4-carbon-high' },
      context_window: { total_input_tokens: 120_000, total_output_tokens: 15_000 },
    },
    opts,
    deps(NOON + 5000),
    {
      transcriptTotals: {
        stepsWithUsage: 6,
        uncachedIn: 350_000,
        cacheRead: 3_000_000,
        cacheWrite: 0,
        out: 15_000,
        costUsd: 1.15,
        steps: [
          { ts: NOON - 10_000, costUsd: 0.68 },
          { ts: NOON + 4_000, costUsd: 0.47 },
        ],
      },
    }
  );
  assert.equal(totals.todayUsd.toFixed(4), '1.1500');
  assert.equal(totals.weekUsd.toFixed(4), '1.1500');
  assert.equal(totals.sessionUsd.toFixed(4), '1.1500');
});

test('v1 -> v2 ledger migration backfills todayUsd and weekUsd once from brain transcripts when present', () => {
  const carbonRate = getModelPricing('gemini-4-carbon-high');
  const brainConvDir = path.join(tempDir, 'brain', 'conv-1', '.system_generated', 'logs');
  fs.mkdirSync(brainConvDir, { recursive: true });
  const yesterdayIso = new Date(NOON - DAY_MS).toISOString();
  const todayIso = new Date(NOON - 60_000).toISOString();
  fs.writeFileSync(path.join(brainConvDir, 'transcript.jsonl'), [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: yesterdayIso,
      model: 'gemini-4-carbon-high',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 0,
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: todayIso,
      model: 'gemini-4-carbon-high',
      input_tokens: 500_000,
      cache_read_tokens: 0,
      output_tokens: 100_000,
    }),
    '',
  ].join('\n'));

  // Write legacy v1 daily-cost.json (no version field) with undercounted session cost
  fs.writeFileSync(getDailyCostLedgerPath(tempDir), JSON.stringify({
    date: localDateKey(NOON),
    sessions: {
      'conv-1': { baseline: 0, weekBaseline: 0, total: 0.05, ts: NOON - 60_000 },
    },
    week: { start: NOON - 2 * DAY_MS, carry: 0 },
  }));

  const opts = { sevenDayResetAt: new Date(NOON + 5 * DAY_MS) };
  const totals = getCostTotals({}, opts, deps(NOON));

  const expectedYesterday = 1.0 * carbonRate.input;
  const expectedToday = 0.5 * carbonRate.input + 0.1 * carbonRate.output;
  assert.equal(totals.todayUsd.toFixed(4), expectedToday.toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), (expectedYesterday + expectedToday).toFixed(4));
  assert.equal(readLedger().version, 2);
});
