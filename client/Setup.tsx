import { useRef, useState } from 'react';
import {
  ChevronDown,
  CodeXml,
  FileJson2,
  PencilLine,
  RefreshCw,
  SlidersHorizontal,
  Wrench,
  X,
} from 'lucide-react';
import { INITIAL_SECONDS, MAX_ENABLED_TOOLS, MAX_FINITE_CALLS, MAX_PROMPT_LENGTH } from '../shared/types.ts';
import type { ConsoleConfig, McpServerInfo, Mode, SessionOptions, ToolInfo } from '../shared/types.ts';
import { request } from './session.ts';
import { selectionAfterDiscovery } from './state.ts';

export function optionError(options: SessionOptions, config: ConsoleConfig) {
  const { maxSessionSeconds, maxToolCalls, budgetUsd, enabledTools } = options;
  const max = config.ceilings;
  if (
    !Number.isInteger(maxSessionSeconds) ||
    maxSessionSeconds < 1 ||
    maxSessionSeconds > max.maxSessionSeconds
  )
    return `Time must be 1–${max.maxSessionSeconds} whole seconds.`;
  const ceiling = max.maxToolCalls === 'unlimited' ? MAX_FINITE_CALLS : max.maxToolCalls;
  if (
    maxToolCalls === 'unlimited'
      ? max.maxToolCalls !== 'unlimited'
      : !Number.isInteger(maxToolCalls) || maxToolCalls < 0 || maxToolCalls > ceiling
  )
    return `Tool calls must be a whole number from 0 to ${ceiling}.`;
  const minimum = (INITIAL_SECONDS * config.prices.active) / 60;
  if (!Number.isFinite(budgetUsd) || budgetUsd <= minimum || budgetUsd > max.budgetUsd)
    return `Choose a budget above the $${minimum} startup charge and up to $${max.budgetUsd}.`;
  if (maxToolCalls && enabledTools.length > MAX_ENABLED_TOOLS)
    return `Enable at most ${MAX_ENABLED_TOOLS} tools.`;
  if (!options.instructions.trim() || !options.backendInstructions.trim())
    return 'Enter both system prompts.';
}

interface SetupProps {
  config: ConsoleConfig;
  options: SessionOptions;
  mode: Mode;
  onMode: (mode: Mode) => void;
  onChange: (options: SessionOptions) => void;
  active: boolean;
  loading: boolean;
  onLoading: (value: boolean) => void;
}

export function Setup({ config, options, mode, onMode, onChange, active, loading, onLoading }: SetupProps) {
  const [servers, setServers] = useState<McpServerInfo[]>(config.mcpServers);
  const [discovered, setDiscovered] = useState(false);
  const initialized = useRef(new Set<string>());
  const [failure, setFailure] = useState('');
  const [query, setQuery] = useState('');
  const prompts = useRef<HTMLDialogElement>(null);
  const example = useRef<HTMLDialogElement>(null);
  const { defaults, ceilings } = config;
  const enabled = options.enabledTools;
  const disabled = active || loading;
  const noCalls = !options.maxToolCalls;
  const unlimited = options.maxToolCalls === 'unlimited';
  const previousLimit = useRef(24);
  const issue = optionError(options, config);
  const patch = (change: Partial<SessionOptions>) => onChange({ ...options, ...change });
  const discover = async () => {
    onLoading(true);
    setFailure('');
    try {
      const result: McpServerInfo[] = await request('/api/mcp/discover', config.csrf, {});
      const selection = selectionAfterDiscovery(enabled, result, initialized.current);
      for (const server of result) if (!server.error) initialized.current.add(server.name);
      setServers(result);
      setDiscovered(true);
      setQuery('');
      patch({ enabledTools: selection });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Could not load tools.');
    } finally {
      onLoading(false);
    }
  };
  const toolList = (tools: ToolInfo[], server: string) =>
    tools
      .filter((tool) =>
        `${server} ${tool.name} ${tool.description}`.toLowerCase().includes(query.trim().toLowerCase()),
      )
      .map((tool) => {
        const checked = !noCalls && enabled.includes(tool.id);
        return (
          <label className="tool-option" key={tool.id}>
            <span>
              <code>{tool.name}</code>
              {tool.description && <small title={tool.description}>{tool.description}</small>}
              {!tool.readOnly && <small className="warning">May change data</small>}
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label={`${server} / ${tool.name}`}
              checked={checked}
              disabled={disabled || noCalls || (!checked && enabled.length >= MAX_ENABLED_TOOLS)}
              onChange={() =>
                patch({
                  enabledTools: checked ? enabled.filter((id) => id !== tool.id) : [...enabled, tool.id],
                })
              }
            />
          </label>
        );
      });
  const numberField = (
    key: 'maxSessionSeconds' | 'maxToolCalls' | 'budgetUsd',
    label: string,
    min: number,
  ) => (
    <label>
      {label}
      <input
        type="number"
        min={min}
        max={ceilings[key] === 'unlimited' ? MAX_FINITE_CALLS : ceilings[key]}
        step={key === 'budgetUsd' ? 'any' : 1}
        value={Number.isFinite(options[key]) ? options[key] : ''}
        disabled={disabled || (key === 'maxToolCalls' && unlimited)}
        placeholder={key === 'maxToolCalls' && unlimited ? '∞' : undefined}
        onChange={(e) => patch({ [key]: e.currentTarget.valueAsNumber })}
      />
    </label>
  );
  const total = servers.reduce((count, server) => count + server.tools.length, 0);
  return (
    <>
      <section className="setup-block">
        <div className="section-title">
          <CodeXml />
          <h3>Model settings</h3>
        </div>
        <label className="row-label">
          Delegation
          <select disabled={disabled} value={mode} onChange={(e) => onMode(e.target.value as Mode)}>
            <option value="responses">Managed by Live</option>
            <option value="client">Managed by app</option>
          </select>
        </label>
        <div className="row-label">
          System prompts
          <button className="link" disabled={loading} onClick={() => prompts.current?.showModal()}>
            <PencilLine />
            {active ? 'View' : 'Edit'}
          </button>
        </div>
        <p className="prompt-sample">{options.instructions || 'Enter a Live prompt'}</p>
      </section>
      <section className="setup-block">
        <div className="section-title">
          <SlidersHorizontal />
          <h3>Session limits</h3>
          <button
            className="link"
            disabled={disabled}
            onClick={() =>
              patch({
                maxSessionSeconds: defaults.maxSessionSeconds,
                budgetUsd: defaults.budgetUsd,
                maxToolCalls: defaults.maxToolCalls,
              })
            }
          >
            Reset limits
          </button>
        </div>
        <div className="limit-fields">
          {numberField('maxSessionSeconds', 'Time (sec)', 1)}
          {numberField('maxToolCalls', 'Tool calls', 0)}
          {numberField('budgetUsd', 'Budget ($)', 0)}
        </div>
        <p className="hint">
          Up to {ceilings.maxSessionSeconds} sec
          {ceilings.maxSessionSeconds % 60 === 0 ? ` (${ceilings.maxSessionSeconds / 60} min)` : ''} and $
          {ceilings.budgetUsd} per session.
        </p>
        {ceilings.maxToolCalls === 'unlimited' && (
          <label className="hint">
            <input
              type="checkbox"
              checked={unlimited}
              disabled={disabled}
              onChange={(e) => {
                if (typeof options.maxToolCalls === 'number' && Number.isInteger(options.maxToolCalls))
                  previousLimit.current = options.maxToolCalls;
                patch({ maxToolCalls: e.currentTarget.checked ? 'unlimited' : previousLimit.current });
              }}
            />{' '}
            Unlimited tool calls
          </label>
        )}
        {issue && (
          <p className="warning" role="alert">
            {issue}
          </p>
        )}
        {!issue && (
          <p className="hint">
            Tool calls count executions across all tools. You can enable up to {MAX_ENABLED_TOOLS} tools.
          </p>
        )}
      </section>
      <section className="setup-block tools">
        <div className="section-title">
          <Wrench />
          <h3>Tools</h3>
          <span className="count">{noCalls ? 0 : enabled.length} enabled</span>
        </div>
        {servers.length > 0 ? (
          <>
            <div className="row-label">
              MCP servers
              <button className="link" disabled={disabled} onClick={() => void discover()}>
                <RefreshCw className={loading ? 'spin' : ''} />
                {loading ? 'Loading…' : discovered ? 'Refresh' : 'Load tools'}
              </button>
            </div>
            {!discovered && (
              <p className="hint">Loading connects to the servers in your local configuration.</p>
            )}
            {failure && (
              <p role="alert" className="warning">
                {failure}
              </p>
            )}
            {total > 6 && (
              <input
                type="search"
                aria-label="Filter tools"
                placeholder="Filter tools"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
            {servers.map((server) => (
              <details className="tool-group" key={server.name} open>
                <summary>
                  <ChevronDown />
                  <strong>{server.name}</strong>
                  <small>{server.transport === 'stdio' ? 'stdio' : 'Streamable HTTP'}</small>
                </summary>
                {server.error ? (
                  <p className="warning">{server.error}</p>
                ) : discovered && !server.tools.length ? (
                  <p className="hint">No available tools.</p>
                ) : (
                  toolList(server.tools, server.name)
                )}
              </details>
            ))}
            {total > 0 && (
              <p className="hint">Enabled tools can run automatically. Only enable tools you trust.</p>
            )}
          </>
        ) : (
          <button className="mcp-guide" onClick={() => example.current?.showModal()}>
            <FileJson2 />
            <span>
              <strong>Connect an MCP server</strong>
              <small>Configure stdio or Streamable HTTP</small>
            </span>
            <ChevronDown />
          </button>
        )}
        <details className="tool-group" open={!servers.length}>
          <summary>
            <ChevronDown />
            <strong>Sample catalog</strong>
            <small>Built-in</small>
          </summary>
          {toolList(config.catalogTools, 'Sample catalog')}
        </details>
        {noCalls && <p className="hint">Set a positive call limit to enable tools.</p>}
      </section>
      <dialog ref={prompts} aria-labelledby="prompt-heading">
        <div className="dialog-head">
          <h2 id="prompt-heading">System prompts</h2>
          <button aria-label="Close prompts" className="icon" onClick={() => prompts.current?.close()}>
            <X />
          </button>
        </div>
        <p>Changes apply to the next conversation. Prompts stay in this tab until you reload.</p>
        {(['instructions', 'backendInstructions'] as const).map((key) => (
          <label className="prompt-field" key={key}>
            <span>
              {key === 'instructions' ? 'Live' : 'Backend'} ·{' '}
              {key === 'instructions' ? config.model : config.backendModel}
            </span>
            <textarea
              value={options[key]}
              maxLength={MAX_PROMPT_LENGTH}
              readOnly={active}
              rows={6}
              spellCheck={false}
              onChange={(e) => patch({ [key]: e.target.value })}
            />
            <small>
              {options[key].length.toLocaleString()} / {MAX_PROMPT_LENGTH.toLocaleString()}
            </small>
          </label>
        ))}
        <div className="dialog-foot">
          <button
            className="link"
            disabled={active}
            onClick={() =>
              patch({
                instructions: defaults.instructions,
                backendInstructions: defaults.backendInstructions,
              })
            }
          >
            Reset both to defaults
          </button>
          <button className="primary" onClick={() => prompts.current?.close()}>
            Done
          </button>
        </div>
      </dialog>
      <dialog ref={example} aria-labelledby="example-heading">
        <div className="dialog-head">
          <h2 id="example-heading">Connect an MCP server</h2>
          <button aria-label="Close MCP setup" className="icon" onClick={() => example.current?.close()}>
            <X />
          </button>
        </div>
        <p>
          Copy <code>mcp.example.json</code> to <code>mcp.json</code> in the project root and restart the
          local server. The example includes a read-only clock.
        </p>
        <pre>
          {JSON.stringify(
            {
              mcpServers: {
                clock: { command: 'node', args: ['scripts/example-mcp.ts'] },
                remote: { url: 'https://example.com/mcp', disabled: true },
              },
            },
            null,
            2,
          )}
        </pre>
        <p>
          Choose <strong>Load tools</strong> and enable individual tools. Only use trusted servers. A stdio
          configuration starts a local process.
        </p>
      </dialog>
    </>
  );
}
