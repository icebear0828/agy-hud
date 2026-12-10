import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderHUD } from '../../runtime/renderer.js';
import {
  detectColumns,
  joinAdaptive,
} from '../../runtime/renderer/adaptive.js';
import { ANSI_STRIP_RE } from '../../runtime/renderer/quota-render.js';
import { createUnavailableQuotaResult } from '../../runtime/quota/models.js';

const stripAnsi = (str) => String(str || '').replace(ANSI_STRIP_RE, '');

describe('adaptive / detectColumns', () => {
  test('uses finite display.maxWidth > 20 and floors float values', () => {
    assert.equal(detectColumns({ terminal_width: 180 }, { maxWidth: 120 }, { env: { COLUMNS: '90' }, stdoutColumns: 80 }), 120);
    assert.equal(detectColumns({}, { maxWidth: 95.8 }, {}), 95);
  });

  test('rejects Infinity, -Infinity, NaN, <= 20, and non-number maxWidth and falls through', () => {
    for (const bad of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 20, 10, 0, -5, '120', null]) {
      assert.equal(
        detectColumns({ terminal_width: 100 }, { maxWidth: bad }, { env: {}, stdoutColumns: undefined, platform: 'win32' }),
        96,
        `maxWidth=${String(bad)} should be rejected and fall through to terminal_width`
      );
    }
  });

  test('prioritizes terminal_width > terminal.columns > columns with -4 margin and 40-col clamp', () => {
    const cleanDeps = { env: { COLUMNS: '180' }, stdoutColumns: 170, platform: 'win32' };
    assert.equal(detectColumns({ terminal_width: 140, terminal: { columns: 120 }, columns: 110 }, {}, cleanDeps), 136);
    assert.equal(detectColumns({ terminal: { columns: 120 }, columns: 110 }, {}, cleanDeps), 116);
    assert.equal(detectColumns({ columns: 110 }, {}, cleanDeps), 106);
    assert.equal(detectColumns({ terminal_width: 30 }, {}, cleanDeps), 40);
    assert.equal(detectColumns({ terminal_width: 15, terminal: { columns: 90 } }, {}, cleanDeps), 86);
  });

  test('applies consistent -4 margin and 40-col clamp to env.COLUMNS and stdoutColumns', () => {
    assert.equal(
      detectColumns({}, {}, { env: { COLUMNS: '100' }, stdoutColumns: 80, platform: 'win32' }),
      96
    );
    assert.equal(
      detectColumns({}, {}, { env: { COLUMNS: '25' }, stdoutColumns: 80, platform: 'win32' }),
      40
    );
    assert.equal(
      detectColumns({}, {}, { env: { COLUMNS: '15' }, stdoutColumns: 90, platform: 'win32' }),
      86
    );
    assert.equal(
      detectColumns({}, {}, { env: {}, stdoutColumns: 28, platform: 'win32' }),
      40
    );
  });

  test('resolves stty via injected resolveExecutable without hardcoding /bin/stty on darwin and linux', () => {
    const calls = [];
    const darwinCols = detectColumns({}, {}, {
      env: {},
      stdoutColumns: undefined,
      platform: 'darwin',
      resolveExecutable: (name) => {
        calls.push(['resolve', name]);
        return '/custom/bin/stty';
      },
      execFileSync: (bin, args, opts) => {
        calls.push(['exec', bin, args, opts]);
        return '40 160\n';
      },
    });
    assert.equal(darwinCols, 156);
    assert.deepEqual(calls[0], ['resolve', 'stty']);
    assert.equal(calls[1][1], '/custom/bin/stty');
    assert.deepEqual(calls[1][2], ['-f', '/dev/tty', 'size']);
    assert.equal(calls[1][3].timeout, 150);
    assert.deepEqual(calls[1][3].stdio, ['ignore', 'pipe', 'ignore']);

    const linuxCalls = [];
    const linuxCols = detectColumns({}, {}, {
      env: {},
      stdoutColumns: undefined,
      platform: 'linux',
      resolveExecutable: () => '/usr/bin/stty',
      execFileSync: (bin, args) => {
        linuxCalls.push([bin, args]);
        return '24 30';
      },
    });
    assert.equal(linuxCols, 40);
    assert.deepEqual(linuxCalls, [['/usr/bin/stty', ['-F', '/dev/tty', 'size']]]);
  });

  test('falls back to 132 when stty cannot be resolved, throws, or platform is win32', () => {
    let execCalled = false;
    assert.equal(
      detectColumns({}, {}, {
        env: {},
        stdoutColumns: undefined,
        platform: 'darwin',
        resolveExecutable: () => null,
        execFileSync: () => {
          execCalled = true;
          return '40 160';
        },
      }),
      132
    );
    assert.equal(execCalled, false);

    assert.equal(
      detectColumns({}, {}, {
        env: {},
        stdoutColumns: undefined,
        platform: 'linux',
        resolveExecutable: () => '/usr/bin/stty',
        execFileSync: () => {
          throw new Error('ENXIO');
        },
      }),
      132
    );

    assert.equal(
      detectColumns({}, {}, {
        env: {},
        stdoutColumns: undefined,
        platform: 'win32',
        resolveExecutable: () => {
          throw new Error('should not be called on win32');
        },
      }),
      132
    );
  });
});

describe('adaptive / joinAdaptive', () => {
  test('wraps parts using visibleColumnWidth (ignoring ANSI codes and counting CJK=2)', () => {
    const parts = [
      '\x1b[36m上下文\x1b[0m', // visible width = 6
      '\x1b[32m测试项目\x1b[0m', // visible width = 8
      '\x1b[33m完成\x1b[0m', // visible width = 4
    ];
    // sep = ' | ' (width 3): 6 + 3 + 8 = 17 > 16 -> wraps before second part; 8 + 3 + 4 = 15 <= 16 -> stays together
    const joined = stripAnsi(joinAdaptive(parts, ' \x1b[90m|\x1b[0m ', 16));
    assert.deepEqual(joined.split('\n'), ['上下文', '测试项目 | 完成']);
  });

  test('filters empty entries and joins on one line when maxCols is omitted', () => {
    assert.equal(joinAdaptive(['', 'a', null, 'b', undefined], ' | ', 0), 'a | b');
    assert.equal(joinAdaptive([], ' | ', 80), '');
  });
});

describe('adaptive / layout, badges, and Argon windows', () => {
  test('renders 2-row wide layout with bracketless bars, mode/runtime badges, compact plan, and provider gauges', () => {
    const state = {
      steps: 5,
      branch: 'feat/adaptive',
      currentDir: 'my-repo',
      memoryFile: 'AGENTS.md',
      quotaCapacity: null,
    };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      cycle_mode: 'plan',
      sandbox: { enabled: true },
      agent: { name: 'reviewer' },
      vim: { mode: 'NORMAL' },
      subagents: [{ status: 'running' }, { status: 'done' }],
      task_count: 2,
      artifact_count: 1,
      pending_input_count: 1,
      tool_confirmation_pending: true,
      exceeds_200k_tokens: true,
      context_window: {
        total_input_tokens: 250_000,
        total_output_tokens: 12_000,
        context_window_size: 1_000_000,
        used_percentage: 25,
      },
    };
    const quotaData = Object.assign([], {
      providerQuota: {
        google: { fiveHour: { remainingFraction: 0.85 }, weekly: { remainingFraction: 0.9 } },
        claude: { fiveHour: { remainingFraction: 1.0 }, weekly: { remainingFraction: 0.5 } },
        argon: { weekly: { remainingFraction: 0.75 } },
      },
    });

    const output = renderHUD(state, agyData, {
      language: 'en',
      display: {
        quotaStyle: 'adaptive',
        maxWidth: 200,
        unicode: true,
        useNerdFonts: false,
        showQuotaBudget: false,
        showQuotaCapacity: false,
      },
    }, quotaData, 'Google AI Ultra');
    const plain = stripAnsi(output);
    const lines = plain.split('\n');

    assert.equal(lines.length, 2, 'wide adaptive layout should fit cleanly on 2 rows');
    assert.match(lines[0], /\[Neon ◑ xhigh\] \[plan\] \[sandbox\] @reviewer \[NORMAL\]/);
    assert.match(lines[0], /my-repo git:\(feat\/adaptive\)/);
    assert.match(lines[0], /Ultra/);
    assert.match(lines[0], /1 agent · 2 bg · 1 art · 1 queued · confirm\?/);
    assert.match(lines[0], /Tokens 262k \(in: 250k, out: 12k\)/);
    assert.match(lines[0], /AGENTS\.md/);
    assert.doesNotMatch(lines[0], /█/, 'Row 1 must remain pure text with no bar glyphs');

    assert.match(lines[1], /Context .* 25% \(250k\/1M\) >200k/);
    assert.match(lines[1], /Google 5h .* 85% · wk .* 90%/);
    assert.match(lines[1], /Claude 5h .* 100% · wk .* 50%/);
    assert.match(lines[1], /Argon wk .* 75%/);
    assert.doesNotMatch(lines[1], /\[█/, 'adaptive gauges use bracketless smooth bars');
    assert.doesNotMatch(output, /\x1b\[9[45]m/, 'must not hardcode bright blue/magenta escapes');
  });

  test('respects showModeBadges, showRuntimeBadges, compactPlanName, narrow maxWidth wrapping, ASCII fallback, and Budget/Est Row 3', () => {
    const state = {
      steps: 1,
      branch: 'main',
      currentDir: 'app',
      quotaCapacity: {
        bucket: 'google',
        modelName: 'Neon',
        fiveHour: { status: 'ready', remainingFraction: 0.8, totalUsd: 50, remainingUsd: 40, totalTokens: 5_000_000, remainingTokens: 4_000_000 },
        weekly: { status: 'ready', remainingFraction: 0.9, totalUsd: 200, remainingUsd: 180, totalTokens: 20_000_000, remainingTokens: 18_000_000 },
      },
    };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      cycle_mode: 'auto',
      task_count: 3,
      exceeds_200k_tokens: true,
      context_window: { total_input_tokens: 1000, total_output_tokens: 500, context_window_size: 1_000_000, used_percentage: 10 },
    };

    const output = renderHUD(state, agyData, {
      language: 'en',
      display: {
        quotaStyle: 'adaptive',
        maxWidth: 65,
        unicode: false,
        useNerdFonts: false,
        showModeBadges: false,
        showRuntimeBadges: false,
        compactPlanName: false,
        showQuotaBudget: true,
        showQuotaCapacity: true,
      },
    }, [], 'Google AI Pro');
    const plain = stripAnsi(output);

    assert.doesNotMatch(plain, /\[auto\]/);
    assert.doesNotMatch(plain, /3 bg/);
    assert.doesNotMatch(plain, />200k/);
    assert.match(plain, /\[Neon xhigh\]/);
    assert.match(plain, /Google AI Pro/);
    assert.match(plain, /Quota loading\.\.\./);
    assert.doesNotMatch(plain, /[│█░◑·…⚠️🖼️≈↑]/, 'ASCII fallback must emit zero Unicode glyphs');
    assert.doesNotMatch(plain, /[^\x00-\x7f]/, 'English ASCII fallback must be strictly 7-bit ASCII');
    assert.match(plain, /~ Budget \(Google\): 5h ~\$40\.00\/\$50\.00/);
    assert.match(plain, /~ Est \(Neon\): 5h ~4M\/5M tok/);
    assert.ok(plain.split('\n').length >= 3, 'narrow maxWidth + budget/est should wrap cleanly');
  });

  test('renders Argon fiveHour-only as 5h, weekly-only as wk, both as 5h and wk, and omits Argon when absent', () => {
    const baseState = { steps: 1, branch: 'main', currentDir: 'repo', quotaCapacity: null };
    const baseAgy = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 5 },
    };
    const baseCfg = {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 220, unicode: true, useNerdFonts: false, showQuotaBudget: false, showQuotaCapacity: false },
    };

    const only5h = stripAnsi(renderHUD(baseState, baseAgy, baseCfg, Object.assign([], {
      providerQuota: {
        google: { fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.95 } },
        claude: { fiveHour: { remainingFraction: 1.0 }, weekly: { remainingFraction: 1.0 } },
        argon: { fiveHour: { remainingFraction: 0.62 } },
      },
    }), 'Google AI Pro'));
    assert.match(only5h, /Argon 5h .* 62%/);
    assert.doesNotMatch(only5h, /Argon wk/);

    const onlyWk = stripAnsi(renderHUD(baseState, baseAgy, baseCfg, Object.assign([], {
      providerQuota: {
        google: { fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.95 } },
        claude: { fiveHour: { remainingFraction: 1.0 }, weekly: { remainingFraction: 1.0 } },
        argon: { weekly: { remainingFraction: 0.48 } },
      },
    }), 'Google AI Pro'));
    assert.match(onlyWk, /Argon wk .* 48%/);
    assert.doesNotMatch(onlyWk, /Argon 5h/);

    const both = stripAnsi(renderHUD(baseState, baseAgy, baseCfg, Object.assign([], {
      providerQuota: {
        google: { fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.95 } },
        claude: { fiveHour: { remainingFraction: 1.0 }, weekly: { remainingFraction: 1.0 } },
        argon: { fiveHour: { remainingFraction: 0.62 }, weekly: { remainingFraction: 0.48 } },
      },
    }), 'Google AI Pro'));
    assert.match(both, /Argon 5h .* 62% · wk .* 48%/);

    const neither = stripAnsi(renderHUD(baseState, baseAgy, baseCfg, Object.assign([], {
      providerQuota: {
        google: { fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.95 } },
        claude: { fiveHour: { remainingFraction: 1.0 }, weekly: { remainingFraction: 1.0 } },
      },
    }), 'Google AI Pro'));
    assert.doesNotMatch(neither, /Argon/);
  });
});

describe('adaptive / feature parity & bug fixes', () => {
  test('renders imageExhausted 429 countdown (Unicode & ASCII) and showImageQuota gauge', () => {
    const futureReset = new Date(Date.now() + (2 * 3600 + 15 * 60) * 1000).toISOString();
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 5 },
    };
    const quotaData = [
      { id: 'gemini-3.5-flash-low', displayName: 'Gemini 3.5 Flash (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.9, resetTime: futureReset },
      { id: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.8, resetTime: futureReset },
    ];

    const exhaustedUnicode = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo', imageExhausted: { exhausted: true, resetTime: futureReset } },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 220, unicode: true, showImageQuota: true, showQuotaBudget: false, showQuotaCapacity: false } },
      quotaData,
      'Pro'
    ));
    assert.match(exhaustedUnicode, /⚠️ Image Quota Exhausted \(Resets in: 02h1[45]m\)/);
    assert.doesNotMatch(exhaustedUnicode, /🖼️ Image Quota/);

    const exhaustedAscii = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo', imageExhausted: { exhausted: true, resetTime: futureReset } },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 220, unicode: false, showImageQuota: true, showQuotaBudget: false, showQuotaCapacity: false } },
      quotaData,
      'Pro'
    ));
    assert.match(exhaustedAscii, /\[!\] Image Quota Exhausted \(Resets in: 02h1[45]m\)/);
    assert.doesNotMatch(exhaustedAscii, /[^\x00-\x7f]/);

    const imgUnicode = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo' },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 220, unicode: true, showImageQuota: true, showQuotaBudget: false, showQuotaCapacity: false } },
      quotaData,
      'Pro'
    ));
    assert.match(imgUnicode, /🖼️ Image Quota .* 80% \(2h1[45]m\)/);

    const imgAscii = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo' },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 220, unicode: false, showImageQuota: true, showQuotaBudget: false, showQuotaCapacity: false } },
      quotaData,
      'Pro'
    ));
    assert.match(imgAscii, /\[IMG\] Image Quota .* 80% \(2h1[45]m\)/);
    assert.doesNotMatch(imgAscii, /[^\x00-\x7f]/);
  });

  test('renders sub-cent and zero costs when showCost/showDailyCost/showWeeklyCost are enabled', () => {
    const state = {
      steps: 1,
      branch: 'main',
      currentDir: 'repo',
      costTotals: { sessionUsd: 0.002, todayUsd: 0.0045, weekUsd: 0 },
      outputSpeed: 38.4,
    };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 5 },
    };

    const output = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: {
        quotaStyle: 'adaptive',
        maxWidth: 220,
        unicode: true,
        showCost: true,
        showDailyCost: true,
        showWeeklyCost: true,
        showSpeed: true,
        showQuotaBudget: false,
        showQuotaCapacity: false,
      },
    }, null, 'Pro'));

    assert.match(output, /Cost \$0\.0020/);
    assert.match(output, /Today \$0\.0045/);
    assert.match(output, /Week \$0\.00/);
    assert.match(output, /out: 38\.4 tok\/s/);
  });

  test('localizes all adaptive labels when language is zh', () => {
    const futureReset = new Date(Date.now() + 3600_000).toISOString();
    const state = {
      steps: 2,
      branch: 'main',
      currentDir: 'repo',
      rulesCount: 3,
      mcpCount: 2,
      hooksCount: 1,
      costTotals: { sessionUsd: 0.003, todayUsd: 0.5, weekUsd: 2.1 },
      outputSpeed: 42.0,
    };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      subagents: [{ status: 'running' }, { status: 'running' }],
      task_count: 2,
      artifact_count: 1,
      pending_input_count: 4,
      tool_confirmation_pending: true,
      context_window: { total_input_tokens: 10_000, total_output_tokens: 2_000, context_window_size: 1_000_000, used_percentage: 15 },
    };
    const quotaData = Object.assign([
      { id: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.7, resetTime: futureReset },
    ], {
      providerQuota: {
        google: { fiveHour: { remainingFraction: 0.8 }, weekly: { remainingFraction: 0.9 } },
        claude: { fiveHour: { remainingFraction: 1.0 }, weekly: { remainingFraction: 0.5 } },
        argon: { weekly: { remainingFraction: 0.75 } },
      },
    });

    const plain = stripAnsi(renderHUD(state, agyData, {
      language: 'zh',
      display: {
        quotaStyle: 'adaptive',
        maxWidth: 240,
        unicode: true,
        showCost: true,
        showDailyCost: true,
        showWeeklyCost: true,
        showSpeed: true,
        showImageQuota: true,
        showQuotaBudget: false,
        showQuotaCapacity: false,
      },
    }, quotaData, 'Google AI Pro'));

    assert.match(plain, /2 代理 · 2 后台 · 1 产物 · 4 排队 · 待确认\?/);
    assert.match(plain, /费用 \$0\.0030/);
    assert.match(plain, /今日 \$0\.500/);
    assert.match(plain, /本周 \$2\.10/);
    assert.match(plain, /输出: 42\.0 tok\/s/);
    assert.match(plain, /3 规则 · 2 MCP · 1 钩子/);
    assert.match(plain, /上下文 .* 15%/);
    assert.match(plain, /Google 5h .* 80% · 周 .* 90%/);
    assert.match(plain, /Claude 5h .* 100% · 周 .* 50%/);
    assert.match(plain, /Argon 周 .* 75%/);
    assert.match(plain, /图像额度 .* 70%/);

    // Exhausted + unavailable + loading in zh
    const exhaustedZh = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo', imageExhausted: { exhausted: true, resetTime: futureReset } },
      agyData,
      { language: 'zh', display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false } },
      createUnavailableQuotaResult('not_logged_in'),
      'Pro'
    ));
    assert.match(exhaustedZh, /额度不可用: 未登录 Antigravity/);
    assert.match(exhaustedZh, /图像额度已耗尽 \(重置倒计时:/);
    assert.doesNotMatch(exhaustedZh, /额度加载中/);

    const loadingZh = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo' },
      agyData,
      { language: 'zh', display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false } },
      [],
      'Pro'
    ));
    assert.match(loadingZh, /额度加载中…/);
  });

  test('renders quotaLoading on empty [] and quotaUnavailable on unavailableReason without conflict', () => {
    const state = { steps: 1, branch: 'main', currentDir: 'repo' };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 100, total_output_tokens: 50, context_window_size: 1_000_000, used_percentage: 2 },
    };
    const cfg = { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false } };

    const loading = stripAnsi(renderHUD(state, agyData, cfg, [], 'Pro'));
    assert.match(loading, /Quota loading…/);
    assert.doesNotMatch(loading, /Quota unavailable/);

    const unavailable = stripAnsi(renderHUD(state, agyData, cfg, createUnavailableQuotaResult('expired_token'), 'Pro'));
    assert.match(unavailable, /Quota unavailable: Antigravity token expired/);
    assert.doesNotMatch(unavailable, /Quota loading/);
  });

  test('respects custom config.theme and never colors directory with warningColor', () => {
    const state = { steps: 1, branch: 'main', currentDir: 'my-dir' };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      cycle_mode: 'plan',
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 20 },
    };
    const quotaData = Object.assign([], {
      providerQuota: {
        google: { fiveHour: { remainingFraction: 0.85 }, weekly: { remainingFraction: 0.25 } },
        claude: { fiveHour: { remainingFraction: 0.10 }, weekly: { remainingFraction: 0.9 } },
      },
    });

    // primary=cyan(36), secondary=blue(34), warning=magenta(35), critical=yellow(33)
    const output = renderHUD(state, agyData, {
      language: 'en',
      theme: { primary: 'cyan', secondary: 'blue', warning: 'magenta', critical: 'yellow' },
      display: { quotaStyle: 'adaptive', maxWidth: 220, unicode: true, useNerdFonts: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, quotaData, 'Pro');

    // Directory must use blue (\x1b[34m), NOT warningColor (\x1b[35m)
    assert.match(output, /\x1b\[34mmy-dir\x1b\[0m/);
    assert.doesNotMatch(output, /\x1b\[35mmy-dir/);
    // cycle_mode 'plan' uses warningColor (\x1b[35m)
    assert.match(output, /\x1b\[35m\[plan\]\x1b\[0m/);
    // Healthy context bar uses primaryColor (\x1b[36m) and empty track uses secondaryColor (\x1b[34m)
    assert.match(output, /\x1b\[36m█+\x1b\[34m░+\x1b\[0m \x1b\[36m20%\x1b\[0m/);
    // Warning quota (25% remaining <= 30%) uses warningColor (\x1b[35m)
    assert.match(output, /\x1b\[35m█+\x1b\[34m░+\x1b\[0m \x1b\[35m25%\x1b\[0m/);
    // Critical quota (10% remaining <= 10%) uses criticalColor (\x1b[33m)
    assert.match(output, /\x1b\[33m█+\x1b\[34m░+\x1b\[0m \x1b\[33m10%\x1b\[0m/);
    assert.doesNotMatch(output, /\x1b\[9[45]m/);
  });

  test('respects custom config.icons overrides and sanitizes escape sequences inside them', () => {
    const state = { steps: 1, branch: 'dev', currentDir: 'repo' };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };

    const output = renderHUD(state, agyData, {
      language: 'en',
      icons: {
        model: 'M:\x1b[31m',
        branch: 'br:\x1b]52;c;bad\x07 ',
        plan: 'P:',
      },
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, useNerdFonts: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Google AI Ultra');
    const plain = stripAnsi(output);

    assert.match(plain, /M:\[Neon xhigh\]/);
    assert.match(plain, /br: dev/);
    assert.doesNotMatch(plain, /git:\(dev\)/);
    assert.match(plain, /P:Ultra/);
    assert.doesNotMatch(output, /\x1b\]52/);
    assert.doesNotMatch(output, /\x07/);
  });

  test('hides branch when state.branch is null and omits zero project metadata counts', () => {
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };

    const noBranch = stripAnsi(renderHUD(
      { steps: 1, branch: null, currentDir: 'non-git-dir', rulesCount: 0, mcpCount: 0, hooksCount: 0 },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false } },
      null,
      'Free'
    ));
    assert.match(noBranch, /non-git-dir/);
    assert.doesNotMatch(noBranch, /git:\(/);
    assert.doesNotMatch(noBranch, /unknown/);
    assert.doesNotMatch(noBranch, /Free/);
    assert.doesNotMatch(noBranch, /rules|MCPs|hooks/);

    const withMeta = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo', rulesCount: 4, mcpCount: 2, hooksCount: 1, breadcrumbs: ['a.js', 'b.js'] },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false } },
      null,
      'Pro'
    ));
    assert.match(withMeta, /b\.js/);
    assert.match(withMeta, /4 rules · 2 MCPs · 1 hooks/);
  });

  test('supports turn cache hit rate badge (both available and smoothed/unavailable fallback), username, and update notice', () => {
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: {
        total_input_tokens: 50_000,
        total_output_tokens: 1_000,
        context_window_size: 1_000_000,
        used_percentage: 5,
        current_usage: { input_tokens: 50_000, cache_read_input_tokens: 45_000 },
      },
    };
    const updateInfo = { updateAvailable: true, latestVersion: '0.4.0' };

    const withCache = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo', username: 'alice@example.com' },
      agyData,
      {
        language: 'en',
        display: {
          quotaStyle: 'adaptive',
          maxWidth: 220,
          unicode: true,
          showUsername: true,
          showTurnCacheHitRate: true,
          showQuotaBudget: false,
          showQuotaCapacity: false,
        },
      },
      null,
      'Pro',
      updateInfo
    ));
    assert.match(withCache, /alice@example\.com/);
    assert.match(withCache, /cache 90\.0%/);
    assert.match(withCache, /↑v0\.4\.0/);

    // Smoothed cache (maxHistoricalCache fallback) renders "cache --" matching renderer.js
    const smoothed = stripAnsi(renderHUD(
      { steps: 2, branch: 'main', currentDir: 'repo', maxHistoricalCache: 20_000 },
      {
        model: { display_name: 'Gemini 4 Neon (XHigh)' },
        context_window: { total_input_tokens: 25_000, total_output_tokens: 500, context_window_size: 1_000_000, used_percentage: 3 },
      },
      {
        language: 'en',
        display: {
          quotaStyle: 'adaptive',
          maxWidth: 220,
          unicode: false,
          showTurnCacheHitRate: true,
          showQuotaBudget: false,
          showQuotaCapacity: false,
        },
      },
      null,
      'Pro',
      updateInfo
    ));
    assert.match(smoothed, /cache --/);
    assert.match(smoothed, /\[UP\] v0\.4\.0/);
    assert.doesNotMatch(smoothed, /[^\x00-\x7f]/);
  });

  test('sanitizes ANSI and OSC injection payloads across all dynamic fields', () => {
    const state = {
      steps: 1,
      branch: 'feat\x1b]52;c;SGVsbG8=\x07/safe',
      currentDir: 'dir\x1b[5mblink',
      breadcrumbs: ['file\x1b]0;pwned\x07.js'],
    };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon\x1b[31m (XHigh\x07)' },
      cycle_mode: 'plan\x1b]52;c;bad\x07',
      agent: { name: 'bot\x1b[5m' },
      vim: { mode: 'INSERT\x1b]0;title\x1b\\' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };
    const updateInfo = { updateAvailable: true, latestVersion: '9.9.9\x1b]52;c;bad\x07' };

    const output = renderHUD(state, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 220, unicode: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro', updateInfo);

    assert.doesNotMatch(output, /\x1b\]52/);
    assert.doesNotMatch(output, /\x1b\]0/);
    assert.doesNotMatch(output, /\x07/);
    assert.doesNotMatch(output, /\x1b\[5m/);
    const plain = stripAnsi(output);
    assert.match(plain, /\[Neon xhigh\] \[plan\] @bot \[INSERT\]/);
    assert.match(plain, /dirblink git:\(feat\/safe\)/);
    assert.match(plain, /file\.js/);
    assert.match(plain, /\[UP\] v9\.9\.9/);
  });

  test('ignores zero-epoch resetTime (1970-01-01 / 0001-01-01) without emitting ~now or (now)', () => {
    const state = { steps: 1, branch: 'main', currentDir: 'repo' };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };
    const quotaData = Object.assign([
      {
        id: 'gemini-3.1-flash-image',
        displayName: 'Gemini 3.1 Flash Image',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 1.0,
        resetTime: '1970-01-01T00:00:00Z',
      },
    ], {
      providerQuota: {
        google: {
          fiveHour: { remainingFraction: 1.0, resetTime: '1970-01-01T00:00:00Z' },
          weekly: { remainingFraction: 1.0, resetTime: '0001-01-01T00:00:00Z' },
        },
        claude: {
          fiveHour: { remainingFraction: 1.0, resetTime: '1970-01-01T00:00:00Z' },
          weekly: { remainingFraction: 1.0, resetTime: 'invalid-date' },
        },
      },
    });

    const plain = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: {
        quotaStyle: 'adaptive',
        maxWidth: 220,
        unicode: true,
        showImageQuota: true,
        showQuotaBudget: false,
        showQuotaCapacity: false,
      },
    }, quotaData, 'Pro'));

    assert.doesNotMatch(plain, /~now|\(now\)|NaN/i);
    assert.match(plain, /Google 5h .* 100% · wk .* 100%/);
    assert.match(plain, /Image Quota .* 100%/);
  });

  test('renders Nerd Font dir/branch icons when useNerdFonts and unicode are both true, but never leaks PUA glyphs in ASCII mode', () => {
    const state = { steps: 1, branch: 'main', currentDir: 'repo' };
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };

    const nerdOut = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, useNerdFonts: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(nerdOut, /\u{f024b} repo/u);
    assert.match(nerdOut, /\u{e725} main/u);

    const asciiOut = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, useNerdFonts: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.doesNotMatch(asciiOut, /[^\x00-\x7f]/);
    assert.match(asciiOut, /repo git:\(main\)/);
  });

  test('renders git working-tree status suffix in adaptive mode across default, Nerd Font, custom icon, ASCII, showGitStatus:false, clean, and null branch', () => {
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };
    const dirtyState = {
      steps: 1,
      branch: 'feat/status',
      currentDir: 'repo',
      gitStatus: { staged: true, modified: true, untracked: true, ahead: 2, behind: 1 },
    };

    // Default Unicode adaptive format
    const uni = stripAnsi(renderHUD(dirtyState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, useNerdFonts: false, showGitStatus: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(uni, /repo git:\(feat\/status\)\+\*\? ↑2↓1/);

    // ASCII adaptive format (strictly 7-bit ASCII)
    const asc = stripAnsi(renderHUD(dirtyState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, useNerdFonts: false, showGitStatus: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(asc, /repo git:\(feat\/status\)\+\*\? \^2v1/);
    assert.doesNotMatch(asc, /[^\x00-\x7f]/);

    // Nerd Font adaptive format
    const nerd = stripAnsi(renderHUD(dirtyState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, useNerdFonts: true, showGitStatus: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(nerd, /\u{e725} feat\/status\+\*\? ↑2↓1/u);

    // Custom config.icons.branch
    const customIcon = stripAnsi(renderHUD(dirtyState, agyData, {
      language: 'en',
      icons: { branch: 'br: ' },
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, useNerdFonts: false, showGitStatus: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(customIcon, /br: feat\/status\+\*\? ↑2↓1/);

    // showGitStatus: false hides suffix
    const disabled = stripAnsi(renderHUD(dirtyState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, useNerdFonts: false, showGitStatus: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(disabled, /repo git:\(feat\/status\)/);
    assert.doesNotMatch(disabled, /\+\*\?|↑2|↓1/);

    // Clean repo unchanged
    const clean = stripAnsi(renderHUD(
      { steps: 1, branch: 'main', currentDir: 'repo', gitStatus: { staged: false, modified: false, untracked: false, ahead: 0, behind: 0 } },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showGitStatus: true, showQuotaBudget: false, showQuotaCapacity: false } },
      null,
      'Pro'
    ));
    assert.match(clean, /repo git:\(main\) │/);

    // state.branch === null omits branch and status cleanly
    const nullBranch = stripAnsi(renderHUD(
      { steps: 1, branch: null, currentDir: 'repo', gitStatus: { staged: true, modified: true, untracked: true, ahead: 2, behind: 1 } },
      agyData,
      { language: 'en', display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showGitStatus: true, showQuotaBudget: false, showQuotaCapacity: false } },
      null,
      'Pro'
    ));
    assert.doesNotMatch(nullBranch, /git:\(|\+\*\?|↑2|unknown/);
  });

  test('renders added workspace directories in adaptive mode across Unicode, ASCII, narrow widths, and toggle flags', () => {
    const agyData = {
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };
    const state = {
      steps: 1,
      branch: 'main',
      currentDir: 'api',
      cwd: '/work/service-a/api',
      addedDirs: ['/work/service-b/api', '/work/web', '/work/shared'],
      addedDirBranches: {
        '/work/service-b/api': 'feat/v2',
        '/work/web': 'dev',
      },
    };

    const uni = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(uni, /api git:\(main\) │ \+service-b\/api\(feat\/v2\) \+web\(dev\) \+1/);

    const asc = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(asc, /api git:\(main\) \| \+service-b\/api\(feat\/v2\) \+web\(dev\) \+1/);
    assert.doesNotMatch(asc, /[^\x00-\x7f]/);

    // Narrow width (< 96 cols): tighter label (<=18) & branch (<=14) truncation and packs/wraps
    // even when two long branched workspaces + overflow exceed maxWidth (74 cols > 64 cols)
    const narrowState = {
      steps: 1,
      branch: 'main',
      currentDir: 'primary-repo',
      cwd: '/work/primary-repo',
      addedDirs: [
        '/work/very-long-secondary-workspace-name',
        '/work/another-long-workspace-repo',
        '/work/third-overflow-repo',
      ],
      addedDirBranches: {
        '/work/very-long-secondary-workspace-name': 'feature/super-long-branch',
        '/work/another-long-workspace-repo': 'release/another-long-branch',
      },
    };
    const narrow = stripAnsi(renderHUD(narrowState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 64, unicode: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(narrow, /\+very-long-secon\.\.\.\(feature\/sup\.\.\.\)/);
    assert.match(narrow, /\+another-long-wo\.\.\.\(release\/ano\.\.\.\)/);
    assert.match(narrow, /\+1/);
    const narrowLines = narrow.split('\n');
    assert.ok(narrowLines.length >= 4, 'narrow width should wrap branched added dirs across multiple rows');
    for (const line of narrowLines) {
      assert.ok(line.length <= 64, `wrapped row exceeded maxWidth 64: "${line}" (${line.length})`);
    }

    const noBranch = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, showAddedDirBranches: false, maxAddedDirs: 3, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(noBranch, /api git:\(main\) \| \+service-b\/api \+web \+shared/);
    assert.doesNotMatch(noBranch, /\(feat\/v2\)/);

    const disabled = stripAnsi(renderHUD(state, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, showAddedDirs: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.doesNotMatch(disabled, /\+service-b\/api|\+web/);
  });

  test('renders Orchestrator planner -> executor badge in adaptive mode with active role highlight, custom icon, ASCII, composite model.id, and toggle', () => {
    const agyData = {
      model: { display_name: 'Orchestrator (Neon)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, context_window_size: 1_000_000, used_percentage: 10 },
    };
    const baseState = {
      steps: 2,
      branch: 'main',
      currentDir: 'repo',
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Hydrogen (High)',
      },
      lastModel: 'gemini-4-hydrogen-high',
    };

    const uni = renderHUD(baseState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro');
    assert.match(stripAnsi(uni), /\[Neon ◑ xhigh → Hydrogen ◑ high\]/);
    assert.match(uni, /\x1b\[2mNeon ◑ xhigh/);

    // Planner active dims executor
    const plannerActive = renderHUD({ ...baseState, lastModel: 'gemini-4-neon-xhigh' }, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro');
    assert.match(plannerActive, /\x1b\[2mHydrogen ◑ high/);
    assert.doesNotMatch(plannerActive, /\x1b\[2mNeon ◑ xhigh/);

    // ASCII adaptive mode stays strictly 7-bit ASCII
    const asc = stripAnsi(renderHUD(baseState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(asc, /\[Neon xhigh -> Hydrogen high\]/);
    assert.doesNotMatch(asc, /[^\x00-\x7f]/);

    // Custom model icon prefix is preserved
    const withIcon = stripAnsi(renderHUD(baseState, agyData, {
      language: 'en',
      icons: { model: 'M:' },
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(withIcon, /M:\[Neon xhigh -> Hydrogen high\]/);

    // Composite model.id without display_name
    const byId = stripAnsi(renderHUD(baseState, {
      ...agyData,
      model: { id: 'gemini-pro-orchestrator-neon' },
    }, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(byId, /\[Neon xhigh -> Hydrogen high\]/);

    // Disabled falls back to standard adaptive model badge
    const disabled = stripAnsi(renderHUD(baseState, agyData, {
      language: 'en',
      display: { quotaStyle: 'adaptive', maxWidth: 200, unicode: true, showOrchestratorModels: false, showQuotaBudget: false, showQuotaCapacity: false },
    }, null, 'Pro'));
    assert.match(disabled, /\[Orchestrator ◑ neon\]/);
    assert.doesNotMatch(disabled, /Hydrogen/);
  });
});
