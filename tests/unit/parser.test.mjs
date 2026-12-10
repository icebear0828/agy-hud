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
const { getSessionState, getActiveAccountEmail, parseAgyQuota } = require('../../runtime/parser.js');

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
  try {
    return fn();
  } finally {
    for (const key of GIT_ENV_VARS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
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

