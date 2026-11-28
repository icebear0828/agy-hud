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

const DAILY_COST_WRITE_THROTTLE_MS = 30_000;
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const WEEK_RESET_JITTER_MS = 30 * 60 * 1000;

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
        ...(tokens ? { tokens } : {}),
      };
    }
    const week = isObject(raw.week) ? raw.week : {};
    return {
      date: raw.date,
      sessions,
      week: {
        start: (isAmount(week.start) && week.start > 0) ? week.start : null,
        carry: isAmount(week.carry) ? week.carry : 0,
      },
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
  const ledgerPath = getDailyCostLedgerPath(deps.rootDir());
  const stored = readLedger(ledgerPath);
  const ledger = stored ?? { date: today, sessions: {}, week: { start: now, carry: 0 } };
  let changed = stored === null;

  // Sessions unseen for a day leave the ledger, but their spend stays inside the week.
  for (const [id, session] of Object.entries(ledger.sessions)) {
    if (now - session.ts > SESSION_MAX_AGE_MS) {
      ledger.week.carry += Math.max(0, session.total - session.weekBaseline);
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

  if (windowStart !== null && ledger.week.start + WEEK_RESET_JITTER_MS < windowStart) {
    for (const session of Object.values(ledger.sessions)) {
      session.weekBaseline = session.total;
    }
    ledger.week = { start: now, carry: 0 };
    changed = true;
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

  return {
    todayUsd: sum((s) => s.baseline),
    weekUsd: windowStart !== null ? ledger.week.carry + sum((s) => s.weekBaseline) : null,
    sessionUsd: activeSession ? Math.max(0, activeSession.total - (activeSession.sessionBaseline ?? 0)) : null,
  };
}

module.exports = {
  getCostTotals,
  getDailyCostLedgerPath,
  DAILY_COST_WRITE_THROTTLE_MS,
  SESSION_MAX_AGE_MS,
  SEVEN_DAY_WINDOW_MS,
};
