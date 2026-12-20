import { test, type TestContext } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { settingsFromEnv } from '../server/config.ts';
import { defaults } from '../server/options.ts';
import { LiveSession } from '../server/session.ts';
import type { Gateway } from '../server/openai.ts';
import type { WireEvent } from '../server/protocol.ts';
import { ToolDirectory } from '../server/tools.ts';
import type { ConsoleEvent, Mode, SessionOptions } from '../shared/types.ts';
import { reduceEvent, emptyState } from '../client/state.ts';

const usage = { input_tokens: 80, input_tokens_details: { cached_tokens: 10 }, output_tokens: 5 };
const call = (id: string, name = 'get_product', args = { id: 'sample-backpack-b' }) => ({
  type: 'function_call',
  name,
  call_id: id,
  arguments: JSON.stringify(args),
});
const delegation = (mode: Mode, id = 'd1') => ({
  type: 'session.delegation.created',
  delegation: { id, target: mode },
});
const envelope = (event: WireEvent, delegation_id = 'd1') => ({
  type: 'response.event',
  delegation_id,
  event,
});
const completion = (id: string, output: unknown[] = [], tokens: unknown = usage) =>
  envelope({ type: 'response.completed', response: { id, output, usage: tokens } });

async function fixture(
  t: TestContext,
  mode: Mode,
  patch: Partial<SessionOptions> = {},
  useMcp = false,
  parallel?: number,
) {
  const settings = settingsFromEnv({
    MCP_CONFIG_PATH: 'mcp.example.json',
    MAX_PARALLEL_TOOL_CALLS: parallel?.toString(),
  });
  settings.closeTimeoutMs = 40;
  const directory = new ToolDirectory(settings.mcp.servers);
  const id = useMcp
    ? (await directory.discover())[0].tools.find((tool) => tool.name === 'get_time')!.id
    : 'get_product';
  const options = {
    ...defaults(settings),
    instructions: 'テスト用の音声指示',
    backendInstructions: 'backend prompt',
    enabledTools: [id],
    ...patch,
  };
  const events: ConsoleEvent[] = [];
  const sent: WireEvent[] = [];
  const requests: Record<string, unknown>[] = [];
  const responses: unknown[] = [];
  let created: Record<string, unknown> = {};
  let hangups = 0;
  const gateway: Gateway = {
    client: {
      responses: {
        create: async (request: Record<string, unknown>) => {
          requests.push(structuredClone(request));
          return responses.shift();
        },
      },
    } as unknown as Gateway['client'],
    create: async (config) => {
      created = config;
      return { session: { id: 'upstream' }, transport: { type: 'webrtc', sdp: 'v=0 answer' } };
    },
    attach: async () => ({ send: (e) => sent.push(e), close() {} }),
    hangup: async () => {
      hangups++;
    },
  };
  const tools = directory.select(options.enabledTools);
  const session = new LiveSession('owner', mode, settings, gateway, options, tools);
  t.after(async () => {
    session.receive({ type: 'session.closed', usage: { seconds: 1 } });
    await session.done;
    await directory.dispose();
  });
  await session.start('v=0 offer');
  session.subscribe((event) => events.push(event));
  return {
    session,
    options,
    id,
    tools,
    events,
    sent,
    created,
    requests,
    responses,
    hangups: () => hangups,
    view: () => events.reduce(reduceEvent, emptyState()),
  };
}

for (const mode of ['responses', 'client'] as const) {
  test(`${mode} overlaps calls, keeps a failed result and continues once in request order`, async (t) => {
    const f = await fixture(t, mode);
    const started: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.tools.get(f.id)!.run = async ({ id }) => {
      started.push(String(id));
      if (id === 'first') await gate;
      if (id === 'second') throw new Error('failed');
      return { result: id };
    };
    const batch = ['first', 'second', 'third'].map((id) => call(id, f.id, { id }));
    f.responses.push(
      { status: 'completed', usage, output: batch },
      { status: 'completed', usage, output: [], output_text: 'ok' },
    );
    f.session.receive(delegation(mode));
    f.session.receive(completion('r1', batch));
    await setImmediate();
    const settings =
      mode === 'responses'
        ? (f.created.delegation as { responses: Record<string, unknown> }).responses
        : f.requests[0];
    assert.equal(settings.parallel_tool_calls, true);
    assert.deepEqual(started, ['first', 'second', 'third']);
    assert.deepEqual(
      f.view().activities[0].tools.map((c) => c.status),
      ['running', 'failed', 'completed'],
    );
    assert.equal(f.sent.length, 0);
    finish();
    await setImmediate();
    const outputs =
      mode === 'responses'
        ? f.sent.filter((e) => e.type === 'response.item.create').map((e) => e.item)
        : (f.requests[1].input as unknown[]).slice(-3);
    assert.deepEqual(
      outputs.map((item) => (item as { call_id: string }).call_id),
      started,
    );
    assert.deepEqual(
      f.view().activities[0].tools.map((c) => c.id),
      started,
    );
    assert.equal(f.view().usage?.toolCalls, 3);
    if (mode === 'responses') assert.equal(f.sent.filter((e) => e.type === 'response.create').length, 1);
    else assert.equal(f.requests.length, 2);
  });

  test(`${mode} cancellation aborts both in-flight tools and never starts queued work`, async (t) => {
    const f = await fixture(t, mode, {}, false, 2);
    let aborted = 0;
    f.tools.get(f.id)!.run = (_, signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted++;
            resolve({ result: 'late' });
          },
          { once: true },
        );
      });
    const batch = [call('a'), call('b'), call('c')];
    f.responses.push({ status: 'completed', usage, output: batch });
    f.session.receive(delegation(mode));
    f.session.receive(completion('r1', batch));
    await setImmediate();
    assert.equal(f.view().activities[0].tools.length, 2);
    void f.session.stop();
    await setImmediate();
    assert.equal(aborted, 2);
    assert.deepEqual(
      f.view().activities[0].tools.map((c) => c.status),
      ['failed', 'failed'],
    );
    assert.deepEqual(
      f.sent.map((e) => e.type),
      ['session.close'],
    );
  });

  test(`${mode} setting concurrency to one disables parallel requests and execution`, async (t) => {
    const f = await fixture(t, mode, {}, false, 1);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.tools.get(f.id)!.run = async () => {
      await gate;
      return { result: 'done' };
    };
    const batch = [call('a'), call('b')];
    f.responses.push(
      { status: 'completed', usage, output: batch },
      { status: 'completed', usage, output: [], output_text: 'ok' },
    );
    f.session.receive(delegation(mode));
    f.session.receive(completion('r1', batch));
    await setImmediate();
    const settings =
      mode === 'responses'
        ? (f.created.delegation as { responses: Record<string, unknown> }).responses
        : f.requests[0];
    assert.equal(settings.parallel_tool_calls, false);
    assert.equal(f.view().activities[0].tools.length, 1);
    finish();
    await setImmediate();
    assert.deepEqual(
      f.view().activities[0].tools.map((c) => c.status),
      ['completed', 'completed'],
    );
  });

  for (const limit of ['unlimited', 6] as const) {
    test(`${mode} with limit ${limit} completes six sequential tools in a single delegation`, async (t) => {
      const f = await fixture(t, mode, { maxToolCalls: limit });
      const calls = Array.from({ length: 6 }, (_, i) => call('step-' + i));
      if (mode === 'client') {
        f.responses.push(...calls.map((fn) => ({ status: 'completed', usage, output: [fn] })), {
          status: 'completed',
          usage,
          output: [],
          output_text: 'Finished',
        });
      }
      f.session.receive(delegation(mode));
      if (mode === 'responses') {
        for (const fn of calls) {
          f.session.receive(envelope({ type: 'response.output_item.done', item: fn }));
          f.session.receive(completion('response-' + fn.call_id));
          await setImmediate();
        }
        f.session.receive(completion('final'));
      }
      await setImmediate();
      const view = f.view();
      assert.equal(view.usage?.toolCalls, 6);
      assert.equal(view.usage?.inputTokens, 7 * usage.input_tokens);
      assert.equal(view.activities.length, 1);
      assert.equal(view.activities[0].status, 'completed');
      assert.deepEqual(
        view.activities[0].tools.map((tool) => tool.id),
        calls.map((fn) => fn.call_id),
      );
      assert.equal(f.session.isClosing, false);
      assert.equal(
        f.sent.some((e) => e.type === 'session.close'),
        false,
      );
      if (mode === 'responses') assert.equal(f.sent.filter((e) => e.type === 'response.create').length, 6);
      else assert.equal(f.requests.length, 7);
    });
  }

  test(`${mode} unlimited passes 512 calls and 128 delegations while still enforcing the budget`, async (t) => {
    const f = await fixture(t, mode, { maxToolCalls: 'unlimited' });
    for (let i = 0; i < 513; i++) {
      const id = 'work' + i;
      const fn = call('tool' + i);
      if (mode === 'client')
        f.responses.push(
          { status: 'completed', usage, output: [fn] },
          { status: 'completed', usage, output: [], output_text: 'done' },
        );
      f.session.receive(delegation(mode, id));
      if (mode === 'responses') f.session.receive({ ...completion('r' + i, [fn]), delegation_id: id });
      await setImmediate();
      if (mode === 'responses') f.session.receive({ ...completion('end' + i), delegation_id: id });
    }
    assert.equal(f.events.filter((e) => e.type === 'tool' && e.status === 'completed').length, 513);
    assert.equal(f.session.isClosing, false);
    f.session.receive({ type: 'session.usage.updated', usage: { seconds: 1500 } });
    assert.ok(f.session.isClosing);
    assert.ok(f.events.some((e) => e.type === 'closing' && e.reason === 'Session budget reached'));
  });

  test(`${mode} mode executes only the selected stdio tool with edited prompts and one timed history entry`, async (t) => {
    const f = await fixture(t, mode, {}, true);
    const { session, id, sent, created, responses, requests, events } = f;
    const fn = { type: 'function_call', call_id: 'c1', name: id, arguments: '{"timeZone":"Asia/Tokyo"}' };
    assert.equal(created.model, 'gpt-live-1.2');
    assert.equal(created.instructions, f.options.instructions);
    assert.doesNotMatch(JSON.stringify(created), /example-mcp|list_time_zones|sample-backpack-b/);
    if (mode === 'responses') {
      const params = (
        created.delegation as { responses: { instructions: string; tools: { name: string }[] } }
      ).responses;
      assert.equal(params.instructions, f.options.backendInstructions);
      assert.deepEqual(
        params.tools.map((t) => t.name),
        [id],
      );
      session.receive(delegation(mode));
      session.receive(envelope({ type: 'response.output_item.done', item: fn }));
      assert.equal(events.filter((e) => e.type === 'tool').length, 0);
      session.receive(completion('r1', [fn]));
      session.receive(completion('r1', [fn]));
    } else {
      responses.push(
        { status: 'completed', usage, output: [fn] },
        { status: 'completed', usage, output: [], output_text: 'Local time received.' },
      );
      session.receive({ type: 'session.input_transcript.delta', delta: '東京の時刻', event_id: 'x' });
      session.receive(delegation(mode));
    }
    await t.waitFor(() => assert.equal(sent.length, mode === 'client' ? 1 : 2), {
      timeout: 5000,
      interval: 10,
    });
    if (mode === 'responses') {
      assert.deepEqual(
        sent.map((e) => e.type),
        ['response.item.create', 'response.create'],
      );
      assert.match(JSON.stringify(sent[0]), /GMT\+9/);
      session.receive(completion('r2'));
    } else {
      assert.equal(requests.length, 2);
      assert.equal(requests[0].instructions, f.options.backendInstructions);
      assert.match(JSON.stringify(requests[0].input), /東京の時刻/);
      assert.match(JSON.stringify(requests[1].input), /GMT\+9/);
      assert.deepEqual(
        (requests[0].tools as { name: string }[]).map((t) => t.name),
        [id],
      );
      assert.equal(sent[0].type, 'session.commentary.append');
    }
    const view = f.view();
    assert.equal(view.usage?.inputTokens, 160);
    assert.equal(view.usage?.cachedTokens, 20);
    assert.equal(view.usage?.toolCalls, 1);
    assert.equal(view.activities[0].status, 'completed');
    assert.equal(view.activities[0].tools.length, 1);
    const [history] = view.activities[0].tools;
    assert.equal(history.name, 'get_time');
    assert.equal(history.server, 'clock');
    assert.deepEqual(history.arguments, { timeZone: 'Asia/Tokyo' });
    assert.equal(history.status, 'completed');
    assert.ok(history.durationMs !== null && history.durationMs >= 0);
    assert.match(JSON.stringify(history.result), /GMT\+9/);
  });

  test(`${mode} checks token cost before running the next tool`, async (t) => {
    const { session, sent, events, responses } = await fixture(t, mode, { budgetUsd: 0.02 });
    const expensive = { input_tokens: 0, output_tokens: 3000 };
    responses.push({ status: 'completed', usage: expensive, output: [call('c1')] });
    session.receive(delegation(mode));
    session.receive(completion('r', [call('c1')], expensive));
    await setImmediate();
    assert.equal(session.isClosing, true);
    assert.deepEqual(
      sent.map((e) => e.type),
      ['session.close'],
    );
    assert.equal(events.filter((e) => e.type === 'tool').length, 0);
    session.receive({ type: 'session.closed', reason: 'client_closed', usage: { seconds: 2 } });
    const final = await session.done;
    assert.equal(final.reason, 'Session budget reached');
    assert.equal(final.usage?.outputTokens, 3000);
    assert.ok(final.usage!.estimatedUsd >= 0.02);
  });

  test(`${mode} distinguishes a confirmed Live close from a missing backend charge`, async (t) => {
    const f = await fixture(t, mode, { enabledTools: [] });
    let reply!: (value: unknown) => void;
    f.responses.push(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    f.session.receive(delegation(mode));
    await setImmediate();
    if (mode === 'client') assert.equal(f.requests[0].tool_choice, 'none');
    void f.session.stop();
    f.session.receive({ type: 'session.closed', usage: { seconds: 20 } });
    const receipt = await f.session.done;
    assert.equal(receipt.finalized, true);
    assert.equal(receipt.usage?.incomplete, true);
    assert.equal(receipt.usage?.seconds, 20);
    reply({ status: 'completed', usage, output: [], output_text: 'Too late' });
    await setImmediate();
    assert.equal(f.view().usage?.inputTokens, 0);
    assert.deepEqual(
      f.sent.map((event) => event.type),
      ['session.close'],
    );
  });

  test(`${mode} reserves one slot for a batch and refuses excess calls`, async (t) => {
    const { session, sent, view, responses } = await fixture(t, mode, { maxToolCalls: 1 });
    const batch = [call('c1'), call('c2')];
    responses.push({ status: 'completed', usage, output: batch });
    session.receive(delegation(mode));
    session.receive(completion('r', batch));
    await setImmediate();
    assert.equal(session.isClosing, true);
    assert.equal(view().reason, 'Tool call limit reached');
    assert.deepEqual(
      sent.map((e) => e.type),
      ['session.close'],
    );
    assert.equal(view().activities[0].tools.length, 1);
    assert.equal(view().activities[0].tools[0].status, 'completed');
    session.receive({ type: 'session.closed', usage: { seconds: 1 } });
    assert.equal((await session.done).usage?.toolCalls, 1);
  });
}

test('disabled tools fail without running, and one continuation follows the full batch', async (t) => {
  const { session, sent, view } = await fixture(t, 'responses');
  session.receive(delegation('responses'));
  session.receive(completion('a', [call('c1', 'search_catalog'), call('c2')]));
  await setImmediate();
  assert.deepEqual(
    sent.map((e) => e.type),
    ['response.item.create', 'response.item.create', 'response.create'],
  );
  assert.deepEqual(
    view().activities[0].tools.map((tool) => tool.status),
    ['failed', 'completed'],
  );
  assert.equal(view().usage?.toolCalls, 2);
});

test('a cumulative duration update stops a pending tool, cancels it, and blocks late continuations', async (t) => {
  const { session, sent, tools, view } = await fixture(t, 'responses', { budgetUsd: 0.05 });
  let aborted = false;
  tools.get('get_product')!.run = (_args, signal) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        resolve({ result: { late: true } });
      });
    });
  session.receive(delegation('responses'));
  session.receive(completion('r1', [call('c1')]));
  await setImmediate();
  assert.equal(view().activities[0].tools[0].status, 'running');
  session.receive({ type: 'session.usage.updated', usage: { seconds: 60 } });
  session.receive(completion('r2', [call('c2')]));
  await setImmediate();
  assert.ok(aborted);
  assert.equal(view().reason, 'Session budget reached');
  assert.equal(view().activities[0].tools[0].status, 'failed');
  assert.deepEqual(
    sent.map((e) => e.type),
    ['session.close'],
  );
});

test('time limit applies without Live usage messages and disconnect fallback stays incomplete', async (t) => {
  const { session, hangups } = await fixture(t, 'responses', { maxSessionSeconds: 1 });
  const final = await session.done;
  assert.equal(final.reason, 'Session time limit reached');
  assert.equal(final.finalized, false);
  assert.equal(final.usage?.incomplete, true);
  assert.equal(hangups(), 1);
});

test('video surcharge alone can exhaust budget without backend or usage events', async (t) => {
  const { session, sent } = await fixture(t, 'responses', { budgetUsd: 0.0126 });
  session.video('window');
  session.video('window');
  await setTimeout(650);
  assert.deepEqual(
    sent.map((e) => e.type),
    ['session.instructions.append', 'session.close'],
  );
  const final = await session.done;
  assert.equal(final.reason, 'Session budget reached');
  assert.ok(final.usage!.videoSeconds > 0);
});

test('no usage in a response stops further spending and is labeled incomplete', async (t) => {
  const { session, view } = await fixture(t, 'responses');
  session.receive(delegation('responses'));
  session.receive(completion('r1', [], null));
  assert.ok(session.isClosing);
  session.receive({ type: 'session.closed', usage: { seconds: 0.2 } });
  assert.equal(view().final, true);
  assert.equal(view().usage?.incomplete, true);
});

test('usage delivered while closing counts, without executing any late function calls', async (t) => {
  const f = await fixture(t, 'responses');
  f.session.receive(delegation('responses'));
  void f.session.stop();
  f.session.receive(completion('r1', [call('c1')]));
  f.session.receive({ type: 'session.closed', usage: { seconds: 25 } });
  const receipt = await f.session.done;
  assert.equal(receipt.usage?.incomplete, false);
  assert.equal(receipt.usage?.inputTokens, usage.input_tokens);
  assert.equal(receipt.usage?.toolCalls, 0);
  assert.deepEqual(
    f.sent.map((event) => event.type),
    ['session.close'],
  );
});

test('a pending continuation keeps the known token charge but marks the estimate partial', async (t) => {
  const f = await fixture(t, 'responses');
  f.session.receive(delegation('responses'));
  f.session.receive(completion('r1', [call('c1')]));
  await setImmediate();
  assert.equal(f.sent.at(-1)?.type, 'response.create');
  void f.session.stop();
  f.session.receive({ type: 'session.closed', usage: { seconds: 21 } });
  const receipt = await f.session.done;
  assert.equal(receipt.usage?.incomplete, true);
  assert.equal(receipt.usage?.inputTokens, usage.input_tokens);
  assert.equal(receipt.usage?.toolCalls, 1);
});

test('client mode stops after a lost backend request with unknown token usage', async (t) => {
  const f = await fixture(t, 'client');
  f.responses.push(Promise.reject(new Error('network failure')));
  f.session.receive(delegation('client'));
  await setImmediate();
  assert.ok(f.session.isClosing);
  assert.match(f.view().reason, /Budget tracking interrupted/);
  f.session.receive({ type: 'session.closed', usage: { seconds: 2 } });
  assert.equal((await f.session.done).usage?.incomplete, true);
});

test('an asynchronous tool schema rejection stops the session without exposing provider details', async (t) => {
  const f = await fixture(t, 'responses');
  f.session.receive({
    type: 'error',
    error: { code: 'responses_validation_failed', message: 'private details' },
  });
  assert.ok(f.session.isClosing);
  assert.equal(f.view().reason, 'Backend configuration rejected');
  assert.match(JSON.stringify(f.events), /selected tool schemas/);
  assert.doesNotMatch(JSON.stringify(f.events), /private details/);
});

test('cancellation during attachment hangs up exactly once before the sideband is ready', async () => {
  const settings = settingsFromEnv({ MCP_CONFIG_PATH: 'mcp.example.json' });
  const options = defaults(settings);
  let hangups = 0;
  let complete!: () => void;
  let attached = false;
  const gateway: Gateway = {
    client: {} as Gateway['client'],
    create: async () => ({ session: { id: 'upstream' }, transport: { type: 'webrtc', sdp: 'v=0' } }),
    attach: async () =>
      new Promise((resolve) => {
        attached = true;
        complete = () =>
          resolve({
            send() {
              assert.fail('No commands after cancellation');
            },
            close() {},
          });
      }),
    hangup: async () => {
      hangups++;
    },
  };
  const directory = new ToolDirectory(settings.mcp.servers);
  const session = new LiveSession('owner', 'client', settings, gateway, options, directory.select([]));
  const starting = session.start('v=0');
  await setImmediate();
  assert.ok(attached);
  const done = session.stop('Startup cancelled');
  assert.equal(hangups, 1);
  complete();
  await assert.rejects(starting, { code: 'start_cancelled' });
  assert.equal((await done).finalized, false);
  assert.equal(hangups, 1);
  await directory.dispose();
});

test('raised session limits remain active past 180s and $1 and stop at 60 minutes', async (t) => {
  const f = await fixture(t, 'responses', { maxSessionSeconds: 3600, budgetUsd: 50 });
  f.session.receive({ type: 'session.usage.updated', usage: { seconds: 3599 } });
  assert.ok(f.view().usage!.estimatedUsd > 1);
  assert.equal(f.session.isClosing, false);
  f.session.receive({ type: 'session.usage.updated', usage: { seconds: 3600 } });
  assert.equal(f.view().reason, 'Session time limit reached');
});

test('a $50 budget stops pending work when cumulative costs cross the selected limit', async (t) => {
  const f = await fixture(t, 'responses', { maxSessionSeconds: 3600, budgetUsd: 50 });
  f.session.receive(delegation('responses'));
  f.session.receive(
    completion('expensive', [call('blocked')], { input_tokens: 0, output_tokens: 12_000_000 }),
  );
  assert.equal(f.view().reason, 'Session budget reached');
  assert.equal(f.view().usage?.toolCalls, 0);
});

test('zero calls removes all tools and unsolicited requests never execute', async (t) => {
  const f = await fixture(t, 'responses', { enabledTools: [], maxToolCalls: 0 });
  const delegationConfig = f.created.delegation as { responses: { tools: unknown[]; tool_choice: string } };
  assert.deepEqual(delegationConfig.responses.tools, []);
  assert.equal(delegationConfig.responses.tool_choice, 'none');
  f.session.receive(delegation('responses'));
  f.session.receive(completion('r1', [call('c1')]));
  await setImmediate();
  assert.equal(f.view().reason, 'Tool call limit reached');
  assert.equal(f.view().usage?.toolCalls, 0);
  assert.equal(f.view().activities[0].tools.length, 0);
});

test('sample catalog retains the weekend result and a final response is allowed after the last slot', async (t) => {
  const f = await fixture(t, 'responses', { enabledTools: ['search_catalog'], maxToolCalls: 1 });
  f.session.receive(delegation('responses'));
  f.session.receive(
    completion('r1', [
      {
        type: 'function_call',
        name: 'search_catalog',
        call_id: 'catalog',
        arguments: '{"use_case":"weekend","max_price":120}',
      },
    ]),
  );
  await setImmediate();
  f.session.receive(completion('r2'));
  const { tools, status } = f.view().activities[0];
  assert.equal(status, 'completed');
  assert.equal(tools[0].status, 'completed');
  assert.match(JSON.stringify(tools[0].result), /Sample Backpack B.*"price":95/);
  assert.equal(f.session.isClosing, false);
});
