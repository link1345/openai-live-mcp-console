import test from 'node:test';
import assert from 'node:assert/strict';
import { settingsFromEnv } from '../server/config.ts';
import { defaults, parseOptions } from '../server/options.ts';
import { UsageMeter } from '../server/usage.ts';

const base = settingsFromEnv({ MCP_CONFIG_PATH: 'mcp.example.json' });
const closeTo = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} ≠ ${expected}`);

test('startup credit, cumulative seconds, video switches, standby and final reconciliation', () => {
  const meter = new UsageMeter(base.prices, 0);
  closeTo(meter.snapshot(0, false, 1000).estimatedUsd, 0.0125);
  meter.video(true, 10000);
  meter.video(true, 25000);
  meter.video(false, 40000);
  meter.video(true, 50000);
  meter.live({ seconds: 90 });
  meter.live({ seconds: 85 });
  const ongoing = meter.snapshot(0, false, 80000);
  assert.equal(ongoing.seconds, 90);
  assert.equal(ongoing.videoSeconds, 60);
  meter.video(false, 80000);
  assert.equal(meter.live({ seconds: 120 }, true), true);
  closeTo(meter.snapshot(0, true, 130000).estimatedUsd, 0.12);
  meter.live({ seconds: 120, paused_seconds: 30 }, true);
  closeTo(meter.snapshot(0, true).estimatedUsd, 0.105);
  meter.live({ seconds: 90, active_seconds: 80 }, true);
  assert.equal(meter.snapshot(0, true).pausedSeconds, 10);
  assert.equal(meter.live({ seconds: -10 }), false);
});

test('Responses uses cached input at the discounted rate, accounts for multiple rounds and missing usage', () => {
  const meter = new UsageMeter(base.prices, 0);
  meter.backend({
    input_tokens: 1000000,
    input_tokens_details: { cached_tokens: 500000 },
    output_tokens: 500000,
  });
  meter.backend({ input_tokens: 0, output_tokens: 500000 });
  const usage = meter.snapshot(2, false, 60000);
  closeTo(usage.backendUsd, 4.5 + 0.375 + 0.0375);
  closeTo(usage.liveUsd, 0.05);
  assert.equal(usage.toolCalls, 2);
  assert.equal(usage.incomplete, false);
  meter.backend(undefined);
  assert.equal(meter.snapshot(2).incomplete, true);
});

test('limits use strict numeric validation and cannot exceed operator ceilings', () => {
  const choices = defaults(base);
  assert.deepEqual(parseOptions(undefined, base), choices);
  assert.deepEqual(choices.enabledTools, []);
  assert.equal(parseOptions({ ...choices, maxToolCalls: 0 }, base).maxToolCalls, 0);
  for (const invalid of [
    { maxSessionSeconds: 0 },
    { maxSessionSeconds: 181 },
    { maxSessionSeconds: 1.25 },
    { maxToolCalls: '3' },
    { maxToolCalls: -1 },
    { maxToolCalls: 25 },
    { maxToolCalls: 0, enabledTools: ['search_catalog'] },
    { enabledTools: ['get_product', 'get_product'] },
    { budgetUsd: 1.01 },
    { budgetUsd: 0.0125 },
    { budgetUsd: Number.NaN },
    { instructions: '  ' },
    { backendInstructions: '文'.repeat(8001) },
    { mcpServers: {} },
    { prices: { input: 0 } },
  ])
    assert.throws(() => parseOptions({ ...choices, ...invalid }, base), { code: 'invalid_options' });
});

test('custom backend prices are explicit and invalid limits fail before startup', () => {
  assert.throws(() => settingsFromEnv({ OPENAI_BACKEND_MODEL: 'other' }), /BACKEND_INPUT/);
  const custom = settingsFromEnv({
    MCP_CONFIG_PATH: 'mcp.example.json',
    OPENAI_BACKEND_MODEL: 'other',
    BACKEND_INPUT_USD_PER_1M: '2.5',
    BACKEND_CACHED_INPUT_USD_PER_1M: '0.25',
    BACKEND_OUTPUT_USD_PER_1M: '15',
    LIVE_VIDEO_EXTRA_USD_PER_MINUTE: '0.03',
    MAX_BUDGET_USD: '0.4',
  });
  assert.equal(custom.prices.input, 2.5);
  assert.equal(custom.prices.videoExtra, 0.03);
  assert.equal(custom.budgetUsd, 0.4);
  for (const bad of [
    { MAX_TOOL_CALLS: '-1' },
    { MAX_BUDGET_USD: '0' },
    { MAX_SESSION_SECONDS: 'NaN' },
    { BACKEND_OUTPUT_USD_PER_1M: '-2' },
  ])
    assert.throws(() => settingsFromEnv(bad));
});
