import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { loadMcpConfig } from '../server/mcp-config.ts';
import { ToolDirectory } from '../server/tools.ts';
import { selectionAfterDiscovery } from '../client/state.ts';
import { inputOrder, parallelGroups } from '../server/tool-batch.ts';

test('Gua overlaps different controls but keeps press/release, reset and state reads ordered', () => {
  const step = (name: string, args: Record<string, unknown>, server = 'gui-mcp') => ({
    name,
    order: inputOrder(server, name, args),
  });
  const batch = [
    step('key_down', { code: 'KeyD' }),
    step('key_down', { code: 'Space' }),
    step('key_down', { code: 'KeyD' }, 'another'),
    step('key_up', { code: 'KeyD' }),
    step('key_up', { code: 'Space' }),
    step('get_game_input_state', {}),
    step('set_game_input_action', { actionId: 'move' }),
    step('press_game_input_action', { actionId: 'jump' }),
    step('release_game_input_action', { actionId: 'move' }),
    step('release_all_game_inputs', {}),
    step('get_ui_tree', {}),
  ];
  assert.deepEqual(
    [...parallelGroups(batch, 8)].map((g) => g.map((t) => t.name)),
    [
      ['key_down', 'key_down', 'key_down'],
      ['key_up', 'key_up'],
      ['get_game_input_state'],
      ['set_game_input_action', 'press_game_input_action'],
      ['release_game_input_action'],
      ['release_all_game_inputs'],
      ['get_ui_tree'],
    ],
  );
});

test('only opted-in servers select tools on first load and refresh respects manual switches', () => {
  const make = (name: string, n: number, enableToolsByDefault?: boolean) => ({
    name,
    transport: 'stdio' as const,
    enableToolsByDefault,
    tools: Array.from({ length: n }, (_, i) => ({
      name: String(i),
      id: 'mcp_' + name + i,
      description: '',
      readOnly: true,
    })),
  });
  const servers = [make('gui', 53, true), make('other', 5)];
  const first = selectionAfterDiscovery([], servers, new Set());
  assert.deepEqual(
    first,
    servers[0].tools.map((t) => t.id),
  );
  const edited = ['get_product', ...first.slice(1)];
  assert.deepEqual(selectionAfterDiscovery(edited, servers, new Set(['gui'])), edited);
  assert.equal(selectionAfterDiscovery([], [make('large', 200, true)], new Set()).length, 128);
});

test('mcpServers detects transports, expands secrets server-side and rejects malformed commands', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'live-console-'));
  const path = join(folder, 'mcp.json');
  t.after(() => {
    unlinkSync(path);
    rmdirSync(folder);
  });
  const read = (entries: unknown) => {
    writeFileSync(path, JSON.stringify({ mcpServers: entries }));
    return loadMcpConfig(path, { LOCAL_TOKEN: 'test-token' });
  };
  const { servers } = read({
    local: {
      command: 'node',
      args: ['example.ts'],
      enableToolsByDefault: true,
      env: { TOKEN: '${env:LOCAL_TOKEN}' },
    },
    example: {
      type: 'streamable-http',
      url: 'http://127.0.0.1:3001/mcp',
      headers: { Authorization: 'Bearer ${LOCAL_TOKEN}' },
    },
    ignored: { disabled: true, url: 'https://example.com', headers: { Authorization: '${UNUSED}' } },
  });
  assert.equal(servers.size, 2);
  const local = servers.get('local')!;
  assert.ok('command' in local);
  assert.equal(local.cwd, folder);
  assert.deepEqual(local.env, { TOKEN: 'test-token' });
  const remote = servers.get('example')!;
  assert.ok('url' in remote);
  assert.equal(remote.headers?.Authorization, 'Bearer test-token');
  const exposed = JSON.stringify(new ToolDirectory(servers).summary());
  assert.equal(JSON.parse(exposed)[0].enableToolsByDefault, true);
  assert.doesNotMatch(exposed, /test-token|example.ts|127.0.0.1|headers|command/);
  for (const invalid of [
    { url: 'file:///bad' },
    { url: 'https://name:pass@example.com/' },
    { type: 'stdio', url: 'https://example.com' },
    { command: '', args: [] },
    { command: 'node', url: 'http://localhost' },
    { command: 'node', env: { TOKEN: '${MISSING}' } },
    { command: 'node', shell: true },
  ])
    assert.throws(() => read({ invalid }));
  writeFileSync(path, '{secret-value');
  assert.throws(
    () => loadMcpConfig(path, {}),
    (error: Error) => !error.message.includes('secret-value'),
  );
  assert.throws(() => loadMcpConfig('dist/mcp.json', {}), /frontend/);
});

test('stdio discovery, per-tool permissions, validation, tool-side errors and cleanup', async (t) => {
  const { servers } = loadMcpConfig('mcp.example.json', {});
  const directory = new ToolDirectory(servers);
  t.after(() => directory.dispose());
  const [server] = await directory.discover();
  assert.equal(server.transport, 'stdio');
  assert.equal(server.error, undefined);
  assert.equal(server.tools.length, 2);
  const clock = server.tools.find((tool) => tool.name === 'get_time')!;
  assert.match(clock.id, /^[a-zA-Z0-9_-]{1,64}$/);
  const tools = directory.select([clock.id]);
  t.after(() => tools.close());
  const { signal } = new AbortController();
  await tools.open(signal);
  assert.equal(tools.definitions.length, 1);
  assert.equal(tools.definitions[0].strict, false);
  assert.equal(tools.get('get_time'), undefined);
  assert.equal(tools.get('get_product'), undefined);
  assert.equal(tools.get(server.tools.find((tool) => tool.id !== clock.id)!.id), undefined);
  const run = tools.get(clock.id)!.run;
  assert.equal((await run({}, signal)).failed, true);
  assert.equal((await run({ timeZone: 'NoSuchLocation' }, signal)).failed, true);
  const response = await run({ timeZone: 'Asia/Tokyo' }, signal);
  assert.equal(response.failed, false);
  assert.match(JSON.stringify(response.result), /GMT\+9/);
  await tools.close();
  assert.equal(tools.get(clock.id), undefined);
});

test('real Streamable HTTP discovery, collision-free names, request headers, filtered tools and stale definitions', async (t) => {
  let description = 'Echo a short note';
  let invoked = 0;
  let requests = 0;
  let unblock!: () => void;
  const bothReceived = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  let pending = 0;
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: 'fixture', version: '1.0' });
    mcp.registerTool(
      'echo',
      { description, inputSchema: z.object({ text: z.string() }) },
      async ({ text }) => {
        invoked++;
        if (text.startsWith('parallel-')) {
          if (++pending === 2) unblock();
          await bothReceived;
        }
        return {
          content: [{ type: 'text', text }],
          structuredContent: { answer: text },
          _meta: { private: 'unpublished' },
        };
      },
    );
    mcp.registerTool('disabled', { inputSchema: z.object({}) }, () => ({ content: [] }));
    return mcp;
  });
  const server = createServer(async (req, res) => {
    requests++;
    if (req.headers.authorization !== 'Bearer test-token') {
      res.writeHead(401).end();
      return;
    }
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const response = await handler.fetch(
      new Request(`http://${req.headers.host}/mcp`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: body.length ? Buffer.concat(body).toString() : undefined,
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await handler.close();
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const remote = {
    url: `http://127.0.0.1:${address.port}/mcp`,
    timeoutMs: 5000,
    headers: { Authorization: 'Bearer test-token' },
  };
  const directory = new ToolDirectory(
    new Map([
      ['a-b', { ...remote, allowedTools: ['echo'] }],
      ['a.b', { ...remote, disabledTools: ['disabled'] }],
      ['bad', { ...remote, headers: { Authorization: 'wrong' } }],
    ]),
  );
  t.after(() => directory.dispose());
  assert.equal(requests, 0);
  const [first, second, bad] = await directory.discover();
  assert.equal(first.error, undefined);
  assert.equal(first.tools.length, 1);
  assert.equal(second.tools.length, 1);
  assert.ok(bad.error);
  assert.doesNotMatch(JSON.stringify([first, second, bad]), /test-token|wrong|127.0.0.1/);
  const id = first.tools[0].id;
  assert.notEqual(id, second.tools[0].id);
  assert.throws(() => directory.select(['echo']), { code: 'tools_unavailable' });
  const tools = directory.select([id]);
  t.after(() => tools.close());
  const { signal } = new AbortController();
  await tools.open(signal);
  const tool = tools.get(id)!;
  assert.equal(tools.get(second.tools[0].id), undefined);
  assert.equal((await tool.run({ text: 5 }, signal)).failed, true);
  assert.equal(invoked, 0);
  const result = await tool.run({ text: 'hello' }, signal);
  assert.deepEqual(result.result, {
    isError: false,
    content: ['hello'],
    structuredContent: { answer: 'hello' },
  });
  assert.equal(invoked, 1);
  const long = await tool.run({ text: '大'.repeat(5000) }, signal);
  assert.match(JSON.stringify(long.result), /truncated/);
  // The fixture withholds both responses until it receives two concurrent calls.
  const labels = ['parallel-a', 'parallel-b'];
  const replies = await Promise.all(labels.map((text) => tool.run({ text }, signal)));
  assert.deepEqual(
    replies.map((r) => r.result),
    labels.map((text) => ({
      isError: false,
      content: [text],
      structuredContent: { answer: text },
    })),
  );
  await tools.close();
  description = 'Changed';
  const stale = directory.select([id]);
  t.after(() => stale.close());
  await assert.rejects(stale.open(signal), { code: 'tools_unavailable' });
  assert.equal(invoked, 4);
});

test('server-side tool filtering also applies to stdio', async (t) => {
  const path = resolve('scripts/example-mcp.ts');
  const directory = new ToolDirectory(
    new Map([
      [
        'example',
        { command: process.execPath, args: [path], allowedTools: ['list_time_zones'], timeoutMs: 10000 },
      ],
    ]),
  );
  t.after(() => directory.dispose());
  const [server] = await directory.discover();
  assert.deepEqual(
    server.tools.map((tool) => tool.name),
    ['list_time_zones'],
  );
});

test('stateful Streamable HTTP walks paginated tools, reads SSE results and releases each session', async (t) => {
  let initialized = 0;
  const released: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.writeHead(405).end();
    if (req.method === 'DELETE') {
      released.push(String(req.headers['mcp-session-id']));
      return res.writeHead(204).end();
    }
    const data: Buffer[] = [];
    for await (const chunk of req) data.push(chunk);
    const { method, id, params } = JSON.parse(Buffer.concat(data).toString());
    const send = (result: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    if (method === 'server/discover') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }));
      return;
    }
    if (method === 'initialize') {
      res.setHeader('Mcp-Session-Id', `test-${++initialized}`);
      return send({
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'test', version: '1' },
      });
    }
    if (req.headers['mcp-session-id'] !== `test-${initialized}`) return res.writeHead(400).end();
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    if (method === 'tools/list') {
      const second = params?.cursor === 'next';
      return send({
        tools: [{ name: second ? 'second' : 'first', inputSchema: { type: 'object', properties: {} } }],
        nextCursor: second ? undefined : 'next',
      });
    }
    if (method === 'tools/call') {
      res.setHeader('Content-Type', 'text/event-stream');
      const message = { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: params.name }] } };
      res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      return;
    }
    res.writeHead(400).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const dir = new ToolDirectory(
    new Map([['local', { url: `http://127.0.0.1:${address.port}/mcp`, timeoutMs: 3000 }]]),
  );
  t.after(() => dir.dispose());
  const [info] = await dir.discover();
  assert.deepEqual(
    info.tools.map((t) => t.name),
    ['first', 'second'],
  );
  assert.deepEqual(released, ['test-1']);
  const id = info.tools[1].id;
  const selection = dir.select([id]);
  t.after(() => selection.close());
  const signal = new AbortController().signal;
  await selection.open(signal);
  const result = await selection.get(id)!.run({}, signal);
  assert.deepEqual(result.result, { isError: false, content: ['second'], structuredContent: undefined });
  await selection.close();
  assert.deepEqual(released, ['test-1', 'test-2']);
});
