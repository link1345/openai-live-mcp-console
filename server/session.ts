import { randomUUID } from 'node:crypto';
import type { ResponseInput } from 'openai/resources/responses/responses';
import type { ConsoleEvent, Mode, SessionOptions, VideoSource } from '../shared/types.ts';
import type { Settings } from './config.ts';
import type { Gateway, Sideband } from './openai.ts';
import type { SessionTools } from './tools.ts';
import { UsageMeter } from './usage.ts';
import { inputOrder, parallelGroups, parseToolArguments } from './tool-batch.ts';
import { publicError, SampleError } from './errors.ts';
import {
  MAX_TOOL_BATCH_ITEMS,
  TranscriptLedger,
  boundFunctionOutputs,
  commentaryAppends,
  event,
  record,
  sessionConfiguration,
} from './protocol.ts';
import type { FunctionOutput, WireEvent } from './protocol.ts';

const MAX_DELEGATIONS = 128;
interface ToolRequest {
  call_id: string;
  name: string;
  arguments: string;
}
type ToolEvent = Extract<ConsoleEvent, { type: 'tool' }>;
const text = (value: unknown, max = 512) => (typeof value === 'string' ? value.slice(0, max) : '');
const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;

export class LiveSession {
  readonly id = randomUUID();
  readonly owner: string;
  readonly mode: Mode;
  private startedAt = 0;
  readonly settings: Settings;
  readonly gateway: Gateway;
  private options: SessionOptions;
  private tools: SessionTools;
  private meter?: UsageMeter;
  private videoSource: VideoSource | null = null;
  private upstreamId = '';
  private creationRejected = false;
  private sideband?: Sideband;
  private sink?: (event: ConsoleEvent) => void;
  private history: ConsoleEvent[] = [];
  private ledger = new TranscriptLedger();
  private seenEvents = new Set<string>();
  private delegations = new Set<string>();
  private active = new Set<string>();
  private calls = new Set<string>();
  private responseIds = new Map<string, string>();
  private completedResponses = new Set<string>();
  // Active work also includes local tools and queued jobs, which do not accrue
  // model tokens. Track only requests whose backend usage is still outstanding.
  private awaitingUsage = new Set<string>();
  private pending = new Map<string, ToolRequest[]>();
  private running = new Map<string, ToolEvent>();
  private queue: Promise<void> = Promise.resolve();
  private abort = new AbortController();
  private starting = true;
  private closing = false;
  private terminal = false;
  private stopReason = '';
  private lastHeartbeat = Date.now();
  private connected = false;
  private lifetime?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private cleanupTools?: Promise<void>;
  private hangupRequest?: Promise<void>;
  private resolveTerminal!: (event: Extract<ConsoleEvent, { type: 'closed' }>) => void;
  readonly done = new Promise<Extract<ConsoleEvent, { type: 'closed' }>>((resolve) => {
    this.resolveTerminal = resolve;
  });

  constructor(
    owner: string,
    mode: Mode,
    settings: Settings,
    gateway: Gateway,
    options: SessionOptions,
    tools: SessionTools,
  ) {
    this.owner = owner;
    this.mode = mode;
    this.settings = settings;
    this.gateway = gateway;
    this.options = options;
    this.tools = tools;
  }
  get rejectedBeforeCreation() {
    return this.creationRejected;
  }
  get isTerminal() {
    return this.terminal;
  }
  get isClosing() {
    return this.closing;
  }

  async start(sdp: string): Promise<string> {
    let attempted = false;
    try {
      await this.tools.open(this.abort.signal);
      this.abort.signal.throwIfAborted();
      attempted = true;
      const created = await this.gateway.create(
        sessionConfiguration(
          this.mode,
          this.settings.backendModel,
          this.options,
          this.tools.definitions,
          this.settings.maxParallelToolCalls,
        ),
        sdp,
      );
      this.upstreamId = created.session.id;
      this.startedAt = Date.now();
      this.meter = new UsageMeter(this.settings.prices);
      this.abort.signal.throwIfAborted();
      this.lifetime = setTimeout(
        () => void this.stop('Session time limit reached'),
        this.options.maxSessionSeconds * 1000,
      );
      this.sideband = await this.gateway.attach(
        this.upstreamId,
        (value) => this.receive(value),
        () => {
          if (!this.terminal) {
            this.emit(publicError(new Error('Sideband disconnected')));
            void this.stop('Backend connection lost');
          }
        },
      );
      if (this.terminal) {
        this.sideband.close();
        throw new SampleError(409, 'start_cancelled', 'Session ended during startup.');
      }
      if (this.closing) {
        throw new SampleError(409, 'start_cancelled', 'Session startup was cancelled.');
      }
      this.lastHeartbeat = Date.now();
      const { maxSessionSeconds, maxToolCalls, budgetUsd } = this.options;
      this.emit({
        type: 'ready',
        mode: this.mode,
        startedAt: this.startedAt,
        limits: { maxSessionSeconds, maxToolCalls, budgetUsd },
      });
      if (!this.publishUsage()) throw new SampleError(409, 'start_cancelled', this.stopReason);
      this.heartbeat = setInterval(() => {
        this.publishUsage();
        if (Date.now() - this.lastHeartbeat > 15000)
          void this.stop(this.connected ? 'Browser connection lost' : 'Browser did not connect');
      }, 500);
      return created.transport.sdp;
    } catch (error) {
      const status = record(error).status;
      this.creationRejected =
        !attempted ||
        (!this.upstreamId && typeof status === 'number' && status >= 400 && status < 500 && status !== 408);
      if (this.creationRejected && attempted) {
        const code = record(error).code;
        const safeCode = typeof code === 'string' && /^[a-z_]{1,80}$/.test(code) ? code : 'unknown';
        console.warn(`Live session creation rejected (HTTP ${status}; ${safeCode}).`);
      }
      if (!this.terminal) {
        if (this.upstreamId) await this.hangup();
        this.finish(false, 'Session setup did not complete. Final usage is unavailable.');
      }
      if (this.stopReason) throw new SampleError(409, 'start_cancelled', this.stopReason);
      throw error;
    } finally {
      this.starting = false;
    }
  }

  subscribe(sink: (event: ConsoleEvent) => void) {
    if (this.sink)
      throw new SampleError(409, 'already_connected', 'This session already has a browser connection.');
    this.connected = true;
    this.lastHeartbeat = Date.now();
    this.sink = sink;
    for (const value of this.history) sink(value);
    return () => {
      if (this.sink === sink) {
        this.sink = undefined;
        if (!this.terminal) void this.stop('Browser connection closed');
      }
    };
  }
  beat() {
    this.lastHeartbeat = Date.now();
  }
  video(source: VideoSource | null) {
    if (this.terminal || this.closing || this.starting || this.videoSource === source) return;
    this.meter?.video(source !== null);
    this.videoSource = source;
    if (!this.publishUsage()) return;
    // Never forward arbitrary browser instructions to the trusted sideband.
    const content = source
      ? `The caller is sharing a ${source}. Use only new frames for the current view. Do not announce this change.`
      : 'Video sharing stopped. Earlier frames are no longer current. Do not announce this change.';
    this.send(event('session.instructions.append', { delegation_id: null, content }));
  }
  private emit(value: ConsoleEvent) {
    this.history.push(value);
    if (this.history.length > 256) this.history.shift();
    try {
      this.sink?.(value);
    } catch {
      this.sink = undefined;
    }
  }
  private send(value: WireEvent) {
    if (this.terminal || !this.sideband) throw new Error('No active sideband.');
    this.sideband.send(value);
  }
  private publishUsage() {
    if (!this.meter || this.terminal || this.closing) return false;
    const usage = this.meter.snapshot(this.calls.size);
    this.emit({ type: 'usage', usage });
    if (usage.estimatedUsd >= this.options.budgetUsd) void this.stop('Session budget reached');
    else if (usage.seconds >= this.options.maxSessionSeconds) void this.stop('Session time limit reached');
    else if (usage.incomplete) void this.stop('Backend usage unavailable. Budget tracking interrupted');
    return !this.closing;
  }

  // Only this trusted sideband executes tools. Primary data-channel events are
  // never forwarded back here by the browser. Reflected media is dropped first.
  receive(value: WireEvent) {
    if (
      this.terminal ||
      value.type === 'session.input_audio.append' ||
      value.type === 'session.output_audio.delta'
    )
      return;
    const id = text(value.event_id);
    if (id && this.seenEvents.has(id)) return;
    if (id) {
      this.seenEvents.add(id);
      if (this.seenEvents.size > 2048) this.seenEvents.delete(this.seenEvents.values().next().value!);
    }
    if (value.type === 'session.closed') {
      this.finish(this.meter?.live(value.usage, true) ?? false, text(value.reason) || 'Session closed');
      return;
    }
    if (value.type === 'session.usage.updated') {
      this.meter?.live(value.usage);
      this.publishUsage();
      return;
    }
    if (this.closing && value.type !== 'response.event') return;
    if (value.type === 'session.input_transcript.delta' || value.type === 'session.output_transcript.delta') {
      const role = value.type === 'session.input_transcript.delta' ? 'user' : 'assistant';
      const delta = text(value.delta, 4000),
        startMs = number(value.start_ms),
        endMs = number(value.end_ms);
      if (this.ledger.add(id || randomUUID(), role, delta, startMs))
        this.emit({ type: 'transcript', id: id || randomUUID(), role, text: delta, startMs, endMs });
      return;
    }
    if (value.type === 'error') {
      const e = record(value.error);
      this.emit(publicError(e));
      if (e.code === 'responses_validation_failed') {
        void this.stop('Backend configuration rejected');
        return;
      }
      if (
        [
          'session_finalization_failed',
          'response_input_buffer_full',
          'function_call_outputs_required',
          'tool_outputs_required',
        ].includes(text(e.code))
      )
        void this.stop('Protocol finalization failed');
      return;
    }
    if (value.type === 'session.delegation.created') {
      const d = record(value.delegation),
        delegationId = text(d.id);
      if (!delegationId || d.target !== this.mode || this.delegations.has(delegationId)) return;
      const unlimited = this.options.maxToolCalls === 'unlimited';
      if (this.closing || (unlimited ? this.active.size : this.delegations.size) >= MAX_DELEGATIONS) {
        void this.stop('Delegation limit reached');
        return;
      }
      this.delegations.add(delegationId);
      this.active.add(delegationId);
      if (this.mode === 'responses') this.awaitingUsage.add(delegationId);
      if (typeof d.response_id === 'string') this.responseIds.set(d.response_id, delegationId);
      this.emit({
        type: 'delegation',
        id: delegationId,
        status: 'running',
        mode: this.mode,
        detail:
          this.mode === 'responses'
            ? 'Live handed work to Responses.'
            : 'Your server is building context from the conversation.',
      });
      if (this.mode === 'client') {
        // Capture the transcript at the handoff boundary. No task text is carried
        // in the delegation event. Serialize jobs but retain conversation context.
        const context = this.ledger.context();
        const job = this.queue.then(() => this.runBackend(delegationId, context));
        this.queue = job.catch(() => undefined);
      }
      return;
    }
    if (value.type === 'response.event' && this.mode === 'responses') this.receiveResponse(value);
  }

  private async runTools(delegationId: string, requests: ToolRequest[]) {
    if (!this.publishUsage()) return;
    if (requests.length > MAX_TOOL_BATCH_ITEMS) {
      void this.stop('Too many tool calls in one response');
      return;
    }
    const ids = new Set<string>();
    for (const { call_id: id } of requests) {
      if (!id || this.calls.has(id) || ids.has(id)) {
        void this.stop('Duplicate or missing tool call ID');
        return;
      }
      ids.add(id);
    }
    const limit = this.options.maxToolCalls;
    const remaining = limit === 'unlimited' ? requests.length : limit - this.calls.size;
    const batch = requests.slice(0, remaining).map((request) => {
      const tool = this.tools.get(request.name);
      const args = parseToolArguments(request.arguments);
      return { request, args, order: inputOrder(tool?.server, tool?.name, args) };
    });
    const outputs: FunctionOutput[] = [];
    for (const group of parallelGroups(batch, this.settings.maxParallelToolCalls)) {
      // Promise.all preserves request order regardless of completion order.
      const results = await Promise.all(
        group.map(({ request, args }) => this.runTool(delegationId, request, args)),
      );
      for (const result of results) {
        if (!result) return;
        outputs.push(result);
      }
    }
    if (!this.publishUsage()) return;
    if (outputs.length < requests.length) {
      void this.stop('Tool call limit reached');
      return;
    }
    return boundFunctionOutputs(outputs);
  }

  private async runTool(
    delegationId: string,
    { call_id: id, name }: ToolRequest,
    args: Record<string, unknown> | undefined,
  ): Promise<FunctionOutput | undefined> {
    if (!this.publishUsage()) return;
    // Reserve synchronously. Failed and invalid calls consume a slot too.
    this.calls.add(id);
    const tool = this.tools.get(name);
    const start = performance.now();
    const progress: ToolEvent = {
      type: 'tool',
      id,
      delegationId,
      name: tool?.name ?? name.slice(0, 80),
      server: tool?.server ?? 'Not enabled',
      arguments: args ?? {},
      result: null,
      status: 'running',
      startedAt: Date.now(),
      durationMs: null,
    };
    this.running.set(id, progress);
    this.emit(progress);
    let result: unknown = { error: 'Tool is disabled or arguments are invalid.' };
    let failed = true;
    if (tool && args) {
      try {
        const response = await tool.run(args, this.abort.signal);
        result = response.result;
        failed = Boolean(response.failed);
      } catch {
        result = { error: 'Tool failed, timed out or rejected the arguments.' };
      }
    }
    if (!this.running.delete(id)) return;
    this.emit({
      ...progress,
      result,
      status: failed ? 'failed' : 'completed',
      durationMs: performance.now() - start,
    });
    return { type: 'function_call_output', call_id: id, output: JSON.stringify(result) };
  }

  private receiveResponse(envelope: WireEvent) {
    const inner = record(envelope.event),
      response = record(inner.response);
    const responseId = text(response.id) || text(inner.response_id);
    const delegationId = text(envelope.delegation_id) || this.responseIds.get(responseId) || '';
    if (!delegationId || !this.delegations.has(delegationId)) {
      if (inner.type === 'response.output_item.done' && record(inner.item).type === 'function_call')
        void this.stop('Cannot correlate backend tool work');
      return;
    }
    if (responseId && this.completedResponses.has(responseId)) return;
    if (responseId) this.responseIds.set(responseId, delegationId);
    const requests = this.pending.get(delegationId) || [];
    const collect = (value: unknown) => {
      const item = record(value);
      if (item.type !== 'function_call') return;
      const call_id = text(item.call_id);
      if (requests.some((call) => call.call_id === call_id)) return;
      requests.push({ call_id, name: text(item.name), arguments: text(item.arguments, 16 * 1024 + 1) });
    };
    if (inner.type === 'response.output_item.done' && !this.closing) {
      collect(inner.item);
      this.pending.set(delegationId, requests);
    }
    if (inner.type === 'response.output_text.done' && !this.closing)
      this.emit({ type: 'backend_text', id: delegationId, text: text(inner.text, 2400) });
    if (
      !['response.completed', 'response.failed', 'response.incomplete', 'response.error'].includes(
        text(inner.type),
      )
    )
      return;
    if (responseId) this.completedResponses.add(responseId);
    this.pending.delete(delegationId);
    this.awaitingUsage.delete(delegationId);
    this.meter?.backend(response.usage);
    // Account for the response before allowing any of its function calls to run.
    if (!this.publishUsage() || !this.active.has(delegationId)) return;
    if (inner.type !== 'response.completed') {
      this.failed(delegationId);
      this.emit(publicError(new Error('Backend failed')));
      return;
    }
    if (Array.isArray(response.output)) response.output.forEach(collect);
    if (!requests.length) {
      this.completed(delegationId);
      return;
    }
    this.queue = this.queue
      .then(async () => {
        if (!this.active.has(delegationId) || this.closing) return;
        const outputs = await this.runTools(delegationId, requests);
        if (!outputs || this.closing || this.terminal) return;
        for (const item of outputs) this.send(event('response.item.create', { item }));
        this.awaitingUsage.add(delegationId);
        this.send(event('response.create'));
      })
      .catch(() => {
        this.failed(delegationId);
        void this.stop('Tool continuation failed');
      });
  }
  private async runBackend(delegationId: string, context: string) {
    try {
      if (this.abort.signal.aborted || this.terminal) return;
      const input: ResponseInput = [
        {
          role: 'user',
          content: `The voice conversation so far follows. Address the user's latest unresolved request.\n\n${context}`,
        },
      ];
      // Each request is metered, and runTools enforces the session's call limit.
      while (this.publishUsage()) {
        const tools = this.tools.definitions;
        this.awaitingUsage.add(delegationId);
        const response = await this.gateway.client.responses.create(
          {
            model: this.settings.backendModel,
            instructions: this.options.backendInstructions,
            input,
            tools,
            tool_choice: tools.length ? 'auto' : 'none',
            parallel_tool_calls: this.settings.maxParallelToolCalls > 1,
            max_output_tokens: 512,
            store: false,
            include: ['reasoning.encrypted_content'],
          },
          { signal: this.abort.signal, timeout: 25000, maxRetries: 0 },
        );
        if (this.terminal) return;
        this.awaitingUsage.delete(delegationId);
        this.meter?.backend(response.usage);
        if (!this.publishUsage()) return;
        if (response.status !== 'completed') throw new Error('Backend response incomplete.');
        const calls = response.output.filter((item) => item.type === 'function_call');
        if (!calls.length) {
          const result = response.output_text.slice(0, 1200);
          if (!result.trim()) throw new Error('Empty backend answer.');
          this.emit({ type: 'backend_text', id: delegationId, text: result });
          for (const append of commentaryAppends(delegationId, result)) this.send(append);
          this.completed(delegationId);
          return;
        }
        for (const item of response.output) {
          if (item.type === 'function_call' || item.type === 'reasoning' || item.type === 'message')
            input.push(item);
          else throw new Error('Unexpected backend output type.');
        }
        const outputs = await this.runTools(delegationId, calls);
        if (!outputs || this.closing || this.terminal) return;
        input.push(...outputs);
      }
    } catch (error) {
      if (!this.terminal && !this.closing) {
        this.emit(publicError(error));
        if (this.awaitingUsage.has(delegationId)) {
          void this.stop('Backend usage unavailable. Budget tracking interrupted');
          return;
        }
        try {
          for (const append of commentaryAppends(
            delegationId,
            'The backend request could not be completed. Please try again or end this session.',
          ))
            this.send(append);
        } catch {
          /* stop owns final cleanup */
        }
      }
      this.failed(delegationId);
    }
  }
  private completed(id: string) {
    this.active.delete(id);
    this.emit({
      type: 'delegation',
      id,
      mode: this.mode,
      status: 'completed',
      detail: 'Backend work completed.',
    });
  }
  private failed(id: string) {
    if (!this.active.delete(id)) return;
    if (!this.terminal)
      this.emit({
        type: 'delegation',
        id,
        mode: this.mode,
        status: 'failed',
        detail: 'Backend work did not complete.',
      });
  }

  private cancelWork() {
    clearTimeout(this.lifetime);
    clearInterval(this.heartbeat);
    this.abort.abort();
    this.meter?.video(false);
    for (const tool of this.running.values()) {
      this.emit({
        ...tool,
        status: 'failed',
        durationMs: Math.max(0, Date.now() - tool.startedAt),
        result: { error: 'Session ended while the tool was running. Its external outcome is unknown.' },
      });
    }
    this.running.clear();
    for (const id of this.active) this.failed(id);
    this.pending.clear();
  }
  private hangup() {
    this.hangupRequest ??= this.gateway.hangup(this.upstreamId).catch(() => undefined);
    return this.hangupRequest;
  }
  stop(reason = 'Stop requested') {
    if (this.terminal || this.closing) return this.done;
    this.closing = true;
    this.stopReason = reason;
    this.emit({ type: 'closing', reason });
    this.cancelWork();
    if (!this.starting) {
      this.cleanupTools = this.tools.close();
      void this.close();
    } else if (this.upstreamId) {
      // Attachment can take longer than a short session limit.
      void this.hangup();
    }
    return this.done;
  }
  private async close() {
    try {
      this.send(event('session.close'));
    } catch {
      await this.hangup();
      this.finish(false, 'Could not request a graceful close.');
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      this.done,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.settings.closeTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (completed || this.terminal) return;
    if (this.upstreamId) await this.hangup();
    this.finish(false, 'No final session.closed event was received.');
  }
  private finish(finalized: boolean, reason: string) {
    if (this.terminal) return;
    this.cancelWork();
    this.terminal = true;
    const usage = this.meter?.snapshot(this.calls.size, finalized);
    if (usage && (!finalized || this.awaitingUsage.size)) usage.incomplete = true;
    const value: Extract<ConsoleEvent, { type: 'closed' }> = {
      type: 'closed',
      finalized,
      reason: this.stopReason || reason,
      usage,
    };
    this.emit(value);
    this.sideband?.close();
    this.cleanupTools ??= this.tools.close();
    void this.cleanupTools.finally(() => this.resolveTerminal(value));
  }
}
