import { useRef } from 'react';
import {
  Check,
  ChevronRight,
  CircleDollarSign,
  Clock3,
  History,
  LoaderCircle,
  Wrench,
  X,
} from 'lucide-react';
import type { ConsoleConfig, Limits } from '../shared/types.ts';
import type { ViewState } from './state.ts';

function clock(seconds: number) {
  if (!Number.isFinite(seconds)) return '—';
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}
function cost(usd: number) {
  return Number.isFinite(usd) ? '$' + usd.toFixed(4) : '—';
}
function duration(ms: number) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
}
export function ActivityLog({ view }: { view: ViewState }) {
  if (!view.activities.length)
    return (
      <div className="empty-log">
        <History />
        <h3>No activity yet</h3>
        <p>Backend requests, tool results and execution times will appear here.</p>
      </div>
    );
  return (
    <div className="activity-list">
      {[...view.activities].reverse().map((activity) => (
        <article key={activity.id}>
          <div className="activity-heading">
            <strong>{activity.mode === 'responses' ? 'Managed by Live' : 'Managed by app'}</strong>
            <small className={activity.status}>{activity.status}</small>
          </div>
          {!activity.tools.length && !activity.text && <p>{activity.detail}</p>}
          {activity.tools.map((tool) => (
            <details className="call" key={tool.id}>
              <summary>
                <span className={tool.status}>
                  {tool.status === 'running' ? (
                    <LoaderCircle className="spin" />
                  ) : tool.status === 'completed' ? (
                    <Check />
                  ) : (
                    <X />
                  )}
                </span>
                <span>
                  <code>{tool.name}</code>
                  <small>
                    {tool.server} · {new Date(tool.startedAt).toLocaleTimeString()}
                  </small>
                </span>
                <span className="timing">
                  {tool.durationMs === null ? 'Running' : duration(tool.durationMs)}
                </span>
                <ChevronRight />
              </summary>
              <small className={tool.status}>{tool.status}</small>
              <h4>Arguments</h4>
              <pre>{JSON.stringify(tool.arguments, null, 2)}</pre>
              <h4>Result</h4>
              <pre>{tool.status === 'running' ? 'Waiting…' : JSON.stringify(tool.result, null, 2)}</pre>
            </details>
          ))}
          {activity.text && <p className="answer">{activity.text}</p>}
        </article>
      ))}
    </div>
  );
}

export function UsagePanel({
  view,
  config,
  limits,
}: {
  view: ViewState;
  config: ConsoleConfig;
  limits: Limits;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { usage } = view;
  const prices = config.prices;
  const seconds = usage?.seconds ?? 0;
  const calls = usage?.toolCalls ?? 0;
  const usd = usage?.estimatedUsd ?? 0;
  const progress = (value: number, max: number) => (
    <span className="progress">
      <span style={{ width: `${max > 0 ? Math.min(100, (value / max) * 100) : 0}%` }} />
    </span>
  );
  return (
    <>
      <button
        className="usage-panel panel"
        aria-label="View usage and pricing"
        onClick={() => dialog.current?.showModal()}
      >
        <span>
          <span className="metric-title">
            <Clock3 />
            Session time
          </span>
          <span className="metric-value">
            {clock(seconds)} <small>/ {clock(limits.maxSessionSeconds)}</small>
          </span>
          {progress(seconds, limits.maxSessionSeconds)}
        </span>
        <span>
          <span className="metric-title">
            <Wrench />
            Tool calls
          </span>
          <span className="metric-value">
            {calls}{' '}
            <small>
              /{' '}
              {limits.maxToolCalls === 'unlimited'
                ? '∞'
                : Number.isFinite(limits.maxToolCalls)
                  ? limits.maxToolCalls
                  : '—'}
            </small>
          </span>
          {progress(calls, limits.maxToolCalls === 'unlimited' ? 0 : limits.maxToolCalls)}
        </span>
        <span>
          <span className="metric-title">
            <CircleDollarSign />
            {usage?.incomplete ? 'Partial cost' : 'Est. cost'}
            <ChevronRight />
          </span>
          <span className="metric-value">
            {cost(usd)} <small>/ {Number.isFinite(limits.budgetUsd) ? '$' + limits.budgetUsd : '—'}</small>
          </span>
          {progress(usd, limits.budgetUsd)}
        </span>
      </button>
      <dialog ref={dialog} aria-labelledby="usage-title">
        <div className="dialog-head">
          <h2 id="usage-title">Usage and pricing</h2>
          <button aria-label="Close usage" className="icon" onClick={() => dialog.current?.close()}>
            <X />
          </button>
        </div>
        {usage?.incomplete && (
          <p className="warning">Final usage is incomplete. Check your project billing.</p>
        )}
        <dl>
          <div>
            <dt>Session duration</dt>
            <dd>{seconds.toFixed(1)} s</dd>
          </div>
          <div>
            <dt>Video shared</dt>
            <dd>{(usage?.videoSeconds ?? 0).toFixed(1)} s</dd>
          </div>
          <div>
            <dt>Standby</dt>
            <dd>{(usage?.pausedSeconds ?? 0).toFixed(1)} s</dd>
          </div>
          <div>
            <dt>Live estimate</dt>
            <dd>{cost(usage?.liveUsd ?? 0)}</dd>
          </div>
          <div>
            <dt>Backend input</dt>
            <dd>
              {usage?.inputTokens.toLocaleString() ?? 0} tokens ({usage?.cachedTokens.toLocaleString() ?? 0}{' '}
              cached)
            </dd>
          </div>
          <div>
            <dt>Backend output</dt>
            <dd>{usage?.outputTokens.toLocaleString() ?? 0} tokens</dd>
          </div>
          <div>
            <dt>Backend estimate</dt>
            <dd>{cost(usage?.backendUsd ?? 0)}</dd>
          </div>
          <div>
            <dt>Total estimate</dt>
            <dd>
              <strong>{cost(usd)} USD</strong>
            </dd>
          </div>
        </dl>
        <h3>{config.model}</h3>
        <p>
          Per minute, active audio costs ${prices.active}, video adds ${prices.videoExtra} and standby costs $
          {prices.standby}. The initial 15 seconds are credited against session duration.
        </p>
        <h3>{config.backendModel}</h3>
        <p>
          Per million tokens, input costs ${prices.input}, cached input ${prices.cachedInput} and output $
          {prices.output}.
        </p>
        <p>
          Costs can exceed estimates during pending requests or shutdown. External MCP charges are excluded.
          See{' '}
          <a href="https://developers.openai.com/api/docs/pricing" target="_blank" rel="noopener noreferrer">
            API pricing
          </a>
          .
        </p>
      </dialog>
    </>
  );
}
