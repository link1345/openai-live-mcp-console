# Live MCP Console

Talk to [GPT-Live-1.2](https://developers.openai.com/api/docs/models/gpt-live-1.2) from a local browser, optionally show a camera, screen or window, and inspect the tools used to answer. The console connects to MCP servers over stdio or Streamable HTTP. It also includes a fictional, read-only backpack catalog for trying delegation without an MCP server.

## Run locally

Use Node **24.15.0** and npm. From the project root, install the dependencies and create local settings if you don't have them yet.

```sh
nvm install
nvm use
npm ci
cp .env.example .env
cp mcp.example.json mcp.json
```

In PowerShell, use `Copy-Item .env.example .env` and `Copy-Item mcp.example.json mcp.json`. The second file is optional. The example enables a local clock server and leaves the HTTP example disabled.

Set `OPENAI_API_KEY` in `.env` for voice sessions. Keep this key on the server. Never put it in a `VITE_` variable. Your API project needs Live WebRTC, sideband access and a supported Responses backend. API usage is billed separately from ChatGPT.

```sh
npm run doctor
npm run dev
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The server checks the exact host and origin. The optional `doctor` check reads model metadata only. You can run `npm run dev`, inspect the tools and preview video without an OpenAI key. The console never silently substitutes another Live model.

1. In **Setup**, choose a delegation mode. Use **System prompts → Edit** to change the Live conversation prompt and the backend tool instructions separately. Specify when to delegate. Both prompts are limited to 8,000 characters.
2. Choose **Load tools**, then enable the specific tools you want to use. For the clock example, enable `get_time` and ask “What time is it in Tokyo?” after starting. Without an MCP configuration, try “Find a weekend backpack under $120.” The sample catalog should return **Sample Backpack B** at **$95**.
3. Set a time, tool call and estimated USD budget limit. Select **Start conversation** and grant microphone access. Use **Devices** for microphone, speaker, camera and volume settings. Device selection depends on browser support.
4. Open **Activity** for the current session's backend requests and tool history. Expand a call to see the server, start time, duration, arguments, result and status. Select the usage panel for pricing and token details.
5. Choose **End conversation** and wait for confirmation. Muting audio or stopping video leaves the voice session active. Check API usage if the console reports incomplete finalization.

Setup choices are locked while a call is active. They stay in this tab until reload. Starting a new conversation resets its transcript and activity.

## Video sharing

Choose **Camera**, **Screen** or **Window**. Before a call, the video is a local preview. Starting a call with a preview sends that video after Live connects. During a call, choosing a source starts sharing immediately. **Stop sharing** keeps the microphone connected.

Screen and window capture use the browser's own chooser with system audio disabled. Select the target yourself each time. **Window** accepts only a verified single window, so browsers that cannot identify the chosen surface may require **Screen** instead. Check the preview and keep private data out of view. The browser must support [WebRTC with H.264](https://developers.openai.com/api/docs/guides/voice-webrtc) for video. Voice can continue if video is unavailable.

## Configure MCP

Edit the server-side `mcp.json` or set `MCP_CONFIG_PATH` to a different local file. Restart the server and reload the page after file changes. Keep secrets in environment variables and keep private configurations out of source control and frontend directories.

```json
{
  "mcpServers": {
    "clock": {
      "command": "node",
      "args": ["scripts/example-mcp.ts"],
      "allowedTools": ["get_time", "list_time_zones"]
    },
    "remote": {
      "type": "http",
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" },
      "timeoutMs": 20000,
      "disabled": true
    }
  }
}
```

- **stdio** uses `command`, optional `args`, `env` and `cwd`. The default working directory is the config file's directory. The MCP SDK passes a small set of system variables plus the explicit `env` entries. Commands must be trusted executables. Use separate argument strings.
- **Streamable HTTP** uses `url` and optional `headers`. Replace the example URL, set `MCP_TOKEN` and remove `disabled` to use it. Prefer HTTPS for remote servers. Interactive OAuth and legacy HTTP+SSE endpoints are outside this console's scope.
- The transport is inferred from `command` or `url`. Optional `type` values include `stdio`, `http` and `streamable-http`. `${NAME}` and `${env:NAME}` expand in argument strings, environment values, URLs and headers. Disabled servers are skipped.
- Use `allowedTools` to restrict a server to listed MCP names. `disabledTools` excludes names even if listed. The UI can only narrow these permissions. `timeoutMs` defaults to 20,000 ms per call. Discovery has a 15-second ceiling.
- **Load tools** starts local processes and contacts remote servers. Discovery connections are closed after listing. At session startup the server reconnects to selected servers and checks the selected definitions before creating a billable Live session. A changed tool must be refreshed and selected again.
- The console accepts up to 32 enabled servers, 128 selected tools, 256 KiB of selected definitions and 16 KiB of arguments per call. It forwards bounded text and structured results. Embedded binary media, resource bodies and private MCP metadata are omitted.

External tools start unchecked unless you set `"enableToolsByDefault": true` on a trusted server in `mcp.json`. The first successful **Load tools** in each tab selects its permitted tools up to the shared 128-tool limit. **Refresh** preserves manual deselections. Reloading the page resets the selection. `MAX_TOOL_CALLS` counts executions across all tools, including repeated calls to one tool. It does not limit how many tools you can select.

Enabled tools can run automatically and may read or change local or remote data. Read-only hints come from the tool provider. Verify the actual permissions, and prefer narrowly scoped credentials. Cancelling a request cannot undo an action that an external server has already performed.

## Delegation and limits

| Mode            | How a request reaches the backend                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Managed by Live | Live supplies context to Responses. The local server executes allowed function calls, submits their results and continues the response. |
| Managed by app  | The local server sends recent transcript context to Responses, runs the tool loop and appends the answer to Live.                       |

Use **Managed by Live** for tasks that require the backend to [see shared video frames](https://developers.openai.com/api/docs/guides/live-delegation). With **Managed by app**, GPT-Live still receives video, while the local server sends only transcript text and tool results to the backend.

Both modes start with **180 seconds and $1**. In **Setup → Session limits**, enter up to **3600 seconds (60 minutes)** and **$50** before starting. **Reset limits** restores the initial values. Changes stay in the tab until reload. The server enforces the ceilings below. Lower ceilings also reduce the initial values. If you copied an older `.env`, update its `MAX_SESSION_SECONDS` and `MAX_BUDGET_USD` settings and restart the server to use the higher ceilings.

| Setting                   | Default        | Meaning                                                                |
| ------------------------- | -------------- | ---------------------------------------------------------------------- |
| `OPENAI_BACKEND_MODEL`    | `gpt-5.4-mini` | Responses model for delegated tasks                                    |
| `MAX_SESSION_SECONDS`     | `3600`         | 1–7,200 seconds, counted from Live session creation                    |
| `MAX_TOOL_CALLS`          | `24`           | 0–512 calls or `unlimited`. Zero disables all tools.                   |
| `MAX_PARALLEL_TOOL_CALLS` | `8`            | 1–128 simultaneous calls per group. Set to 1 for sequential execution. |
| `MAX_BUDGET_USD`          | `50`           | Estimated per-session cost, above the initialization charge            |
| `PORT`                    | `3000`         | HTTP port on `127.0.0.1`                                               |

The server requests shutdown when the time or estimated budget is reached. It also stops if the backend requests another call beyond a finite tool limit. Failed and rejected attempts count. A tool can finish at the limit so the backend can still explain its result.

Set `MAX_TOOL_CALLS=unlimited` in `.env` to allow unlimited executions per session. Clear **Unlimited tool calls** in **Setup** to apply a numeric limit for a conversation. Both modes allow one request to continue through multiple rounds of tool use until the backend answers or a session limit applies. Each continuation can incur additional token charges. Time and budget limits remain in force. The console accepts up to 128 delegations per session with a finite call limit, or 128 concurrent delegations in unlimited mode. It allows one active session and six starts per minute. There is no automatic reconnect.

### Parallel tools

Both delegation modes let the model request several independent tools in one response. The console sends them concurrently in groups of up to eight by default, including calls to the same MCP server. Each call consumes one slot in the session total. Activity shows individual completion times. Results go back in request order, with one continuation after the full response's tools finish. A server can still queue work internally.

For Gua, moving and jumping can run together. Operations on the same physical key, game action, gamepad button or axis, and pointer operations keep their order. Reading held inputs, releasing all inputs and resetting a gamepad run separately. Other dependencies must be expressed in separate model rounds. If a server requires all operations to run in order, set `MAX_PARALLEL_TOOL_CALLS=1` and restart. Separate delegations remain queued so their continuations stay isolated.

### How the estimate works

The console combines [Live duration charges](https://developers.openai.com/api/docs/guides/voice-latency-cost) with [backend token charges](https://developers.openai.com/api/docs/models/gpt-5.4-mini). The standard defaults for GPT-Live-1.2 are **$0.05/min** active, **$0.02/min extra** while sending video and **$0.02/min** standby. The 15-second WebRTC initialization charge is credited against duration, so a 2-minute active call with 1 minute of video costs about **$0.12** before backend usage.

The server uses cumulative Live usage, a local clock between reports, browser sharing notifications and individual Responses usage totals. Final Live usage replaces the running duration. For GPT-5.4 mini the default USD rates per million tokens are **$0.75** input, **$0.075** cached input and **$4.50** output. For other backends set all three `BACKEND_*_USD_PER_1M` variables shown in [.env.example](.env.example). Live rates can also be overridden there.

**Actual charges may exceed the estimate.** Usage can arrive late, work may be in flight and shutdown takes time. **Partial cost** means the console could not confirm all Live or backend usage. A backend request that ends without usage interrupts budget tracking and stops the session. External MCP fees, taxes and project-specific price adjustments are excluded. Check [API pricing](https://developers.openai.com/api/docs/pricing) and your project billing settings.

## Development and privacy

```sh
npm test            # Offline tests with local stdio and HTTP servers
npm run check       # Formatting, types, tests and production build
npm run build
npm start           # Serve the built frontend on loopback
```

The server uses the OpenAI Node SDK for HTTP and Responses, a WebSocket adapter for Live sideband events and the [MCP TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/v2/get-started/first-client.html) for tool connections. HTTP(S) proxies and `NO_PROXY` are supported. Keep loopback traffic out of proxies.

Keep this local sample on loopback. Its origin, cookie, ownership and CSRF checks are designed for a single operator. **Do not expose it through a tunnel or public reverse proxy.** The console keeps transcripts and activity in memory. It does not write audio, video or transcripts to disk. Copying a transcript is explicit. OpenAI and configured MCP providers may process and retain data under their own policies.

See [CONTRIBUTING.md](CONTRIBUTING.md) for verification steps and [SECURITY.md](SECURITY.md) for private reporting. Licensed under the [MIT License](LICENSE). Dependencies retain their [own licenses and notices](THIRD_PARTY_NOTICES.md).
