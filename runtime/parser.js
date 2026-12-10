const fs = require('fs');
const path = require('path');
const os = require('os');
const { fileURLToPath } = require('url');
const { execFileSync } = require('child_process');
const {
  getAntigravityRoots,
  resolveSafeExecutable,
  resolveAntigravityPath,
} = require('./paths.js');
const { FIVE_HOUR_WINDOW_THRESHOLD_MS } = require('./quota/models.js');
const { getModelPricing } = require('./cost.js');

const HISTORY_CACHE_VERSION = 2;
const WORKSPACE_URIS_CACHE_VERSION = 1;
const WORKSPACE_URIS_CACHE_MAX = 200;

function getHomeDir() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

function getGeminiHome() {
  return path.join(getHomeDir(), '.gemini');
}

/**
 * Last-resort email source: the id_token in ~/.gemini/oauth_creds.json. This is
 * the Gemini-CLI credential file, NOT agy's active-account source — agy neither
 * refreshes it nor rewrites it on account switch, so it can name a stale
 * account. It is only used when the authoritative source (the userinfo email
 * cached against the live token) is unavailable (offline / first run).
 * Display-only: the JWT signature is NOT verified.
 * @returns {string|null}
 */
function getOauthCredsEmail() {
  try {
    const credsPath = path.join(getGeminiHome(), 'oauth_creds.json');
    if (!fs.existsSync(credsPath)) return null;

    const raw = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    if (!raw.id_token) return null;

    const parts = raw.id_token.split('.');
    if (parts.length !== 3) return null;

    // Base64url decode the payload section (index 1). Signature is NOT verified.
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (payload && payload.email) {
      return payload.email;
    }
  } catch {}
  return null;
}

/**
 * Fallback only: agy's account registry (~/.gemini/google_accounts.json `active`).
 * NOTE: agy does NOT rewrite this on account switch (verified — it lagged behind
 * a live switch), so it can be stale. Kept as a best-effort guess ranked below
 * the authoritative cached userinfo email.
 * @returns {string|null}
 */
function getActiveAccountFromRegistry() {
  try {
    const registryPath = path.join(getGeminiHome(), 'google_accounts.json');
    if (!fs.existsSync(registryPath)) return null;
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    if (registry && typeof registry.active === 'string' && registry.active.includes('@')) {
      return registry.active;
    }
  } catch {}
  return null;
}

/**
 * Resolves the email of agy's active account for display.
 *
 * agy resolves the signed-in account from the live OAuth access token at
 * runtime and never persists it, so no local file reliably names the active
 * account after a switch. The authoritative value is the userinfo email the
 * quota refresh caches against the current token; we read that first and fall
 * back to the account registry / oauth_creds id_token only when it is absent.
 * @param {Object} [options]
 * @returns {string|null}
 */
function getRealHomeDir() {
  try {
    const info = os.userInfo();
    if (info && info.homedir) return info.homedir;
  } catch {}
  return os.homedir();
}

function getActiveAccountEmail(options = {}) {
  try {
    const {
      preloadedToken = undefined,
      cacheSnapshot = undefined,
      skipCredentialSubprocess = false,
      tokenReader = undefined,
    } = options;
    const { readToken } = require('./quota/token.js');
    const { getCachedAccountEmail } = require('./quota/cache.js');
    let tok;
    if (preloadedToken !== undefined) {
      tok = preloadedToken;
    } else {
      const geminiHome = getGeminiHome();
      const isCustomHome = path.resolve(geminiHome) !== path.resolve(path.join(getRealHomeDir(), '.gemini'));
      const roots = isCustomHome
        ? [path.join(geminiHome, 'antigravity-cli')]
        : getAntigravityRoots();
      const reader = tokenReader || readToken;
      tok = reader({
        roots,
        skipKeychain: isCustomHome,
        skipWindowsCredential: skipCredentialSubprocess,
        skipLinuxKeyring: skipCredentialSubprocess,
      });
    }
    if (tok) {
      if (tok.email && tok.sourceFormat !== 'oauth-creds') return tok.email;
      const email = getCachedAccountEmail(tok, cacheSnapshot);
      if (email) return email;
      if (tok.email) return tok.email;
    }
  } catch {}
  return getActiveAccountFromRegistry() || getOauthCredsEmail();
}

/**
 * Falls back to the OS username when no OAuth credentials are available.
 * @returns {string}
 */
function getFallbackUsername() {
  try {
    const userInfo = os.userInfo();
    return userInfo.username || '';
  } catch {
    return '';
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isContextWindow(value) {
  return isObject(value) && (
    Object.hasOwn(value, 'total_input_tokens') ||
    Object.hasOwn(value, 'total_output_tokens') ||
    Object.hasOwn(value, 'context_window_size') ||
    Object.hasOwn(value, 'used_percentage') ||
    isObject(value.current_usage)
  );
}

function findContextWindow(value, depth = 0) {
  if (!isObject(value) || depth > 4) return null;
  if (isContextWindow(value.context_window)) return value.context_window;
  if (isContextWindow(value)) return value;

  for (const child of Object.values(value)) {
    const found = findContextWindow(child, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Parses the transcript log to count steps and get branch info.
 * Also scans local config / workspace metadata (memory files, rules count, MCPs, hooks).
 * @param {string} transcriptPath
 * @returns {Promise<SessionState>}
 */
function parseDurationToMs(durationStr) {
  let ms = 0;
  const segments = [...durationStr.matchAll(/(\d+)([hms])/g)];
  if (segments.length > 0) {
    for (const [, val, unit] of segments) {
      const n = parseInt(val, 10);
      if (unit === 'h') ms += n * 60 * 60 * 1000;
      else if (unit === 'm') ms += n * 60 * 1000;
      else if (unit === 's') ms += n * 1000;
    }
  } else {
    const val = parseInt(durationStr, 10);
    if (Number.isFinite(val)) {
      ms = val * 1000;
    }
  }
  return ms;
}

/**
 * Recursively searches an object tree for a key, up to maxDepth levels deep.
 * Safer than JSON.stringify + regex for extracting nested API error fields.
 * @param {unknown} obj
 * @param {string} key
 * @param {number} [maxDepth=6]
 * @returns {unknown}
 */
function deepFind(obj, key, maxDepth = 6) {
  if (!obj || typeof obj !== 'object' || maxDepth === 0) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const v of Object.values(obj)) {
    const found = deepFind(v, key, maxDepth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function lineMayContainContextWindow(line) {
  return (
    line.includes('context_window') ||
    line.includes('total_input_tokens') ||
    line.includes('total_output_tokens') ||
    line.includes('context_window_size') ||
    line.includes('used_percentage') ||
    line.includes('current_usage')
  );
}

function lineMayContainRateLimit(line) {
  return (
    line.includes('quotaResetDelay') ||
    line.includes('quotaResetTimeStamp') ||
    line.includes('RESOURCE_EXHAUSTED') ||
    line.includes('HTTP 429')
  );
}

function classifyTranscriptBucket(modelStr) {
  if (!modelStr || typeof modelStr !== 'string') return null;
  if (/image/i.test(modelStr)) return null;
  if (/argon/i.test(modelStr)) return 'argon';
  if (/claude|sonnet|opus|haiku|gpt/i.test(modelStr)) return 'claude';
  if (/gemini|\b(?:carbon|neon|hydrogen)\b/i.test(modelStr)) return 'google';
  return null;
}

function nonNegToken(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

function extractStepTokenUsage(entry, fallbackModel) {
  if (!entry || typeof entry !== 'object') return null;
  const isStepUsageEntry =
    entry.type === 'PLANNER_RESPONSE' ||
    entry.type === 'CHECKPOINT' ||
    (entry.source === 'MODEL' && !isContextWindow(entry) && !isContextWindow(entry.context_window));
  if (!isStepUsageEntry) return null;

  const inTok = nonNegToken(entry.input_tokens);
  const cacheReadTok = nonNegToken(entry.cache_read_tokens) ?? nonNegToken(entry.cache_read_input_tokens);
  const cacheWriteTok = nonNegToken(entry.cache_creation_tokens) ?? nonNegToken(entry.cache_creation_input_tokens);
  const outTok = nonNegToken(entry.output_tokens);

  if (inTok === null && cacheReadTok === null && cacheWriteTok === null && outTok === null) {
    return null;
  }

  const uncachedIn = inTok ?? 0;
  const cacheRead = cacheReadTok ?? 0;
  const cacheWrite = cacheWriteTok ?? 0;
  const out = outTok ?? 0;
  const model = (typeof entry.model === 'string' && entry.model.trim())
    ? entry.model.trim()
    : (fallbackModel || 'gemini-4-carbon');
  const pricing = getModelPricing(model);
  const costUsd = (
    (uncachedIn + cacheWrite) * pricing.input +
    cacheRead * pricing.cacheRead +
    out * pricing.output
  ) / 1_000_000;
  const ts = entry.created_at ? Date.parse(entry.created_at) : null;

  return {
    uncachedIn,
    cacheRead,
    cacheWrite,
    out,
    model,
    bucket: classifyTranscriptBucket(model),
    costUsd: Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0,
    ts: ts !== null && Number.isFinite(ts) ? ts : null,
  };
}

const TRANSCRIPT_PARSE_CACHE_MAX = 500;
const _transcriptParseCache = new Map();

function getCachedTranscriptParse(cacheKey) {
  return _transcriptParseCache.get(cacheKey) || null;
}

function setCachedTranscriptParse(cacheKey, value) {
  if (_transcriptParseCache.size >= TRANSCRIPT_PARSE_CACHE_MAX) {
    const oldestKey = _transcriptParseCache.keys().next().value;
    if (oldestKey !== undefined) _transcriptParseCache.delete(oldestKey);
  }
  _transcriptParseCache.set(cacheKey, value);
}

function extractChildIdsFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return [];
  if (entry.type !== 'GENERIC' && entry.type !== 'INVOKE_SUBAGENT') return [];
  if (typeof entry.content !== 'string' || !entry.content) return [];
  const content = entry.content;
  if (content.includes('Command exited with code')) return [];

  const isSubagentSpawn = content.includes('Created the following subagent');
  const isSwarmAdd = /"status"\s*:\s*"added"/.test(content);
  if (!isSubagentSpawn && !isSwarmAdd) return [];

  const ids = [];
  const re = /"conversation_?[iI]d"\s*:\s*"([0-9a-fA-F-]{8,})"/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    if (m[1]) ids.push(m[1]);
  }
  return ids;
}

function resolveBrainContext(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  const logsDir = path.dirname(transcriptPath);
  if (path.basename(logsDir) !== 'logs') return null;
  const sysDir = path.dirname(logsDir);
  if (path.basename(sysDir) !== '.system_generated') return null;
  const convDir = path.dirname(sysDir);
  const convId = path.basename(convDir);
  const brainDir = path.dirname(convDir);
  if (!convId || path.basename(brainDir) !== 'brain') return null;
  return { brainDir, convId };
}

function addStepToAccum(accum, stepUsage) {
  accum.stepsWithUsage += 1;
  accum.uncachedIn += stepUsage.uncachedIn;
  accum.cacheRead += stepUsage.cacheRead;
  accum.cacheWrite += stepUsage.cacheWrite;
  accum.out += stepUsage.out;
  accum.costUsd += stepUsage.costUsd;
  accum.steps.push(stepUsage);
  if (stepUsage.bucket) {
    if (!accum.byBucket[stepUsage.bucket]) {
      accum.byBucket[stepUsage.bucket] = {
        uncachedIn: 0,
        cacheRead: 0,
        cacheWrite: 0,
        out: 0,
        costUsd: 0,
      };
    }
    const b = accum.byBucket[stepUsage.bucket];
    b.uncachedIn += stepUsage.uncachedIn;
    b.cacheRead += stepUsage.cacheRead;
    b.cacheWrite += stepUsage.cacheWrite;
    b.out += stepUsage.out;
    b.costUsd += stepUsage.costUsd;
  }
}

function cloneOwnTotals(accum) {
  const byBucket = {};
  for (const [k, v] of Object.entries(accum.byBucket)) {
    byBucket[k] = { ...v };
  }
  return {
    stepsWithUsage: accum.stepsWithUsage,
    uncachedIn: accum.uncachedIn,
    cacheRead: accum.cacheRead,
    cacheWrite: accum.cacheWrite,
    out: accum.out,
    costUsd: accum.costUsd,
    byBucket,
    steps: accum.steps.slice(),
  };
}

function parseTranscriptUsageFile(transcriptFile, stat = null) {
  let fileStat = stat;
  if (!fileStat) {
    try {
      fileStat = fs.statSync(transcriptFile);
    } catch {
      return null;
    }
  }

  const cacheKey = `${transcriptFile}|${fileStat.mtimeMs}|${fileStat.size}`;
  const cached = getCachedTranscriptParse(cacheKey);
  if (cached) return cached;

  let raw;
  try {
    raw = fs.readFileSync(transcriptFile, 'utf8');
  } catch {
    return null;
  }

  let lastModel = '';
  let firstTs = null;
  let lastTs = fileStat.mtimeMs;
  let totalCostUsd = 0;
  const steps = [];
  const childIdSet = new Set();

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const mayHaveTokens = line.includes('tokens');
    const mayHaveSpawn = line.includes('Created the following subagent') || line.includes('"added"');
    if (!mayHaveTokens && !mayHaveSpawn && !line.includes('"model"')) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.model === 'string' && parsed.model.trim()) {
        lastModel = parsed.model.trim();
      }
      if (mayHaveSpawn) {
        for (const cid of extractChildIdsFromEntry(parsed)) {
          childIdSet.add(cid);
        }
      }
      if (mayHaveTokens) {
        const step = extractStepTokenUsage(parsed, lastModel);
        if (step) {
          totalCostUsd += step.costUsd;
          if (step.ts !== null) {
            if (firstTs === null || step.ts < firstTs) firstTs = step.ts;
            if (step.ts > lastTs) lastTs = step.ts;
          }
          steps.push(step);
        }
      }
    } catch {}
  }

  const result = {
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    firstTs: firstTs ?? fileStat.mtimeMs,
    lastTs,
    totalCostUsd,
    steps,
    childIds: Array.from(childIdSet),
  };
  setCachedTranscriptParse(cacheKey, result);
  return result;
}

/**
 * Incrementally scan `<rootDir>/brain/<convId>/.system_generated/logs/transcript.jsonl`,
 * re-reading only files modified at or after `minMtimeMs` whose `(mtimeMs, size)`
 * changed relative to `existingWatermarks`.
 *
 * @param {string} rootDir
 * @param {number} [minMtimeMs=0]
 * @param {Object<string, { mtimeMs?: number, size?: number }>|null} [existingWatermarks=null]
 * @returns {{ hasBrainDir: boolean, presentConvIds: Set<string>, changed: Array<{ convId: string, mtimeMs: number, size: number, firstTs: number, lastTs: number, totalCostUsd: number, steps: Array<Object> }> }}
 */
function scanBrainTranscriptsIncremental(rootDir, minMtimeMs = 0, existingWatermarks = null) {
  const presentConvIds = new Set();
  const changed = [];
  if (!rootDir || typeof rootDir !== 'string') {
    return { hasBrainDir: false, presentConvIds, changed };
  }
  const brainDir = path.join(rootDir, 'brain');
  let entries;
  try {
    if (!fs.existsSync(brainDir)) {
      return { hasBrainDir: false, presentConvIds, changed };
    }
    entries = fs.readdirSync(brainDir);
  } catch {
    return { hasBrainDir: false, presentConvIds, changed };
  }

  for (const convId of entries) {
    const transcriptFile = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    let stat;
    try {
      stat = fs.statSync(transcriptFile);
    } catch {
      continue;
    }
    presentConvIds.add(convId);
    if (minMtimeMs > 0 && stat.mtimeMs < minMtimeMs) continue;

    const prev = existingWatermarks && typeof existingWatermarks === 'object'
      ? existingWatermarks[convId]
      : null;
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
      continue;
    }

    const parsed = parseTranscriptUsageFile(transcriptFile, stat);
    if (!parsed || parsed.steps.length === 0) continue;

    changed.push({
      convId,
      mtimeMs: parsed.mtimeMs,
      size: parsed.size,
      firstTs: parsed.firstTs,
      lastTs: parsed.lastTs,
      totalCostUsd: parsed.totalCostUsd,
      steps: parsed.steps,
    });
  }

  return { hasBrainDir: true, presentConvIds, changed };
}

/**
 * Scan `<rootDir>/brain/<convId>/.system_generated/logs/transcript.jsonl` files
 * modified at or after `minMtimeMs` for one-time ledger migration / cold-start backfill.
 *
 * @param {string} rootDir
 * @param {number} [minMtimeMs=0]
 * @returns {Array<{ convId: string, mtimeMs: number, size: number, firstTs: number, lastTs: number, totalCostUsd: number, steps: Array<Object> }>}
 */
function scanBrainTranscriptSteps(rootDir, minMtimeMs = 0) {
  return scanBrainTranscriptsIncremental(rootDir, minMtimeMs, null).changed;
}

// Local Orchestrator model matcher kept in parser.js to preserve the
// parser -> renderer layer boundary (no runtime/renderer/* dependency here).
function isOrchestratorModelName(name) {
  return /(?:^|[^a-z0-9])orchestrator(?:$|[^a-z0-9])/i.test(String(name || '').trim());
}

function isOrchestratorModel(model, fallbackName = '') {
  if (typeof model === 'string') {
    if (model.trim()) return isOrchestratorModelName(model);
    return isOrchestratorModelName(fallbackName);
  }
  if (model && typeof model === 'object') {
    const displayName = typeof model.display_name === 'string' ? model.display_name.trim() : '';
    const modelId = typeof model.id === 'string' ? model.id.trim() : '';
    if (isOrchestratorModelName(displayName) || isOrchestratorModelName(modelId)) {
      return true;
    }
    if (!displayName && !modelId && fallbackName) {
      return isOrchestratorModelName(fallbackName);
    }
    return false;
  }
  return isOrchestratorModelName(fallbackName);
}

function extractOrchestratorConfig(settings) {
  const orch = settings?.orchestrator;
  if (!orch || typeof orch !== 'object' || Array.isArray(orch)) return null;
  const planner = typeof orch.planner === 'string' && orch.planner.trim() ? orch.planner.trim() : null;
  const executor = typeof orch.executor === 'string' && orch.executor.trim() ? orch.executor.trim() : null;
  return (planner || executor) ? { planner, executor } : null;
}

function readOrchestratorFromFile(settingsPath) {
  try {
    if (!settingsPath || !fs.existsSync(settingsPath)) return null;
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return extractOrchestratorConfig(settings);
  } catch {
    return null;
  }
}

/**
 * Resolve Orchestrator planner/executor model configuration.
 * Precedence: stdin `agyData.orchestrator` > workspace `.gemini/settings.json` > global `settings.json`.
 *
 * @param {string|null} cwd
 * @param {Object|null} [agyData=null]
 * @param {{ globalSettings?: Object|null }} [options={}]
 * @returns {{ planner: string|null, executor: string|null }|null}
 */
function getOrchestratorConfig(cwd, agyData = null, options = {}) {
  const fromStdin = extractOrchestratorConfig(agyData);
  let planner = fromStdin?.planner || null;
  let executor = fromStdin?.executor || null;

  if ((!planner || !executor) && cwd) {
    const localOrch = readOrchestratorFromFile(path.join(cwd, '.gemini', 'settings.json'));
    if (localOrch) {
      if (!planner && localOrch.planner) planner = localOrch.planner;
      if (!executor && localOrch.executor) executor = localOrch.executor;
    }
  }
  if (!planner || !executor) {
    const globalOrch = options && Object.hasOwn(options, 'globalSettings')
      ? extractOrchestratorConfig(options.globalSettings)
      : readOrchestratorFromFile(resolveAntigravityPath('settings.json'));
    if (globalOrch) {
      if (!planner && globalOrch.planner) planner = globalOrch.planner;
      if (!executor && globalOrch.executor) executor = globalOrch.executor;
    }
  }
  return (planner || executor) ? { planner, executor } : null;
}

/**
 * Pure parser for `git status --porcelain=v2 --branch` stdout.
 * Handles `\n` and `\r\n`, detached HEAD (`@<7-hex>` or `'HEAD'`), unborn HEAD
 * (`# branch.oid (initial)`), ahead/behind (`# branch.ab +N -M`), ordinary (`1`),
 * rename/copy (`2`), unmerged conflict (`u`), and untracked (`?`) entries.
 *
 * @param {string} output
 * @returns {{ branch: string|null, status: { staged: boolean, modified: boolean, untracked: boolean, ahead: number, behind: number }|null }}
 */
function parseGitStatusPorcelainV2(output) {
  if (typeof output !== 'string' || !output) {
    return { branch: null, status: null };
  }

  let branch = null;
  let oid = null;
  let ahead = 0;
  let behind = 0;
  let staged = false;
  let modified = false;
  let untracked = false;

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('# branch.head ')) {
      branch = rawLine.slice('# branch.head '.length).trim();
    } else if (rawLine.startsWith('# branch.oid ')) {
      oid = rawLine.slice('# branch.oid '.length).trim();
    } else if (rawLine.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+)\s+-(\d+)/.exec(rawLine);
      if (match) {
        ahead = parseInt(match[1], 10) || 0;
        behind = parseInt(match[2], 10) || 0;
      }
    } else if (rawLine.startsWith('1 ') || rawLine.startsWith('2 ') || rawLine.startsWith('u ')) {
      const x = rawLine[2];
      const y = rawLine[3];
      if (x && x !== '.' && x !== ' ') staged = true;
      if (y && y !== '.' && y !== ' ') modified = true;
    } else if (rawLine.startsWith('? ')) {
      untracked = true;
    }
  }

  if (branch === '(detached)') {
    branch = oid && /^[0-9a-f]{7,64}$/i.test(oid) ? `@${oid.slice(0, 7)}` : 'HEAD';
  }

  const normalizedBranch = branch || null;
  return {
    branch: normalizedBranch,
    status: normalizedBranch ? { staged, modified, untracked, ahead, behind } : null,
  };
}

/**
 * Resolve `.git` and common directory metadata without spawning a subprocess.
 * Respects `GIT_DIR` / `GIT_COMMON_DIR` when set; otherwise walks upward from
 * `path.resolve(cwd)` handling both standard `.git` directories and worktree /
 * submodule `.git` pointer files (`gitdir: ...`) plus `commondir`.
 *
 * @param {string} cwd
 * @returns {{ gitDir: string, commonDir: string }|null}
 */
function resolveGitRepoFast(cwd, options = {}) {
  const baseDir = path.resolve(cwd || process.cwd());
  const ignoreEnv = options?.ignoreEnv === true;
  const maxDepth = typeof options?.maxDepth === 'number' && Number.isFinite(options.maxDepth) && options.maxDepth >= 0
    ? Math.floor(options.maxDepth)
    : Infinity;
  const envGitDir = !ignoreEnv && typeof process.env.GIT_DIR === 'string' ? process.env.GIT_DIR.trim() : '';
  const envCommonDir = !ignoreEnv && typeof process.env.GIT_COMMON_DIR === 'string' ? process.env.GIT_COMMON_DIR.trim() : '';

  const resolveCommonDir = (gitDir) => {
    if (envCommonDir) {
      return path.isAbsolute(envCommonDir) ? envCommonDir : path.resolve(baseDir, envCommonDir);
    }
    try {
      const commonDirFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonDirFile)) {
        const raw = fs.readFileSync(commonDirFile, 'utf8').trim();
        if (raw) {
          return path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
        }
      }
    } catch {}
    return gitDir;
  };

  if (envGitDir) {
    const gitDir = path.isAbsolute(envGitDir) ? envGitDir : path.resolve(baseDir, envGitDir);
    try {
      if (fs.statSync(gitDir).isDirectory()) {
        return { gitDir, commonDir: resolveCommonDir(gitDir) };
      }
    } catch {}
    return null;
  }

  let dir = baseDir;
  let depth = 0;
  while (depth <= maxDepth) {
    const dotGit = path.join(dir, '.git');
    let stat = null;
    try {
      stat = fs.statSync(dotGit);
    } catch {}

    if (stat) {
      let gitDir = null;
      if (stat.isDirectory()) {
        gitDir = dotGit;
      } else if (stat.isFile()) {
        try {
          const content = fs.readFileSync(dotGit, 'utf8');
          const match = /^gitdir:\s*(.+)$/im.exec(content);
          if (match && match[1]) {
            const target = match[1].trim();
            const resolved = path.isAbsolute(target) ? target : path.resolve(dir, target);
            if (fs.statSync(resolved).isDirectory()) {
              gitDir = resolved;
            }
          }
        } catch {}
      }

      if (gitDir) {
        return { gitDir, commonDir: resolveCommonDir(gitDir) };
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    depth += 1;
  }

  return null;
}

/**
 * Read the current branch or detached OID directly from `<gitDir>/HEAD`
 * without spawning a git subprocess.
 *
 * @param {string} gitDir
 * @returns {string|null}
 */
function readGitHeadBranchFast(gitDir) {
  if (!gitDir) return null;
  try {
    const headPath = path.join(gitDir, 'HEAD');
    if (!fs.existsSync(headPath)) return null;
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (!head) return null;

    const refMatch = /^ref:\s*(.+)$/i.exec(head);
    if (refMatch && refMatch[1]) {
      const refTarget = refMatch[1].trim();
      if (!refTarget) return null;
      if (refTarget.startsWith('refs/heads/')) {
        return refTarget.slice('refs/heads/'.length) || null;
      }
      return refTarget;
    }

    if (/^[0-9a-f]{7,64}$/i.test(head)) {
      return `@${head.slice(0, 7)}`;
    }
  } catch {}
  return null;
}

function resolveConversationId(agyData) {
  if (typeof agyData?.conversation_id === 'string' && agyData.conversation_id.trim()) {
    return agyData.conversation_id.trim();
  }
  if (typeof agyData?.session_id === 'string' && agyData.session_id.trim()) {
    return agyData.session_id.trim();
  }
  return '';
}

function resolveMaxAddedDirs(value, fallback = 2) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function cleanRawDirArg(raw) {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    trimmed = trimmed.slice(1, -1).trim();
    if (!trimmed) return null;
  }

  if (!/^file:\/\//i.test(trimmed) && process.platform !== 'win32') {
    trimmed = trimmed.replace(/\\ /g, ' ');
  }
  return trimmed;
}

function isRelativeRawDirArg(raw) {
  const cleaned = cleanRawDirArg(raw);
  if (!cleaned) return false;
  if (/^file:\/\//i.test(cleaned)) return false;
  if (cleaned === '~' || /^~[\\/]/.test(cleaned)) return false;
  return !path.isAbsolute(cleaned);
}

function normalizeDirPath(raw, baseDir = null) {
  const cleaned = cleanRawDirArg(raw);
  if (!cleaned) return null;

  let fsPath = cleaned;
  if (/^file:\/\//i.test(cleaned)) {
    try {
      fsPath = fileURLToPath(cleaned);
    } catch {
      let stripped = cleaned.replace(/^file:\/\//i, '').replace(/^localhost(?=\/)/i, '');
      try {
        stripped = decodeURIComponent(stripped);
      } catch {}
      if (process.platform === 'win32' && /^\/[a-zA-Z]:[\\/]/.test(stripped)) {
        stripped = stripped.slice(1);
      }
      fsPath = stripped;
    }
  } else if (fsPath === '~') {
    fsPath = getHomeDir();
  } else if (/^~[\\/]/.test(fsPath)) {
    fsPath = path.join(getHomeDir(), fsPath.slice(2));
  }

  if (!path.isAbsolute(fsPath) && typeof baseDir === 'string' && baseDir.trim()) {
    return path.resolve(baseDir.trim(), fsPath);
  }
  return path.resolve(fsPath);
}

function canonicalDirKey(dirPath) {
  let resolved;
  try {
    const realpathFn = typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native
      : fs.realpathSync;
    resolved = realpathFn(dirPath);
  } catch {
    resolved = path.resolve(dirPath);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isExistingDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseAddDirCommand(display) {
  if (typeof display !== 'string') return null;
  const trimmed = display.trim();
  const match = /^\/add-dir(?:\s+(.+))?$/.exec(trimmed);
  if (!match || !match[1]) return null;
  const arg = match[1].trim();
  return arg || null;
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function statFileMeta(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function loadNodeSqliteQuietly(loader = () => require('node:sqlite')) {
  const origEmitWarning = process.emitWarning;
  if (typeof origEmitWarning === 'function') {
    process.emitWarning = function patchedEmitWarning(warning, ...args) {
      const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
      const type = typeof args[0] === 'string' ? args[0] : (args[0]?.type || warning?.name || '');
      if (/sqlite/i.test(String(msg)) && /ExperimentalWarning/i.test(`${type} ${msg}`)) {
        return;
      }
      return origEmitWarning.call(process, warning, ...args);
    };
  }
  try {
    const mod = loader();
    return mod && typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  } finally {
    if (typeof origEmitWarning === 'function') {
      process.emitWarning = origEmitWarning;
    }
  }
}

let _cachedDatabaseSync = undefined;
function getNodeSqliteDatabaseSync() {
  if (_cachedDatabaseSync !== undefined) return _cachedDatabaseSync;
  _cachedDatabaseSync = loadNodeSqliteQuietly();
  return _cachedDatabaseSync;
}

/**
 * Optional SQLite reader for `conversation_summaries.db` `workspace_uris`
 * (captures initial workspaces including `--add-dir` launch flags).
 * Caches per-conversation lookups by `(dbPath, size, mtimeMs, walSize, walMtimeMs)`
 * so repeated statusline ticks avoid loading `node:sqlite` or re-opening the DB.
 * Suppresses Node 22.5–23.x `ExperimentalWarning` on stderr and gracefully returns `[]`
 * on Node <22.5 where `node:sqlite` is unavailable.
 *
 * @param {string} conversationId
 * @param {{ DatabaseSync?: Function }} [options={}]
 * @returns {string[]}
 */
function readConversationWorkspaceUris(conversationId, options = {}) {
  if (!conversationId || typeof conversationId !== 'string') return [];
  const dbPath = resolveAntigravityPath('conversation_summaries.db');
  const dbMeta = statFileMeta(dbPath);
  if (!dbMeta) return [];

  const walMeta = statFileMeta(`${dbPath}-wal`);
  const walSize = walMeta ? walMeta.size : 0;
  const walMtimeMs = walMeta ? walMeta.mtimeMs : 0;
  const cachePath = resolveAntigravityPath(path.join('speed-cache', 'workspace-uris.v1.json'));

  let byConv = Object.create(null);
  try {
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (
      cached &&
      cached.v === WORKSPACE_URIS_CACHE_VERSION &&
      cached.dbPath === dbPath &&
      cached.size === dbMeta.size &&
      cached.mtimeMs === dbMeta.mtimeMs &&
      cached.walSize === walSize &&
      cached.walMtimeMs === walMtimeMs &&
      isObject(cached.byConv)
    ) {
      if (Object.hasOwn(cached.byConv, conversationId) && Array.isArray(cached.byConv[conversationId])) {
        return cached.byConv[conversationId];
      }
      byConv = Object.assign(Object.create(null), cached.byConv);
    }
  } catch {}

  const DatabaseSync = options?.DatabaseSync !== undefined
    ? options.DatabaseSync
    : getNodeSqliteDatabaseSync();
  if (typeof DatabaseSync !== 'function') return [];

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 100 });
    // Enforce busy timeout on Node 22.5-22.15 where constructor `timeout` option is ignored.
    if (typeof db.exec === 'function') {
      try { db.exec('PRAGMA busy_timeout = 100'); } catch {}
    }
    const row = db
      .prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?')
      .get(conversationId);
    let uris = [];
    if (row && typeof row.workspace_uris === 'string') {
      try {
        const parsed = JSON.parse(row.workspace_uris);
        if (Array.isArray(parsed)) {
          uris = parsed.filter(u => typeof u === 'string' && u.trim());
        }
      } catch {}
    }

    const keys = Object.keys(byConv);
    if (keys.length >= WORKSPACE_URIS_CACHE_MAX && !Object.hasOwn(byConv, conversationId)) {
      delete byConv[keys[0]];
    }
    byConv[conversationId] = uris;
    writeJsonAtomic(cachePath, {
      v: WORKSPACE_URIS_CACHE_VERSION,
      dbPath,
      size: dbMeta.size,
      mtimeMs: dbMeta.mtimeMs,
      walSize,
      walMtimeMs,
      byConv,
    });
    return uris;
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

/**
 * Pure-JS reader for runtime `/add-dir` slash commands logged in `history.jsonl`.
 * Cached by `(historyPath, size, mtimeMs)` under `speed-cache/` so repeated ticks
 * avoid re-scanning `history.jsonl`. Entries lacking `entry.workspace` with relative
 * paths are stored unresolved so caller `fallbackCwd` never poisons other conversations.
 *
 * @param {string} conversationId
 * @param {string|null} [fallbackCwd=null]
 * @returns {string[]}
 */
function readHistoryAddedDirs(conversationId, fallbackCwd = null) {
  if (!conversationId || typeof conversationId !== 'string') return [];
  const historyPath = resolveAntigravityPath('history.jsonl');
  const stat = statFileMeta(historyPath);
  if (!stat) return [];

  const cachePath = resolveAntigravityPath(path.join('speed-cache', 'history-added-dirs.v2.json'));
  let byConv = null;
  try {
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (
      cached &&
      cached.v === HISTORY_CACHE_VERSION &&
      cached.historyPath === historyPath &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      isObject(cached.byConv)
    ) {
      byConv = cached.byConv;
    }
  } catch {}

  if (!byConv) {
    byConv = Object.create(null);
    try {
      const content = fs.readFileSync(historyPath, 'utf8');
      for (const line of content.split('\n')) {
        if (!line || !line.includes('/add-dir')) continue;
        try {
          const entry = JSON.parse(line);
          if (!entry || entry.type !== 'slash_command') continue;
          const convId = typeof entry.conversationId === 'string' ? entry.conversationId.trim() : '';
          if (!convId) continue;
          const rawArg = parseAddDirCommand(entry.display);
          if (!rawArg) continue;

          const entryWorkspace = (typeof entry.workspace === 'string' && entry.workspace.trim())
            ? entry.workspace.trim()
            : null;
          const item = (!entryWorkspace && isRelativeRawDirArg(rawArg))
            ? { path: rawArg, relative: true }
            : { path: normalizeDirPath(rawArg, entryWorkspace), relative: false };
          if (!item.path) continue;

          if (!Object.hasOwn(byConv, convId)) byConv[convId] = [];
          if (!byConv[convId].some(existing => existing.path === item.path && existing.relative === item.relative)) {
            byConv[convId].push(item);
          }
        } catch {}
      }
      writeJsonAtomic(cachePath, {
        v: HISTORY_CACHE_VERSION,
        historyPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        byConv,
      });
    } catch {
      return [];
    }
  }

  const rawItems = Object.hasOwn(byConv, conversationId) && Array.isArray(byConv[conversationId])
    ? byConv[conversationId]
    : [];
  const seen = new Set();
  const dirs = [];
  for (const item of rawItems) {
    if (!item || typeof item.path !== 'string') continue;
    const resolved = item.relative
      ? normalizeDirPath(item.path, fallbackCwd)
      : item.path;
    if (!resolved || !isExistingDirectory(resolved)) continue;
    const key = canonicalDirKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(resolved);
  }
  return dirs;
}

/**
 * Resolve additional workspace directories added to the active session.
 * Priority:
 *   1. Native stdin fields (`workspace.added_dirs`, `additional_dirs`, `workspace_dirs`, `dirs`)
 *   2. Initial conversation snapshot in `conversation_summaries.db` (Node 22.5+, cached)
 *   3. Runtime `/add-dir` slash commands logged in `history.jsonl` (Node 20+, cross-platform)
 *
 * Filters non-existent / removed directories across all sources and deduplicates
 * canonically while excluding only `cwd` (preserving `project_dir` if distinct).
 *
 * @param {string} cwd
 * @param {Object|null} [agyData=null]
 * @returns {string[]}
 */
function getAddedDirs(cwd, agyData = null) {
  const candidates = [];
  const ws = agyData?.workspace;
  for (const list of [ws?.added_dirs, ws?.additional_dirs, ws?.workspace_dirs, ws?.dirs, agyData?.workspace_dirs]) {
    if (Array.isArray(list)) candidates.push(...list);
  }

  const conversationId = resolveConversationId(agyData);
  if (conversationId) {
    candidates.push(...readConversationWorkspaceUris(conversationId));
    candidates.push(...readHistoryAddedDirs(conversationId, cwd));
  }

  if (candidates.length === 0) return [];

  // Only exclude `cwd` (displayed as primary currentDir); do not hide
  // `workspace.project_dir` when it differs from `current_dir`.
  const seen = new Set();
  if (cwd) seen.add(canonicalDirKey(cwd));

  const added = [];
  for (const raw of candidates) {
    const normalized = normalizeDirPath(raw, cwd);
    if (!normalized || !isExistingDirectory(normalized)) continue;
    const key = canonicalDirKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(normalized);
  }
  return added;
}

/**
 * Fast zero-subprocess `.git/HEAD` reader for secondary workspace directories.
 * Walks upward without an artificial depth cap by default, ignores ambient `GIT_DIR`
 * so secondary workspaces stay isolated, and supports worktrees + SHA-256 OIDs.
 *
 * @param {string} startDir
 * @param {number} [maxDepth=Infinity]
 * @returns {string|null}
 */
function readGitBranchFast(startDir, maxDepth = Infinity) {
  if (!startDir || typeof startDir !== 'string') return null;
  const repo = resolveGitRepoFast(startDir, { ignoreEnv: true, maxDepth });
  return repo ? readGitHeadBranchFast(repo.gitDir) : null;
}

function configFileHasHooksPath(filePath) {
  if (!filePath) return false;
  try {
    if (!fs.existsSync(filePath)) return false;
    const content = fs.readFileSync(filePath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      if (/\bhooksPath\s*=/i.test(trimmed)) return true;
    }
  } catch {}
  return false;
}

/**
 * Check repo-local, worktree-local, and global git configs for `core.hooksPath`
 * so normal repositories avoid an extra `git rev-parse --git-path hooks` call.
 *
 * @param {string} commonDir
 * @param {string} [gitDir]
 * @returns {boolean}
 */
function hasCustomHooksPath(commonDir, gitDir) {
  const candidates = [];
  if (commonDir) candidates.push(path.join(commonDir, 'config'));
  if (gitDir) candidates.push(path.join(gitDir, 'config.worktree'));

  if (typeof process.env.GIT_CONFIG_GLOBAL === 'string') {
    const globalOverride = process.env.GIT_CONFIG_GLOBAL.trim();
    if (globalOverride) candidates.push(globalOverride);
  } else {
    const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
    if (home) candidates.push(path.join(home, '.gitconfig'));
    const xdgConfigHome = process.env.XDG_CONFIG_HOME || (home ? path.join(home, '.config') : '');
    if (xdgConfigHome) candidates.push(path.join(xdgConfigHome, 'git', 'config'));
  }

  for (const filePath of candidates) {
    if (configFileHasHooksPath(filePath)) return true;
  }
  return false;
}

function isNonGitVcsType(vcsType) {
  if (!vcsType) return false;
  if (typeof vcsType === 'string') {
    const normalized = vcsType.trim().toLowerCase();
    return Boolean(normalized && normalized !== 'git');
  }
  return vcsType !== 'git';
}

/**
 * Query Git branch and optional working-tree status while keeping a strict
 * subprocess budget:
 * - 0 subprocesses for non-git VCS (`vcsType !== 'git'`)
 * - 0 subprocesses outside Git repositories
 * - 0 subprocesses when `includeStatus` is false (reads `.git/HEAD` directly)
 * - At most 1 subprocess (`git --no-optional-locks status --porcelain=v2 --branch --untracked-files=normal`)
 *   when `includeStatus` is true, falling back to `.git/HEAD` on error/timeout.
 *
 * @param {string} cwd
 * @param {{ includeStatus?: boolean, vcsType?: string|null, timeoutMs?: number, execFileSync?: Function }} [opts]
 * @returns {{ branch: string|null, status: { staged: boolean, modified: boolean, untracked: boolean, ahead: number, behind: number }|null, gitPath: string|null, isGitRepo: boolean, repo?: { gitDir: string, commonDir: string } }}
 */
function getGitInfo(cwd, { includeStatus = true, vcsType = null, timeoutMs = 500, execFileSync: execFileSyncFn = execFileSync } = {}) {
  if (isNonGitVcsType(vcsType)) {
    return { branch: null, status: null, gitPath: null, isGitRepo: false };
  }

  const repo = resolveGitRepoFast(cwd);
  if (!repo) {
    return { branch: null, status: null, gitPath: null, isGitRepo: false };
  }

  if (!includeStatus) {
    return {
      branch: readGitHeadBranchFast(repo.gitDir),
      status: null,
      gitPath: null,
      isGitRepo: true,
      repo,
    };
  }

  let gitPath = null;
  try {
    gitPath = resolveSafeExecutable('git');
  } catch {}

  if (!gitPath) {
    return {
      branch: readGitHeadBranchFast(repo.gitDir),
      status: null,
      gitPath: null,
      isGitRepo: true,
      repo,
    };
  }

  try {
    const out = execFileSyncFn(
      gitPath,
      ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=normal'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        cwd,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      }
    );
    const parsed = parseGitStatusPorcelainV2(out);
    return {
      branch: parsed.branch || readGitHeadBranchFast(repo.gitDir),
      status: parsed.status,
      gitPath,
      isGitRepo: true,
      repo,
    };
  } catch {
    return {
      branch: readGitHeadBranchFast(repo.gitDir),
      status: null,
      gitPath,
      isGitRepo: true,
      repo,
    };
  }
}

async function getSessionState(transcriptPath, customCwd = null, options = {}) {
  let steps = 0;
  let branch = 'main';
  let gitPath = null;
  let usage;
  let maxHistoricalCache = 0;
  let imageExhausted = null;
  let totalApiDurationMs = 0;
  let lastStepTimeMs = null;
  let sessionStartedAt = null;
  let transcriptTotals = null;
  let lastModel = null;

  if (typeof transcriptPath === 'string' && transcriptPath) {
    try {
      const fileContent = fs.readFileSync(transcriptPath, 'utf8');
      let lastSeenModel = typeof options?.fallbackModel === 'string' ? options.fallbackModel : '';
      const accum = {
        stepsWithUsage: 0,
        uncachedIn: 0,
        cacheRead: 0,
        cacheWrite: 0,
        out: 0,
        costUsd: 0,
        lastTurn: null,
        byBucket: {},
        steps: [],
      };
      const directChildIds = new Set();
      for (const line of fileContent.split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.step_index > steps) {
            steps = entry.step_index;
          }
          if (typeof entry.model === 'string' && entry.model.trim()) {
            lastSeenModel = entry.model.trim();
            if (entry.type === 'PLANNER_RESPONSE') {
              lastModel = lastSeenModel;
            }
          }
          const entryTimeMs = entry.created_at ? Date.parse(entry.created_at) : null;
          if (entryTimeMs !== null && Number.isFinite(entryTimeMs)) {
            if (sessionStartedAt === null || entryTimeMs < sessionStartedAt) {
              sessionStartedAt = entryTimeMs;
            }
            if (entry.type === 'PLANNER_RESPONSE' && lastStepTimeMs !== null && entryTimeMs >= lastStepTimeMs) {
              totalApiDurationMs += (entryTimeMs - lastStepTimeMs);
            }
            lastStepTimeMs = entryTimeMs;
          }
          const spawned = extractChildIdsFromEntry(entry);
          for (const cid of spawned) {
            directChildIds.add(cid);
          }
          const stepUsage = extractStepTokenUsage(entry, lastSeenModel);
          if (stepUsage) {
            addStepToAccum(accum, stepUsage);
            accum.lastTurn = {
              input_tokens: stepUsage.uncachedIn,
              cache_read_input_tokens: stepUsage.cacheRead,
              cache_creation_input_tokens: stepUsage.cacheWrite,
              output_tokens: stepUsage.out,
            };
            if (stepUsage.cacheRead > maxHistoricalCache) {
              maxHistoricalCache = stepUsage.cacheRead;
            }
          }
          if (lineMayContainContextWindow(line)) {
            const contextWindow = findContextWindow(entry);
            if (contextWindow) {
              usage = contextWindow;
              const cacheReadVal = contextWindow.cache_read_input_tokens ||
                                   (contextWindow.current_usage && contextWindow.current_usage.cache_read_input_tokens) || 0;
              if (cacheReadVal > maxHistoricalCache) {
                maxHistoricalCache = cacheReadVal;
              }
            }
          }

          // Parse image model 429 rate limits.
          // Pre-filter raw line before structured inspection so normal transcript
          // lines pay zero tree-walk cost and numeric fields like step_index=429
          // never false-positive.
          if (lineMayContainRateLimit(line)) {
            const entryContent = typeof entry.content === 'string' ? entry.content : '';
            const delayVal = deepFind(entry, 'quotaResetDelay') ?? deepFind(entry, 'retryDelay');
            const tsVal = deepFind(entry, 'quotaResetTimeStamp');
            const statusVal = deepFind(entry, 'status');
            const isRateLimit = (
              delayVal !== undefined ||
              tsVal !== undefined ||
              statusVal === 'RESOURCE_EXHAUSTED' ||
              entryContent.includes('HTTP 429') ||
              entryContent.includes('RESOURCE_EXHAUSTED')
            );
            if (isRateLimit) {
              let delayMs = 0;
              let timestampMs = 0;

              if (typeof delayVal === 'string' && delayVal) {
                delayMs = parseDurationToMs(delayVal);
              }

              if (typeof tsVal === 'string' && tsVal) {
                const parsedTs = Date.parse(tsVal);
                if (Number.isFinite(parsedTs)) {
                  timestampMs = parsedTs;
                }
              }

              let resetTimeMs = 0;
              if (timestampMs > 0) {
                resetTimeMs = timestampMs;
              } else if (delayMs > 0) {
                const entryTime = entry.created_at ? new Date(entry.created_at).getTime() : Date.now();
                resetTimeMs = entryTime + delayMs;
              }

              if (resetTimeMs > Date.now()) {
                if (!imageExhausted || resetTimeMs > new Date(imageExhausted.resetTime).getTime()) {
                  imageExhausted = {
                    exhausted: true,
                    resetTime: new Date(resetTimeMs).toISOString()
                  };
                }
              }
            }
          }
        } catch {
          // Skip invalid JSON lines
        }
      }
      if (directChildIds.size > 0) {
        const brainCtx = resolveBrainContext(transcriptPath);
        if (brainCtx) {
          const ownSnapshot = cloneOwnTotals(accum);
          const visited = new Set([brainCtx.convId]);
          const queue = [];
          for (const cid of directChildIds) {
            if (!visited.has(cid)) {
              visited.add(cid);
              queue.push({ id: cid, depth: 1 });
            }
          }
          const discoveredChildren = [];
          const MAX_SUBAGENT_DEPTH = 5;
          while (queue.length > 0) {
            const { id, depth } = queue.shift();
            const childFile = path.join(brainCtx.brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
            const parsedChild = parseTranscriptUsageFile(childFile);
            if (!parsedChild) continue;
            discoveredChildren.push(id);
            for (const st of parsedChild.steps) {
              addStepToAccum(accum, st);
            }
            if (depth < MAX_SUBAGENT_DEPTH && Array.isArray(parsedChild.childIds)) {
              for (const grandChildId of parsedChild.childIds) {
                if (!visited.has(grandChildId)) {
                  visited.add(grandChildId);
                  queue.push({ id: grandChildId, depth: depth + 1 });
                }
              }
            }
          }
          if (discoveredChildren.length > 0) {
            accum.own = ownSnapshot;
            accum.childIds = discoveredChildren;
            accum.subagentCount = discoveredChildren.length;
          }
        }
      }
      if (accum.stepsWithUsage > 0) {
        transcriptTotals = accum;
      }
    } catch {
      // File might not exist yet
    }
  }

  const cwd = customCwd || process.cwd();
  const display = options?.config?.display || {};
  const vcsType = options?.agyData?.vcs?.type || null;
  const isNonGitVcs = isNonGitVcsType(vcsType);
  const showGitBranch = display.showGitBranch !== false;
  const showGitStatus = display.showGitStatus !== false;
  const execFileSyncFn = typeof options?.execFileSync === 'function' ? options.execFileSync : execFileSync;
  let gitStatus = null;
  let hooksDir = null;

  if (isNonGitVcs) {
    branch = null;
    gitStatus = null;
  } else {
    const info = getGitInfo(cwd, {
      includeStatus: showGitBranch && showGitStatus,
      vcsType,
      execFileSync: execFileSyncFn,
    });
    gitPath = info.gitPath;
    if (info.branch) branch = info.branch;
    gitStatus = info.status;

    if (info.repo) {
      hooksDir = path.join(info.repo.commonDir, 'hooks');
      if (hasCustomHooksPath(info.repo.commonDir, info.repo.gitDir)) {
        try {
          if (!gitPath) gitPath = resolveSafeExecutable('git');
          if (gitPath) {
            const hooksOut = execFileSyncFn(gitPath, ['rev-parse', '--git-path', 'hooks'], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
              cwd,
              timeout: 1000,
            });
            const resolvedHooks = String(hooksOut || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
            if (resolvedHooks) {
              hooksDir = path.isAbsolute(resolvedHooks)
                ? resolvedHooks
                : path.resolve(cwd, resolvedHooks);
            }
          }
        } catch {}
      }
    }
  }

  const normalizedCwd = cwd.replace(/\\/g, '/');
  const projectKey = normalizedCwd.replace(/:/g, '').replace(/\//g, '-');
  const projectMemoryDir = path.join(os.homedir(), '.claude', 'projects', projectKey, 'memory');

  // Detect memory files (AGENTS.md first).
  const memoryCandidates = [
    'AGENTS.md', 'agents.md',
    'GEMINI.md', 'gemini.md',
    'CLAUDE.md', 'claude.md',
    'MEMORY.md', 'memory.md',
  ];
  let memoryFile;
  try {
    const workspaceEntries = new Set(fs.readdirSync(cwd));
    for (const candidate of memoryCandidates) {
      if (workspaceEntries.has(candidate)) {
        memoryFile = candidate;
        break;
      }
    }
  } catch {}
  if (memoryFile === undefined) {
    for (const candidate of memoryCandidates) {
      if (fs.existsSync(path.join(cwd, candidate))) {
        memoryFile = candidate;
        break;
      }
    }
  }
  if (memoryFile === undefined) {
    const projectMemoryPath = path.join(projectMemoryDir, 'MEMORY.md');
    if (fs.existsSync(projectMemoryPath)) {
      memoryFile = 'MEMORY.md';
    }
  }

  // Count rules
  let rulesCount = 0;
  const ruleDirs = [
    path.join(cwd, '.claude', 'rules'),
    path.join(cwd, '.cursor', 'rules'),
    path.join(cwd, '.github', 'rules'),
    path.join(cwd, '.gemini', 'rules')
  ];
  for (const dir of ruleDirs) {
    if (fs.existsSync(dir)) {
      try {
        const files = fs.readdirSync(dir);
        rulesCount += files.filter(f => f.endsWith('.md')).length;
      } catch {}
    }
  }

  // Count git hooks
  let hooksCount = 0;
  if (hooksDir && fs.existsSync(hooksDir)) {
    try {
      const files = fs.readdirSync(hooksDir);
      const activeHooks = files.filter(f => {
        return !f.endsWith('.sample') &&
               !f.endsWith('.disabled') &&
               fs.statSync(path.join(hooksDir, f)).isFile();
      });
      hooksCount = activeHooks.length;
    } catch {}
  }

  // Count MCP servers (also retain parsed global settings for Orchestrator lookup)
  let mcpCount = 0;
  let globalSettings = null;
  try {
    const settingsPath = resolveAntigravityPath('settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        globalSettings = parsed;
      }
      const mcps = globalSettings?.mcpServers || globalSettings?.mcp;
      if (mcps && typeof mcps === 'object') {
        mcpCount += Object.keys(mcps).length;
      }
    }
  } catch {}
  try {
    const claudeConfigPath = process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')
      : path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    if (fs.existsSync(claudeConfigPath)) {
      const config = JSON.parse(fs.readFileSync(claudeConfigPath, 'utf8'));
      const mcps = config.mcpServers || config.mcp;
      if (mcps && typeof mcps === 'object') {
        mcpCount += Object.keys(mcps).length;
      }
    }
  } catch {}

  const username = options?.skipUsername
    ? ''
    : (getActiveAccountEmail(options) || getFallbackUsername());
  const currentDir = path.basename(cwd);
  const maxAddedDirs = resolveMaxAddedDirs(display.maxAddedDirs, 2);
  const addedDirs = display.showAddedDirs !== false && maxAddedDirs > 0 && options?.agyData
    ? getAddedDirs(cwd, options.agyData)
    : [];
  const addedDirBranches = {};
  if (addedDirs.length > 0 && display.showAddedDirBranches !== false) {
    for (const dir of addedDirs.slice(0, maxAddedDirs)) {
      const b = readGitBranchFast(dir);
      if (b) addedDirBranches[dir] = b;
    }
  }
  const state = {
    steps,
    branch,
    gitStatus,
    memoryFile,
    rulesCount,
    mcpCount,
    hooksCount,
    currentDir,
    cwd,
    addedDirs,
    addedDirBranches,
    username,
    maxHistoricalCache,
    transcriptPath,
    sessionStartedAt,
  };
  if (usage) state.usage = usage;
  if (transcriptTotals) state.transcriptTotals = transcriptTotals;
  if (imageExhausted) state.imageExhausted = imageExhausted;
  if (totalApiDurationMs > 0) state.totalApiDurationMs = totalApiDurationMs;
  if (lastModel) state.lastModel = lastModel;

  const showOrchestratorModels = display.showOrchestratorModels !== false;
  if (showOrchestratorModels && isOrchestratorModel(options?.agyData?.model, options?.fallbackModel || '')) {
    const orchestrator = getOrchestratorConfig(cwd, options?.agyData || null, { globalSettings });
    if (orchestrator) state.orchestrator = orchestrator;
  }
  return state;
}

/**
 * Parses the stdin JSON data provided by agy.
 * @param {string} jsonStr
 * @returns {Object|null}
 */
function parseAgyInput(jsonStr) {
  try {
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function parseQuotaBucketEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawResetTime = typeof entry.reset_time === 'string' ? entry.reset_time.trim() : null;
  const parsedResetMs = rawResetTime ? Date.parse(rawResetTime) : Number.NaN;
  const isMalformedReset = rawResetTime !== null && !Number.isFinite(parsedResetMs);
  if (isMalformedReset) return null;

  // Go/Protobuf unset timestamps serialize as "1970-01-01T00:00:00Z" or "0001-01-01T00:00:00Z" (epoch <= 0).
  // Treat zero-epoch values as omitted reset_time so they never poison valid model reset countdowns.
  const hasValidResetTime = Boolean(rawResetTime && parsedResetMs > 0);
  const rawFraction = entry.remaining_fraction;
  const hasNumericFraction = typeof rawFraction === 'number' && Number.isFinite(rawFraction);

  // Reject empty or malformed entries so they never overwrite valid cached
  // quota with 0%. Proto3 may omit a default 0 remaining_fraction, which is
  // only accepted when a valid positive reset_time is present.
  if (!hasNumericFraction && !hasValidResetTime) return null;

  let remainingFraction = hasNumericFraction ? rawFraction : 0;
  if (remainingFraction < 0) remainingFraction = 0;
  if (remainingFraction > 1) remainingFraction = 1;

  return {
    remainingFraction,
    resetTime: hasValidResetTime ? rawResetTime : undefined,
  };
}

function classifyStdinBucketKey(key, entry) {
  const lower = String(key || '').toLowerCase();
  let provider = null;
  if (lower.includes('argon')) provider = 'argon';
  else if (lower.startsWith('gemini-')) provider = 'google';
  else if (lower.startsWith('3p-')) provider = 'claude';
  if (!provider) return null;

  let winType = null;
  if (lower.includes('weekly')) winType = 'weekly';
  else if (lower.includes('5h') || lower.includes('fivehour')) winType = 'fiveHour';
  else if (typeof entry?.reset_in_seconds === 'number' && Number.isFinite(entry.reset_in_seconds) && entry.reset_in_seconds > 0) {
    winType = entry.reset_in_seconds * 1000 < FIVE_HOUR_WINDOW_THRESHOLD_MS ? 'fiveHour' : 'weekly';
  } else {
    // Bare bucket key (e.g. 'gemini-4-argon') defaults to weekly unless reset_in_seconds says 5h.
    winType = 'weekly';
  }
  return { provider, winType };
}

/**
 * Parses agy stdin `quota` map into internal providerQuota structure.
 * Supports gemini-5h, gemini-weekly, 3p-5h, 3p-weekly, argon-5h, argon-weekly,
 * and gemini-4-argon* bucket keys. Validates/clamps remaining_fraction ([0, 1])
 * and reset_time.
 * @param {Object} quotaObj
 * @returns {Object|null}
 */
function parseAgyQuota(quotaObj) {
  if (!quotaObj || typeof quotaObj !== 'object') return null;
  const result = {};

  for (const [key, entry] of Object.entries(quotaObj)) {
    const classified = classifyStdinBucketKey(key, entry);
    if (!classified) continue;
    const parsed = parseQuotaBucketEntry(entry);
    if (!parsed) continue;

    const { provider, winType } = classified;
    if (!result[provider]) result[provider] = {};
    const existing = result[provider][winType];
    if (!existing || parsed.remainingFraction < existing.remainingFraction) {
      result[provider][winType] = parsed;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

module.exports = {
  getSessionState,
  getActiveAccountEmail,
  resolveConversationId,
  getAddedDirs,
  readConversationWorkspaceUris,
  loadNodeSqliteQuietly,
  readHistoryAddedDirs,
  parseAddDirCommand,
  normalizeDirPath,
  readGitBranchFast,
  writeJsonAtomic,
  isOrchestratorModelName,
  isOrchestratorModel,
  getOrchestratorConfig,
  getGitInfo,
  parseGitStatusPorcelainV2,
  resolveGitRepoFast,
  readGitHeadBranchFast,
  hasCustomHooksPath,
  parseAgyInput,
  parseAgyQuota,
  scanBrainTranscriptSteps,
  scanBrainTranscriptsIncremental,
  extractChildIdsFromEntry,
};
