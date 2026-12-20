import type { Limits, Pricing } from '../shared/types.ts';
import { INITIAL_SECONDS, MAX_FINITE_CALLS } from '../shared/types.ts';
import { loadMcpConfig } from './mcp-config.ts';
import { MAX_TOOL_BATCH_ITEMS } from './protocol.ts';

export interface Settings extends Limits {
  apiKey: string;
  backendModel: string;
  port: number;
  origin: string;
  prices: Pricing;
  mcp: ReturnType<typeof loadMcpConfig>;
  closeTimeoutMs: number;
  maxParallelToolCalls: number;
}
export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): Settings {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const raw = env[key];
    const value = raw ? Number(raw) : fallback;
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(`${key} must be an integer from ${min} to ${max}.`);
    return value;
  };
  const port = integer('PORT', 3000, 1024, 65535);
  const backendModel = env.OPENAI_BACKEND_MODEL?.trim() || 'gpt-5.4-mini';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(backendModel))
    throw new Error('OPENAI_BACKEND_MODEL must be a model ID.');
  if (env.HOST && env.HOST !== '127.0.0.1')
    throw new Error('This local sample only supports HOST=127.0.0.1.');
  const price = (key: string, fallback?: number) => {
    const value = env[key]?.trim() ? Number(env[key]) : fallback;
    if (value === undefined || !Number.isFinite(value) || value < 0 || value > 1000000)
      throw new Error(`${key} must be a non-negative USD rate for ${backendModel}.`);
    return value;
  };
  const mini = ['gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'].includes(backendModel);
  // Live rates per minute. Backend rates per million text tokens.
  const prices: Pricing = {
    active: price('LIVE_ACTIVE_USD_PER_MINUTE', 0.05),
    standby: price('LIVE_STANDBY_USD_PER_MINUTE', 0.02),
    videoExtra: price('LIVE_VIDEO_EXTRA_USD_PER_MINUTE', 0.02),
    input: price('BACKEND_INPUT_USD_PER_1M', mini ? 0.75 : undefined),
    cachedInput: price('BACKEND_CACHED_INPUT_USD_PER_1M', mini ? 0.075 : undefined),
    output: price('BACKEND_OUTPUT_USD_PER_1M', mini ? 4.5 : undefined),
  };
  const budgetUsd = price('MAX_BUDGET_USD', 50);
  if (budgetUsd <= (INITIAL_SECONDS * prices.active) / 60)
    throw new Error('MAX_BUDGET_USD must exceed the WebRTC initialization charge.');
  return {
    apiKey: env.OPENAI_API_KEY?.trim() || '',
    backendModel,
    port,
    origin: `http://127.0.0.1:${port}`,
    maxSessionSeconds: integer('MAX_SESSION_SECONDS', 3600, 1, 7200),
    maxParallelToolCalls: integer('MAX_PARALLEL_TOOL_CALLS', 8, 1, MAX_TOOL_BATCH_ITEMS),
    maxToolCalls:
      env.MAX_TOOL_CALLS?.trim() === 'unlimited'
        ? 'unlimited'
        : integer('MAX_TOOL_CALLS', 24, 0, MAX_FINITE_CALLS),
    budgetUsd,
    prices,
    mcp: loadMcpConfig(env.MCP_CONFIG_PATH, env),
    closeTimeoutMs: 20000,
  };
}
