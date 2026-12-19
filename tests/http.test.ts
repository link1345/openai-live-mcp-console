import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { settingsFromEnv } from '../server/config.ts';
import { createHttpApp } from '../server/http.ts';
import type { Gateway } from '../server/openai.ts';
import type { WireEvent } from '../server/protocol.ts';
import type { ConsoleConfig } from '../shared/types.ts';

test('HTTP and WS keep discovery, selections and video updates scoped to the console', async (t) => {
  const settings = settingsFromEnv({ OPENAI_API_KEY: 'never-expose', MCP_CONFIG_PATH: 'mcp.example.json' });
  settings.closeTimeoutMs = 50;
  const sent: WireEvent[] = [];
  let created = 0;
  const gateway: Gateway = {
    client: {} as Gateway['client'],
    create: async () => {
      created++;
      return { session: { id: 'private-id' }, transport: { type: 'webrtc', sdp: 'v=0 answer' } };
    },
    attach: async (_id, receive) => ({
      send(e) {
        sent.push(e);
        if (e.type === 'session.close')
          queueMicrotask(() => receive({ type: 'session.closed', usage: { seconds: 30 } }));
      },
      close() {},
    }),
    hangup: async () => {},
  };
  const app = createHttpApp(settings, gateway);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await app.dispose();
    app.server.close();
    app.server.closeAllConnections();
  });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  const host = new URL(settings.origin).host;
  const headers: Record<string, string> = {
    host,
    origin: settings.origin,
    'content-type': 'application/json',
  };
  function api(path: string, payload?: unknown, overrides: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string; cookie?: string; policy?: string }>(
      (resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method: payload === undefined ? 'GET' : 'POST',
            headers: { ...headers, ...overrides },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (piece) => {
              body += piece;
            });
            res.on('end', () =>
              resolve({
                status: res.statusCode!,
                body,
                cookie: res.headers['set-cookie']?.[0].split(';')[0],
                policy: res.headers['permissions-policy'] as string,
              }),
            );
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify(payload));
      },
    );
  }
  const response = await api('/api/config');
  assert.equal(response.status, 200);
  assert.match(response.policy!, /camera=\(self\), display-capture=\(self\)/);
  assert.doesNotMatch(response.body, /never-expose|example-mcp|process|Authorization|MCP_TOKEN/);
  const config: ConsoleConfig = JSON.parse(response.body);
  assert.equal(config.defaults.maxSessionSeconds, 180);
  assert.equal(config.defaults.budgetUsd, 1);
  assert.equal(config.ceilings.maxSessionSeconds, 3600);
  assert.equal(config.ceilings.budgetUsd, 50);
  assert.equal(config.mcpServers[0].tools.length, 0);
  assert.equal((await api('/api/mcp/discover', {})).status, 401);
  headers.cookie = response.cookie!;
  assert.equal((await api('/api/mcp/discover', {})).status, 403);
  headers['x-console-csrf'] = config.csrf;
  assert.equal((await api('/api/mcp/discover', {}, { origin: 'http://localhost:3000' })).status, 403);
  assert.equal((await api('/api/mcp/discover', { command: 'node' })).status, 400);
  const discovery = await api('/api/mcp/discover', {});
  assert.equal(discovery.status, 200);
  assert.match(discovery.body, /get_time/);
  assert.doesNotMatch(discovery.body, /example-mcp|never-expose|Authorization|MCP_TOKEN/);
  const payload = {
    mode: 'responses',
    operationId: randomUUID(),
    sdp: 'v=0' + ' '.repeat(64),
    options: { ...config.defaults, maxSessionSeconds: 3600, budgetUsd: 50 },
  };
  for (const patch of [
    { budgetUsd: 50.01 },
    { maxSessionSeconds: 3601 },
    { command: 'node' },
    { enabledTools: ['not_known'] },
  ]) {
    const result = await api('/api/sessions', { ...payload, options: { ...payload.options, ...patch } });
    assert.ok([400, 409].includes(result.status));
  }
  assert.equal(created, 0);
  const started = await api('/api/sessions', payload);
  assert.equal(started.status, 201);
  assert.doesNotMatch(started.body, /private-id/);
  assert.equal((await api('/api/mcp/discover', {})).status, 409);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?session=${JSON.parse(started.body).id}`, {
    origin: settings.origin,
    headers: { host, cookie: headers.cookie },
  });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'video', source: 'camera' }));
  ws.send(JSON.stringify({ type: 'video', source: null }));
  ws.send(JSON.stringify({ type: 'video', source: 'camera', content: 'injected' }));
  const [code] = await once(ws, 'close');
  assert.equal(code, 1008);
  const closed = await api('/api/sessions/close', { operationId: payload.operationId });
  assert.equal(JSON.parse(closed.body).finalized, true);
  assert.deepEqual(
    sent.map((e) => e.type),
    ['session.instructions.append', 'session.instructions.append', 'session.close'],
  );
  assert.doesNotMatch(JSON.stringify(sent), /injected/);
});
