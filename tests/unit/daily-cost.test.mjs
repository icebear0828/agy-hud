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
  assert.equal(readLedger().version, 3);
});

test('incremental brain sync includes background swarm/boost subagents in todayUsd, weekUsd, and sessionUsd without double-counting parent+children', () => {
  const neonRate = getModelPricing('gemini-4-neon-xhigh');
  const opts = { sevenDayResetAt: new Date(NOON + 5 * DAY_MS) };

  const parentId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const worker1Id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const worker2Id = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

  const writeBrainConv = (convId, entries, mtimeMs) => {
    const dir = path.join(tempDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    if (mtimeMs) fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
    return p;
  };

  // Turn 1: parent runs alone, burns 100k uncached input ($0.30)
  writeBrainConv(parentId, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(NOON - 60_000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 0,
    },
  ], NOON - 60_000);

  const parentCost1 = 0.1 * neonRate.input;
  let totals = getCostTotals(
    { session_id: parentId, model: { id: 'gemini-4-neon-xhigh' } },
    opts,
    deps(NOON),
    {
      transcriptTotals: {
        stepsWithUsage: 1,
        uncachedIn: 100_000,
        cacheRead: 0,
        cacheWrite: 0,
        out: 0,
        costUsd: parentCost1,
        steps: [{ ts: NOON - 60_000, costUsd: parentCost1 }],
      },
    }
  );
  assert.equal(totals.todayUsd.toFixed(4), parentCost1.toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), parentCost1.toFixed(4));
  assert.equal(totals.sessionUsd.toFixed(4), parentCost1.toFixed(4));

  // Turn 2: two background /swarm workers spawn and burn 1,000,000 + 500,000 input tokens ($3.00 + $1.50),
  // NEVER invoking agy-hud directly! Meanwhile parent itself hasn't burned more tokens yet.
  writeBrainConv(worker1Id, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(NOON + 5_000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 0,
    },
  ], NOON + 5_000);
  writeBrainConv(worker2Id, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(NOON + 6_000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 500_000,
      cache_read_tokens: 0,
      output_tokens: 0,
    },
  ], NOON + 6_000);

  const worker1Cost = 1.0 * neonRate.input;
  const worker2Cost = 0.5 * neonRate.input;
  const totalAll = parentCost1 + worker1Cost + worker2Cost;

  // Parent's parser state includes aggregated tree costUsd (parent + children) plus own & childIds
  totals = getCostTotals(
    { session_id: parentId, model: { id: 'gemini-4-neon-xhigh' } },
    opts,
    deps(NOON + 10_000),
    {
      transcriptTotals: {
        stepsWithUsage: 3,
        uncachedIn: 1_600_000,
        cacheRead: 0,
        cacheWrite: 0,
        out: 0,
        costUsd: totalAll,
        childIds: [worker1Id, worker2Id],
        own: {
          stepsWithUsage: 1,
          uncachedIn: 100_000,
          cacheRead: 0,
          cacheWrite: 0,
          out: 0,
          costUsd: parentCost1,
          steps: [{ ts: NOON - 60_000, costUsd: parentCost1 }],
        },
        steps: [
          { ts: NOON - 60_000, costUsd: parentCost1 },
          { ts: NOON + 5_000, costUsd: worker1Cost },
          { ts: NOON + 6_000, costUsd: worker2Cost },
        ],
      },
    }
  );

  // Must equal parent + worker1 + worker2 with ZERO double-counting!
  assert.equal(totals.todayUsd.toFixed(4), totalAll.toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), totalAll.toFixed(4));
  assert.equal(totals.sessionUsd.toFixed(4), totalAll.toFixed(4));
  assert.ok(readLedger().sessions[worker1Id], 'worker1 must be tracked individually in daily-cost ledger');
  assert.ok(readLedger().sessions[worker2Id], 'worker2 must be tracked individually in daily-cost ledger');

  // Even from an unrelated foreground terminal (whose state has NO knowledge of worker1/worker2),
  // incremental brain sync must still include worker1 & worker2 in todayUsd and weekUsd!
  const otherTerminalTotals = getCostTotals(
    { session_id: 'unrelated-fg', model: { id: 'gemini-4-neon-xhigh' } },
    opts,
    deps(NOON + 12_000),
    null
  );
  assert.equal(otherTerminalTotals.todayUsd.toFixed(4), totalAll.toFixed(4));
  assert.equal(otherTerminalTotals.weekUsd.toFixed(4), totalAll.toFixed(4));

  // Turn 3: worker1 appends another 200k input tokens ($0.60)
  writeBrainConv(worker1Id, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(NOON + 5_000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 0,
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(NOON + 20_000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 200_000,
      cache_read_tokens: 0,
      output_tokens: 0,
    },
  ], NOON + 20_000);

  const extraWorker1 = 0.2 * neonRate.input;
  const totalAfterTurn3 = totalAll + extraWorker1;
  totals = getCostTotals(
    { session_id: parentId, model: { id: 'gemini-4-neon-xhigh' } },
    opts,
    deps(NOON + 25_000),
    {
      transcriptTotals: {
        stepsWithUsage: 4,
        costUsd: totalAfterTurn3,
        childIds: [worker1Id, worker2Id],
        own: { stepsWithUsage: 1, costUsd: parentCost1, steps: [{ ts: NOON - 60_000, costUsd: parentCost1 }] },
      },
    }
  );
  assert.equal(totals.todayUsd.toFixed(4), totalAfterTurn3.toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), totalAfterTurn3.toFixed(4));
  assert.equal(totals.sessionUsd.toFixed(4), totalAfterTurn3.toFixed(4));
});

test('evicted brain session resumed later in the same week does not double-count carried spend in weekUsd', () => {
  const neonRate = getModelPricing('gemini-4-neon-xhigh');
  const opts = { sevenDayResetAt: new Date(NOON + 4 * DAY_MS) };
  const convId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const twoDaysAgo = NOON - 2 * DAY_MS;

  const dir = path.join(tempDir, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'transcript.jsonl');
  const step1 = {
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date(twoDaysAgo).toISOString(),
    model: 'gemini-4-neon-xhigh',
    input_tokens: 1_000_000,
    cache_read_tokens: 0,
    output_tokens: 0,
  };
  fs.writeFileSync(p, JSON.stringify(step1) + '\n');
  fs.utimesSync(p, new Date(twoDaysAgo), new Date(twoDaysAgo));

  // Day 1: recorded ($3.00)
  getCostTotals({}, opts, deps(twoDaysAgo + 5_000));
  // Day 3 (48h later): evicted into week.carry ($3.00)
  let totals = getCostTotals({}, opts, deps(NOON));
  assert.equal(totals.todayUsd.toFixed(4), '0.0000');
  assert.equal(totals.weekUsd.toFixed(4), (1.0 * neonRate.input).toFixed(4));

  // Day 3 (+10s): resumed with +500k input ($1.50). Today must be $1.50, Week must be $4.50 (NOT $7.50)!
  const step2 = {
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: new Date(NOON + 10_000).toISOString(),
    model: 'gemini-4-neon-xhigh',
    input_tokens: 500_000,
    cache_read_tokens: 0,
    output_tokens: 0,
  };
  fs.writeFileSync(p, [step1, step2].map(e => JSON.stringify(e)).join('\n') + '\n');
  fs.utimesSync(p, new Date(NOON + 10_000), new Date(NOON + 10_000));

  totals = getCostTotals({}, opts, deps(NOON + 15_000));
  assert.equal(totals.todayUsd.toFixed(4), (0.5 * neonRate.input).toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), (1.5 * neonRate.input).toFixed(4));
});

test('v2 -> v3 ledger migration recovers missing historical subagent spend from brain transcripts', () => {
  const neonRate = getModelPricing('gemini-4-neon-xhigh');
  const opts = { sevenDayResetAt: new Date(NOON + 5 * DAY_MS) };

  const writeBrainConv = (convId, entries, mtimeMs) => {
    const dir = path.join(tempDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
  };

  writeBrainConv('fg-1', [{
    step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: new Date(NOON - 60_000).toISOString(),
    model: 'gemini-4-neon-xhigh', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0,
  }], NOON - 60_000);
  writeBrainConv('sub-1', [{
    step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: new Date(NOON - 30_000).toISOString(),
    model: 'gemini-4-neon-xhigh', input_tokens: 2_000_000, cache_read_tokens: 0, output_tokens: 0,
  }], NOON - 30_000);

  // Legacy v2 ledger only knew about fg-1, completely missing sub-1
  fs.writeFileSync(getDailyCostLedgerPath(tempDir), JSON.stringify({
    version: 2,
    date: localDateKey(NOON),
    sessions: {
      'fg-1': { baseline: 0, weekBaseline: 0, sessionBaseline: 0, total: 1.0 * neonRate.input, ts: NOON - 60_000, fromTranscript: true },
    },
    week: { start: NOON - 2 * DAY_MS, carry: 0 },
  }));

  const totals = getCostTotals({}, opts, deps(NOON));
  assert.equal(totals.todayUsd.toFixed(4), (3.0 * neonRate.input).toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), (3.0 * neonRate.input).toFixed(4));
  assert.equal(readLedger().version, 3);
});

test('premature synthetic 100%/now+7d reset does not wipe active week spend, and backward sevenDayResetAt self-heals poisoned week from brain', () => {
  const neonRate = getModelPricing('gemini-4-neon-xhigh');
  const realReset = new Date(NOON + 3 * DAY_MS); // week opened NOON - 4d, still 3 days left
  const syntheticReset = new Date(NOON + 7 * DAY_MS); // transient now + 7d blip

  const writeBrainConv = (convId, entries, mtimeMs) => {
    const dir = path.join(tempDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(p, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    fs.utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
  };

  // Two days ago (inside current week): $6.00 spend
  writeBrainConv('old-week-conv', [{
    step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: new Date(NOON - 2 * DAY_MS).toISOString(),
    model: 'gemini-4-neon-xhigh', input_tokens: 2_000_000, cache_read_tokens: 0, output_tokens: 0,
  }], NOON - 2 * DAY_MS);

  // Today: $3.00 spend
  writeBrainConv('today-conv', [{
    step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: new Date(NOON - 60_000).toISOString(),
    model: 'gemini-4-neon-xhigh', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0,
  }], NOON - 60_000);

  // Normal render establishes real week spend ($9.00) and today spend ($3.00)
  let totals = getCostTotals({}, { sevenDayResetAt: realReset, sevenDayRemainingFraction: 0.4655 }, deps(NOON));
  assert.equal(totals.todayUsd.toFixed(4), (1.0 * neonRate.input).toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), (3.0 * neonRate.input).toFixed(4));

  // Transient synthetic 1.0 / now+7d blip while real week still has 3 days left must NOT wipe week spend!
  totals = getCostTotals({}, { sevenDayResetAt: syntheticReset, sevenDayRemainingFraction: 1.0 }, deps(NOON + 10_000));
  assert.equal(totals.todayUsd.toFixed(4), (1.0 * neonRate.input).toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), (3.0 * neonRate.input).toFixed(4));

  // Simulate an already-poisoned v3 ledger (like user disk after v0.3.7 blip: week.start = NOON, carry = 0, weekBaseline = total)
  fs.writeFileSync(getDailyCostLedgerPath(tempDir), JSON.stringify({
    version: 3,
    date: localDateKey(NOON),
    sessions: {
      'today-conv': {
        baseline: 0,
        weekBaseline: 1.0 * neonRate.input,
        sessionBaseline: 0,
        total: 1.0 * neonRate.input,
        ts: NOON - 60_000,
        fromTranscript: true,
        mtimeMs: NOON - 60_000,
        size: 100,
      },
    },
    week: { start: NOON, carry: 0, carriedSessions: {} },
    lastBrainScanAt: NOON,
  }));

  // When real sevenDayResetAt (NOON + 3d -> windowStart = NOON - 4d < ledger.week.start = NOON) returns,
  // ledger MUST self-heal full week spend ($9.00) from brain/ transcripts!
  totals = getCostTotals({}, { sevenDayResetAt: realReset, sevenDayRemainingFraction: 0.4658 }, deps(NOON + 20_000));
  assert.equal(totals.todayUsd.toFixed(4), (1.0 * neonRate.input).toFixed(4));
  assert.equal(totals.weekUsd.toFixed(4), (3.0 * neonRate.input).toFixed(4));
  assert.equal(readLedger().week.start, realReset.getTime() - 7 * DAY_MS);
});
