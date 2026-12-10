'use strict';

const fs = require('fs');
const path = require('path');
const { resolveAntigravityPath } = require('./paths.js');
const {
  getNativeCostUsd,
  extractTokenSnapshot,
  calculateTokenDeltaCost,
  isRoutedModelId,
} = require('./cost.js');
const {
  scanBrainTranscriptSteps,
  scanBrainTranscriptsIncremental,
} = require('./parser.js');

const DAILY_LEDGER_VERSION = 3;
const DAILY_COST_WRITE_THROTTLE_MS = 30_000;
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const WEEK_RESET_JITTER_MS = 30 * 60 * 1000;

function localMidnightMs(now) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function isAmount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function localDateKey(now) {
  const date = new Date(now);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

function getDailyCostLedgerPath(rootDir = null) {
  if (rootDir) return path.join(rootDir, 'daily-cost.json');
  return resolveAntigravityPath('daily-cost.json');
}

function readLedger(ledgerPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (!isObject(raw) || typeof raw.date !== 'string' || !/^\d{8}$/.test(raw.date) || !isObject(raw.sessions)) {
      return null;
    }
    const sessions = {};
    for (const [id, s] of Object.entries(raw.sessions)) {
      if (!isObject(s) || !isAmount(s.baseline) || !isAmount(s.total) || !isAmount(s.ts) || s.ts === 0) continue;
      const weekBaseline = isAmount(s.weekBaseline) ? s.weekBaseline : s.baseline;
      const sessionBaseline = isAmount(s.sessionBaseline) ? s.sessionBaseline : 0;
      const tokens = isObject(s.tokens) && isAmount(s.tokens.rawIn) && isAmount(s.tokens.out)
        ? {
            rawIn: s.tokens.rawIn,
            out: s.tokens.out,
            cacheRead: isAmount(s.tokens.cacheRead) ? s.tokens.cacheRead : 0,
            cacheWrite: isAmount(s.tokens.cacheWrite) ? s.tokens.cacheWrite : 0,
            hasTotalIn: Boolean(s.tokens.hasTotalIn),
          }
        : null;
      sessions[id] = {
        baseline: s.baseline,
        weekBaseline,
        sessionBaseline,
        total: s.total,
        ts: s.ts,
        ...(s.fromTranscript ? { fromTranscript: true } : {}),
        ...(isAmount(s.mtimeMs) ? { mtimeMs: s.mtimeMs } : {}),
        ...(isAmount(s.size) ? { size: s.size } : {}),
        ...(tokens ? { tokens } : {}),
      };
    }
    const week = isObject(raw.week) ? raw.week : {};
    const carriedSessions = {};
    if (isObject(week.carriedSessions)) {
      for (const [cid, amt] of Object.entries(week.carriedSessions)) {
        if (isAmount(amt) && amt > 0) carriedSessions[cid] = amt;
      }
    }
    return {
      version: typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 1,
      date: raw.date,
      sessions,
      week: {
        start: (isAmount(week.start) && week.start > 0) ? week.start : null,
        carry: isAmount(week.carry) ? week.carry : 0,
        carriedSessions,
      },
      ...(isAmount(raw.lastBrainScanAt) && raw.lastBrainScanAt > 0 ? { lastBrainScanAt: raw.lastBrainScanAt } : {}),
    };
  } catch {
    return null;
  }
}

function isThrottled(ledgerPath, now) {
  try {
    return now - fs.statSync(ledgerPath).mtimeMs <= DAILY_COST_WRITE_THROTTLE_MS;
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

const defaultDeps = {
  rootDir: () => resolveAntigravityPath(''),
  now: () => Date.now(),
};

/**
 * Folds the session cost into the daily ledger and returns today's and this week's spend.
 * Aligned with claude-hud ledger mechanics.
 *
 * @param {Object} agyData
 * @param {Object} [options]
 * @param {Object} [deps]
 * @param {Object} [state]
 * @returns {{ todayUsd: number, weekUsd: number|null }|null}
 */
function getCostTotals(agyData, options = {}, deps = defaultDeps, state = null) {
  const now = deps.now();
  const today = localDateKey(now);
  const rootDir = deps.rootDir();
  const ledgerPath = getDailyCostLedgerPath(rootDir);
  const stored = readLedger(ledgerPath);
  const ledger = stored ?? {
    version: DAILY_LEDGER_VERSION,
    date: today,
    sessions: {},
    week: { start: now, carry: 0, carriedSessions: {} },
  };
  if (!isObject(ledger.week.carriedSessions)) {
    ledger.week.carriedSessions = {};
  }
  let changed = stored === null;

  // Sessions unseen for a day leave the ledger, but their spend stays inside the week.
  for (const [id, session] of Object.entries(ledger.sessions)) {
    if (now - session.ts > SESSION_MAX_AGE_MS) {
      const carried = Math.max(0, session.total - session.weekBaseline);
      ledger.week.carry += carried;
      if (carried > 0) {
        ledger.week.carriedSessions[id] = (ledger.week.carriedSessions[id] || 0) + carried;
      }
      delete ledger.sessions[id];
      changed = true;
    }
  }

  // At midnight, active sessions carry over so only today's part of spend counts.
  if (ledger.date !== today) {
    ledger.date = today;
    for (const session of Object.values(ledger.sessions)) {
      session.baseline = session.total;
    }
    changed = true;
  }

  if (ledger.week.start === null) {
    const earliestTs = Object.values(ledger.sessions).reduce(
      (min, s) => (s.ts < min ? s.ts : min),
      now
    );
    ledger.week.start = earliestTs;
    changed = true;
  }

  // Restart the week when the quota window behind the weekly bar opened after accumulation began.
  const resetAt = options?.sevenDayResetAt instanceof Date
    ? options.sevenDayResetAt.getTime()
    : typeof options?.sevenDayResetAt === 'number'
      ? options.sevenDayResetAt
      : typeof options?.sevenDayResetAt === 'string'
        ? Date.parse(options.sevenDayResetAt)
        : null;

  const windowStart = resetAt !== null && Number.isFinite(resetAt)
    ? resetAt - SEVEN_DAY_WINDOW_MS
    : null;

  const hasActiveWeekSpend = ledger.week.carry > 0 ||
    Object.values(ledger.sessions).some(s => Math.max(0, s.total - s.weekBaseline) > 0);
  const isSyntheticFullReset =
    typeof options?.sevenDayRemainingFraction === 'number' &&
    Number.isFinite(options.sevenDayRemainingFraction) &&
    options.sevenDayRemainingFraction >= 1 - 1e-6 &&
    hasActiveWeekSpend &&
    ledger.week.start + SEVEN_DAY_WINDOW_MS > now + WEEK_RESET_JITTER_MS;

  const effectiveWindowStart = isSyntheticFullReset ? null : windowStart;

  if (effectiveWindowStart !== null && ledger.week.start + WEEK_RESET_JITTER_MS < effectiveWindowStart) {
    for (const session of Object.values(ledger.sessions)) {
      session.weekBaseline = session.total;
    }
    ledger.week = { start: Math.min(now, effectiveWindowStart), carry: 0, carriedSessions: {} };
    changed = true;
  }

  const todayStartMs = localMidnightMs(now);
  const effectiveWeekStart = effectiveWindowStart !== null ? effectiveWindowStart : (ledger.week.start ?? todayStartMs);

  // One-time v1/v2 -> v3 migration, or backward week.start self-healing when real
  // sevenDayResetAt returns after a poisoned future resetTime: rebuild ledger from
  // authoritative per-step brain transcripts (including background /swarm, /boost, subagents).
  const needsBackwardWeekHeal = effectiveWindowStart !== null &&
    effectiveWindowStart + WEEK_RESET_JITTER_MS < ledger.week.start;
  let didFullBrainRebuild = false;
  if (ledger.version < DAILY_LEDGER_VERSION || needsBackwardWeekHeal) {
    if (ledger.version < DAILY_LEDGER_VERSION) {
      ledger.version = DAILY_LEDGER_VERSION;
      changed = true;
    }
    const scanned = scanBrainTranscriptSteps(rootDir, Math.min(todayStartMs, effectiveWeekStart));
    if (scanned.length > 0) {
      didFullBrainRebuild = true;
      let rebuiltCarry = 0;
      const rebuiltCarriedSessions = {};
      const rebuiltSessions = {};
      for (const conv of scanned) {
        let convTodayUsd = 0;
        let convWeekUsd = 0;
        for (const st of conv.steps) {
          if (st.ts !== null && st.ts >= todayStartMs) convTodayUsd += st.costUsd;
          if (st.ts !== null && st.ts >= effectiveWeekStart) convWeekUsd += st.costUsd;
        }
        if (now - conv.lastTs <= SESSION_MAX_AGE_MS) {
          rebuiltSessions[conv.convId] = {
            baseline: Math.max(0, conv.totalCostUsd - convTodayUsd),
            weekBaseline: Math.max(0, conv.totalCostUsd - convWeekUsd),
            sessionBaseline: 0,
            total: conv.totalCostUsd,
            ts: conv.lastTs,
            mtimeMs: conv.mtimeMs,
            size: conv.size,
            fromTranscript: true,
          };
        } else if (convWeekUsd > 0) {
          rebuiltCarry += convWeekUsd;
          rebuiltCarriedSessions[conv.convId] = convWeekUsd;
        }
      }
      for (const [sid, s] of Object.entries(ledger.sessions)) {
        if (!s.fromTranscript && !rebuiltSessions[sid]) {
          rebuiltSessions[sid] = s;
        }
      }
      ledger.sessions = rebuiltSessions;
      ledger.week = { start: effectiveWeekStart, carry: rebuiltCarry, carriedSessions: rebuiltCarriedSessions };
      ledger.lastBrainScanAt = now;
      changed = true;
    } else if (needsBackwardWeekHeal) {
      ledger.week.start = effectiveWeekStart;
      changed = true;
    }
  }

  // Incremental brain sync: pick up background /swarm, /boost, subagent, and concurrent-terminal
  // transcripts whose (mtimeMs, size) changed since last scan without double-counting.
  let brainHasDir = didFullBrainRebuild;
  if (!didFullBrainRebuild) {
    const scanMinMtime = ledger.lastBrainScanAt
      ? Math.min(Math.max(0, now - SESSION_MAX_AGE_MS), ledger.lastBrainScanAt)
      : Math.min(todayStartMs, effectiveWeekStart);
    const brainScan = scanBrainTranscriptsIncremental(rootDir, scanMinMtime, ledger.sessions);
    brainHasDir = brainScan.hasBrainDir;
    if (brainScan.hasBrainDir) {
      for (const conv of brainScan.changed) {
        let convTodayUsd = 0;
        let convWeekUsd = 0;
        for (const st of conv.steps) {
          if (st.ts !== null && st.ts >= todayStartMs) convTodayUsd += st.costUsd;
          if (st.ts !== null && st.ts >= effectiveWeekStart) convWeekUsd += st.costUsd;
        }
        if (now - conv.lastTs <= SESSION_MAX_AGE_MS) {
          const existing = ledger.sessions[conv.convId];
          if (existing && existing.fromTranscript) {
            if (conv.totalCostUsd > existing.total) {
              existing.total = conv.totalCostUsd;
              changed = true;
            }
            if (conv.lastTs > existing.ts) existing.ts = conv.lastTs;
            if (existing.mtimeMs !== conv.mtimeMs || existing.size !== conv.size) {
              existing.mtimeMs = conv.mtimeMs;
              existing.size = conv.size;
              changed = true;
            }
          } else {
            const alreadyCarried = ledger.week.carriedSessions[conv.convId] || 0;
            const baseline = Math.max(0, conv.totalCostUsd - convTodayUsd);
            const weekBaseline = Math.min(
              conv.totalCostUsd,
              Math.max(0, conv.totalCostUsd - convWeekUsd) + alreadyCarried
            );
            ledger.sessions[conv.convId] = {
              baseline,
              weekBaseline,
              sessionBaseline: 0,
              total: conv.totalCostUsd,
              ts: conv.lastTs,
              mtimeMs: conv.mtimeMs,
              size: conv.size,
              fromTranscript: true,
            };
            changed = true;
          }
        } else if (convWeekUsd > 0) {
          const alreadyCarried = ledger.week.carriedSessions[conv.convId] || 0;
          const deltaCarry = Math.max(0, convWeekUsd - alreadyCarried);
          if (deltaCarry > 0) {
            ledger.week.carry += deltaCarry;
            ledger.week.carriedSessions[conv.convId] = alreadyCarried + deltaCarry;
            changed = true;
          }
        }
      }
      ledger.lastBrainScanAt = now;
    }
  }

  const rawSessionId = agyData?.session_id || agyData?.conversation_id || state?.transcriptPath || '';
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';

  const modelId = agyData?.model?.id || '';
  const routedBlocked = isRoutedModelId(modelId) && !options?.allowRoutedCost;
  const nativeCost = getNativeCostUsd(agyData, options);

  if (sessionId) {
    if (nativeCost !== null && Number.isFinite(nativeCost)) {
      const session = ledger.sessions[sessionId];
      if (!session) {
        ledger.sessions[sessionId] = {
          baseline: nativeCost,
          weekBaseline: nativeCost,
          sessionBaseline: 0,
          total: nativeCost,
          ts: now,
        };
        changed = true;
      } else {
        if (nativeCost > session.total) {
          session.total = nativeCost;
          changed = true;
        }
        session.ts = now;
      }
    } else if (!routedBlocked && state?.transcriptTotals?.stepsWithUsage > 0) {
      // When brain/ sync is active, record ONLY the parent session's own cost under sessionId
      // so child subagents tracked individually by brain/ sync are never double-counted.
      const tt = (brainHasDir && state.transcriptTotals.own)
        ? state.transcriptTotals.own
        : state.transcriptTotals;
      const totalCost = Math.max(0, Number(tt.costUsd) || 0);
      const session = ledger.sessions[sessionId];
      if (!session || !session.fromTranscript) {
        const alreadyCarried = ledger.week.carriedSessions[sessionId] || 0;
        let baseline = session ? session.baseline : totalCost;
        let weekBaseline = session ? session.weekBaseline : totalCost;
        if (Array.isArray(tt.steps) && tt.steps.length > 0) {
          let todayPart = 0;
          let weekPart = 0;
          for (const st of tt.steps) {
            if (Number.isFinite(st.ts) && st.ts >= todayStartMs) todayPart += st.costUsd || 0;
            if (Number.isFinite(st.ts) && st.ts >= effectiveWeekStart) weekPart += st.costUsd || 0;
          }
          baseline = Math.max(0, totalCost - todayPart);
          weekBaseline = Math.min(totalCost, Math.max(0, totalCost - weekPart) + alreadyCarried);
        }
        ledger.sessions[sessionId] = {
          baseline,
          weekBaseline,
          sessionBaseline: 0,
          total: totalCost,
          ts: now,
          fromTranscript: true,
        };
        changed = true;
      } else {
        if (totalCost > session.total) {
          session.total = totalCost;
          changed = true;
        }
        session.ts = now;
      }
    } else if (!routedBlocked) {
      const usage = agyData?.context_window || state?.usage;
      const snap = extractTokenSnapshot(usage);
      if (snap) {
        const modelName = agyData?.model?.display_name || modelId;
        const session = ledger.sessions[sessionId];
        if (!session) {
          const initial = calculateTokenDeltaCost(modelName, null, snap);
          const initialCost = initial ? initial.deltaCost : 0;
          ledger.sessions[sessionId] = {
            baseline: initialCost,
            weekBaseline: initialCost,
            sessionBaseline: 0,
            total: initialCost,
            ts: now,
            tokens: initial ? initial.nextTokens : undefined,
          };
          changed = true;
        } else if (!session.tokens) {
          // Upgrade legacy session entry without retroactively repricing past tokens:
          // record current token watermark so all subsequent turns accrue by exact delta.
          session.tokens = {
            rawIn: snap.rawIn,
            out: snap.out,
            cacheRead: snap.cacheRead,
            cacheWrite: snap.cacheWrite,
            hasTotalIn: Boolean(snap.hasTotalIn),
          };
          session.ts = now;
          changed = true;
        } else {
          const step = calculateTokenDeltaCost(modelName, session.tokens, snap);
          if (step) {
            const prevTok = session.tokens;
            const nextTok = step.nextTokens;
            const tokensAdvanced =
              nextTok.rawIn !== prevTok.rawIn ||
              nextTok.out !== prevTok.out ||
              nextTok.cacheRead !== prevTok.cacheRead ||
              nextTok.cacheWrite !== prevTok.cacheWrite;
            if (step.deltaCost > 0) {
              session.total += step.deltaCost;
              changed = true;
            }
            if (tokensAdvanced) {
              session.tokens = nextTok;
              changed = true;
            }
          }
          session.ts = now;
        }
      }
    }
  }

  const sessions = Object.values(ledger.sessions);
  if (sessions.length === 0 && ledger.week.carry === 0) {
    return null;
  }

  if (changed || !isThrottled(ledgerPath, now)) {
    writeLedger(ledgerPath, ledger, now);
  }

  const sum = (pick) => sessions.reduce((total, s) => total + Math.max(0, s.total - pick(s)), 0);
  const activeSession = sessionId ? ledger.sessions[sessionId] : null;
  let sessionUsd = activeSession ? Math.max(0, activeSession.total - (activeSession.sessionBaseline ?? 0)) : null;
  if (sessionUsd !== null && Array.isArray(state?.transcriptTotals?.childIds) && state.transcriptTotals.childIds.length > 0) {
    let treeUsd = sessionUsd;
    for (const cid of state.transcriptTotals.childIds) {
      const childSess = ledger.sessions[cid];
      if (childSess) {
        treeUsd += Math.max(0, childSess.total - (childSess.sessionBaseline ?? 0));
      }
    }
    const reportedTotal = Number(state.transcriptTotals.costUsd);
    if (Number.isFinite(reportedTotal) && reportedTotal > treeUsd) {
      treeUsd = reportedTotal;
    }
    sessionUsd = treeUsd;
  }

  return {
    todayUsd: sum((s) => s.baseline),
    weekUsd: windowStart !== null ? ledger.week.carry + sum((s) => s.weekBaseline) : null,
    sessionUsd,
  };
}

module.exports = {
  getCostTotals,
  getDailyCostLedgerPath,
  DAILY_COST_WRITE_THROTTLE_MS,
  SESSION_MAX_AGE_MS,
  SEVEN_DAY_WINDOW_MS,
};
