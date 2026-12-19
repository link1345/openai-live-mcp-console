import { INITIAL_SECONDS } from '../shared/types.ts';
import type { Pricing, Usage } from '../shared/types.ts';
import { record } from './protocol.ts';

const valid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

// Live reports cumulative seconds. Responses reports per-request token totals.
// Use a monotonic clock between reports so a quiet connection cannot bypass a budget.
export class UsageMeter {
  private prices: Pricing;
  private startMs: number;
  private seconds = 0;
  private paused = 0;
  private videoMs = 0;
  private sharingSince?: number;
  private input = 0;
  private cached = 0;
  private output = 0;
  private backendMissing = false;
  constructor(prices: Pricing, now = performance.now()) {
    this.prices = prices;
    this.startMs = now;
  }
  live(value: unknown, final = false) {
    const { seconds, paused_seconds, active_seconds } = record(value);
    if (!valid(seconds)) return false;
    if (final || seconds >= this.seconds) {
      this.seconds = seconds;
      if (valid(paused_seconds)) this.paused = paused_seconds;
      else if (valid(active_seconds)) this.paused = Math.max(0, seconds - active_seconds);
    }
    return true;
  }
  backend(value: unknown) {
    const { input_tokens, output_tokens, input_tokens_details } = record(value);
    const cached = record(input_tokens_details).cached_tokens;
    if (valid(input_tokens)) {
      this.input += input_tokens;
      if (valid(cached)) this.cached += Math.min(input_tokens, cached);
    }
    if (valid(output_tokens)) this.output += output_tokens;
    if (!valid(input_tokens) || !valid(output_tokens)) this.backendMissing = true;
  }
  video(on: boolean, now = performance.now()) {
    if (on) this.sharingSince ??= now;
    else if (this.sharingSince !== undefined) {
      this.videoMs += Math.max(0, now - this.sharingSince);
      this.sharingSince = undefined;
    }
  }
  snapshot(toolCalls: number, final = false, now = performance.now()): Usage {
    const p = this.prices;
    const seconds = final ? this.seconds : Math.max(this.seconds, (now - this.startMs) / 1000);
    const pausedSeconds = Math.min(seconds, this.paused);
    const pendingMs = this.sharingSince === undefined ? 0 : Math.max(0, now - this.sharingSince);
    const videoSeconds = Math.min(seconds, (this.videoMs + pendingMs) / 1000);
    const durationCost = (seconds - pausedSeconds) * p.active + pausedSeconds * p.standby;
    // The 15-second initialization charge is credited against running duration.
    const liveUsd = (Math.max(INITIAL_SECONDS * p.active, durationCost) + videoSeconds * p.videoExtra) / 60;
    const backendUsd =
      ((this.input - this.cached) * p.input + this.cached * p.cachedInput + this.output * p.output) /
      1_000_000;
    return {
      seconds,
      pausedSeconds,
      videoSeconds,
      inputTokens: this.input,
      cachedTokens: this.cached,
      outputTokens: this.output,
      toolCalls,
      liveUsd,
      backendUsd,
      estimatedUsd: liveUsd + backendUsd,
      incomplete: this.backendMissing,
    };
  }
}
