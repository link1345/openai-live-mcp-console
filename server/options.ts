import { z } from 'zod';
import { INITIAL_SECONDS, MAX_ENABLED_TOOLS, MAX_FINITE_CALLS, MAX_PROMPT_LENGTH } from '../shared/types.ts';
import type { SessionOptions } from '../shared/types.ts';
import type { Settings } from './config.ts';
import { SampleError } from './errors.ts';
import { BACKEND_INSTRUCTIONS, FRONTEND_INSTRUCTIONS } from './protocol.ts';
import { catalogTools } from './tools.ts';

export function defaults(settings: Settings): SessionOptions {
  const { maxSessionSeconds, maxToolCalls, budgetUsd } = settings;
  const startupUsd = (INITIAL_SECONDS * settings.prices.active) / 60;
  return {
    maxSessionSeconds: Math.min(180, maxSessionSeconds),
    maxToolCalls,
    budgetUsd: Math.min(budgetUsd, startupUsd < 1 ? 1 : startupUsd + 0.01),
    instructions: FRONTEND_INSTRUCTIONS,
    backendInstructions: BACKEND_INSTRUCTIONS,
    enabledTools: maxToolCalls && !settings.mcp.servers.size ? catalogTools.map((tool) => tool.id) : [],
  };
}

export function parseOptions(value: unknown, settings: Settings): SessionOptions {
  if (value === undefined) return defaults(settings);
  const prompt = z.string().max(MAX_PROMPT_LENGTH).trim().min(1);
  const result = z
    .strictObject({
      instructions: prompt,
      backendInstructions: prompt,
      maxSessionSeconds: z.int().min(1).max(settings.maxSessionSeconds),
      maxToolCalls:
        settings.maxToolCalls === 'unlimited'
          ? z.union([z.literal('unlimited'), z.int().min(0).max(MAX_FINITE_CALLS)])
          : z.int().min(0).max(settings.maxToolCalls),
      budgetUsd: z
        .number()
        .gt((INITIAL_SECONDS * settings.prices.active) / 60)
        .max(settings.budgetUsd),
      enabledTools: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(MAX_ENABLED_TOOLS),
    })
    .safeParse(value);
  if (
    !result.success ||
    new Set(result.data.enabledTools).size !== result.data.enabledTools.length ||
    (result.data.maxToolCalls === 0 && result.data.enabledTools.length)
  )
    throw new SampleError(400, 'invalid_options', 'Check prompts, selected tools and session limits.');
  return result.data;
}
