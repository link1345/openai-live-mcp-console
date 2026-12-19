export type Mode = 'responses' | 'client';
export type Phase = 'idle' | 'connecting' | 'live' | 'closing' | 'closed' | 'incomplete' | 'error';
export type ActivityStatus = 'running' | 'completed' | 'failed';
export type VideoSource = 'camera' | 'screen' | 'window';

export interface Limits {
  maxSessionSeconds: number;
  maxToolCalls: number | 'unlimited';
  budgetUsd: number;
}

export interface SessionOptions extends Limits {
  instructions: string;
  backendInstructions: string;
  enabledTools: string[];
}

export interface ToolInfo {
  id: string;
  name: string;
  description: string;
  readOnly: boolean;
}

export interface McpServerInfo {
  name: string;
  enableToolsByDefault?: boolean;
  transport: 'stdio' | 'http';
  tools: ToolInfo[];
  error?: string;
}

export interface Pricing {
  active: number;
  standby: number;
  videoExtra: number;
  input: number;
  cachedInput: number;
  output: number;
}

export interface Usage {
  seconds: number;
  videoSeconds: number;
  pausedSeconds: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  toolCalls: number;
  liveUsd: number;
  backendUsd: number;
  estimatedUsd: number;
  incomplete: boolean;
}

export const MAX_PROMPT_LENGTH = 8000;
export const MAX_ENABLED_TOOLS = 128;
export const MAX_FINITE_CALLS = 512;
export const INITIAL_SECONDS = 15;

export interface ConsoleConfig {
  csrf: string;
  configured: boolean;
  model: string;
  backendModel: string;
  defaults: SessionOptions;
  ceilings: Limits;
  prices: Pricing;
  catalogTools: ToolInfo[];
  mcpServers: McpServerInfo[];
}

export type ConsoleEvent =
  | { type: 'ready'; mode: Mode; startedAt: number; limits: Limits }
  | {
      type: 'transcript';
      id: string;
      role: 'user' | 'assistant';
      text: string;
      startMs: number;
      endMs: number;
    }
  | { type: 'delegation'; id: string; status: ActivityStatus; mode: Mode; detail: string }
  | {
      type: 'tool';
      id: string;
      delegationId: string;
      name: string;
      server: string;
      startedAt: number;
      durationMs: number | null;
      arguments: unknown;
      result: unknown;
      status: ActivityStatus;
    }
  | { type: 'backend_text'; id: string; text: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'closing'; reason: string }
  | {
      type: 'closed';
      finalized: boolean;
      reason: string;
      usage?: Usage;
    }
  | { type: 'error'; code: string; message: string; action: string };

export interface TranscriptGroup {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  startMs: number;
  endMs: number;
}
