import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { z } from 'zod';

const value = z
  .string()
  .max(8192)
  .regex(/^[^\0]*$/);
const fields = z.record(
  z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\0\r\n=]+$/),
  value,
);
const common = {
  enableToolsByDefault: z.boolean().optional(),
  disabled: z.boolean().optional(),
  enabled: z.boolean().optional(),
  allowedTools: z.array(z.string().min(1)).optional(),
  disabledTools: z.array(z.string().min(1)).optional(),
  timeoutMs: z.int().min(100).max(120000).default(20000),
};
const config = z.strictObject({
  mcpServers: z.record(
    z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^\x00-\x1f]+$/),
    z.union([
      z.strictObject({
        ...common,
        type: z.literal('stdio').optional(),
        command: value.trim().min(1),
        args: z.array(value).max(256).optional(),
        cwd: value.optional(),
        env: fields.optional(),
      }),
      z.strictObject({
        ...common,
        type: z.enum(['http', 'streamable-http', 'streamableHttp', 'streamableHttpClient']).optional(),
        url: value,
        headers: fields.optional(),
      }),
    ]),
  ),
});
export type McpConfig = z.infer<typeof config>['mcpServers'][string];
export type McpServers = Map<string, McpConfig>;

// Only the operator's local file can supply commands, URLs and secrets.
export function loadMcpConfig(path: string | undefined, env: NodeJS.ProcessEnv) {
  const file = resolve(path || 'mcp.json');
  if (
    ['client', 'shared', 'node_modules', 'dist', 'public'].some((dir) =>
      file.toLowerCase().startsWith(resolve(dir).toLowerCase() + sep),
    )
  )
    throw new Error('Keep the MCP configuration outside frontend and build directories.');
  const servers: McpServers = new Map();
  let raw: string;
  try {
    if (statSync(file).size > 512 * 1024) throw new Error('MCP configuration exceeds 512 KiB.');
    raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (!path && (error as NodeJS.ErrnoException).code === 'ENOENT') return { file, servers };
    throw new Error('Cannot read MCP configuration. Check MCP_CONFIG_PATH and file size (512 KiB max).');
  }
  const expand = (s: string) =>
    s.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z_0-9]*)\}/g, (_, key: string) => {
      if (!env[key]) throw new Error(`Missing environment variable ${key} in MCP configuration.`);
      return env[key]!;
    });
  let parsed: z.infer<typeof config>;
  try {
    parsed = config.parse(JSON.parse(raw));
  } catch {
    // Never include Zod's input or a JSON parse excerpt in a diagnostic.
    throw new Error('Invalid MCP configuration. Check mcpServers entries against mcp.example.json.');
  }
  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    if (entry.disabled || entry.enabled === false) continue;
    if ('command' in entry) {
      entry.cwd = resolve(dirname(file), entry.cwd || '.');
      entry.args = entry.args?.map(expand);
      for (const [key, val] of Object.entries(entry.env || {})) entry.env![key] = expand(val);
    } else {
      const url = URL.parse(expand(entry.url));
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
        throw new Error(`Expected an HTTP(S) URL without embedded credentials for MCP server ${name}.`);
      entry.url = url.href;
      for (const [key, val] of Object.entries(entry.headers || {})) entry.headers![key] = expand(val);
    }
    servers.set(name, entry);
  }
  if (servers.size > 32) throw new Error('Configure at most 32 active MCP servers.');
  return { file, servers };
}
