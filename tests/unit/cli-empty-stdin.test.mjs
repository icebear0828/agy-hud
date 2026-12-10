import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..', '..');

const { resolveConversationId, resolveVerifiedAccountKey, downloadToFile } = require('../../runtime/bin/agy-hud.js');

function runHud(stdinText, envOverrides, cwd = projectRoot) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(projectRoot, 'runtime', 'bin', 'agy-hud.js')], {
      cwd,
      env: {
        ...process.env,
        ...envOverrides,
        AGY_HUD_FORCE_ASCII: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    if (stdinText) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

test('CLI renders a baseline HUD when agy sends empty stdin', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-empty-stdin-'));
  try {
    const home = path.join(tmp, 'home');
    const appData = path.join(tmp, 'appdata');
    const localAppData = path.join(tmp, 'localappdata');
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });

    const result = await runHud('', {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      XDG_DATA_HOME: path.join(tmp, 'xdg'),
    });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Unknown Model/);
    assert.doesNotMatch(result.stdout, /[│█░─⎇⚿⛁≈]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI exits cleanly with empty stdout when config.enabled is false', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-disabled-'));
  try {
    const workspace = path.join(tmp, 'workspace');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'agy-hud.config.json'), JSON.stringify({ enabled: false }));

    const result = await runHud(
      JSON.stringify({ workspace: { current_dir: workspace }, model: { id: 'gemini-3-flash' } }),
      { AGY_HUD_DATA_DIR: dataDir },
      workspace
    );

    assert.equal(result.code, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveVerifiedAccountKey uses verified email hash or tokenHash and ignores stale oauth-creds email', () => {
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

  // 1. Live non-oauth-creds token email -> lowercased sha256
  assert.equal(
    resolveVerifiedAccountKey({ accessToken: 'tok-1', sourceFormat: 'macos-keychain', email: 'Alice@Example.COM' }, null),
    sha('alice@example.com')
  );

  // 2. oauth-creds token with stale email -> must NOT trust tok.email; uses tokenHash when cache has no match
  assert.equal(
    resolveVerifiedAccountKey({ accessToken: 'tok-2', sourceFormat: 'oauth-creds', email: 'stale@example.com' }, null),
    sha('tok-2')
  );

  // 3. Matched cache payload accountEmail takes precedence when tok has no live email
  const matchedCache = {
    version: 3,
    data: [],
    tokenHash: sha('tok-3'),
    accountEmail: 'Verified@Example.com',
  };
  assert.equal(
    resolveVerifiedAccountKey({ accessToken: 'tok-3', sourceFormat: 'oauth-creds', email: 'stale@example.com' }, matchedCache),
    sha('verified@example.com')
  );

  // 4. Null token -> null
  assert.equal(resolveVerifiedAccountKey(null, matchedCache), null);
});

test('downloadToFile follows redirects and rejects non-200 responses cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-download-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/final' });
      res.end();
    } else if (req.url === '/final') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end('console.log("ok");');
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const okDest = path.join(tmp, 'ok.js');
    await downloadToFile(`http://127.0.0.1:${port}/redirect`, okDest);
    assert.equal(fs.readFileSync(okDest, 'utf8'), 'console.log("ok");');

    const failDest = path.join(tmp, 'fail.js');
    await assert.rejects(
      downloadToFile(`http://127.0.0.1:${port}/missing`, failDest),
      /Failed to fetch bootstrap: 404/
    );
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI persists stdin providerQuota to cache so subsequent quota-less renders do not flash fake 100%', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-stdin-persist-'));
  try {
    const workspace = path.join(tmp, 'workspace');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const accessToken = 'live-test-access-token';
    const tokenPath = path.join(dataDir, 'antigravity-oauth-token');
    fs.writeFileSync(tokenPath, JSON.stringify({
      access_token: accessToken,
      expiry: new Date(Date.now() + 3600_000).toISOString(),
    }));

    const cacheKeyHash = crypto.createHash('sha256').update(`sourcePath:${path.resolve(tokenPath)}`).digest('hex');
    const tokenHash = crypto.createHash('sha256').update(accessToken).digest('hex');
    const future5h = new Date(Date.now() + 3 * 3600_000).toISOString();
    const futureWeek = new Date(Date.now() + 5 * 86400_000).toISOString();

    // Prime cache mimicking cloud fetch where retrieveUserQuotaSummary only returned claude weekly
    const cachePath = path.join(dataDir, 'agy-hud-quota-cache.json');
    fs.writeFileSync(cachePath, JSON.stringify({
      version: 3,
      expiresAt: Date.now() + 120_000,
      lastRefreshed: Date.now(),
      cacheKeyHash,
      tokenHash,
      tier: 'Google AI Ultra',
      accountEmail: 'user@example.com',
      providerQuota: {
        claude: { weekly: { remainingFraction: 1, resetTime: futureWeek } },
      },
      data: [
        {
          id: 'gemini-3.8-flash-tiered',
          displayName: 'gemini-3.8-flash-tiered',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.95,
          resetTime: future5h,
          window: 'fiveHour',
          windows: { fiveHour: { remainingFraction: 0.95, resetTime: future5h, observedAt: Date.now() } },
        },
      ],
    }));

    const env = {
      AGY_HUD_DATA_DIR: dataDir,
      HOME: tmp,
      USERPROFILE: tmp,
    };

    // Render 1: stdin carries authoritative gemini-weekly = 0.53
    const res1 = await runHud(JSON.stringify({
      session_id: 's1',
      workspace: { current_dir: workspace },
      model: { id: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)' },
      quota: {
        'gemini-5h': { remaining_fraction: 0.95, reset_time: future5h },
        'gemini-weekly': { remaining_fraction: 0.53, reset_time: futureWeek },
      },
    }), env, workspace);
    assert.equal(res1.code, 0);
    assert.match(res1.stdout, /Google week.*53%/);

    // Render 2: model switch / transient tick where stdin omits `quota`
    const res2 = await runHud(JSON.stringify({
      session_id: 's1',
      workspace: { current_dir: workspace },
      model: { id: 'gemini-3.1-pro-high', display_name: 'Gemini 3.1 Pro (High)' },
    }), env, workspace);
    assert.equal(res2.code, 0);
    const clean2 = res2.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(clean2, /Google week\s+\[[#-]+\]\s+53%/, 'persisted Google weekly 53% must survive quota-less stdin render');
    assert.doesNotMatch(clean2, /Google week\s+\[[#-]+\]\s+100%/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveConversationId prefers conversation_id, falls back to session_id, and CLI loads brain transcript & added dirs via session_id', async () => {
  assert.equal(resolveConversationId({ conversation_id: ' conv-1 ', session_id: 'sess-1' }), 'conv-1');
  assert.equal(resolveConversationId({ conversation_id: '   ', session_id: ' sess-2 ' }), 'sess-2');
  assert.equal(resolveConversationId({ session_id: 'sess-3' }), 'sess-3');
  assert.equal(resolveConversationId({}), '');
  assert.equal(resolveConversationId(null), '');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-session-fallback-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const primary = path.join(tmp, 'primary');
    const secondary = path.join(tmp, 'secondary');
    const sessionId = 'sess-fallback-42';
    const transcriptDir = path.join(dataDir, 'brain', sessionId, '.system_generated', 'logs');

    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(path.join(secondary, '.git'), { recursive: true });
    fs.writeFileSync(path.join(secondary, '.git', 'HEAD'), 'ref: refs/heads/dev\n');

    fs.writeFileSync(path.join(transcriptDir, 'transcript.jsonl'), [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-3.5-flash',
        input_tokens: 12000,
        output_tokens: 3000,
      }),
      '',
    ].join('\n'));

    fs.writeFileSync(path.join(dataDir, 'history.jsonl'), [
      JSON.stringify({
        display: `/add-dir ${secondary}`,
        conversationId: sessionId,
        type: 'slash_command',
        workspace: primary,
      }),
      '',
    ].join('\n'));

    const res = await runHud(JSON.stringify({
      session_id: sessionId,
      workspace: { current_dir: primary },
      model: { id: 'gemini-3.5-flash', display_name: 'Gemini 3.5 Flash (High)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5, context_window_size: 1000000 },
    }), {
      AGY_HUD_DATA_DIR: dataDir,
      HOME: tmp,
      USERPROFILE: tmp,
    }, primary);

    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    const clean = res.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(clean, /primary \+secondary\(dev\)/);
    // Cumulative transcript tokens (12k + 3k = 15k) prove brain/<session_id>/.../transcript.jsonl was resolved
    assert.match(clean, /Tokens 15k/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
