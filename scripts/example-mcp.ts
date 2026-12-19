import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

// Offline, read-only example. stdout belongs exclusively to MCP.
serveStdio(() => {
  const server = new McpServer({ name: 'sample-clock', version: '1.0.0' });
  server.registerTool(
    'get_time',
    {
      description: 'Return the current local date and time in an IANA time zone.',
      inputSchema: z.object({ timeZone: z.string().min(1).max(80) }),
      annotations: { readOnlyHint: true },
    },
    ({ timeZone }) => {
      try {
        const text = new Intl.DateTimeFormat('en-GB', {
          timeZone,
          dateStyle: 'full',
          timeStyle: 'long',
        }).format();
        return { content: [{ type: 'text', text }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'Unknown time zone.' }] };
      }
    },
  );
  server.registerTool(
    'list_time_zones',
    {
      description: 'List matching IANA time zones by city or region.',
      inputSchema: z.object({ query: z.string().min(1).max(80) }),
      annotations: { readOnlyHint: true },
    },
    ({ query }) => ({
      content: [
        {
          type: 'text',
          text:
            Intl.supportedValuesOf('timeZone')
              .filter((zone) => zone.toLowerCase().includes(query.toLowerCase().replaceAll(' ', '_')))
              .slice(0, 25)
              .join(', ') || 'No matching time zone.',
        },
      ],
    }),
  );
  return server;
});
