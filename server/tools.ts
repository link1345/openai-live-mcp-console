import { createHash } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import type { FunctionTool } from 'openai/resources/responses/responses';
import type { McpServerInfo, ToolInfo } from '../shared/types.ts';
import type { McpConfig, McpServers } from './mcp-config.ts';
import { executeTool, toolDefinitions } from './catalog.ts';
import { SampleError } from './errors.ts';

type RemoteTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];
export interface ToolResult {
  result: unknown;
  failed?: boolean;
}
interface BoundTool {
  name: string;
  server: string;
  definition: FunctionTool;
  run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>;
}
export const catalogTools: ToolInfo[] = toolDefinitions.map((tool) => ({
  id: tool.name,
  name: tool.name,
  description: tool.description || '',
  readOnly: true,
}));

function describe(server: string, tool: RemoteTool): ToolInfo {
  // Stable, Responses-safe names. A changed definition requires a new selection.
  const label = `${server}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 43);
  const digest = createHash('sha256')
    .update(JSON.stringify([server, tool.name, tool.description, tool.inputSchema, tool.annotations]))
    .digest('hex')
    .slice(0, 16);
  return {
    id: `mcp_${label}_${digest}`,
    name: tool.name,
    description: (tool.description || '').slice(0, 1024),
    readOnly: tool.annotations?.readOnlyHint === true,
  };
}

class Connection {
  private client = new Client(
    { name: 'live-mcp-console', version: '0.1.0' },
    {
      logger: {},
      versionNegotiation: { mode: 'auto', probe: { timeoutMs: 3000 } },
      inputRequired: { autoFulfill: false },
      listMaxPages: 32,
    },
  );
  private transport: StdioClientTransport | StreamableHTTPClientTransport;
  private config: McpConfig;
  constructor(config: McpConfig) {
    this.config = config;
    this.transport =
      'command' in config
        ? new StdioClientTransport({
            command: config.command,
            args: config.args,
            env: config.env,
            cwd: config.cwd,
            stderr: 'ignore',
          })
        : new StreamableHTTPClientTransport(new URL(config.url), {
            requestInit: { headers: config.headers, redirect: 'error' },
          });
  }
  async list(server: string, cancel: AbortSignal) {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(Math.min(15000, this.config.timeoutMs))]);
    signal.throwIfAborted();
    await this.client.connect(this.transport, { signal });
    const { tools } = await this.client.listTools(undefined, { signal });
    const { allowedTools, disabledTools } = this.config;
    const names = new Set<string>();
    const available = [];
    for (const tool of tools) {
      if (allowedTools && !allowedTools.includes(tool.name)) continue;
      if (disabledTools?.includes(tool.name)) continue;
      if (names.has(tool.name) || names.size >= 1024) throw new Error('Invalid tool list.');
      names.add(tool.name);
      available.push({ info: describe(server, tool), tool });
    }
    return available;
  }
  bind(server: string, info: ToolInfo, tool: RemoteTool): BoundTool {
    const validate = new AjvJsonSchemaValidator().getValidator(
      tool.inputSchema as Parameters<AjvJsonSchemaValidator['getValidator']>[0],
    );
    return {
      server,
      name: info.name,
      definition: {
        type: 'function',
        name: info.id,
        strict: false,
        parameters: tool.inputSchema,
        description: `${server} / ${info.name}. ${info.description}`.slice(0, 1024),
      },
      run: async (args, signal) => {
        if (!validate(args).valid) return { result: { error: 'Invalid tool arguments.' }, failed: true };
        const response = await this.client.callTool(
          { name: info.name, arguments: args },
          { signal, timeout: this.config.timeoutMs, toolDefinition: tool },
        );
        // Exclude private _meta, embedded media and resource bodies.
        const result = {
          isError: Boolean(response.isError),
          content: response.content.map((part) =>
            part.type === 'text' ? part.text : `[${part.type} omitted]`,
          ),
          structuredContent: response.structuredContent,
        };
        const json = JSON.stringify(result);
        return {
          failed: result.isError,
          result:
            Buffer.byteLength(json) <= 24 * 1024
              ? result
              : { isError: result.isError, truncated: true, preview: json.slice(0, 6000) },
        };
      },
    };
  }
  async close() {
    const http = this.transport;
    if (http instanceof StreamableHTTPClientTransport && http.sessionId) {
      const timer = setTimeout(() => void http.close(), 1500);
      try {
        await http.terminateSession().catch(() => undefined);
      } finally {
        clearTimeout(timer);
      }
    }
    await this.client.close().catch(() => undefined);
  }
}

const unavailable = () =>
  new SampleError(
    409,
    'tools_unavailable',
    'A selected tool is unavailable or its definition changed.',
    'Refresh MCP tools and check the selection before starting again.',
  );

// Discovery is explicit, never triggered by a page GET. Only a session can execute a tool.
export class ToolDirectory {
  private servers: McpServers;
  private known = new Map<string, string>();
  private pending?: Promise<McpServerInfo[]>;
  private abort = new AbortController();
  constructor(servers: McpServers) {
    this.servers = servers;
  }
  summary(): McpServerInfo[] {
    return Array.from(this.servers, ([name, config]) => ({
      name,
      transport: 'command' in config ? 'stdio' : 'http',
      enableToolsByDefault: config.enableToolsByDefault,
      tools: [],
    }));
  }
  discover() {
    this.pending ??= this.scan().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async scan() {
    const entries = await Promise.all(
      this.summary().map(async (entry) => {
        const connection = new Connection(this.servers.get(entry.name)!);
        try {
          const tools = await connection.list(entry.name, this.abort.signal);
          entry.tools = tools.map(({ info }) => info);
        } catch {
          entry.error = 'Could not list tools. Check the server and its configuration.';
        } finally {
          await connection.close();
        }
        return entry;
      }),
    );
    this.known.clear();
    for (const entry of entries) for (const tool of entry.tools) this.known.set(tool.id, entry.name);
    return entries;
  }
  select(ids: string[]) {
    const selected = new Map<string, McpConfig>();
    for (const id of ids) {
      if (catalogTools.some((t) => t.id === id)) continue;
      const name = this.known.get(id);
      if (!name) throw unavailable();
      selected.set(name, this.servers.get(name)!);
    }
    return new SessionTools(new Set(ids), selected);
  }
  async dispose() {
    this.abort.abort();
    await this.pending;
  }
}

export class SessionTools {
  private selected: Set<string>;
  private servers: McpServers;
  private bound = new Map<string, BoundTool>();
  private connections: Connection[] = [];
  constructor(ids: Set<string>, servers: McpServers) {
    this.selected = ids;
    this.servers = servers;
    for (const definition of toolDefinitions) {
      const { name } = definition;
      if (ids.has(name))
        this.bound.set(name, {
          name,
          server: 'Sample catalog',
          definition,
          run: async (args) => executeTool(name, JSON.stringify(args)),
        });
    }
  }
  async open(signal: AbortSignal) {
    const tasks = Array.from(this.servers, async ([server, config]) => {
      const connection = new Connection(config);
      this.connections.push(connection);
      for (const { info, tool } of await connection.list(server, signal)) {
        if (this.selected.has(info.id)) this.bound.set(info.id, connection.bind(server, info, tool));
      }
    });
    const results = await Promise.allSettled(tasks);
    signal.throwIfAborted();
    if (results.some((r) => r.status === 'rejected') || this.bound.size !== this.selected.size)
      throw unavailable();
    if (Buffer.byteLength(JSON.stringify(this.definitions)) > 256 * 1024)
      throw new SampleError(400, 'tools_too_large', 'Select fewer tools. Tool schemas exceed 256 KiB.');
  }
  get definitions() {
    return Array.from(this.selected, (id) => this.bound.get(id)!.definition);
  }
  get(id: string) {
    return this.bound.get(id);
  }
  async close() {
    this.bound.clear();
    await Promise.allSettled(this.connections.splice(0).map((connection) => connection.close()));
  }
}
