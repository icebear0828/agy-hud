import { describe, test } from 'node:test';
import assert from 'node:assert';
import { abbreviateDisplayName, compactModelName, formatQuotaPercent } from '../../runtime/renderer.js';
import {
  formatAddedDirEntries,
  formatAddedDirsInline,
  formatDuration,
  formatGitStatusSuffix,
  formatPlanLabel,
  stripGeminiPrefix,
  truncateText,
} from '../../runtime/renderer/format.js';
import { LANGUAGE_TEXT } from '../../runtime/renderer/lang.js';

describe('renderer / format helpers', () => {
  describe('abbreviateDisplayName', () => {
    test('handles all known agent model patterns', () => {
      assert.equal(abbreviateDisplayName('Gemini 3.5 Flash (High)'), 'Gemini 3.5 Flash(H)');
      assert.equal(abbreviateDisplayName('Gemini 3.5 Flash (Medium)'), 'Gemini 3.5 Flash(M)');
      assert.equal(abbreviateDisplayName('Gemini 3.5 Flash (Low)'), 'Gemini 3.5 Flash(L)');
      assert.equal(abbreviateDisplayName('Gemini 3.1 Pro (High)'), 'Gemini 3.1 Pro(H)');
      assert.equal(abbreviateDisplayName('Gemini 3.1 Pro (Low)'), 'Gemini 3.1 Pro(L)');
      assert.equal(abbreviateDisplayName('Gemini 4 Argon (Medium)'), 'Gemini 4 Argon(M)');
      assert.equal(abbreviateDisplayName('Gemini 4 Argon (High)'), 'Gemini 4 Argon(H)');
      assert.equal(abbreviateDisplayName('Gemini 4 Argon (Low)'), 'Gemini 4 Argon(L)');
      assert.equal(abbreviateDisplayName('Gemini 4 Carbon (High)'), 'Gemini 4 Carbon(H)');
      assert.equal(abbreviateDisplayName('Gemini 4 Carbon (Medium)'), 'Gemini 4 Carbon(M)');
      assert.equal(abbreviateDisplayName('Gemini 4 Hydrogen (XHigh)'), 'Gemini 4 Hydrogen(XH)');
      assert.equal(abbreviateDisplayName('Claude Sonnet 4.6 (Thinking)'), 'Sonnet 4.6(Th)');
      assert.equal(abbreviateDisplayName('Claude Opus 4.6 (Thinking)'), 'Opus 4.6(Th)');
      assert.equal(abbreviateDisplayName('GPT-OSS 120B (Medium)'), 'GPT-OSS 120B');
    });

    test('passes through unknown names unchanged', () => {
      assert.equal(abbreviateDisplayName('Some Future Model 9.0'), 'Some Future Model 9.0');
      assert.equal(abbreviateDisplayName(''), '');
    });

    test('handles hypothetical future models', () => {
      assert.equal(abbreviateDisplayName('Gemini 4.0 Flash (High)'), 'Gemini 4.0 Flash(H)');
      assert.equal(abbreviateDisplayName('Claude Haiku 5.0 (Thinking)'), 'Haiku 5.0(Th)');
      assert.equal(abbreviateDisplayName('GPT-OSS 200B (Low)'), 'GPT-OSS 200B');
    });
  });

  describe('compactModelName', () => {
    test('produces ultra-short names for provider summary', () => {
      assert.equal(compactModelName('Gemini 3.5 Flash (High)'), 'Flash');
      assert.equal(compactModelName('Gemini 3.5 Flash (Medium)'), 'Flash');
      assert.equal(compactModelName('Gemini 3.1 Pro (Low)'), 'Pro');
      assert.equal(compactModelName('Gemini 4 Argon (Medium)'), 'Argon');
      assert.equal(compactModelName('Gemini 4 Carbon (High)'), 'Carbon');
      assert.equal(compactModelName('Claude Sonnet 4.6 (Thinking)'), 'Sonnet');
      assert.equal(compactModelName('Claude Opus 4.6 (Thinking)'), 'Opus');
      assert.equal(compactModelName('GPT-OSS 120B (Medium)'), 'GPT');
      assert.equal(compactModelName('gemini-3.8-flash-tiered'), 'Flash');
      assert.equal(compactModelName('gemini-3.1-pro-low'), 'Pro');
      assert.equal(compactModelName('gemini-4-argon'), 'Argon');
      assert.equal(compactModelName('gemini-4-argon-high'), 'Argon');
      assert.equal(compactModelName('gemini-4-carbon-high'), 'Carbon');
      assert.equal(compactModelName('Gemini 4 Hydrogen (XHigh)'), 'Hydrogen');
      assert.equal(compactModelName('claude-sonnet-4-6'), 'Sonnet');
      assert.equal(compactModelName('claude-opus-4-6-thinking'), 'Opus');
    });

    test('handles null, undefined, empty, and non-string inputs gracefully', () => {
      assert.equal(compactModelName(null), '');
      assert.equal(compactModelName(undefined), '');
      assert.equal(compactModelName(''), '');
      assert.equal(compactModelName(123), '');
    });
  });

  describe('formatQuotaPercent', () => {
    test('formats percentage accurately without rounding 0.995 up to 100%', () => {
      assert.equal(formatQuotaPercent(1.0), 100);
      assert.equal(formatQuotaPercent(0.9953883), 99);
      assert.equal(formatQuotaPercent(0.9999), 99);
      assert.equal(formatQuotaPercent(0.5), 50);
      assert.equal(formatQuotaPercent(0.0), 0);
      assert.equal(formatQuotaPercent(null), 0);
    });
  });

  describe('formatDuration', () => {
    test('guards non-finite inputs to prevent NaNm and formats valid durations', () => {
      assert.equal(formatDuration(Number.NaN), '');
      assert.equal(formatDuration(Number.POSITIVE_INFINITY), '');
      assert.equal(formatDuration(undefined), '');
      assert.equal(formatDuration(0), 'now');
      assert.equal(formatDuration(-10), 'now');
      assert.equal(formatDuration(1800), '30m');
      assert.equal(formatDuration(3 * 3600 + 12 * 60), '3h12m');
      assert.equal(formatDuration(4 * 86400 + 3 * 3600), '4d3h');
    });
  });

  describe('stripGeminiPrefix', () => {
    test('strips Gemini prefix and keeps version for pro/flash/ultra/nano families', () => {
      assert.equal(stripGeminiPrefix('Gemini 4 Neon'), 'Neon');
      assert.equal(stripGeminiPrefix('Gemini 4 Argon'), 'Argon');
      assert.equal(stripGeminiPrefix('Gemini 4 Carbon'), 'Carbon');
      assert.equal(stripGeminiPrefix('Gemini 3.1 Pro'), '3.1 Pro');
      assert.equal(stripGeminiPrefix('Gemini 3.5 Flash'), '3.5 Flash');
      assert.equal(stripGeminiPrefix('Gemini 3.5 Flash Lite'), '3.5 Flash Lite');
      assert.equal(stripGeminiPrefix('Gemini 2.0 Ultra'), '2.0 Ultra');
      assert.equal(stripGeminiPrefix('Gemini 2 Nano'), '2 Nano');
      assert.equal(stripGeminiPrefix('gemini 3.5 flash'), '3.5 flash');
      assert.equal(stripGeminiPrefix('Gemini 4 Proton'), 'Proton');
      assert.equal(stripGeminiPrefix('Gemini Pro'), 'Pro');
      assert.equal(stripGeminiPrefix('Gemini'), 'Gemini');
      assert.equal(stripGeminiPrefix('  Gemini 4 Neon  '), 'Neon');
      assert.equal(stripGeminiPrefix('Claude Sonnet 4.6'), 'Claude Sonnet 4.6');
      assert.equal(stripGeminiPrefix('GPT-OSS 120B'), 'GPT-OSS 120B');
      assert.equal(stripGeminiPrefix(''), '');
      assert.equal(stripGeminiPrefix(null), '');
      assert.equal(stripGeminiPrefix(undefined), '');
    });
  });

  describe('formatPlanLabel', () => {
    test('shortens known plan labels when compact is true and preserves original otherwise', () => {
      assert.equal(formatPlanLabel('Google AI Ultra'), 'Ultra');
      assert.equal(formatPlanLabel('Google AI Pro'), 'Pro');
      assert.equal(formatPlanLabel('Google AI Plus'), 'Plus');
      assert.equal(formatPlanLabel('Gemini Code Assist Enterprise'), 'Enterprise');
      assert.equal(formatPlanLabel('Gemini Code Assist Standard'), 'Standard');
      assert.equal(formatPlanLabel('  google ai ultra  '), 'Ultra');

      assert.equal(formatPlanLabel('Google AI Ultra', false), 'Google AI Ultra');
      assert.equal(formatPlanLabel('Google AI Pro', false), 'Google AI Pro');
      assert.equal(formatPlanLabel('Free'), 'Free');
      assert.equal(formatPlanLabel('Custom Plan'), 'Custom Plan');
      assert.equal(formatPlanLabel(''), '');
      assert.equal(formatPlanLabel(null), null);
      assert.equal(formatPlanLabel(undefined), undefined);
    });
  });

  describe('truncateText', () => {
    test('truncates long strings with ellipsis and handles edge cases safely', () => {
      assert.equal(truncateText('', 10), '');
      assert.equal(truncateText(null, 10), '');
      assert.equal(truncateText(undefined, 10), '');
      assert.equal(truncateText('short', 10), 'short');
      assert.equal(truncateText('exact', 5), 'exact');
      assert.equal(truncateText('hello world', 8), 'hello w…');
      assert.equal(truncateText('hello world', 8, '...'), 'hello...');

      // maxLen <= ellipsis.length must never overflow maxLen
      assert.equal(truncateText('hello world', 3, '...'), '...');
      assert.equal(truncateText('hello world', 2, '...'), '..');
      assert.equal(truncateText('hello world', 1, '…'), '…');
      assert.equal(truncateText('hello world', 0, '…'), '');
      assert.equal(truncateText('hello world', -2, '…'), '');
      assert.equal(truncateText('hello world', 5, ''), 'hello');
    });
  });

  describe('formatGitStatusSuffix', () => {
    const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');

    test('returns empty string when disabled, missing, or clean with 0 ahead/behind', () => {
      assert.equal(formatGitStatusSuffix(null), '');
      assert.equal(formatGitStatusSuffix(undefined), '');
      assert.equal(
        formatGitStatusSuffix({ staged: false, modified: false, untracked: false, ahead: 0, behind: 0 }),
        ''
      );
      assert.equal(
        formatGitStatusSuffix(
          { staged: true, modified: true, untracked: true, ahead: 2, behind: 1 },
          { showGitStatus: false }
        ),
        ''
      );
    });

    test('formats staged, modified, untracked, and ahead/behind in Unicode and ASCII with theme colors', () => {
      const full = { staged: true, modified: true, untracked: true, ahead: 2, behind: 1 };
      const uni = formatGitStatusSuffix(full, {
        showGitStatus: true,
        unicode: true,
        colors: { green: '\x1b[36m', yellow: '\x1b[35m', cyan: '\x1b[36m', dim: '\x1b[2m', reset: '\x1b[0m' },
      });
      assert.equal(stripAnsi(uni), '+*? ↑2↓1');
      assert.match(uni, /\x1b\[36m\+\x1b\[0m/);
      assert.match(uni, /\x1b\[35m\*\x1b\[0m/);
      assert.match(uni, /\x1b\[2m\?\x1b\[0m/);
      assert.match(uni, /\x1b\[36m↑2\x1b\[0m/);
      assert.match(uni, /\x1b\[35m↓1\x1b\[0m/);

      const asc = formatGitStatusSuffix(full, { showGitStatus: true, unicode: false });
      assert.equal(stripAnsi(asc), '+*? ^2v1');
      assert.doesNotMatch(stripAnsi(asc), /[^\x00-\x7f]/);

      assert.equal(stripAnsi(formatGitStatusSuffix({ ahead: 3, behind: 0 }, { unicode: true })), ' ↑3');
      assert.equal(stripAnsi(formatGitStatusSuffix({ ahead: 0, behind: 4 }, { unicode: false })), ' v4');
      assert.equal(stripAnsi(formatGitStatusSuffix({ staged: true, ahead: 0, behind: 0 })), '+');
    });
  });

  describe('formatAddedDirEntries & formatAddedDirsInline', () => {
    const stripAnsi = (str) => String(str || '').replace(/\x1b\[[0-9;]*m/g, '');

    test('disambiguates duplicate basenames, enforces default maxAddedDirs=2, truncates long names, and sanitizes escapes', () => {
      const entries = formatAddedDirEntries(
        '/work/svc-a/api',
        'api',
        ['/work/svc-b/api', '/work/very-long-workspace-directory-name-exceeding-cap', '/work/extra'],
        {
          '/work/svc-b/api': 'feature/extremely-long-branch-name',
          '/work/very-long-workspace-directory-name-exceeding-cap': 'main\x1b]52;c;evil\x07',
        }
      );
      assert.equal(entries.length, 3);
      assert.equal(entries[0].label, 'svc-b/api');

      const inline = formatAddedDirsInline(entries, { ellipsis: '...' });
      const plain = stripAnsi(inline);
      assert.match(plain, /^\+svc-b\/api\(feature\/extreme\.\.\.\) \+very-long-workspace-d\.\.\.\(main\) \+1$/);
      assert.doesNotMatch(inline, /\x1b\]52|\x07/);

      assert.equal(formatAddedDirsInline(entries, { maxAddedDirs: 0 }), '');
      assert.equal(formatAddedDirsInline([], { maxAddedDirs: 2 }), '');
    });
  });

  describe('LANGUAGE_TEXT adaptive i18n keys', () => {
    test('exposes all adaptive keys for both en and zh locales', () => {
      assert.equal(LANGUAGE_TEXT.en.tokensLabel, 'Tokens');
      assert.equal(LANGUAGE_TEXT.en.contextLabel, 'Context');
      assert.equal(LANGUAGE_TEXT.en.weekAbbr, 'wk');
      assert.equal(LANGUAGE_TEXT.en.agentLabel, 'agent');
      assert.equal(LANGUAGE_TEXT.en.agentsLabel, 'agents');
      assert.equal(LANGUAGE_TEXT.en.bgLabel, 'bg');
      assert.equal(LANGUAGE_TEXT.en.artLabel, 'art');
      assert.equal(LANGUAGE_TEXT.en.queuedLabel, 'queued');
      assert.equal(LANGUAGE_TEXT.en.confirmLabel, 'confirm?');

      assert.equal(LANGUAGE_TEXT.zh.tokensLabel, 'Tokens');
      assert.equal(LANGUAGE_TEXT.zh.contextLabel, '上下文');
      assert.equal(LANGUAGE_TEXT.zh.weekAbbr, '周');
      assert.equal(LANGUAGE_TEXT.zh.agentLabel, '代理');
      assert.equal(LANGUAGE_TEXT.zh.agentsLabel, '代理');
      assert.equal(LANGUAGE_TEXT.zh.bgLabel, '后台');
      assert.equal(LANGUAGE_TEXT.zh.artLabel, '产物');
      assert.equal(LANGUAGE_TEXT.zh.queuedLabel, '排队');
      assert.equal(LANGUAGE_TEXT.zh.confirmLabel, '待确认?');
    });
  });
});
