# Contributing

Follow the [README quickstart](README.md#run-locally) using the pinned Node version. Run commands from the repository root.

```sh
npm ci
npm run dev
npm run check
```

`check` runs formatting, TypeScript, offline tests and the production build without an API key or model calls. The tests start isolated MCP fixtures on loopback and stdio. Use `npm run format` to apply formatting. To check production startup, run `npm run build` followed by `npm start`. Use Ctrl+C and wait for active-session cleanup before restarting.

## Code layout

- `client/session.ts` owns browser connections and audio resources. `client/video.ts` manages preview, capture and sharing.
- `client/App.tsx`, `client/Setup.tsx`, `client/Activity.tsx`, `client/state.ts` and `client/styles.css` implement the UI.
- `server/session.ts` manages delegation, tools, limits, and cleanup.
- `server/catalog.ts` contains fictional products and read-only tools.
- `server/mcp-config.ts` reads the trusted operator configuration. `server/tools.ts` owns MCP discovery and session-specific tool permissions.
- `server/options.ts` validates prompts, tools and ceilings. `server/usage.ts` accounts for Live duration and backend usage.
- `server/protocol.ts` constructs bounded protocol messages.
- `server/openai.ts` wraps the SDK and sideband connection.
- `server/http.ts` enforces local request security and ownership.
- `shared/types.ts` defines normalized browser events.

Keep credentials server-side, built-in tools read-only and the server bound to loopback. Only trusted local configuration may specify executable paths, arguments, HTTP endpoints or credentials. Keep external tools opt-in. Do not add browser-supplied commands, public hosting, automatic reconnects or hidden billable retries.

## Manual verification

Real API checks are opt-in and incur charges. Use your own authorized API project, short time and budget limits, headphones, and the supplied read-only fixtures. For each delegation mode, work through the following checks.

1. Start a conversation and confirm microphone permission and successful connection.
2. Ask the README's weekend-backpack question. Check the input transcript, tool arguments/result, and spoken response.
3. Ask a follow-up about the product to check conversation context.
4. Exercise microphone/speaker mute, volume, supported device selection, and playback recovery.
5. End during normal conversation, startup, and backend work. Verify audio resources close and missing final usage is labeled incomplete.
6. Check permission denial, network loss, time-limit expiry, tab closure, and server shutdown.
7. Try local video preview, an active source switch and the browser's own stop-sharing control. Confirm only a single window is accepted by **Window**. Use a test pattern and verify inbound video or outbound media stats.
8. With `mcp.example.json` configured, enable only `get_time`, edit both prompts and check the clock result, status and elapsed time. Inspect the budget and cached-token breakdown.
9. Confirm a zero call limit disables all tools, the next request beyond a nonzero limit is stopped and a budget stop leaves the reason visible.

Keep the application on `gpt-live-1.2`. State the exact browser, devices, commands and outcomes exercised. Distinguish offline or simulated WebRTC checks from live model calls.

## Issues and pull requests

Provide a minimal reproduction, expected and actual behavior, runtime/browser versions, delegation mode, and a sanitized error code. Explain the change and validation gaps. Keep changes focused and update documentation when behavior changes.

Do not include credentials, recordings, private transcripts, upstream payloads, or internal documents. Send security reports through [SECURITY.md](SECURITY.md), not public issues. This sample has no guaranteed response time or feature-support commitment. Keep discussions respectful and focused on the work.
