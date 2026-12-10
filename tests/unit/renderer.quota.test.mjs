import { describe, test } from 'node:test';
import assert from 'node:assert';
import { renderHUD } from '../../runtime/renderer.js';
import {
  ANSI_STRIP_RE,
  resolveProviderWindows,
  visibleColumnWidth,
} from '../../runtime/renderer/quota-render.js';

describe('renderer / quota lines', () => {
  describe('table mode', () => {
    test('renders provider 5h and weekly quota windows in two columns', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const now = Date.now();
      const quotaData = [
        {
          id: 'gemini-3.7-flash-medium',
          displayName: 'Gemini 3.7 Flash (Medium)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.87,
          resetTime: new Date(now + 22 * 60 * 1000).toISOString(),
          windows: {
            fiveHour: { remainingFraction: 0.87, resetTime: new Date(now + 22 * 60 * 1000).toISOString(), observedAt: now },
            weekly: { remainingFraction: 0.74, resetTime: new Date(now + (4 * 86400 + 3 * 3600) * 1000).toISOString(), observedAt: now }
          }
        },
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6 (Thinking)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 1.0,
          resetTime: new Date(now + (4 * 3600 + 59 * 60) * 1000).toISOString(),
          windows: {
            fiveHour: { remainingFraction: 1.0, resetTime: new Date(now + (4 * 3600 + 59 * 60) * 1000).toISOString(), observedAt: now },
            weekly: { remainingFraction: 1.0, resetTime: new Date(now + (6 * 86400 + 23 * 3600) * 1000).toISOString(), observedAt: now }
          }
        }
      ];

      const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');
      const clean = stripAnsi(renderHUD(state, agyData, { display: { useNerdFonts: false, unicode: true } }, quotaData));

      // Verify grid and rows
      assert.match(clean, /───/);
      assert.match(clean, /Google 5h\s+\[[█░]+\]\s+87%\s+~22m/);
      assert.match(clean, /Google week\s+\[[█░]+\]\s+74%\s+~4d3h/);
      assert.match(clean, /Claude 5h\s+\[[█░]+\]\s+100%\s+~4h59m/);
      assert.match(clean, /Claude week\s+\[[█░]+\]\s+100%\s+~6d23h/);

      const lines = clean.split('\n');
      const g5Line = lines.find(l => l.includes('Google 5h'));
      const gwLine = lines.find(l => l.includes('Google week'));
      assert.ok(g5Line && gwLine, 'both provider rows exist');
      assert.equal(g5Line.indexOf('│'), gwLine.indexOf('│'), 'vertical separator must align perfectly');
    });

    test('reads providerQuota directly instead of stale lower model windows', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 },
      };
      const now = Date.now();
      const quotaData = [{
        id: 'gemini-3-flash-agent',
        displayName: 'Gemini 3 Flash Agent',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0.9,
        windows: {
          fiveHour: { remainingFraction: 0.95, resetTime: new Date(now + 4 * 60 * 60 * 1000).toISOString(), observedAt: now - 60_000 },
          weekly: { remainingFraction: 0.9, resetTime: new Date(now + 6 * 24 * 60 * 60 * 1000).toISOString(), observedAt: now - 60_000 },
        },
      }];
      quotaData.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.9439, resetTime: new Date(now + (4 * 60 + 10) * 60 * 1000).toISOString() },
          weekly: { remainingFraction: 0.9906, resetTime: new Date(now + (6 * 24 + 23) * 60 * 60 * 1000).toISOString() },
        },
      };

      const clean = renderHUD(state, agyData, { display: { useNerdFonts: false, unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const googleFiveHour = clean.split('\n').find(line => line.includes('Google 5h')) || '';
      const googleWeekly = clean.split('\n').find(line => line.includes('Google week')) || '';

      assert.match(googleFiveHour, /94%\s+~4h10m/);
      assert.match(googleWeekly, /99%\s+~6d23h/);
      assert.doesNotMatch(googleWeekly, /90%/);
    });

    test('renders provider quota table even when models array is empty if providerQuota is present', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const now = Date.now();
      const quotaData = [];
      quotaData.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.95, resetTime: new Date(now + 4 * 3600 * 1000).toISOString() },
          weekly: { remainingFraction: 0.82, resetTime: new Date(now + 6 * 86400 * 1000).toISOString() },
        },
        claude: {
          fiveHour: { remainingFraction: 1.0, resetTime: new Date(now + 4 * 3600 * 1000).toISOString() },
          weekly: { remainingFraction: 1.0, resetTime: new Date(now + 6 * 86400 * 1000).toISOString() },
        },
      };

      const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');
      const clean = stripAnsi(renderHUD(state, agyData, { display: { useNerdFonts: false, unicode: true } }, quotaData));

      assert.doesNotMatch(clean, /Quota loading/);
      assert.match(clean, /Google 5h\s+\[[█░]+\]\s+95%/);
      assert.match(clean, /Google week\s+\[[█░]+\]\s+82%/);
      assert.match(clean, /Claude 5h\s+\[[█░]+\]\s+100%/);
    });

    test('renders Argon row in provider table when argon quota is present', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 },
      };
      const now = Date.now();
      const quotaData = [];
      quotaData.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.95, resetTime: new Date(now + 4 * 3600 * 1000).toISOString() },
          weekly: { remainingFraction: 0.82, resetTime: new Date(now + 6 * 86400 * 1000).toISOString() },
        },
        claude: {
          fiveHour: { remainingFraction: 1.0, resetTime: new Date(now + 4 * 3600 * 1000).toISOString() },
          weekly: { remainingFraction: 1.0, resetTime: new Date(now + 6 * 86400 * 1000).toISOString() },
        },
        argon: {
          weekly: { remainingFraction: 0.65, resetTime: new Date(now + 5 * 86400 * 1000).toISOString() },
        },
      };

      const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');
      const clean = stripAnsi(renderHUD(state, agyData, { display: { useNerdFonts: false, unicode: true } }, quotaData));

      assert.match(clean, /Google 5h\s+\[[█░]+\]\s+95%/);
      assert.match(clean, /Google week\s+\[[█░]+\]\s+82%/);
      assert.match(clean, /Claude 5h\s+\[[█░]+\]\s+100%/);
      assert.match(clean, /Argon week\s+\[[█░]+\]\s+65%\s+~5d/);
    });

    test('models mode renders individual model rows in two columns', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const quotaData = [
        { displayName: 'Gemini 3.5 Flash (High)', remainingFraction: 0.6, resetTime: new Date(Date.now() + 840000).toISOString() },
        { displayName: 'Claude Sonnet 4.6 (Thinking)', remainingFraction: 0.4, resetTime: new Date(Date.now() + 13620000).toISOString() },
        { displayName: 'GPT-OSS 120B (Medium)', remainingFraction: 1.0 }
      ];

      const output = renderHUD(state, agyData, { display: { quotaStyle: 'models', useNerdFonts: false, unicode: true } }, quotaData);
      const lines = output.split('\n');
      const gptLine = lines.find(l => l.includes('GPT-OSS'));
      assert.ok(gptLine, 'GPT-OSS line must exist');
      assert.doesNotMatch(gptLine, /│/, 'Odd/last column must not render vertical divider');

      // Verify vertical grid lines
      assert.match(output, /───/);
      // Verify simplified names
      assert.match(output, /Gemini 3\.5 Flash\(H\)/);
      assert.match(output, /Sonnet 4\.6\(Th\)/);
      assert.match(output, /GPT-OSS 120B/);
      // Verify reset times
      assert.match(output, /~14m/);
      assert.match(output, /~3h47m/);
    });

    test('supports custom columnWidth in models mode', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const quotaData = [
        { displayName: 'Gemini 3.5 Flash (High)', remainingFraction: 0.6 }
      ];
      const config = {
        display: {
          quotaStyle: 'models',
          columnWidth: 45,
          unicode: true
        }
      };
      const output = renderHUD(state, agyData, config, quotaData);
      assert.match(output, /─{91}/);
      assert.match(output, /Gemini 3\.5 Flash\(H\) {5}/);
    });

    test('uses warning/critical colors for both percent text and progress bar', () => {
      const state = { steps: 0, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 }
      };
      const quotaData = [{
        id: 'gemini-3.5-flash-low',
        displayName: 'Gemini 3.5 Flash (Low)',
        remainingFraction: 0.08, // 8%, which is <= 10% critical threshold
        resetTime: null
      }];
      const output = renderHUD(state, agyData, { display: { unicode: true, useNerdFonts: false } }, quotaData);
      assert.match(output, /\x1b\[31m\[/);
    });
  });

  describe('compact mode', () => {
    test('appends current model quota to line 2', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 },
        model: { display_name: 'Claude Sonnet 4.6 (Thinking)' }
      };
      const quotaData = [
        { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6 (Thinking)', modelProvider: 'MODEL_PROVIDER_ANTHROPIC', remainingFraction: 0.2, resetTime: new Date(Date.now() + 4 * 86400000).toISOString() },
        { id: 'gemini-3-flash-agent', displayName: 'Gemini 3.5 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 1, resetTime: new Date(Date.now() + 3600000).toISOString() },
      ];
      const config = { language: 'en', display: { quotaStyle: 'compact', unicode: false } };
      const output = renderHUD(state, agyData, config, quotaData);

      // Single 'Quota:' label, no window suffix — renderer displays only
      // the top-level binding quota.
      assert.match(output, /Quota: 20%/);
      assert.match(output, /Anthropic:/);
      assert.match(output, /Google:/);
      assert.doesNotMatch(output, /─{10}/);
    });

    test('matches current model despite display suffix drift', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 },
        model: {
          id: 'gemini-3-flash-agent',
          display_name: 'Gemini 3.5 Flash (High) Preview'
        }
      };
      const quotaData = [
        { id: 'gemini-3-flash-agent', displayName: 'Gemini 3.5 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.5, resetTime: null },
      ];

      const output = renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'compact', unicode: false } }, quotaData);

      assert.match(output, /Quota: 50%/);
    });

    test('appends current model critical window quota to line 2 instead of top-level remainingFraction', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: {
          display_name: 'Gemini 3.8 Flash (Medium)',
          id: 'gemini-3.8-flash-tiered',
        }
      };
      const now = Date.now();
      const quotaData = [
        {
          id: 'gemini-3.8-flash-tiered',
          displayName: 'gemini-3.8-flash-tiered',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 1.0, // Top-level is 1.0
          resetTime: new Date(now + 4 * 3600 * 1000).toISOString(),
          windows: {
            fiveHour: { remainingFraction: 1.0, resetTime: new Date(now + 4 * 3600 * 1000).toISOString(), observedAt: now },
            weekly: { remainingFraction: 0.82, resetTime: new Date(now + 6 * 86400 * 1000).toISOString(), observedAt: now },
          },
        },
      ];

      const output = renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'compact', unicode: false } }, quotaData);

      // Must pick the binding weekly window (82%), not top-level 100%
      assert.match(output, /Quota: 82%/);
      assert.doesNotMatch(output, /Quota: 100%/);
    });

    test('renders reset countdown on line 2 even when model quota is 100% if resetTime is present', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Claude Sonnet 4.6 (Thinking)' }
      };
      const now = Date.now();
      const quotaData = [
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6 (Thinking)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 1.0,
          resetTime: new Date(now + 4 * 3600 * 1000).toISOString(),
        },
      ];

      const output = renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'compact', unicode: false } }, quotaData);

      assert.match(output, /Quota: 100%.*~4h/);
    });

    test('renders provider-grouped mini bars', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 3.5 Flash (High)' }
      };
      const quotaData = [
        { id: 'gemini-3-flash-agent', displayName: 'Gemini 3.5 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 1, resetTime: null },
        { id: 'gemini-3.1-pro-low', displayName: 'Gemini 3.1 Pro (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.5, resetTime: null },
        { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6 (Thinking)', modelProvider: 'MODEL_PROVIDER_ANTHROPIC', remainingFraction: 0.2, resetTime: null },
        { id: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)', modelProvider: 'MODEL_PROVIDER_OPENAI', remainingFraction: 0.8, resetTime: null },
      ];
      const config = { display: { quotaStyle: 'compact', unicode: true } };
      const output = renderHUD(state, agyData, config, quotaData);

      assert.match(output, /Google:.*Flash.*Pro/);
      assert.match(output, /Anthropic:.*Sonnet/);
      assert.match(output, /OpenAI:.*GPT/);
    });

    test('deduplicates models by family in compact mini bars', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 3.6 Flash (High)' }
      };
      const quotaData = [
        { id: 'gemini-3.6-flash-high', displayName: 'Gemini 3.6 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.8 },
        { id: 'gemini-3.5-flash-high', displayName: 'Gemini 3.5 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.6 },
        { id: 'gemini-3.6-flash-medium', displayName: 'Gemini 3.6 Flash (Medium)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.9 },
        { id: 'gemini-3.1-pro-high', displayName: 'Gemini 3.1 Pro (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.7 },
      ];
      const output = renderHUD(state, agyData, { display: { quotaStyle: 'compact', unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const googleLine = output.split('\n').find(line => line.includes('Google:')) || '';

      assert.equal((googleLine.match(/Flash/g) || []).length, 1);
      assert.equal((googleLine.match(/Pro/g) || []).length, 1);
    });

    test('selects the most constrained quota (lowest remaining fraction) when deduplicating families', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 3.6 Flash (High)' }
      };
      // Test when lowest fraction appears second
      const quotaData1 = [
        { id: 'gemini-3.6-flash-high', displayName: 'Gemini 3.6 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.9 },
        { id: 'gemini-3.5-flash-low', displayName: 'Gemini 3.5 Flash (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.2 },
      ];
      const output1 = renderHUD(state, agyData, { display: { quotaStyle: 'compact', unicode: true } }, quotaData1)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const googleLine1 = output1.split('\n').find(line => line.includes('Google:')) || '';
      // 0.2 -> 20% -> 1 filled (█), 2 empty (░░)
      assert.match(googleLine1, /Flash█░░/);

      // Test when lowest fraction appears first
      const quotaData2 = [
        { id: 'gemini-3.5-flash-low', displayName: 'Gemini 3.5 Flash (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.2 },
        { id: 'gemini-3.6-flash-high', displayName: 'Gemini 3.6 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.9 },
      ];
      const output2 = renderHUD(state, agyData, { display: { quotaStyle: 'compact', unicode: true } }, quotaData2)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const googleLine2 = output2.split('\n').find(line => line.includes('Google:')) || '';
      assert.match(googleLine2, /Flash█░░/);
    });

    test('selects the most constrained quota taking critical window into account in compact mode', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 3.6 Flash (High)' }
      };
      const now = Date.now();
      const quotaData = [
        {
          id: 'gemini-3.6-flash-high',
          displayName: 'Gemini 3.6 Flash (High)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 1.0,
          resetTime: new Date(now + 100 * 3600 * 1000).toISOString(),
          windows: {
            fiveHour: { remainingFraction: 0.0, resetTime: new Date(now + 2 * 3600 * 1000).toISOString(), observedAt: now },
            weekly: { remainingFraction: 1.0, resetTime: new Date(now + 100 * 3600 * 1000).toISOString(), observedAt: now },
          },
        },
        {
          id: 'gemini-3.5-flash-low',
          displayName: 'Gemini 3.5 Flash (Low)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.8,
        },
      ];
      const output = renderHUD(state, agyData, { display: { quotaStyle: 'compact', unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const googleLine = output.split('\n').find(line => line.includes('Google:')) || '';
      // The 0% critical window should make Flash 0% (0 filled, 3 empty ░░░)
      assert.match(googleLine, /Flash░░░/);
    });

    test('filters out image models from compact mini bars', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 3.6 Flash (High)' }
      };
      const quotaData = [
        { id: 'gemini-3.6-flash-high', displayName: 'Gemini 3.6 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.8 },
        { id: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.5 },
      ];
      const output = renderHUD(state, agyData, { display: { quotaStyle: 'compact', unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const googleLine = output.split('\n').find(line => line.includes('Google:')) || '';
      assert.match(googleLine, /Flash/);
      assert.doesNotMatch(googleLine, /Image/);
    });

    test('falls back to the same family and tier across model generations', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 3.7 Flash (High)', id: 'gemini-3.7-flash-high' }
      };
      const quotaData = [{
        id: 'gemini-3.5-flash-high',
        displayName: 'Gemini 3.5 Flash (High)',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0.74,
        resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      }];
      const output = renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'compact', unicode: false } }, quotaData);

      assert.match(output, /Quota: 74%/);
    });

    test('matches Argon family and tier when active model is Gemini 4 Argon', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 4 Argon (Medium)', id: 'gemini-4-argon-medium' }
      };
      const quotaData = [{
        id: 'gemini-4-argon',
        displayName: 'Gemini 4 Argon (Medium)',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0.65,
        resetTime: new Date(Date.now() + 5 * 86400 * 1000).toISOString(),
      }];
      const output = renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'compact', unicode: false } }, quotaData);

      assert.match(output, /Quota: 65%/);
      assert.match(output, /~5d/);
    });

    test('renders Argon alongside Flash and Pro under Google in compact mini bars', () => {
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 4 Argon (Medium)' }
      };
      const quotaData = [
        { id: 'gemini-3.8-flash-tiered', displayName: 'Gemini 3.8 Flash (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.9 },
        { id: 'gemini-3.1-pro-low', displayName: 'Gemini 3.1 Pro (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.7 },
        { id: 'gemini-4-argon', displayName: 'Gemini 4 Argon (Medium)', modelProvider: 'MODEL_PROVIDER_GOOGLE', remainingFraction: 0.5 },
      ];
      const output = renderHUD(state, agyData, { display: { quotaStyle: 'compact', unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const googleLine = output.split('\n').find(line => line.includes('Google:')) || '';

      assert.match(googleLine, /Flash/);
      assert.match(googleLine, /Pro/);
      assert.match(googleLine, /Argon/);
    });

    test('falls back to providerQuota bucket when active model (e.g. Gemini 4 Carbon) is absent from models list', () => {
      const now = Date.now();
      const state = { steps: 1, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 },
        model: { display_name: 'Gemini 4 Carbon (High)', id: 'gemini-4-carbon-high' },
      };
      const quotaData = [
        {
          id: 'gemini-3.8-flash-tiered',
          displayName: 'gemini-3.8-flash-tiered',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.95,
          resetTime: new Date(now + 3 * 3600_000).toISOString(),
          windows: {
            fiveHour: { remainingFraction: 0.95, resetTime: new Date(now + 3 * 3600_000).toISOString(), observedAt: now },
          },
        },
      ];
      quotaData.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.95, resetTime: new Date(now + 3 * 3600_000).toISOString() },
          weekly: { remainingFraction: 0.53, resetTime: new Date(now + (4 * 86400 + 10 * 3600) * 1000).toISOString() },
        },
      };

      const clean = renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'compact', unicode: false } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      assert.match(clean, /Gemini 4 Carbon\(H\)/);
      assert.match(clean, /Quota: 53% ~4d10h/);
    });

    test('preserves model fiveHour resetTime in table mode when providerQuota entry omits resetTime', () => {
      const now = Date.now();
      const reset5h = new Date(now + (4 * 3600 + 59 * 60) * 1000).toISOString();
      const quotaData = [
        {
          id: 'claude-opus-5-5-high',
          displayName: 'Claude Opus 5.5 (High)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 1.0,
          resetTime: reset5h,
          windows: {
            fiveHour: { remainingFraction: 1.0, resetTime: reset5h, observedAt: now },
          },
        },
      ];
      quotaData.providerQuota = {
        claude: {
          fiveHour: { remainingFraction: 1.0, resetTime: undefined },
        },
      };
      const clean = renderHUD({ steps: 1, branch: 'main' }, { context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 } }, { display: { unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      assert.match(clean, /Claude 5h\s+\[[█░]+\]\s+100%\s+~4h59m/);
    });

    test('renders monotonic Session cost from costTotals.sessionUsd across in-session model switches', () => {
      const clean = renderHUD(
        { steps: 2, branch: 'main', costTotals: { todayUsd: 5.2605, weekUsd: 5.2605, sessionUsd: 5.2605 } },
        {
          session_id: 's-switch',
          model: { id: 'gemini-3.8-flash', display_name: 'Gemini 3.8 Flash (High)' },
          context_window: { total_input_tokens: 200_000, total_output_tokens: 60_000, used_percentage: 20 },
        },
        { language: 'en', display: { unicode: false, showCost: true, showDailyCost: true, showWeeklyCost: true } },
        null
      ).replace(/\x1b\[[0-9;]*m/g, '');
      assert.match(clean, /Cost \$5\.26 \| Today \$5\.26 \| Week \$5\.26/);
    });

  });

  describe('diagnostics & loading states', () => {
    test('should explain when quota is unavailable because auth is missing', () => {
      const state = { steps: 0, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const quotaData = [];
      Object.defineProperty(quotaData, 'unavailableReason', {
        value: 'not_logged_in',
        enumerable: false
      });

      const output = renderHUD(state, agyData, { language: 'en', display: { useNerdFonts: false } }, quotaData);

      assert.match(output, /Quota unavailable/);
      assert.match(output, /not logged into Antigravity/);
    });

    test('should explain quota fetch and auth failures', () => {
      const state = { steps: 0, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const expiredToken = [];
      Object.defineProperty(expiredToken, 'unavailableReason', {
        value: 'expired_token',
        enumerable: false
      });
      const authFailed = [];
      Object.defineProperty(authFailed, 'unavailableReason', {
        value: 'auth_failed',
        enumerable: false
      });
      const fetchFailed = [];
      Object.defineProperty(fetchFailed, 'unavailableReason', {
        value: 'quota_fetch_failed',
        enumerable: false
      });

      assert.match(
        renderHUD(state, agyData, { language: 'en', display: { useNerdFonts: false } }, expiredToken),
        /Antigravity token expired/
      );
      assert.match(
        renderHUD(state, agyData, { language: 'en', display: { useNerdFonts: false } }, authFailed),
        /Antigravity auth failed/
      );
      assert.match(
        renderHUD(state, agyData, { language: 'en', display: { useNerdFonts: false } }, fetchFailed),
        /quota fetch failed/
      );
    });

    test('localizes quota diagnostics when language is zh', () => {
      const state = { steps: 0, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const quotaData = [];
      Object.defineProperty(quotaData, 'unavailableReason', {
        value: 'not_logged_in',
        enumerable: false
      });

      const output = renderHUD(state, agyData, { language: 'zh', display: { useNerdFonts: false } }, quotaData);

      assert.match(output, /额度不可用/);
      assert.match(output, /未登录 Antigravity/);
    });

    test('shows loading state when quotaData is empty array without reason', () => {
      const state = { steps: 0, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };

      const outputUnicode = renderHUD(state, agyData, { language: 'en', display: { unicode: true } }, []);
      assert.match(outputUnicode, /Quota loading…/);
      assert.match(outputUnicode, /─+/);

      const outputAscii = renderHUD(state, agyData, { language: 'en', display: { unicode: false } }, []);
      assert.match(outputAscii, /Quota loading\.\.\./);
    });

    test('does not show loading when quotaData is null or undefined', () => {
      const state = { steps: 0, branch: 'main' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };

      const output = renderHUD(state, agyData, { display: { unicode: true } }, null);
      assert.doesNotMatch(output, /Quota loading/);
      assert.doesNotMatch(output, /Quota unavailable/);

      const output2 = renderHUD(state, agyData, { display: { unicode: true } });
      assert.doesNotMatch(output2, /Quota loading/);
    });
  });

  describe('image model quota and rate limit display', () => {
    test('renders Image Quota progress bar when quota is normal and showImageQuota is true', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const quotaData = [
        {
          id: 'gemini-3.1-flash-image',
          displayName: 'Gemini 3.1 Flash Image',
          remainingFraction: 0.9,
          resetTime: new Date(Date.now() + 3 * 3600 * 1000 + 49 * 60 * 1000).toISOString()
        }
      ];

      const output = renderHUD(state, agyData, { language: 'en', display: { unicode: true, useNerdFonts: false, showImageQuota: true } }, quotaData);
      assert.match(output, /Image Quota:/);
      assert.match(output, /90%/);
      assert.match(output, /~3h49m/);
    });

    test('renders Image Quota Exhausted countdown when rate limited', () => {
      const resetTime = new Date(Date.now() + 3 * 3600 * 1000 + 14 * 60 * 1000).toISOString();
      const state = {
        steps: 5,
        branch: 'dev',
        imageExhausted: { exhausted: true, resetTime }
      };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const quotaData = [
        { id: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', remainingFraction: 0.0 }
      ];

      const output = renderHUD(state, agyData, { language: 'en', display: { unicode: true, useNerdFonts: false } }, quotaData);
      assert.match(output, /Image Quota Exhausted/);
      assert.match(output, /03h14m/);
    });

    test('image model is NOT rendered as a table row', () => {
      const state = { steps: 5, branch: 'dev' };
      const agyData = {
        context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 }
      };
      const quotaData = [
        { id: 'gemini-3.5-flash-low', displayName: 'Gemini 3.5 Flash (Low)', remainingFraction: 0.8, resetTime: new Date(Date.now() + 3600000).toISOString() },
        { id: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', remainingFraction: 0.9 }
      ];

      const output = renderHUD(state, agyData, { display: { unicode: true, useNerdFonts: false, quotaStyle: 'table' } }, quotaData);
      // Image model must NOT appear as a separate table column row
      assert.doesNotMatch(output, /Gemini 3\.1 Flash I/);
    });
  });

  describe('divider alignment, ASCII truncation, and Argon 5h label', () => {
    test('provider quota table divider matches row width (67 hbars, 69 total cols <= 80)', () => {
      const now = Date.now();
      const quotaData = [];
      quotaData.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.9, resetTime: new Date(now + 3600_000).toISOString() },
          weekly: { remainingFraction: 0.8, resetTime: new Date(now + 5 * 86400_000).toISOString() },
        },
        claude: {
          fiveHour: { remainingFraction: 0.7, resetTime: new Date(now + 3600_000).toISOString() },
          weekly: { remainingFraction: 0.6, resetTime: new Date(now + 5 * 86400_000).toISOString() },
        },
      };
      const clean = renderHUD({ steps: 1, branch: 'main' }, { context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 } }, { display: { unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      const lines = clean.split('\n');
      const divLine = lines.find(l => l.includes('───'));
      const g5Line = lines.find(l => l.includes('Google 5h'));
      assert.ok(divLine && g5Line);
      assert.equal(divLine.length, g5Line.length);
      assert.equal(divLine.trim().length, 67);
      assert.ok(divLine.length <= 80);
    });

    test('renders Argon 5h label when only fiveHour argon window is present', () => {
      const now = Date.now();
      const quotaData = [];
      quotaData.providerQuota = {
        argon: {
          fiveHour: { remainingFraction: 0.75, resetTime: new Date(now + 2 * 3600_000).toISOString() },
        },
      };
      const clean = renderHUD({ steps: 1, branch: 'main' }, { context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 } }, { display: { unicode: true } }, quotaData)
        .replace(/\x1b\[[0-9;]*m/g, '');
      assert.match(clean, /Argon 5h\s+\[[█░]+\]\s+75%/);
      assert.doesNotMatch(clean, /Argon week/);
    });

    test('models mode divider matches 2-column row width and ASCII truncation does not overflow columns', () => {
      const now = Date.now();
      const quotaData = [
        { id: 'very-long-model', displayName: 'Super Extremely Long Experimental Model Name v99', remainingFraction: 0.6, resetTime: new Date(now + 3600_000).toISOString() },
        { id: 'short-model', displayName: 'Short Model', remainingFraction: 0.8, resetTime: new Date(now + 3600_000).toISOString() },
        { id: 'second-row-a', displayName: 'Gemini 3.5 Flash (High)', remainingFraction: 0.5, resetTime: new Date(now + 3600_000).toISOString() },
        { id: 'second-row-b', displayName: 'Claude Sonnet 4.6 (Thinking)', remainingFraction: 0.4, resetTime: new Date(now + 3600_000).toISOString() },
      ];
      const clean = renderHUD(
        { steps: 1, branch: 'main' },
        { context_window: { total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 } },
        { display: { quotaStyle: 'models', columnWidth: 40, unicode: false } },
        quotaData
      ).replace(/\x1b\[[0-9;]*m/g, '');
      const lines = clean.split('\n');
      const divLine = lines.find(l => l.trim().startsWith('---'));
      const row1 = lines.find(l => l.includes('Short Model'));
      const row2 = lines.find(l => l.includes('Gemini 3.5 Flash'));
      assert.ok(divLine && row1 && row2);
      assert.equal(divLine.trim().length, 83); // columnWidth * 2 + 3
      assert.equal(row1.indexOf('|'), row2.indexOf('|'), 'ASCII truncated column must align | identically');
      assert.equal(row1.length, divLine.length);
      assert.equal(row2.length, divLine.length);
    });
  });

  describe('quota capacity estimation rendering', () => {
    const baseAgyData = {
      model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 },
    };
    const now = Date.now();
    const baseQuotaData = [
      {
        id: 'claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6 (Thinking)',
        modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
        remainingFraction: 0.7,
        resetTime: new Date(now + (3 * 3600 + 12 * 60) * 1000).toISOString(),
        windows: {
          fiveHour: { remainingFraction: 0.7, resetTime: new Date(now + (3 * 3600 + 12 * 60) * 1000).toISOString(), observedAt: now },
          weekly: { remainingFraction: 0.85, resetTime: new Date(now + 5 * 86400_000).toISOString(), observedAt: now },
        },
      },
    ];
    const readyCap = {
      bucket: 'claude',
      modelName: 'Sonnet 4.6',
      modelKey: 'sonnet',
      fiveHour: { status: 'ready', confidence: 'high', isPrior: false, remainingTokens: 420_000, totalTokens: 600_000, remainingFraction: 0.7, exhausted: false },
      weekly: { status: 'ready', confidence: 'high', isPrior: false, remainingTokens: 3_400_000, totalTokens: 4_000_000, remainingFraction: 0.85, exhausted: false },
      criticalWindow: 'fiveHour',
      critical: { status: 'ready', confidence: 'high', isPrior: false, remainingTokens: 420_000, totalTokens: 600_000, remainingFraction: 0.7, exhausted: false },
    };

    const strip = s => s.replace(/\x1b\[[0-9;]*m/g, '');

    test('renders EN/ZH x Unicode/ASCII in table and models modes within 78 columns', () => {
      const cases = [
        { lang: 'en', unicode: true, style: 'table', expected: '  ≈ Est (Sonnet 4.6): 5h ~420k/600k tok │ week ~3.4M/4M tok' },
        { lang: 'zh', unicode: true, style: 'table', expected: '  ≈ 估算 (Sonnet 4.6): 5h ~420k/600k tok │ 周 ~3.4M/4M tok' },
        { lang: 'en', unicode: false, style: 'table', expected: '  ~ Est (Sonnet 4.6): 5h ~420k/600k tok | week ~3.4M/4M tok' },
        { lang: 'zh', unicode: false, style: 'table', expected: '  ~ 估算 (Sonnet 4.6): 5h ~420k/600k tok | 周 ~3.4M/4M tok' },
        { lang: 'en', unicode: true, style: 'models', expected: '  ≈ Est (Sonnet 4.6): 5h ~420k/600k tok │ week ~3.4M/4M tok' },
      ];
      for (const c of cases) {
        const clean = strip(renderHUD(
          { steps: 1, branch: 'main', quotaCapacity: readyCap },
          baseAgyData,
          { language: c.lang, display: { quotaStyle: c.style, unicode: c.unicode } },
          baseQuotaData
        ));
        const capLine = clean.split('\n').at(-1);
        assert.equal(capLine, c.expected);
        assert.ok(visibleColumnWidth(capLine) <= 78, `line width ${visibleColumnWidth(capLine)} > 78`);
      }
    });

    test('renders single-window calibrated (--), prior (*), calibrating, and exhausted (red 0)', () => {
      const singleCap = {
        ...readyCap,
        weekly: { status: 'idle', confidence: 'none', isPrior: false, remainingTokens: null, totalTokens: null },
      };
      const singleClean = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: singleCap },
        baseAgyData,
        { language: 'en', display: { unicode: true } },
        baseQuotaData
      ));
      assert.equal(singleClean.split('\n').at(-1), '  ≈ Est (Sonnet 4.6): 5h ~420k/600k tok │ week --');

      const priorCap = {
        ...readyCap,
        fiveHour: { ...readyCap.fiveHour, isPrior: true, confidence: 'prior', remainingTokens: 600_000 },
        weekly: { ...readyCap.weekly, isPrior: true, confidence: 'prior', remainingTokens: 4_000_000 },
      };
      const priorClean = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: priorCap },
        baseAgyData,
        { language: 'en', display: { unicode: true } },
        baseQuotaData
      ));
      assert.equal(priorClean.split('\n').at(-1), '  ≈ Est (Sonnet 4.6): 5h ~600k/600k tok* │ week ~4M/4M tok*');

      const calCap = {
        bucket: 'claude',
        modelName: 'Sonnet 4.6',
        fiveHour: { status: 'calibrating', observedDeltaQ: 0.012, minDeltaQ: 0.02 },
        weekly: { status: 'idle', observedDeltaQ: 0, minDeltaQ: 0.01 },
      };
      const calEn = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: calCap },
        baseAgyData,
        { language: 'en', display: { unicode: true } },
        baseQuotaData
      ));
      assert.equal(calEn.split('\n').at(-1), '  ≈ Est (Sonnet 4.6): calibrating (1.2%/2%)');

      const calZh = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: calCap },
        baseAgyData,
        { language: 'zh', display: { unicode: true } },
        baseQuotaData
      ));
      assert.equal(calZh.split('\n').at(-1), '  ≈ 估算 (Sonnet 4.6): 校准中 (1.2%/2%)');

      const exhaustedCap = {
        ...readyCap,
        fiveHour: { ...readyCap.fiveHour, remainingTokens: 0, remainingFraction: 0, exhausted: true },
      };
      const exhaustedRaw = renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: exhaustedCap },
        baseAgyData,
        { language: 'en', display: { unicode: true } },
        baseQuotaData
      );
      assert.match(exhaustedRaw, /\x1b\[31m0\x1b\[90m\/600k tok/);
      assert.equal(strip(exhaustedRaw).split('\n').at(-1), '  ≈ Est (Sonnet 4.6): 5h 0/600k tok │ week ~3.4M/4M tok');
    });

    test('adds 0 extra lines when idle or disabled, and caps long model labels to <= 78 columns', () => {
      const idleCap = {
        bucket: 'claude',
        modelName: 'Sonnet 4.6',
        fiveHour: { status: 'idle' },
        weekly: { status: 'idle' },
      };
      const withIdle = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: idleCap },
        baseAgyData,
        { language: 'en', display: { unicode: true } },
        baseQuotaData
      ));
      const withDisabled = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: readyCap },
        baseAgyData,
        { language: 'en', display: { unicode: true, showQuotaCapacity: false } },
        baseQuotaData
      ));
      assert.equal(withIdle, withDisabled);
      assert.doesNotMatch(withIdle, /Est \(/);

      const longCap = { ...readyCap, modelName: 'Super Long Experimental Model Name v99.9' };
      const longClean = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: longCap },
        baseAgyData,
        { language: 'en', display: { unicode: true } },
        baseQuotaData
      ));
      const capLine = longClean.split('\n').at(-1);
      assert.ok(visibleColumnWidth(capLine) <= 78, `long model capacity line ${visibleColumnWidth(capLine)} > 78`);
    });

    test('compact mode appends inline suffix (~420k/600k) on line 2 without adding extra line', () => {
      const outWithCap = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: readyCap },
        baseAgyData,
        { language: 'en', display: { quotaStyle: 'compact', unicode: false } },
        baseQuotaData
      ));
      const outWithoutCap = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: readyCap },
        baseAgyData,
        { language: 'en', display: { quotaStyle: 'compact', unicode: false, showQuotaCapacity: false } },
        baseQuotaData
      ));
      assert.equal(outWithCap.split('\n').length, outWithoutCap.split('\n').length);
      assert.match(outWithCap, /Quota: 70% ~3h12m \(~420k\/600k\)/);
      assert.doesNotMatch(outWithoutCap, /\(~420k\/600k\)/);
    });
  });

  describe('quota available USD budget rendering', () => {
    const strip = s => s.replace(/\x1b\[[0-9;]*m/g, '');
    const now = Date.now();
    const googleAgyData = {
      model: { id: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)' },
      context_window: { total_input_tokens: 1000, total_output_tokens: 200, used_percentage: 5 },
    };
    const googleQuotaData = [
      {
        id: 'gemini-4-carbon-high',
        displayName: 'Gemini 4 Carbon (High)',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        remainingFraction: 0.83,
        resetTime: new Date(now + 2 * 3600_000).toISOString(),
        windows: {
          fiveHour: { remainingFraction: 0.83, resetTime: new Date(now + 2 * 3600_000).toISOString(), observedAt: now },
          weekly: { remainingFraction: 0.495, resetTime: new Date(now + 4 * 86400_000).toISOString(), observedAt: now },
        },
      },
    ];
    const fullCap = {
      bucket: 'google',
      modelName: 'Gemini 4 Carbon',
      modelKey: 'gemini-4-carbon',
      fiveHour: {
        status: 'ready',
        confidence: 'high',
        isPrior: false,
        remainingTokens: 544_000_000,
        totalTokens: 655_000_000,
        remainingUsd: 163.01,
        totalUsd: 196.49,
        remainingFraction: 0.83,
        exhausted: false,
      },
      weekly: {
        status: 'ready',
        confidence: 'high',
        isPrior: false,
        remainingTokens: 1_210_000_000,
        totalTokens: 2_440_000_000,
        remainingUsd: 362.25,
        totalUsd: 732.44,
        remainingFraction: 0.495,
        exhausted: false,
      },
      criticalWindow: 'weekly',
      critical: {
        status: 'ready',
        confidence: 'high',
        isPrior: false,
        remainingTokens: 1_210_000_000,
        totalTokens: 2_440_000_000,
        remainingUsd: 362.25,
        totalUsd: 732.44,
        remainingFraction: 0.495,
        exhausted: false,
      },
    };

    test('renders Budget line above Est line in EN/ZH x Unicode/ASCII within 78 columns', () => {
      const cases = [
        {
          lang: 'en',
          unicode: true,
          expectedBudget: '  ≈ Budget (Google): 5h ~$163.01/$196.49 │ week ~$362.25/$732.44',
          expectedEst: '  ≈ Est (Gemini 4 Carbon): 5h ~544M/655M tok │ week ~1.2B/2.4B tok',
        },
        {
          lang: 'zh',
          unicode: true,
          expectedBudget: '  ≈ 可用费用 (Google): 5h ~$163.01/$196.49 │ 周 ~$362.25/$732.44',
          expectedEst: '  ≈ 估算 (Gemini 4 Carbon): 5h ~544M/655M tok │ 周 ~1.2B/2.4B tok',
        },
        {
          lang: 'en',
          unicode: false,
          expectedBudget: '  ~ Budget (Google): 5h ~$163.01/$196.49 | week ~$362.25/$732.44',
          expectedEst: '  ~ Est (Gemini 4 Carbon): 5h ~544M/655M tok | week ~1.2B/2.4B tok',
        },
      ];

      for (const c of cases) {
        const clean = strip(renderHUD(
          { steps: 1, branch: 'main', quotaCapacity: fullCap },
          googleAgyData,
          { language: c.lang, display: { quotaStyle: 'table', unicode: c.unicode } },
          googleQuotaData
        ));
        const lines = clean.split('\n');
        assert.equal(lines.at(-2), c.expectedBudget);
        assert.equal(lines.at(-1), c.expectedEst);
        assert.ok(visibleColumnWidth(lines.at(-2)) <= 78);
        assert.ok(visibleColumnWidth(lines.at(-1)) <= 78);
      }
    });

    test('supports prior (*), exhausted ($0), independent showQuotaBudget / showQuotaCapacity toggles, and compact mode', () => {
      const priorExhausted = {
        ...fullCap,
        fiveHour: { ...fullCap.fiveHour, remainingUsd: 0, remainingTokens: 0, remainingFraction: 0, exhausted: true },
        weekly: { ...fullCap.weekly, isPrior: true, confidence: 'prior' },
      };
      const clean = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: priorExhausted },
        googleAgyData,
        { language: 'en', display: { unicode: true } },
        googleQuotaData
      ));
      assert.equal(clean.split('\n').at(-2), '  ≈ Budget (Google): 5h $0/$196.49 │ week ~$362.25/$732.44*');

      // Only Budget enabled (Est hidden)
      const budgetOnly = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: fullCap },
        googleAgyData,
        { language: 'en', display: { unicode: true, showQuotaBudget: true, showQuotaCapacity: false } },
        googleQuotaData
      ));
      assert.match(budgetOnly, /Budget \(Google\)/);
      assert.doesNotMatch(budgetOnly, /Est \(/);

      // Only Est enabled (Budget hidden)
      const estOnly = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: fullCap },
        googleAgyData,
        { language: 'en', display: { unicode: true, showQuotaBudget: false, showQuotaCapacity: true } },
        googleQuotaData
      ));
      assert.doesNotMatch(estOnly, /Budget \(Google\)/);
      assert.match(estOnly, /Est \(Gemini 4 Carbon\)/);

      // Compact mode inline budget + tokens
      const compactClean = strip(renderHUD(
        { steps: 1, branch: 'main', quotaCapacity: fullCap },
        googleAgyData,
        { language: 'en', display: { quotaStyle: 'compact', unicode: true } },
        googleQuotaData
      ));
      assert.match(compactClean, /Quota: 49% ~4d0h \(~\$362\.25\/\$732\.44 · ~1\.2B\/2\.4B\)/);
    });
  });

  describe('zero-epoch resetTime rendering', () => {
    const strip = (s) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');

    test('does not render ~now for zero-epoch resetTime in table, models, or compact modes and preserves valid fallback resetTime', () => {
      const futureReset = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
      const quotaData = [
        {
          id: 'gemini-3.5-flash-low',
          displayName: 'Gemini 3.5 Flash (Medium)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 1,
          resetTime: '1970-01-01T00:00:00Z',
          windows: {
            fiveHour: { remainingFraction: 0.85, resetTime: futureReset, observedAt: Date.now() },
            weekly: { remainingFraction: 1, resetTime: '0001-01-01T00:00:00Z', observedAt: Date.now() },
          },
        },
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6 (Thinking)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 1,
          resetTime: '1970-01-01T00:00:00Z',
          windows: {
            fiveHour: { remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z', observedAt: Date.now() },
            weekly: { remainingFraction: 1, resetTime: '0001-01-01T00:00:00Z', observedAt: Date.now() },
          },
        },
      ];
      quotaData.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.85, resetTime: '1970-01-01T00:00:00Z' },
          weekly: { remainingFraction: 1, resetTime: '0001-01-01T00:00:00Z' },
        },
        claude: {
          fiveHour: { remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
          weekly: { remainingFraction: 1, resetTime: '0001-01-01T00:00:00Z' },
        },
      };
      const state = { steps: 1, branch: 'main', quotaCapacity: null };
      const agyData = {
        model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' },
        context_window: { total_input_tokens: 1000, total_output_tokens: 500, used_percentage: 5, context_window_size: 1000000 },
      };

      const tableOut = strip(renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'table', unicode: false } }, quotaData));
      assert.doesNotMatch(tableOut, /~now/, 'table mode must not render ~now for zero-epoch resetTime');
      assert.match(tableOut, /Google 5h.*85%.*~[23]h/, 'table mode must preserve valid model resetTime when summary carries zero-epoch resetTime');

      const modelsOut = strip(renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'models', unicode: false } }, quotaData));
      assert.doesNotMatch(modelsOut, /~now/, 'models mode must not render ~now for zero-epoch resetTime');

      const compactOut = strip(renderHUD(state, agyData, { language: 'en', display: { quotaStyle: 'compact', unicode: false } }, quotaData));
      assert.doesNotMatch(compactOut, /~now/, 'compact mode must not render ~now for zero-epoch resetTime');
    });
  });

  describe('resolveProviderWindows', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    const in2h = new Date(now + 2 * 3600_000).toISOString();
    const in4h = new Date(now + 4 * 3600_000).toISOString();
    const in3d = new Date(now + 3 * 86400_000).toISOString();
    const in6d = new Date(now + 6 * 86400_000).toISOString();
    const past1h = new Date(now - 3600_000).toISOString();

    test('aggregates model windows by provider, picks newest observedAt with lower fraction tie-break, and ignores image models', () => {
      const data = [
        {
          id: 'gemini-3.1-flash-image',
          displayName: 'Gemini 3.1 Flash Image',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.1,
          windows: {
            fiveHour: { remainingFraction: 0.1, resetTime: in2h, observedAt: now },
          },
        },
        {
          id: 'gemini-3.5-flash-high',
          displayName: 'Gemini 3.5 Flash (High)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.8,
          windows: {
            fiveHour: { remainingFraction: 0.8, resetTime: in2h, observedAt: now - 60_000 },
            weekly: { remainingFraction: 0.7, resetTime: in6d, observedAt: now },
          },
        },
        {
          id: 'gemini-3.1-pro-low',
          displayName: 'Gemini 3.1 Pro (Low)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.9,
          windows: {
            fiveHour: { remainingFraction: 0.9, resetTime: in4h, observedAt: now },
            weekly: { remainingFraction: 0.5, resetTime: in3d, observedAt: now },
          },
        },
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6 (Thinking)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 0.6,
          resetTime: in2h,
        },
        {
          id: 'gpt-oss-120b-medium',
          displayName: 'GPT-OSS 120B (Medium)',
          remainingFraction: 0.4,
          resetTime: in3d,
        },
      ];

      const resolved = resolveProviderWindows(data, now);
      assert.equal(resolved.Google.fiveHour.remainingFraction, 0.9);
      assert.equal(resolved.Google.fiveHour.resetTime, in4h);
      assert.equal(resolved.Google.weekly.remainingFraction, 0.5);
      assert.equal(resolved.Google.weekly.resetTime, in3d);
      assert.equal(resolved.Claude.fiveHour.remainingFraction, 0.6);
      assert.equal(resolved.Claude.fiveHour.resetTime, in2h);
      assert.equal(resolved.Claude.weekly.remainingFraction, 0.4);
      assert.equal(resolved.Claude.weekly.resetTime, in3d);
      assert.equal(resolved.Argon.fiveHour, null);
      assert.equal(resolved.Argon.weekly, null);
    });

    test('applies authoritative providerQuota override while preserving non-expired model resetTime and ignoring expired overrides', () => {
      const data = [
        {
          id: 'gemini-3.5-flash-high',
          displayName: 'Gemini 3.5 Flash (High)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.7,
          windows: {
            fiveHour: { remainingFraction: 0.7, resetTime: in2h, observedAt: now },
            weekly: { remainingFraction: 0.6, resetTime: in6d, observedAt: now },
          },
        },
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6 (Thinking)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 0.8,
          windows: {
            fiveHour: { remainingFraction: 0.8, resetTime: in4h, observedAt: now },
          },
        },
      ];
      data.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.92, resetTime: undefined },
          weekly: { remainingFraction: 0.1, resetTime: past1h },
        },
        claude: {
          fiveHour: { remainingFraction: 0.95, resetTime: in2h },
          weekly: { remainingFraction: 0.88, resetTime: null },
        },
      };

      const resolved = resolveProviderWindows(data, now);
      assert.equal(resolved.Google.fiveHour.remainingFraction, 0.92);
      assert.equal(resolved.Google.fiveHour.resetTime, in2h);
      // Expired providerQuota.google.weekly must not override valid model window
      assert.equal(resolved.Google.weekly.remainingFraction, 0.6);
      assert.equal(resolved.Google.weekly.resetTime, in6d);
      assert.equal(resolved.Claude.fiveHour.remainingFraction, 0.95);
      assert.equal(resolved.Claude.fiveHour.resetTime, in2h);
      assert.equal(resolved.Claude.weekly.remainingFraction, 0.88);
      assert.equal(resolved.Claude.weekly.resetTime, null);
    });

    test('resolves Argon 5h, weekly, and combined windows accurately without leaking Argon into Google', () => {
      const fiveHourOnly = Object.assign([], {
        providerQuota: {
          argon: { fiveHour: { remainingFraction: 0.75, resetTime: in2h } },
        },
      });
      const r1 = resolveProviderWindows(fiveHourOnly, now);
      assert.equal(r1.Argon.fiveHour.remainingFraction, 0.75);
      assert.equal(r1.Argon.weekly, null);
      assert.equal(r1.Google.fiveHour, null);

      const bothWindows = Object.assign(
        [
          {
            id: 'gemini-4-argon',
            displayName: 'Gemini 4 Argon (Medium)',
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
            remainingFraction: 0.5,
          },
        ],
        {
          providerQuota: {
            argon: {
              fiveHour: { remainingFraction: 0.8, resetTime: in2h },
              weekly: { remainingFraction: 0.6, resetTime: in6d },
            },
          },
        }
      );
      const r2 = resolveProviderWindows(bothWindows, now);
      assert.equal(r2.Argon.fiveHour.remainingFraction, 0.8);
      assert.equal(r2.Argon.weekly.remainingFraction, 0.6);
      assert.equal(r2.Google.fiveHour, null);
      assert.equal(r2.Google.weekly, null);

      // Argon model without resetTime should populate weekly only, not fiveHour
      const modelOnly = [
        {
          id: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon (Medium)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.55,
        },
      ];
      const r3 = resolveProviderWindows(modelOnly, now);
      assert.equal(r3.Argon.fiveHour, null);
      assert.equal(r3.Argon.weekly.remainingFraction, 0.55);
      assert.equal(r3.Argon.weekly.resetTime, null);
    });

    test('handles zero-epoch resetTime by preserving valid model resetTime and normalizing invalid resetTime to null', () => {
      const data = [
        {
          id: 'gemini-3.5-flash-low',
          displayName: 'Gemini 3.5 Flash (Low)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 0.85,
          windows: {
            fiveHour: { remainingFraction: 0.85, resetTime: in4h, observedAt: now },
            weekly: { remainingFraction: 1, resetTime: '0001-01-01T00:00:00Z', observedAt: now },
          },
        },
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6 (Thinking)',
          modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
          remainingFraction: 1,
          windows: {
            fiveHour: { remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z', observedAt: now },
          },
        },
      ];
      data.providerQuota = {
        google: {
          fiveHour: { remainingFraction: 0.85, resetTime: '1970-01-01T00:00:00Z' },
          weekly: { remainingFraction: 1, resetTime: '0001-01-01T00:00:00Z' },
        },
        claude: {
          fiveHour: { remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
        },
      };

      const resolved = resolveProviderWindows(data, now);
      assert.equal(resolved.Google.fiveHour.remainingFraction, 0.85);
      assert.equal(resolved.Google.fiveHour.resetTime, in4h);
      assert.equal(resolved.Google.weekly.remainingFraction, 1);
      assert.equal(resolved.Google.weekly.resetTime, null);
      assert.equal(resolved.Claude.fiveHour.remainingFraction, 1);
      assert.equal(resolved.Claude.fiveHour.resetTime, null);

      // Also when model windows alone carry zero-epoch resetTime without providerQuota
      const modelOnlyZero = [
        {
          id: 'gemini-3.5-flash-low',
          displayName: 'Gemini 3.5 Flash (Low)',
          modelProvider: 'MODEL_PROVIDER_GOOGLE',
          remainingFraction: 1,
          windows: {
            fiveHour: { remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z', observedAt: now },
          },
        },
      ];
      const rModel = resolveProviderWindows(modelOnlyZero, now);
      assert.equal(rModel.Google.fiveHour.remainingFraction, 1);
      assert.equal(rModel.Google.fiveHour.resetTime, null);
    });

    test('handles null, undefined, empty array, and plain object with providerQuota safely', () => {
      const empty = resolveProviderWindows(null, now);
      assert.deepEqual(empty, {
        Google: { fiveHour: null, weekly: null },
        Claude: { fiveHour: null, weekly: null },
        Argon: { fiveHour: null, weekly: null },
      });

      const objOnly = resolveProviderWindows(
        { providerQuota: { google: { fiveHour: { remainingFraction: 0.5, resetTime: in2h } } } },
        now
      );
      assert.equal(objOnly.Google.fiveHour.remainingFraction, 0.5);
      assert.equal(objOnly.Google.fiveHour.resetTime, in2h);
    });
  });

  describe('visibleColumnWidth and ANSI_STRIP_RE', () => {
    test('measures ASCII, ANSI escapes, CJK, emoji, variation selectors, and ZWJ accurately', () => {
      assert.equal(visibleColumnWidth(''), 0);
      assert.equal(visibleColumnWidth(null), 0);
      assert.equal(visibleColumnWidth(undefined), 0);
      assert.equal(visibleColumnWidth('hello'), 5);
      assert.equal(visibleColumnWidth('\x1b[36mhello\x1b[0m'), 5);
      assert.equal('a\x1b[31mb\x1b[0mc'.replace(ANSI_STRIP_RE, ''), 'abc');

      // CJK & fullwidth = 2, box drawing = 1
      assert.equal(visibleColumnWidth('中文'), 4);
      assert.equal(visibleColumnWidth('上下文 25% │ 周'), 15);

      // Emoji in 0x1f300..0x1faff = 2
      assert.equal(visibleColumnWidth('🚀'), 2);
      assert.equal(visibleColumnWidth('🔥 status'), 9);
      assert.equal(visibleColumnWidth('\x1b[32m🎉\x1b[0m ok'), 5);

      // Variation selectors (0xfe0e, 0xfe0f) and ZWJ (0x200d) = 0
      assert.equal(visibleColumnWidth('a\ufe0eb'), 2);
      assert.equal(visibleColumnWidth('a\ufe0fb'), 2);
      assert.equal(visibleColumnWidth('🖼️'), 2); // U+1F5BC (2) + U+FE0F (0)
      assert.equal(visibleColumnWidth('a\u200db'), 2);
      assert.equal(visibleColumnWidth('👨\u200d💻'), 4); // U+1F468 (2) + U+200D (0) + U+1F4BB (2)
    });
  });
});
