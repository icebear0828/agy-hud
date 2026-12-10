import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const previousDataDir = process.env.AGY_HUD_DATA_DIR;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-test-parser-'));
process.env.AGY_HUD_DATA_DIR = testDataDir;

const require = createRequire(import.meta.url);
const {
  getSessionState,
  getActiveAccountEmail,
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
  parseAgyQuota,
} = require('../../runtime/parser.js');

process.on('exit', () => {
  try {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  } catch {}
  if (previousDataDir === undefined) delete process.env.AGY_HUD_DATA_DIR;
  else process.env.AGY_HUD_DATA_DIR = previousDataDir;
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..', '..');

// Env vars that hijack `git` subprocesses regardless of cwd. The git pre-push
// hook environment sets GIT_DIR/GIT_WORK_TREE for its own use; without
// scrubbing them, the parser's spawned `git rev-parse` returns the host
// repo's hooks path instead of the test's fixture, then writeFileSync of
// fixture data lands in the real .git/hooks/ — silent pollution.
const GIT_ENV_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];

function withScrubbedGitEnv(fn) {
  const saved = {};
  for (const key of GIT_ENV_VARS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const restore = () => {
    for (const key of GIT_ENV_VARS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

function scrubbedGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of GIT_ENV_VARS) delete env[key];
  return env;
}

test('getSessionState should initialize state properly even for missing files', async () => {
  assert.strictEqual(typeof getSessionState, 'function');
  const state = await getSessionState('missing-transcript-nonexistent.jsonl');
  assert.strictEqual(state.currentDir, path.basename(process.cwd()));
});

test('getSessionState reads the highest transcript step index', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-steps-'));
  try {
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 1 }),
      'not-json',
      JSON.stringify({ step_index: 4 }),
      JSON.stringify({ step_index: 2 }),
      '',
    ].join('\n'));

    const state = await getSessionState(transcriptPath);

    assert.equal(state.steps, 4);
    assert.equal(typeof state.branch, 'string');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState detects workspace config metadata correctly', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-metadata-'));
  const originalCwd = process.cwd;
  process.cwd = () => tempDir;

  try { await withScrubbedGitEnv(async () => {
    // 1. Create CLAUDE.md
    fs.writeFileSync(path.join(tempDir, 'CLAUDE.md'), '# rules');

    // 2. Create rules folders and md files
    const ruleDir = path.join(tempDir, '.claude', 'rules');
    fs.mkdirSync(ruleDir, { recursive: true });
    fs.writeFileSync(path.join(ruleDir, 'rule1.md'), 'content');
    fs.writeFileSync(path.join(ruleDir, 'rule2.md'), 'content');

    // 3. Create active git hooks
    const hooksDir = path.join(tempDir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'pre-commit'), 'hook content');
    fs.writeFileSync(path.join(hooksDir, 'pre-push.sample'), 'sample hook content');

    const state = await getSessionState('missing-transcript.jsonl');

    assert.equal(state.memoryFile, 'CLAUDE.md');
    assert.equal(state.rulesCount, 2);
    assert.equal(state.hooksCount, 1);
  }); } finally {
    process.cwd = originalCwd;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState prioritizes AGENTS.md over GEMINI.md and CLAUDE.md', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-agents-priority-'));
  const originalCwd = process.cwd;
  process.cwd = () => tempDir;

  try { await withScrubbedGitEnv(async () => {
    fs.writeFileSync(path.join(tempDir, 'AGENTS.md'), '# Agents');
    fs.writeFileSync(path.join(tempDir, 'GEMINI.md'), '# Gemini');
    fs.writeFileSync(path.join(tempDir, 'CLAUDE.md'), '# Claude');

    const state = await getSessionState('missing-transcript.jsonl');

    assert.equal(state.memoryFile, 'AGENTS.md');
  }); } finally {
    process.cwd = originalCwd;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState detects lowercase agents.md', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-agents-lowercase-'));
  const originalCwd = process.cwd;
  process.cwd = () => tempDir;

  try { await withScrubbedGitEnv(async () => {
    fs.writeFileSync(path.join(tempDir, 'agents.md'), '# agents');

    const state = await getSessionState('missing-transcript.jsonl');

    assert.equal(state.memoryFile, 'agents.md');
  }); } finally {
    process.cwd = originalCwd;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState captures context window token usage from transcript lines', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-usage-'));
  try {
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 1 }),
      JSON.stringify({
        step_index: 2,
        context_window: {
          total_input_tokens: 138206000,
          total_output_tokens: 202000,
          current_usage: {
            input_tokens: 6000,
            cache_read_input_tokens: 138200000
          }
        }
      }),
      '',
    ].join('\n'));

    const state = await getSessionState(transcriptPath);

    assert.equal(state.transcriptPath, transcriptPath);
    assert.equal(state.usage.total_input_tokens, 138206000);
    assert.equal(state.usage.total_output_tokens, 202000);
    assert.equal(state.usage.current_usage.input_tokens, 6000);
    assert.equal(state.usage.current_usage.cache_read_input_tokens, 138200000);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState accumulates totalApiDurationMs from PLANNER_RESPONSE steps', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-timing-'));
  try {
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-10-08T10:00:00Z' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-10-08T10:00:05Z' }), // 5000ms
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-10-08T10:00:08Z' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-10-08T10:00:11Z' }), // 3000ms
      '',
    ].join('\n'));

    const state = await getSessionState(transcriptPath);
    assert.equal(state.totalApiDurationMs, 8000);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState aggregates cumulative transcriptTotals across PLANNER_RESPONSE and CHECKPOINT steps', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-totals-'));
  try {
    const { getModelPricing } = await import('../../runtime/cost.js');
    const carbonRate = getModelPricing('gemini-4-carbon-high');
    const neonRate = getModelPricing('gemini-4-neon-xhigh');

    const transcriptPath = path.join(tempDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-28T10:00:00Z' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T10:00:05Z',
        model: 'gemini-4-carbon-high',
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 1_000,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T10:01:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5_000,
        cache_read_tokens: 90_000,
        output_tokens: 2_000,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-11-28T10:02:00Z',
        input_tokens: 2_000,
        cache_read_tokens: 95_000,
        output_tokens: 500,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-28T10:03:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1_500,
        cache_read_tokens: 20_000,
        output_tokens: 800,
      }),
      '',
    ].join('\n'));

    const state = await getSessionState(transcriptPath);
    assert.ok(state.transcriptTotals, 'state.transcriptTotals must be populated');
    assert.equal(state.transcriptTotals.stepsWithUsage, 4);
    assert.equal(state.transcriptTotals.uncachedIn, 18_500);
    assert.equal(state.transcriptTotals.cacheRead, 205_000);
    assert.equal(state.transcriptTotals.out, 4_300);

    const expectedCost =
      (10_000 * carbonRate.input + 0 * carbonRate.cacheRead + 1_000 * carbonRate.output) / 1e6 +
      ((5_000 + 2_000 + 1_500) * neonRate.input + (90_000 + 95_000 + 20_000) * neonRate.cacheRead + (2_000 + 500 + 800) * neonRate.output) / 1e6;
    assert.equal(state.transcriptTotals.costUsd.toFixed(6), expectedCost.toFixed(6));

    assert.deepEqual(state.transcriptTotals.lastTurn, {
      input_tokens: 1_500,
      cache_read_input_tokens: 20_000,
      cache_creation_input_tokens: 0,
      output_tokens: 800,
    });
    assert.ok(state.transcriptTotals.byBucket.google.costUsd > 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState reads project memory from HOME without counting memory docs as rules', () => {
  const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-home-workspace-')));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-home-'));
  const normalizedCwd = workspaceDir.replace(/\\/g, '/');
  const projectKey = normalizedCwd.replace(/:/g, '').replace(/\//g, '-');
  const projectMemoryDir = path.join(homeDir, '.claude', 'projects', projectKey, 'memory');
  const ruleDir = path.join(workspaceDir, '.claude', 'rules');

  try {
    fs.mkdirSync(projectMemoryDir, { recursive: true });
    fs.writeFileSync(path.join(projectMemoryDir, 'MEMORY.md'), '# memory');
    fs.writeFileSync(path.join(projectMemoryDir, 'feedback.md'), '# feedback');
    fs.mkdirSync(ruleDir, { recursive: true });
    fs.writeFileSync(path.join(ruleDir, 'rule.md'), '# rule');

    const script = `
      process.chdir(${JSON.stringify(workspaceDir)});
      const { getSessionState } = require(${JSON.stringify(path.join(projectRoot, 'runtime', 'parser.js'))});
      getSessionState('missing-transcript.jsonl')
        .then(state => process.stdout.write(JSON.stringify(state)));
    `;

    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;

    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });

    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.memoryFile, 'MEMORY.md');
    assert.equal(parsed.rulesCount, 1);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('getSessionState counts git hooks from subdirectories', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-hooks-'));
  const nestedDir = path.join(repoDir, 'nested');
  const env = scrubbedGitEnv();

  try {
    const init = spawnSync('git', ['init'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    assert.equal(init.status, 0, init.stderr);

    const hooksPathResult = spawnSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    assert.equal(hooksPathResult.status, 0, hooksPathResult.stderr);
    const hooksDir = path.resolve(repoDir, hooksPathResult.stdout.trim());
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'pre-commit'), 'hook');
    fs.writeFileSync(path.join(hooksDir, 'pre-push.sample'), 'sample');

    fs.mkdirSync(nestedDir, { recursive: true });
    const script = `
      process.chdir(${JSON.stringify(nestedDir)});
      const { getSessionState } = require(${JSON.stringify(path.join(projectRoot, 'runtime', 'parser.js'))});
      getSessionState('missing-transcript.jsonl')
        .then(state => process.stdout.write(JSON.stringify(state)));
    `;

    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });

    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.hooksCount, 1);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getSessionState falls back outside git repositories without stderr noise', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-non-git-'));
  const script = `
    const { getSessionState } = require(${JSON.stringify(path.join(projectRoot, 'runtime', 'parser.js'))});
    getSessionState('missing-transcript.jsonl')
      .then(state => process.stdout.write(JSON.stringify(state)));
  `;

  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;

  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: tempDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });

  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.steps, 0);
  assert.equal(parsed.branch, 'main');
});

test('getSessionState resolves username from id_token in oauth_creds.json', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-username-'));
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = tempDir;
  process.env.USERPROFILE = tempDir;

  try {
    const geminiDir = path.join(tempDir, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });

    // Mock an ID token with an email claim: shetterelland@gmail.com
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    const payload = Buffer.from(JSON.stringify({ email: 'shetterelland@gmail.com' })).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    const signature = 'dummy-sig';
    const mockIdToken = `${header}.${payload}.${signature}`;

    fs.writeFileSync(path.join(geminiDir, 'oauth_creds.json'), JSON.stringify({
      id_token: mockIdToken
    }));

    const state = await getSessionState('missing-transcript-nonexistent.jsonl');
    assert.strictEqual(state.username, 'shetterelland@gmail.com');
  } finally {
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState falls back to OS username if oauth_creds.json is invalid or missing', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-username-fallback-'));
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = tempDir;
  process.env.USERPROFILE = tempDir;

  try {
    const state = await getSessionState('missing-transcript-nonexistent.jsonl');
    assert.strictEqual(typeof state.username, 'string');
    assert.ok(state.username.length > 0);
    assert.strictEqual(state.username, os.userInfo().username);
  } finally {
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64')
  .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const mockIdToken = (payload) => `${b64url({ alg: 'RS256' })}.${b64url(payload)}.dummy-sig`;

const withTempHome = async (fn) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-account-'));
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = tempDir;
  process.env.USERPROFILE = tempDir;
  const geminiDir = path.join(tempDir, '.gemini');
  fs.mkdirSync(geminiDir, { recursive: true });
  try {
    return await fn(geminiDir);
  } finally {
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};

test('getSessionState prefers google_accounts.json active over the oauth_creds id_token', async () => {
  await withTempHome(async (geminiDir) => {
    // Authoritative active account differs from the stale oauth_creds email.
    fs.writeFileSync(path.join(geminiDir, 'google_accounts.json'), JSON.stringify({
      active: 'active-user@gmail.com',
      old: ['stale-user@gmail.com']
    }));
    fs.writeFileSync(path.join(geminiDir, 'oauth_creds.json'), JSON.stringify({
      id_token: mockIdToken({ email: 'stale-user@gmail.com' })
    }));
    const state = await getSessionState('missing-transcript-nonexistent.jsonl');
    assert.strictEqual(state.username, 'active-user@gmail.com');
  });
});

test('getSessionState prefers live active token email over stale google_accounts.json', async () => {
  await withTempHome(async (geminiDir) => {
    // google_accounts.json has stale user, but active antigravity token has live user.
    fs.writeFileSync(path.join(geminiDir, 'google_accounts.json'), JSON.stringify({
      active: 'stale-user@gmail.com',
      old: []
    }));
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'antigravity-oauth-token'), JSON.stringify({
      token: {
        access_token: 'live-access-token',
        expiry: '2026-10-30T20:00:00Z',
      },
      id_token: mockIdToken({ email: 'live-user@gmail.com' }),
    }));
    const state = await getSessionState('missing-transcript-nonexistent.jsonl');
    assert.strictEqual(state.username, 'live-user@gmail.com');
  });
});

test('getSessionState returns the oauth_creds email even when the id_token is expired', async () => {
  // Real-world state: oauth_creds is the Gemini-CLI file agy never refreshes, so
  // its id_token is routinely expired while the email is still the right account.
  await withTempHome(async (geminiDir) => {
    fs.writeFileSync(path.join(geminiDir, 'oauth_creds.json'), JSON.stringify({
      id_token: mockIdToken({ email: 'shetterelland@gmail.com', exp: Math.floor((Date.now() - 10000) / 1000) }),
      expiry_date: Date.now() - 10000
    }));
    const state = await getSessionState('missing-transcript-nonexistent.jsonl');
    assert.strictEqual(state.username, 'shetterelland@gmail.com');
  });
});

test('getSessionState falls back to oauth_creds email when google_accounts.json is malformed', async () => {
  await withTempHome(async (geminiDir) => {
    fs.writeFileSync(path.join(geminiDir, 'google_accounts.json'), JSON.stringify({ active: null }));
    fs.writeFileSync(path.join(geminiDir, 'oauth_creds.json'), JSON.stringify({
      id_token: mockIdToken({ email: 'shetterelland@gmail.com' })
    }));
    const state = await getSessionState('missing-transcript-nonexistent.jsonl');
    assert.strictEqual(state.username, 'shetterelland@gmail.com');
  });
});

test('getSessionState parses image rate limit 429 errors from transcript', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-ratelimit-'));
  try {
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');

    // entry1: quotaResetDelay in structured error object
    const entry1 = {
      step_index: 1,
      created_at: new Date(Date.now() - 5000).toISOString(),
      content: 'RESOURCE_EXHAUSTED',
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: [{ quotaResetDelay: '3h14m20s' }]
      }
    };

    // entry2: quotaResetTimeStamp in structured error object (should win — further in future)
    const future4h = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
    const entry2 = {
      step_index: 2,
      created_at: new Date(Date.now() - 1000).toISOString(),
      content: 'RESOURCE_EXHAUSTED',
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: [{ quotaResetTimeStamp: future4h }]
      }
    };

    fs.writeFileSync(transcriptPath, [
      JSON.stringify(entry1),
      JSON.stringify(entry2),
      ''
    ].join('\n'));

    const state = await getSessionState(transcriptPath);

    assert.ok(state.imageExhausted);
    assert.strictEqual(state.imageExhausted.exhausted, true);
    // Should prefer the later timestamp (4h) over the earlier delay (3h14m)
    const resetTime = new Date(state.imageExhausted.resetTime).getTime();
    assert.ok(resetTime > Date.now() + 3.9 * 3600 * 1000);
    assert.ok(resetTime < Date.now() + 4.1 * 3600 * 1000);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState does NOT false-positive on entries that only contain "429" as a number', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-no-fp-'));
  try {
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');

    // step_index happens to be 429, token count is 429 — must NOT set imageExhausted
    const entry = {
      step_index: 429,
      context_window: { total_input_tokens: 429, total_output_tokens: 100, used_percentage: 1 }
    };

    fs.writeFileSync(transcriptPath, JSON.stringify(entry) + '\n');
    const state = await getSessionState(transcriptPath);
    assert.strictEqual(state.imageExhausted, undefined);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState accepts an explicit cwd and resolves metadata from that directory', async () => {
  const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-workspace-'));
  try {
    fs.writeFileSync(path.join(tempWorkspace, 'AGENTS.md'), '# Agents');
    const rulesDir = path.join(tempWorkspace, '.claude', 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(path.join(rulesDir, 'rule.md'), 'rule content');

    const state = await getSessionState('missing-transcript.jsonl', tempWorkspace);
    assert.equal(state.currentDir, path.basename(tempWorkspace));
    assert.equal(state.memoryFile, 'AGENTS.md');
    assert.equal(state.rulesCount, 1);
  } finally {
    fs.rmSync(tempWorkspace, { recursive: true, force: true });
  }
});

test('parseAgyQuota parses stdin quota objects into providerQuota structure', () => {
  const stdinQuota = {
    'gemini-5h': {
      remaining_fraction: 0.9495,
      reset_time: '2026-09-04T23:36:33Z',
      reset_in_seconds: 17380,
    },
    'gemini-weekly': {
      remaining_fraction: 0.8252,
      reset_time: '2026-09-10T22:02:44Z',
      reset_in_seconds: 530151,
    },
    '3p-5h': {
      remaining_fraction: 1,
      reset_time: '2026-09-04T23:44:15Z',
      reset_in_seconds: 17842,
    },
    '3p-weekly': {
      remaining_fraction: 1,
      reset_time: '2026-09-11T18:44:15Z',
      reset_in_seconds: 604642,
    },
  };

  const parsed = parseAgyQuota(stdinQuota);
  assert.ok(parsed);
  assert.equal(parsed.google.fiveHour.remainingFraction, 0.9495);
  assert.equal(parsed.google.fiveHour.resetTime, '2026-09-04T23:36:33Z');
  assert.equal(parsed.google.weekly.remainingFraction, 0.8252);
  assert.equal(parsed.google.weekly.resetTime, '2026-09-10T22:02:44Z');
  assert.equal(parsed.claude.fiveHour.remainingFraction, 1);
  assert.equal(parsed.claude.weekly.remainingFraction, 1);
});

test('parseAgyQuota returns null for missing or invalid quota', () => {
  assert.equal(parseAgyQuota(null), null);
  assert.equal(parseAgyQuota({}), null);
  assert.equal(parseAgyQuota('invalid'), null);
  assert.equal(parseAgyQuota({ 'gemini-5h': {} }), null);
  assert.equal(parseAgyQuota({ 'gemini-5h': { remaining_fraction: 0.5, reset_time: 'not-a-date' } }), null);
});

test('parseAgyQuota supports Argon keys, clamps fractions, and handles Proto3 omitted zero', () => {
  const parsed = parseAgyQuota({
    'argon-5h': { remaining_fraction: 1.4, reset_time: '2026-12-01T10:00:00Z' },
    'argon-weekly': { remaining_fraction: -0.2, reset_time: '2026-12-07T10:00:00Z' },
    'gemini-4-argon-weekly': { remaining_fraction: 0.45, reset_time: '2026-12-07T10:00:00Z' },
    'gemini-5h': { reset_time: '2026-12-01T10:00:00Z' }, // Proto3 omitted 0 with valid reset_time
  });

  assert.ok(parsed);
  assert.equal(parsed.argon.fiveHour.remainingFraction, 1);
  assert.equal(parsed.argon.weekly.remainingFraction, 0, 'clamped -0.2 -> 0 is lower than 0.45');
  assert.equal(parsed.google.fiveHour.remainingFraction, 0);
  assert.equal(parsed.google.fiveHour.resetTime, '2026-12-01T10:00:00Z');
});

test('parseAgyQuota treats Go/Protobuf zero timestamps (1970-01-01 / 0001-01-01) as omitted resetTime', () => {
  const parsed = parseAgyQuota({
    '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    '3p-weekly': { remaining_fraction: 1, reset_time: '0001-01-01T00:00:00Z' },
    'gemini-5h': { reset_time: '1970-01-01T00:00:00Z' }, // omitted fraction + zero timestamp -> invalid/empty, must reject
  });

  assert.ok(parsed);
  assert.equal(parsed.claude.fiveHour.remainingFraction, 1);
  assert.equal(parsed.claude.fiveHour.resetTime, undefined, '1970-01-01T00:00:00Z must not be kept as an expired resetTime');
  assert.equal(parsed.claude.weekly.remainingFraction, 1);
  assert.equal(parsed.claude.weekly.resetTime, undefined);
  assert.equal(parsed.google, undefined, 'omitted fraction with zero-epoch reset_time must not fabricate 0% quota');
});

test('getSessionState decodes oauth_creds.json base64url id_token containing - and _', async () => {
  await withTempHome(async (geminiDir) => {
    const payloadObj = {
      email: 'url-safe@example.com',
      pad: '>>>???>>>???\u00fb\u00ff',
    };
    const encodedPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    assert.ok(encodedPayload.includes('-') && encodedPayload.includes('_'));
    const token = `eyJhbGciOiJSUzI1NiJ9.${encodedPayload}.sig`;

    fs.writeFileSync(path.join(geminiDir, 'oauth_creds.json'), JSON.stringify({ id_token: token }));
    const state = await getSessionState('missing-transcript.jsonl');
    assert.equal(state.username, 'url-safe@example.com');
  });
});

test('getSessionState captures sessionStartedAt, handles skipUsername, and passes preloadedToken', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-started-'));
  try {
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-10-08T10:05:00Z' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-10-08T10:05:04Z' }),
      JSON.stringify({ step_index: 0, type: 'INIT', created_at: '2026-10-08T10:00:00Z' }),
      '',
    ].join('\n'));

    const state = await getSessionState(transcriptPath, tempDir, { skipUsername: true });
    assert.equal(state.sessionStartedAt, Date.parse('2026-10-08T10:00:00Z'));
    assert.equal(state.username, '');

    const stateEmpty = await getSessionState(null, tempDir, {
      preloadedToken: { accessToken: 't', sourceFormat: 'macos-keychain', email: 'preloaded@example.com' },
    });
    assert.equal(stateEmpty.sessionStartedAt, null);
    assert.equal(stateEmpty.username, 'preloaded@example.com');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getActiveAccountEmail passes skipWindowsCredential and skipLinuxKeyring when skipCredentialSubprocess is true', () => {
  let receivedOpts = null;
  const email = getActiveAccountEmail({
    skipCredentialSubprocess: true,
    tokenReader: (opts) => {
      receivedOpts = opts;
      return { accessToken: 'tok', sourceFormat: 'antigravity-cli', email: 'fast@example.com' };
    },
  });
  assert.equal(email, 'fast@example.com');
  assert.equal(receivedOpts.skipWindowsCredential, true);
  assert.equal(receivedOpts.skipLinuxKeyring, true);
  assert.deepEqual(receivedOpts.roots, [testDataDir], 'must preserve getAntigravityRoots() when HOME is not overridden');
});

test('getSessionState handles large transcripts and detects structured RESOURCE_EXHAUSTED without content string', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-large-'));
  try {
    const transcriptPath = path.join(tempDir, 'transcript.jsonl');
    const lines = [];
    for (let i = 1; i <= 2000; i += 1) {
      lines.push(JSON.stringify({ step_index: i, type: 'GENERIC', message: 'normal log line ' + i }));
    }
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    lines.push(JSON.stringify({
      step_index: 2001,
      created_at: new Date().toISOString(),
      error: {
        status: 'RESOURCE_EXHAUSTED',
        details: [{ quotaResetTimeStamp: futureReset }],
      },
    }));
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n');

    const state = await getSessionState(transcriptPath, tempDir, { skipUsername: true });
    assert.equal(state.steps, 2001);
    assert.equal(state.imageExhausted?.exhausted, true);
    assert.equal(state.imageExhausted?.resetTime, futureReset);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getSessionState recursively aggregates swarm, invoke_subagent, and depth-2 child transcripts without polluting lastTurn or matching shell output', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-parser-subagents-'));
  try {
    const { getModelPricing } = await import('../../runtime/cost.js');
    const neonRate = getModelPricing('gemini-4-neon-xhigh');

    const brainDir = path.join(tempDir, 'brain');
    const writeTranscript = (convId, entries) => {
      const dir = path.join(brainDir, convId, '.system_generated', 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'transcript.jsonl');
      fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
      return file;
    };

    const parentId = '11111111-1111-1111-1111-111111111111';
    const swarmChildId = '22222222-2222-2222-2222-222222222222';
    const subagentChildId = '33333333-3333-3333-3333-333333333333';
    const depth2ChildId = '44444444-4444-4444-4444-444444444444';
    const decoyShellId = '55555555-5555-5555-5555-555555555555';

    const parentPath = writeTranscript(parentId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:00:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 10_000,
        cache_read_tokens: 50_000,
        output_tokens: 1_000,
      },
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:00:05Z',
        content: `Created At: 2026-12-09T19:00:05-08:00\n{"status":"added","name":"live-core","model":"gemini-4-neon-xhigh","conversation_id":"${swarmChildId}"}`,
      },
      {
        step_index: 3,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:00:06Z',
        content: `Created At: 2026-12-09T19:00:06-08:00\nCreated the following subagent:\n{\n  "conversationId":  "${subagentChildId}"\n}`,
      },
      // Shell command output mentioning a decoy conversation_id must NOT be treated as a child!
      {
        step_index: 4,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:00:07Z',
        content: `Command exited with code 0.\n\nCommand output:\n{"status":"added","conversation_id":"${decoyShellId}"}`,
      },
    ]);

    writeTranscript(swarmChildId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:01:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 20_000,
        cache_read_tokens: 100_000,
        output_tokens: 2_000,
      },
    ]);

    writeTranscript(subagentChildId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:02:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 30_000,
        cache_read_tokens: 200_000,
        output_tokens: 3_000,
      },
      // Depth-2 child (e.g. /boost DeepCoderWorker or swarm helper)
      {
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:02:10Z',
        content: `Created the following subagents:\n{\n  "conversationId": "${depth2ChildId}"\n}`,
      },
    ]);

    writeTranscript(depth2ChildId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:03:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 40_000,
        cache_read_tokens: 300_000,
        output_tokens: 4_000,
      },
    ]);

    writeTranscript(decoyShellId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-10T03:04:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 999_000,
        cache_read_tokens: 0,
        output_tokens: 999_000,
      },
    ]);

    const state = await getSessionState(parentPath, tempDir, { skipUsername: true });
    assert.ok(state.transcriptTotals);
    // Total across parent (10k/50k/1k) + swarm (20k/100k/2k) + subagent (30k/200k/3k) + depth2 (40k/300k/4k)
    assert.equal(state.transcriptTotals.uncachedIn, 100_000);
    assert.equal(state.transcriptTotals.cacheRead, 650_000);
    assert.equal(state.transcriptTotals.out, 10_000);
    assert.equal(state.transcriptTotals.subagentCount, 3);
    assert.deepEqual([...state.transcriptTotals.childIds].sort(), [swarmChildId, subagentChildId, depth2ChildId].sort());

    const expectedTotalCost = (100_000 * neonRate.input + 650_000 * neonRate.cacheRead + 10_000 * neonRate.output) / 1e6;
    const expectedOwnCost = (10_000 * neonRate.input + 50_000 * neonRate.cacheRead + 1_000 * neonRate.output) / 1e6;
    assert.equal(state.transcriptTotals.costUsd.toFixed(6), expectedTotalCost.toFixed(6));
    assert.equal(state.transcriptTotals.own.costUsd.toFixed(6), expectedOwnCost.toFixed(6));
    assert.equal(state.transcriptTotals.own.uncachedIn, 10_000);

    // lastTurn must stay the parent's own last turn (NOT overwritten by child!)
    assert.deepEqual(state.transcriptTotals.lastTurn, {
      input_tokens: 10_000,
      cache_read_input_tokens: 50_000,
      cache_creation_input_tokens: 0,
      output_tokens: 1_000,
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('parseGitStatusPorcelainV2 parses clean, dirty, ahead/behind, detached, unborn, rename, conflict, and CRLF output', () => {
  // Empty / non-string
  assert.deepEqual(parseGitStatusPorcelainV2(''), { branch: null, status: null });
  assert.deepEqual(parseGitStatusPorcelainV2(null), { branch: null, status: null });

  // Clean repo
  const clean = parseGitStatusPorcelainV2([
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +0 -0',
    '',
  ].join('\n'));
  assert.deepEqual(clean, {
    branch: 'main',
    status: { staged: false, modified: false, untracked: false, ahead: 0, behind: 0 },
  });

  // Staged, modified, untracked, ahead/behind with Windows CRLF
  const dirtyCrlf = parseGitStatusPorcelainV2([
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head feat/git-status',
    '# branch.upstream origin/feat/git-status',
    '# branch.ab +2 -1',
    '1 A. N... 000000 100644 100644 0000000000000000000000000000000000000000 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 staged.txt',
    '1 .M N... 100644 100644 100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 mod.txt',
    '? untracked.txt',
  ].join('\r\n'));
  assert.deepEqual(dirtyCrlf, {
    branch: 'feat/git-status',
    status: { staged: true, modified: true, untracked: true, ahead: 2, behind: 1 },
  });

  // Detached HEAD with SHA-1 OID
  const detachedSha1 = parseGitStatusPorcelainV2([
    '# branch.oid deadbeef1234567890abcdef1234567890abcdef',
    '# branch.head (detached)',
  ].join('\n'));
  assert.deepEqual(detachedSha1, {
    branch: '@deadbee',
    status: { staged: false, modified: false, untracked: false, ahead: 0, behind: 0 },
  });

  // Detached HEAD with SHA-256 OID
  const detachedSha256 = parseGitStatusPorcelainV2([
    '# branch.oid 1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
    '# branch.head (detached)',
  ].join('\n'));
  assert.equal(detachedSha256.branch, '@1234567');

  // Detached HEAD without valid OID (e.g. (initial))
  const detachedInitial = parseGitStatusPorcelainV2([
    '# branch.oid (initial)',
    '# branch.head (detached)',
  ].join('\n'));
  assert.equal(detachedInitial.branch, 'HEAD');

  // Unborn HEAD (fresh git init, no commits yet)
  const unborn = parseGitStatusPorcelainV2([
    '# branch.oid (initial)',
    '# branch.head main',
    '? README.md',
  ].join('\n'));
  assert.deepEqual(unborn, {
    branch: 'main',
    status: { staged: false, modified: false, untracked: true, ahead: 0, behind: 0 },
  });

  // Rename entry (2 R.)
  const rename = parseGitStatusPorcelainV2([
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head main',
    '2 R. N... 100644 100644 100644 0123456789abcdef0123456789abcdef01234567 0123456789abcdef0123456789abcdef01234567 R100 new.txt\told.txt',
  ].join('\n'));
  assert.deepEqual(rename.status, { staged: true, modified: false, untracked: false, ahead: 0, behind: 0 });

  // Unmerged conflict entry (u UU)
  const conflict = parseGitStatusPorcelainV2([
    '# branch.oid 0123456789abcdef0123456789abcdef01234567',
    '# branch.head main',
    'u UU N... 100644 100644 100644 100644 0123456789abcdef0123456789abcdef01234567 0123456789abcdef0123456789abcdef01234567 0123456789abcdef0123456789abcdef01234567 conflict.txt',
  ].join('\n'));
  assert.deepEqual(conflict.status, { staged: true, modified: true, untracked: false, ahead: 0, behind: 0 });
});

test('getGitInfo handles real temp Git repos (unborn, clean, dirty, ahead/behind bare remote, detached, includeStatus:false, non-git, vcsType, timeout fallback)', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-git-info-'));
  const nonGitDir = path.join(baseDir, 'non-git');
  const bareRemote = path.join(baseDir, 'remote.git');
  const repoDir = path.join(baseDir, 'repo');
  const peerDir = path.join(baseDir, 'peer');
  const fakeGitDir = path.join(baseDir, 'fake-git');
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const env = scrubbedGitEnv({
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });

  const runGit = (cwd, args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', env });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  try {
    withScrubbedGitEnv(() => {
      // 1. Non-git VCS skips git completely (0 subprocesses)
      let spawnCount = 0;
      const countingExec = (...args) => {
        spawnCount += 1;
        return require('child_process').execFileSync(...args);
      };

      const skippedVcs = getGitInfo(repoDir, { includeStatus: true, vcsType: 'jj', execFileSync: countingExec });
      assert.deepEqual(skippedVcs, { branch: null, status: null, gitPath: null, isGitRepo: false });
      assert.equal(spawnCount, 0);

      // 2. Non-git directory skips git completely (0 subprocesses)
      const nonGit = getGitInfo(nonGitDir, { includeStatus: true, execFileSync: countingExec });
      assert.deepEqual(nonGit, { branch: null, status: null, gitPath: null, isGitRepo: false });
      assert.equal(spawnCount, 0);

      // 3. Unborn HEAD (fresh git init -b main, no commits yet)
      runGit(repoDir, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n');
      const unborn = getGitInfo(repoDir, { includeStatus: true, execFileSync: countingExec });
      assert.equal(unborn.isGitRepo, true);
      assert.equal(unborn.branch, 'main');
      assert.deepEqual(unborn.status, { staged: false, modified: false, untracked: true, ahead: 0, behind: 0 });
      assert.equal(spawnCount, 1);

      // 4. Clean repo after initial commit
      runGit(repoDir, ['add', 'a.txt']);
      runGit(repoDir, ['commit', '-m', 'init']);
      spawnCount = 0;
      const clean = getGitInfo(repoDir, { includeStatus: true, execFileSync: countingExec });
      assert.equal(clean.isGitRepo, true);
      assert.equal(clean.branch, 'main');
      assert.deepEqual(clean.status, { staged: false, modified: false, untracked: false, ahead: 0, behind: 0 });
      assert.equal(spawnCount, 1);

      // 5. includeStatus: false reads .git/HEAD directly with 0 subprocesses
      spawnCount = 0;
      const branchOnly = getGitInfo(repoDir, { includeStatus: false, execFileSync: countingExec });
      assert.equal(branchOnly.isGitRepo, true);
      assert.equal(branchOnly.branch, 'main');
      assert.equal(branchOnly.status, null);
      assert.equal(branchOnly.gitPath, null);
      assert.ok(branchOnly.repo?.gitDir);
      assert.equal(spawnCount, 0);

      // 6. Staged + modified + untracked
      fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new\n');
      fs.writeFileSync(path.join(repoDir, 'b.txt'), 'staged\n');
      runGit(repoDir, ['add', 'b.txt']);
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v2\n');

      const dirty = getGitInfo(repoDir, { includeStatus: true });
      assert.equal(dirty.branch, 'main');
      assert.equal(dirty.status.staged, true);
      assert.equal(dirty.status.modified, true);
      assert.equal(dirty.status.untracked, true);

      // Clean working tree before remote ahead/behind setup
      runGit(repoDir, ['checkout', '--', 'a.txt']);
      runGit(repoDir, ['reset', 'HEAD', 'b.txt']);
      fs.unlinkSync(path.join(repoDir, 'b.txt'));
      fs.unlinkSync(path.join(repoDir, 'untracked.txt'));

      // 7. Ahead/behind against a real local bare remote (+2 ahead, -1 behind)
      runGit(baseDir, ['init', '--bare', bareRemote]);
      runGit(repoDir, ['remote', 'add', 'origin', bareRemote]);
      runGit(repoDir, ['push', '-u', 'origin', 'main']);

      runGit(baseDir, ['clone', bareRemote, peerDir]);
      runGit(peerDir, ['checkout', 'main']);
      fs.writeFileSync(path.join(peerDir, 'remote.txt'), 'from remote\n');
      runGit(peerDir, ['add', 'remote.txt']);
      runGit(peerDir, ['commit', '-m', 'remote commit']);
      runGit(peerDir, ['push', 'origin', 'main']);

      fs.writeFileSync(path.join(repoDir, 'local1.txt'), 'c1\n');
      runGit(repoDir, ['add', 'local1.txt']);
      runGit(repoDir, ['commit', '-m', 'local 1']);
      fs.writeFileSync(path.join(repoDir, 'local2.txt'), 'c2\n');
      runGit(repoDir, ['add', 'local2.txt']);
      runGit(repoDir, ['commit', '-m', 'local 2']);
      runGit(repoDir, ['fetch', 'origin']);

      const diverged = getGitInfo(repoDir, { includeStatus: true });
      assert.equal(diverged.branch, 'main');
      assert.deepEqual(diverged.status, { staged: false, modified: false, untracked: false, ahead: 2, behind: 1 });

      // 8. Simulated timeout falls back to fast .git/HEAD reader without a second subprocess
      let timeoutCalls = 0;
      const timedOut = getGitInfo(repoDir, {
        includeStatus: true,
        execFileSync: () => {
          timeoutCalls += 1;
          const err = new Error('ETIMEDOUT');
          err.code = 'ETIMEDOUT';
          throw err;
        },
      });
      assert.equal(timeoutCalls, 1);
      assert.equal(timedOut.isGitRepo, true);
      assert.equal(timedOut.branch, 'main');
      assert.equal(timedOut.status, null);

      // 9. Detached HEAD (both status and includeStatus: false)
      const oid = runGit(repoDir, ['rev-parse', '--short=7', 'HEAD']);
      runGit(repoDir, ['checkout', '--detach', 'HEAD']);
      const detached = getGitInfo(repoDir, { includeStatus: true });
      assert.equal(detached.branch, `@${oid}`);
      spawnCount = 0;
      const detachedFast = getGitInfo(repoDir, { includeStatus: false, execFileSync: countingExec });
      assert.equal(detachedFast.branch, `@${oid}`);
      assert.equal(detachedFast.status, null);
      assert.equal(spawnCount, 0);

      // 10. Fake .git fixture directory with HEAD but invalid repo falls back cleanly
      fs.mkdirSync(path.join(fakeGitDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(fakeGitDir, '.git', 'HEAD'), 'ref: refs/heads/feat/fixture\n');
      const fakeInfo = getGitInfo(fakeGitDir, { includeStatus: true });
      assert.equal(fakeInfo.branch, 'feat/fixture');
      assert.equal(fakeInfo.status, null);
    });
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('getSessionState skips git for non-git VCS, keeps single-call budget in normal/worktree repos, and supports custom core.hooksPath', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-session-git-'));
  const repoDir = path.join(baseDir, 'repo');
  const worktreeDir = path.join(baseDir, 'wt');
  const emptyGlobalConfig = path.join(baseDir, 'empty.gitconfig');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(emptyGlobalConfig, '');

  const env = scrubbedGitEnv({
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: emptyGlobalConfig,
  });

  const runGit = (cwd, args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', env });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  const prevGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = emptyGlobalConfig;

  try {
    await withScrubbedGitEnv(async () => {
      runGit(repoDir, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(repoDir, 'file.txt'), 'hello\n');
      runGit(repoDir, ['add', 'file.txt']);
      runGit(repoDir, ['commit', '-m', 'init']);

      // Add one active hook + one sample in .git/hooks
      const defaultHooks = path.join(repoDir, '.git', 'hooks');
      fs.mkdirSync(defaultHooks, { recursive: true });
      fs.writeFileSync(path.join(defaultHooks, 'pre-commit'), '#!/bin/sh\n');
      fs.writeFileSync(path.join(defaultHooks, 'post-commit.sample'), '#!/bin/sh\n');

      // 1. Non-git VCS (e.g. jj colocated repo) skips git completely (0 subprocesses)
      let calls = 0;
      const countingExec = (...args) => {
        calls += 1;
        return require('child_process').execFileSync(...args);
      };
      const jjState = await getSessionState('missing-transcript.jsonl', repoDir, {
        skipUsername: true,
        agyData: { vcs: { type: 'jj' } },
        execFileSync: countingExec,
      });
      assert.equal(jjState.branch, null);
      assert.equal(jjState.gitStatus, null);
      assert.equal(jjState.hooksCount, 0);
      assert.equal(calls, 0);

      // 2. Normal git repo with showGitStatus: true runs exactly 1 git subprocess (status only, hooks resolved from commonDir)
      fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'u\n');
      calls = 0;
      const normalState = await getSessionState('missing-transcript.jsonl', repoDir, {
        skipUsername: true,
        config: { display: { showGitBranch: true, showGitStatus: true } },
        execFileSync: countingExec,
      });
      assert.equal(normalState.branch, 'main');
      assert.equal(normalState.gitStatus?.untracked, true);
      assert.equal(normalState.hooksCount, 1);
      assert.equal(calls, 1);

      // 3. Normal git repo with showGitStatus: false runs 0 git subprocesses
      calls = 0;
      const noStatusState = await getSessionState('missing-transcript.jsonl', repoDir, {
        skipUsername: true,
        config: { display: { showGitBranch: true, showGitStatus: false } },
        execFileSync: countingExec,
      });
      assert.equal(noStatusState.branch, 'main');
      assert.equal(noStatusState.gitStatus, null);
      assert.equal(noStatusState.hooksCount, 1);
      assert.equal(calls, 0);

      // 4. Worktree resolves branch, status, and shared commonDir hooks with exactly 1 git subprocess
      runGit(repoDir, ['worktree', 'add', '-b', 'feat/wt', worktreeDir]);
      fs.writeFileSync(path.join(worktreeDir, 'file.txt'), 'modified in worktree\n');
      calls = 0;
      const wtState = await getSessionState('missing-transcript.jsonl', worktreeDir, {
        skipUsername: true,
        config: { display: { showGitBranch: true, showGitStatus: true } },
        execFileSync: countingExec,
      });
      assert.equal(wtState.branch, 'feat/wt');
      assert.equal(wtState.gitStatus?.modified, true);
      assert.equal(wtState.hooksCount, 1);
      assert.equal(calls, 1);

      // 5. Custom core.hooksPath falls back to git rev-parse --git-path hooks
      const customHooksDir = path.join(repoDir, '.githooks');
      fs.mkdirSync(customHooksDir, { recursive: true });
      fs.writeFileSync(path.join(customHooksDir, 'pre-commit'), '#!/bin/sh\n');
      fs.writeFileSync(path.join(customHooksDir, 'pre-push'), '#!/bin/sh\n');
      runGit(repoDir, ['config', 'core.hooksPath', '.githooks']);
      const customHooksState = await getSessionState('missing-transcript.jsonl', repoDir, {
        skipUsername: true,
        config: { display: { showGitBranch: true, showGitStatus: true } },
      });
      assert.equal(customHooksState.hooksCount, 2);
    });
  } finally {
    if (prevGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobalConfig;
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('resolveGitRepoFast, readGitHeadBranchFast, and hasCustomHooksPath handle env overrides, non-heads refs, worktree configs, and comments', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-git-fast-helpers-'));
  const fakeGit = path.join(baseDir, 'custom-git-dir');
  const fakeCommon = path.join(baseDir, 'custom-common-dir');
  const globalCfg = path.join(baseDir, 'global.gitconfig');
  fs.mkdirSync(fakeGit, { recursive: true });
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.writeFileSync(globalCfg, '# hooksPath = /ignored-comment\n; hooksPath = /ignored-semicolon\n');

  const prevGitDir = process.env.GIT_DIR;
  const prevCommonDir = process.env.GIT_COMMON_DIR;
  const prevGlobalCfg = process.env.GIT_CONFIG_GLOBAL;

  try {
    // 1. GIT_DIR / GIT_COMMON_DIR env overrides
    process.env.GIT_DIR = fakeGit;
    process.env.GIT_COMMON_DIR = fakeCommon;
    assert.deepEqual(resolveGitRepoFast(baseDir), { gitDir: fakeGit, commonDir: fakeCommon });

    // 2. readGitHeadBranchFast: refs/heads, non-heads ref, SHA-1, SHA-256, missing
    assert.equal(readGitHeadBranchFast(fakeGit), null);
    fs.writeFileSync(path.join(fakeGit, 'HEAD'), 'ref: refs/heads/feat/nested/branch\r\n');
    assert.equal(readGitHeadBranchFast(fakeGit), 'feat/nested/branch');
    fs.writeFileSync(path.join(fakeGit, 'HEAD'), 'ref: refs/tags/v1.0.0\n');
    assert.equal(readGitHeadBranchFast(fakeGit), 'refs/tags/v1.0.0');
    fs.writeFileSync(path.join(fakeGit, 'HEAD'), 'abcdef1234567890abcdef1234567890abcdef12\n');
    assert.equal(readGitHeadBranchFast(fakeGit), '@abcdef1');
    fs.writeFileSync(path.join(fakeGit, 'HEAD'), '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n');
    assert.equal(readGitHeadBranchFast(fakeGit), '@0123456');

    // 3. hasCustomHooksPath ignores comments, detects config.worktree and GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    assert.equal(hasCustomHooksPath(fakeCommon, fakeGit), false);

    fs.writeFileSync(path.join(fakeGit, 'config.worktree'), '[core]\n\thooksPath = .wt-hooks\n');
    assert.equal(hasCustomHooksPath(fakeCommon, fakeGit), true);
    fs.unlinkSync(path.join(fakeGit, 'config.worktree'));
    assert.equal(hasCustomHooksPath(fakeCommon, fakeGit), false);

    fs.writeFileSync(globalCfg, '[core]\n\thooksPath = ~/.global-hooks\n');
    assert.equal(hasCustomHooksPath(fakeCommon, fakeGit), true);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevCommonDir === undefined) delete process.env.GIT_COMMON_DIR;
    else process.env.GIT_COMMON_DIR = prevCommonDir;
    if (prevGlobalCfg === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobalCfg;
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('parseAddDirCommand and normalizeDirPath handle tilde, quotes, file URLs, and relative paths', () => {
  assert.equal(parseAddDirCommand('/add-dir ~/repos/api/'), '~/repos/api/');
  assert.equal(parseAddDirCommand('  /add-dir   "/tmp/my repo"  '), '"/tmp/my repo"');
  assert.equal(parseAddDirCommand('/add-dir'), null);
  assert.equal(parseAddDirCommand('mentioning /add-dir /tmp in chat'), null);

  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  assert.equal(normalizeDirPath('~/repos/api/'), path.resolve(home, 'repos', 'api'));
  assert.equal(normalizeDirPath('"/tmp/my repo"'), path.resolve('/tmp/my repo'));
  if (process.platform !== 'win32') {
    assert.equal(normalizeDirPath('/tmp/my\\ repo'), path.resolve('/tmp/my repo'));
    assert.equal(normalizeDirPath('file:///tmp/workspace'), path.resolve('/tmp/workspace'));
  }
  assert.equal(normalizeDirPath('../sibling', path.resolve('/tmp/base/current')), path.resolve('/tmp/base/sibling'));
});

test('readHistoryAddedDirs parses slash_command entries, isolates relative-path cache across conversations, and invalidates on append', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-history-dirs-'));
  const dataDir = path.join(tmpDir, 'data');
  const repoA = path.join(tmpDir, 'repoA');
  const repoB = path.join(tmpDir, 'repoB');
  const projA = path.join(tmpDir, 'projA');
  const projB = path.join(tmpDir, 'projB');
  const sharedA = path.join(projA, 'shared');
  const sharedB = path.join(projB, 'shared');
  const prevDataDir = process.env.AGY_HUD_DATA_DIR;

  try {
    for (const d of [dataDir, repoA, repoB, projA, projB, sharedA, sharedB]) {
      fs.mkdirSync(d, { recursive: true });
    }
    process.env.AGY_HUD_DATA_DIR = dataDir;

    const historyPath = path.join(dataDir, 'history.jsonl');
    fs.writeFileSync(historyPath, [
      JSON.stringify({ display: '/add-dir', conversationId: 'conv-1', type: 'slash_command', workspace: tmpDir }),
      JSON.stringify({ display: `/add-dir ${repoA}`, conversationId: 'conv-1', type: 'slash_command', workspace: tmpDir }),
      JSON.stringify({ display: `/add-dir ${path.join(tmpDir, 'does-not-exist')}`, conversationId: 'conv-1', type: 'slash_command', workspace: tmpDir }),
      JSON.stringify({ display: `/add-dir ${repoB}`, conversationId: 'conv-1', workspace: tmpDir }), // normal chat, not slash_command
      JSON.stringify({ display: '/add-dir ./shared', conversationId: 'conv-rel', type: 'slash_command' }), // missing entry.workspace!
      '',
    ].join('\n'));

    // First read is for conv-1 with fallbackCwd = projB; must NOT poison conv-rel's relative entry with projB
    assert.deepEqual(readHistoryAddedDirs('conv-1', projB), [path.resolve(repoA)]);
    assert.deepEqual(readHistoryAddedDirs('conv-1', projB), [path.resolve(repoA)]);

    // Reading conv-rel from cache resolves ./shared against conv-rel's own fallbackCwd, never projB
    assert.deepEqual(readHistoryAddedDirs('conv-rel', projA), [path.resolve(sharedA)]);
    assert.deepEqual(readHistoryAddedDirs('conv-rel', projB), [path.resolve(sharedB)]);

    // Prototype property names must never leak non-array entries from byConv
    assert.deepEqual(readHistoryAddedDirs('toString', projA), []);
    assert.deepEqual(readHistoryAddedDirs('constructor', projA), []);

    // Appending a new slash_command invalidates cache via size/mtimeMs
    fs.appendFileSync(historyPath, JSON.stringify({
      display: '/add-dir ./repoB',
      conversationId: 'conv-1',
      type: 'slash_command',
      workspace: tmpDir,
    }) + '\n');
    assert.deepEqual(readHistoryAddedDirs('conv-1', tmpDir), [path.resolve(repoA), path.resolve(repoB)]);
  } finally {
    if (prevDataDir === undefined) delete process.env.AGY_HUD_DATA_DIR;
    else process.env.AGY_HUD_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('writeJsonAtomic removes orphan .tmp file when rename fails', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-atomic-fail-'));
  try {
    // Target is an existing directory, forcing fs.renameSync(tmp, target) to fail
    const dirTarget = path.join(tmpDir, 'occupied-dir');
    fs.mkdirSync(dirTarget, { recursive: true });
    writeJsonAtomic(dirTarget, { ok: true });
    const leftovers = fs.readdirSync(tmpDir).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getAddedDirs merges stdin and history, filters missing dirs from stdin, dedupes canonically, and keeps project_dir distinct from cwd', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-added-merge-'));
  const dataDir = path.join(tmpDir, 'data');
  const dirPrimary = path.join(tmpDir, 'primary');
  const dirProject = path.join(tmpDir, 'project');
  const dirExtra = path.join(tmpDir, 'extra');
  const dirGhost = path.join(tmpDir, 'deleted-worktree');
  const prevDataDir = process.env.AGY_HUD_DATA_DIR;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(dirPrimary, { recursive: true });
    fs.mkdirSync(dirProject, { recursive: true });
    fs.mkdirSync(dirExtra, { recursive: true });
    process.env.AGY_HUD_DATA_DIR = dataDir;

    fs.writeFileSync(path.join(dataDir, 'history.jsonl'), [
      JSON.stringify({ display: `/add-dir ${dirExtra}`, conversationId: 'conv-merge', type: 'slash_command', workspace: dirProject }),
      JSON.stringify({ display: `/add-dir ${dirPrimary}`, conversationId: 'conv-merge', type: 'slash_command', workspace: dirProject }),
      '',
    ].join('\n'));

    const added = getAddedDirs(dirPrimary, {
      conversation_id: 'conv-merge',
      workspace: {
        current_dir: dirPrimary,
        project_dir: dirProject,
        added_dirs: [dirProject, dirPrimary, dirGhost],
      },
    });
    assert.deepEqual(added, [path.resolve(dirProject), path.resolve(dirExtra)]);
  } finally {
    if (prevDataDir === undefined) delete process.env.AGY_HUD_DATA_DIR;
    else process.env.AGY_HUD_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadNodeSqliteQuietly suppresses SQLite ExperimentalWarning, forwards other warnings, and restores process.emitWarning', () => {
  const orig = process.emitWarning;
  const forwarded = [];
  process.emitWarning = (...args) => forwarded.push(args);
  try {
    const FakeDb = class {};
    const loaded = loadNodeSqliteQuietly(() => {
      process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
      process.emitWarning('Other warning should pass through', 'DeprecationWarning');
      return { DatabaseSync: FakeDb };
    });
    assert.equal(loaded, FakeDb);
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0][0], 'Other warning should pass through');

    // Throwing loader returns null and still restores emitWarning
    const failed = loadNodeSqliteQuietly(() => {
      throw new Error('module not found');
    });
    assert.equal(failed, null);
  } finally {
    process.emitWarning = orig;
  }
  assert.equal(process.emitWarning, orig);
});

test('readConversationWorkspaceUris reads SQLite workspace_uris, caches across ticks, invalidates on DB update, and getAddedDirs filters deleted dirs', () => {
  const DatabaseSync = loadNodeSqliteQuietly();
  if (!DatabaseSync) {
    return; // Skip cleanly on Node <22.5 where node:sqlite is unavailable
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-sqlite-ws-'));
  const dataDir = path.join(tmpDir, 'data');
  const dirPrimary = path.join(tmpDir, 'primary');
  const dirKeep = path.join(tmpDir, 'keep');
  const dirExtra = path.join(tmpDir, 'extra');
  const dirDeleted = path.join(tmpDir, 'removed-wt');
  const prevDataDir = process.env.AGY_HUD_DATA_DIR;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(dirPrimary, { recursive: true });
    fs.mkdirSync(dirKeep, { recursive: true });
    fs.mkdirSync(dirExtra, { recursive: true });
    process.env.AGY_HUD_DATA_DIR = dataDir;

    const dbPath = path.join(dataDir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)');
    const toFileUri = (p) => `file://${process.platform === 'win32' ? '/' : ''}${p.replace(/\\/g, '/')}`;
    db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)').run(
      'conv-sql-1',
      JSON.stringify([toFileUri(dirPrimary), toFileUri(dirKeep), toFileUri(dirDeleted)])
    );
    db.close();

    // First call reads SQLite and populates cache
    let openCalls = 0;
    const CountingDb = class extends DatabaseSync {
      constructor(...args) {
        openCalls += 1;
        super(...args);
      }
    };
    const uris1 = readConversationWorkspaceUris('conv-sql-1', { DatabaseSync: CountingDb });
    assert.equal(openCalls, 1);
    assert.equal(uris1.length, 3);

    // Second call with unchanged DB hits disk cache without opening SQLite
    const uris2 = readConversationWorkspaceUris('conv-sql-1', { DatabaseSync: CountingDb });
    assert.equal(openCalls, 1);
    assert.deepEqual(uris2, uris1);

    // getAddedDirs filters out deleted worktrees from SQLite workspace_uris
    assert.deepEqual(
      getAddedDirs(dirPrimary, { session_id: 'conv-sql-1' }),
      [path.resolve(dirKeep)]
    );

    // Updating the DB invalidates cache and picks up the new workspace URI
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?').run(
      JSON.stringify([toFileUri(dirPrimary), toFileUri(dirKeep), toFileUri(dirExtra)]),
      'conv-sql-1'
    );
    db2.close();
    const bump = new Date(Date.now() + 2000);
    fs.utimesSync(dbPath, bump, bump);

    const uris3 = readConversationWorkspaceUris('conv-sql-1', { DatabaseSync: CountingDb });
    assert.equal(openCalls, 2);
    assert.equal(uris3.length, 3);
    assert.deepEqual(
      getAddedDirs(dirPrimary, { conversation_id: 'conv-sql-1' }),
      [path.resolve(dirKeep), path.resolve(dirExtra)]
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.AGY_HUD_DATA_DIR;
    else process.env.AGY_HUD_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readGitBranchFast resolves standard .git dirs, deep subdirs (>4 levels), worktrees, SHA-1 & SHA-256 detached HEADs, and ignores ambient GIT_DIR', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-fast-branch-'));
  const prevGitDir = process.env.GIT_DIR;
  try {
    const stdRepo = path.join(tmpDir, 'std');
    const deepSubdir = path.join(stdRepo, 'a', 'b', 'c', 'd', 'e', 'f');
    fs.mkdirSync(path.join(stdRepo, '.git'), { recursive: true });
    fs.mkdirSync(deepSubdir, { recursive: true });
    fs.writeFileSync(path.join(stdRepo, '.git', 'HEAD'), 'ref: refs/heads/feature/multi-dir\n');
    assert.equal(readGitBranchFast(stdRepo), 'feature/multi-dir');
    assert.equal(readGitBranchFast(deepSubdir), 'feature/multi-dir');

    // Worktree .git pointer file with 40-char SHA-1 detached HEAD
    const wtGitDir = path.join(tmpDir, 'wt-gitdir');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
    const wtDir = path.join(tmpDir, 'wt');
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);
    assert.equal(readGitBranchFast(wtDir), '@0123456');

    // 64-char SHA-256 Git repo detached HEAD
    const sha256Repo = path.join(tmpDir, 'sha256');
    fs.mkdirSync(path.join(sha256Repo, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(sha256Repo, '.git', 'HEAD'),
      'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210\n'
    );
    assert.equal(readGitBranchFast(sha256Repo), '@fedcba9');

    // Ambient GIT_DIR must not hijack secondary workspace resolution
    process.env.GIT_DIR = path.join(stdRepo, '.git');
    assert.equal(readGitBranchFast(wtDir), '@0123456');

    const nonGit = path.join(tmpDir, 'plain');
    fs.mkdirSync(nonGit, { recursive: true });
    assert.equal(readGitBranchFast(nonGit, 0), null);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getSessionState short-circuits addedDirs when maxAddedDirs is 0 and caps branch probes to maxAddedDirs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-state-added-cap-'));
  try {
    const primary = path.join(tmpDir, 'primary');
    const extra1 = path.join(tmpDir, 'extra1');
    const extra2 = path.join(tmpDir, 'extra2');
    const extra3 = path.join(tmpDir, 'extra3');
    for (const d of [primary, extra1, extra2, extra3]) {
      fs.mkdirSync(path.join(d, '.git'), { recursive: true });
      fs.writeFileSync(path.join(d, '.git', 'HEAD'), `ref: refs/heads/br-${path.basename(d)}\n`);
    }

    const agyData = {
      workspace: { current_dir: primary, added_dirs: [extra1, extra2, extra3] },
    };

    const zeroState = await getSessionState(null, primary, {
      skipUsername: true,
      agyData,
      config: { display: { showAddedDirs: true, maxAddedDirs: 0 } },
    });
    assert.deepEqual(zeroState.addedDirs, []);
    assert.deepEqual(zeroState.addedDirBranches, {});

    const cappedState = await getSessionState(null, primary, {
      skipUsername: true,
      agyData,
      config: { display: { showAddedDirs: true, showAddedDirBranches: true, maxAddedDirs: 1 } },
    });
    assert.equal(cappedState.addedDirs.length, 3);
    assert.deepEqual(cappedState.addedDirBranches, { [path.resolve(extra1)]: 'br-extra1' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getOrchestratorConfig resolves stdin > workspace > global (with globalSettings reuse) and getSessionState tracks lastModel & composite model.id', async () => {
  assert.equal(isOrchestratorModelName('Orchestrator (Neon)'), true);
  assert.equal(isOrchestratorModelName('orchestrator'), true);
  assert.equal(isOrchestratorModelName('gemini-pro-orchestrator-neon'), true);
  assert.equal(isOrchestratorModelName('Gemini 4 Neon (XHigh)'), false);
  assert.equal(isOrchestratorModel({ id: 'gemini-pro-orchestrator-neon' }), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-orch-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspace = path.join(tmpDir, 'workspace');
  const prevDataDir = process.env.AGY_HUD_DATA_DIR;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(workspace, '.gemini'), { recursive: true });
    process.env.AGY_HUD_DATA_DIR = dataDir;

    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Hydrogen (High)',
      },
    }));
    assert.deepEqual(getOrchestratorConfig(workspace, null), {
      planner: 'Gemini 4 Neon (XHigh)',
      executor: 'Gemini 4 Hydrogen (High)',
    });

    // Explicit globalSettings option avoids reading global settings.json from disk
    assert.deepEqual(
      getOrchestratorConfig(workspace, null, {
        globalSettings: {
          orchestrator: { planner: 'Gemini 3.1 Pro (High)', executor: 'Gemini 3.5 Flash (High)' },
        },
      }),
      {
        planner: 'Gemini 3.1 Pro (High)',
        executor: 'Gemini 3.5 Flash (High)',
      }
    );
    assert.equal(getOrchestratorConfig(workspace, null, { globalSettings: null }), null);

    // Workspace .gemini/settings.json overrides planner while falling back to global executor
    fs.writeFileSync(path.join(workspace, '.gemini', 'settings.json'), JSON.stringify({
      orchestrator: { planner: 'Claude Opus 4.6 (Thinking)' },
    }));
    assert.deepEqual(getOrchestratorConfig(workspace, null), {
      planner: 'Claude Opus 4.6 (Thinking)',
      executor: 'Gemini 4 Hydrogen (High)',
    });

    // Stdin orchestrator takes highest precedence
    assert.deepEqual(getOrchestratorConfig(workspace, {
      orchestrator: { planner: 'Gemini 4 Carbon (High)', executor: 'Gemini 3.8 Flash (Low)' },
    }), {
      planner: 'Gemini 4 Carbon (High)',
      executor: 'Gemini 3.8 Flash (Low)',
    });

    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high' }),
      '',
    ].join('\n'));

    // Detected via display_name
    const state = await getSessionState(transcriptPath, workspace, {
      skipUsername: true,
      agyData: { model: { display_name: 'Orchestrator (Neon)' } },
    });
    assert.equal(state.lastModel, 'gemini-4-hydrogen-high');
    assert.deepEqual(state.orchestrator, {
      planner: 'Claude Opus 4.6 (Thinking)',
      executor: 'Gemini 4 Hydrogen (High)',
    });

    // Detected via composite model.id when display_name is absent
    const stateById = await getSessionState(transcriptPath, workspace, {
      skipUsername: true,
      agyData: { model: { id: 'gemini-pro-orchestrator-neon' } },
    });
    assert.deepEqual(stateById.orchestrator, {
      planner: 'Claude Opus 4.6 (Thinking)',
      executor: 'Gemini 4 Hydrogen (High)',
    });

    // Respects showOrchestratorModels: false
    const stateDisabled = await getSessionState(transcriptPath, workspace, {
      skipUsername: true,
      agyData: { model: { display_name: 'Orchestrator (Neon)' } },
      config: { display: { showOrchestratorModels: false } },
    });
    assert.equal(stateDisabled.orchestrator, undefined);
  } finally {
    if (prevDataDir === undefined) delete process.env.AGY_HUD_DATA_DIR;
    else process.env.AGY_HUD_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

