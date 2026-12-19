import { useEffect, useReducer, useRef, useState } from 'react';
import {
  AudioLines,
  Camera,
  Check,
  CircleAlert,
  Copy,
  Headphones,
  History,
  Info,
  KeyRound,
  LoaderCircle,
  MessageSquareText,
  Mic,
  MicOff,
  Monitor,
  PanelTop,
  PhoneOff,
  Settings2,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  ConsoleConfig,
  ConsoleEvent,
  Mode,
  Phase,
  SessionOptions,
  VideoSource,
} from '../shared/types.ts';
import { BrowserSession } from './session.ts';
import { emptyState, reduceEvent } from './state.ts';
import type { ViewState } from './state.ts';
import { videoSupported } from './video.ts';
import type { VideoState } from './video.ts';
import { Setup, optionError } from './Setup.tsx';
import { ActivityLog, UsagePanel } from './Activity.tsx';

const phaseLabels: Record<Phase, string> = {
  idle: 'Idle',
  connecting: 'Connecting',
  live: 'Live',
  closing: 'Ending',
  closed: 'Ended',
  incomplete: 'Incomplete',
  error: 'Offline',
};
const sources = [
  { source: 'camera', label: 'Camera', Icon: Camera },
  { source: 'screen', label: 'Screen', Icon: Monitor },
  { source: 'window', label: 'Window', Icon: PanelTop },
] as const;
type Notice = { message: string; action?: string; code?: string };

function VoiceMeter({ level, live }: { level: number; live: boolean }) {
  return (
    <div className={`orb ${live ? 'listening' : ''}`} aria-hidden="true">
      <div>
        {[10, 24, 40, 27, 56, 38, 21, 32, 13].map((height, i) => (
          <i key={i} style={{ height: live ? Math.round(6 + height * (0.22 + level * 1.1)) : height }} />
        ))}
      </div>
    </div>
  );
}

export function App() {
  const [config, setConfig] = useState<ConsoleConfig>();
  const [options, setOptions] = useState<SessionOptions>();
  const [loadingTools, setLoadingTools] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [mode, setMode] = useState<Mode>('responses');
  const [tab, setTab] = useState<'settings' | 'activity'>('settings');
  const [video, setVideo] = useState<VideoState>(() => ({
    source: null,
    sharing: false,
    pending: false,
    available: videoSupported(),
  }));
  const [view, dispatch] = useReducer(
    (state: ViewState, action: ConsoleEvent | { type: 'reset' }) =>
      action.type === 'reset' ? emptyState() : reduceEvent(state, action),
    undefined,
    emptyState,
  );
  const [error, setError] = useState<Notice>();
  const [muted, setMuted] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [volume, setVolume] = useState(80);
  const [level, setLevel] = useState(0);
  const [blocked, setBlocked] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [inputDevice, setInputDevice] = useState('');
  const [outputDevice, setOutputDevice] = useState('');
  const [camera, setCamera] = useState('');
  const [newText, setNewText] = useState(false);
  const [copied, setCopied] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const session = useRef<BrowserSession | undefined>(undefined);
  const transcript = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const deviceSettings = useRef<HTMLDialogElement>(null);
  const details = useRef<HTMLDialogElement>(null);
  const active = ['connecting', 'live', 'closing'].includes(phase);
  const live = phase === 'live';
  const hasTranscript = view.transcript.length > 0;
  const issue = options && config ? optionError(options, config) : '';
  const notice: Notice | undefined =
    phase === 'incomplete'
      ? {
          message: 'Session closure could not be confirmed.',
          action: 'Check API usage before starting again.',
          code: error?.code,
        }
      : error;
  const refreshDevices = () => {
    void navigator.mediaDevices
      ?.enumerateDevices()
      .then(setDevices)
      .catch(() => undefined);
  };
  useEffect(() => {
    let current = true;
    void fetch('/api/config', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not read the server configuration.');
        const value = (await response.json()) as ConsoleConfig;
        if (current) {
          setConfig(value);
          setOptions(value.defaults);
        }
      })
      .catch((e) => {
        if (current)
          setError({ message: e.message, action: 'Restart the local server and reload this page.' });
      });
    refreshDevices();
    navigator.mediaDevices?.addEventListener('devicechange', refreshDevices);
    const controller = new BrowserSession(audio.current!, {
      phase: (value) => {
        setPhase(value);
        if (value === 'live') {
          refreshDevices();
          setTab('activity');
        }
      },
      event: (value) => {
        dispatch(value);
        if (value.type === 'error')
          setError({ message: value.message, action: value.action, code: value.code });
      },
      error: (message, action, code) => setError({ message, action, code }),
      level: setLevel,
      playbackBlocked: setBlocked,
      video: setVideo,
    });
    session.current = controller;
    return () => {
      current = false;
      controller.dispose();
      session.current = undefined;
      navigator.mediaDevices?.removeEventListener('devicechange', refreshDevices);
    };
  }, []);
  useEffect(() => {
    if (preview.current) preview.current.srcObject = video.stream || null;
    if (video.stream) refreshDevices();
  }, [video.stream]);
  useEffect(() => {
    const pane = transcript.current;
    if (!pane || !hasTranscript) return;
    if (following.current) {
      pane.scrollTop = pane.scrollHeight;
      setNewText(false);
    } else setNewText(true);
  }, [view.transcript, hasTranscript]);
  useEffect(() => {
    if (audio.current) audio.current.volume = volume / 100;
  }, [volume]);
  const start = () => {
    if (
      !config?.configured ||
      !session.current ||
      !options ||
      issue ||
      video.pending ||
      loadingTools ||
      active
    )
      return;
    setError(undefined);
    dispatch({ type: 'reset' });
    setMuted(false);
    setNewText(false);
    following.current = true;
    void session.current.start(
      config,
      mode,
      inputDevice,
      outputDevice,
      options.maxToolCalls ? options : { ...options, enabledTools: [] },
    );
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        view.transcript.map((t) => `${t.role === 'user' ? 'You' : 'Live'}: ${t.text}`).join('\n\n'),
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError({ message: 'Could not copy the transcript.' });
    }
  };
  const share = (source: VideoSource) => {
    if (video.source === source) session.current?.video.stop();
    else void session.current?.video.select(source, camera);
  };
  const devicePicker = (
    label: string,
    kind: MediaDeviceKind,
    value: string,
    change: (id: string) => void,
    disabled: boolean,
  ) => (
    <label>
      {label}
      <select value={value} disabled={disabled} onChange={(e) => change(e.target.value)}>
        <option value="">System {label.toLowerCase()}</option>
        {devices
          .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default')
          .map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `${label} ${i + 1}`}
            </option>
          ))}
      </select>
    </label>
  );
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">
            <AudioLines />
          </span>
          <h1>Live MCP Console</h1>
          <code className="model">{config?.model ?? 'Loading…'}</code>
        </div>
        <div className="header-actions">
          <button
            className="secondary"
            onClick={() => {
              refreshDevices();
              deviceSettings.current?.showModal();
            }}
          >
            <Headphones />
            Devices
          </button>
          <button
            className="icon"
            aria-label="Session information"
            title="Session information"
            onClick={() => details.current?.showModal()}
          >
            <Info />
          </button>
        </div>
      </header>
      <main className="workspace">
        <div className="main-column">
          <section className="conversation panel" aria-labelledby="conversation-heading">
            <header className="pane-head">
              <MessageSquareText />
              <h2 id="conversation-heading">Conversation</h2>
              <span className={`status ${phase}`} role="status">
                {phaseLabels[phase]}
              </span>
              {hasTranscript && (
                <button className="link" onClick={() => void copy()}>
                  {copied ? <Check /> : <Copy />}
                  {copied ? 'Copied' : 'Copy transcript'}
                </button>
              )}
            </header>
            {config && !config.configured && (
              <div className="notice no-key" role="status">
                <KeyRound />
                <span>
                  Set <code>OPENAI_API_KEY</code> in <code>.env</code> and restart the server to connect.
                </span>
              </div>
            )}
            {notice && (
              <div className="notice error" role="alert">
                <CircleAlert />
                <span>
                  <strong>{notice.message}</strong> {notice.action}{' '}
                  {notice.code && <code>{notice.code}</code>}
                </span>
                {phase !== 'incomplete' && (
                  <button className="icon" onClick={() => setError(undefined)} aria-label="Dismiss error">
                    <X />
                  </button>
                )}
              </div>
            )}
            {blocked && active && (
              <div className="notice">
                Audio playback is blocked.
                <button className="link" onClick={() => void session.current?.resumePlayback()}>
                  Enable audio
                </button>
              </div>
            )}
            {view.reason && (
              <div className="notice receipt" role="status">
                <Info />
                {view.reason}
              </div>
            )}
            <div className={`stage ${video.stream ? 'with-video' : ''} ${hasTranscript ? 'with-text' : ''}`}>
              {video.stream && (
                <div className="preview">
                  <video ref={preview} autoPlay muted playsInline aria-label="Video preview" />
                  <div>
                    <span>
                      {video.sharing ? 'Sharing' : 'Preview'} · {video.source}
                    </span>
                    <button onClick={() => session.current?.video.stop()}>
                      <Square />
                      {video.sharing ? 'Stop sharing' : 'Stop preview'}
                    </button>
                  </div>
                </div>
              )}
              <div
                className="transcript"
                ref={transcript}
                tabIndex={0}
                aria-label="Conversation transcript"
                onScroll={(e) => {
                  const pane = e.currentTarget;
                  following.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
                  if (following.current) setNewText(false);
                }}
              >
                {!hasTranscript ? (
                  !video.stream && (
                    <div className="welcome">
                      <VoiceMeter level={level} live={live} />
                      <h3>
                        {live
                          ? muted
                            ? 'Microphone muted'
                            : 'Listening…'
                          : phase === 'connecting'
                            ? 'Connecting…'
                            : phase === 'closing'
                              ? 'Ending conversation…'
                              : 'Talk to GPT-Live'}
                      </h3>
                      <p>
                        {live
                          ? 'Your transcript will appear here.'
                          : phase === 'connecting'
                            ? 'Allow microphone access when prompted.'
                            : phase === 'closing'
                              ? 'Waiting for final usage.'
                              : 'Use your voice, or share a camera, screen or window.'}
                      </p>
                    </div>
                  )
                ) : (
                  <>
                    {view.clipped && <p className="hint">Older transcript text was removed.</p>}
                    {view.transcript.map((t) => (
                      <article className={`utterance ${t.role}`} key={t.id}>
                        <strong>{t.role === 'user' ? 'You' : 'GPT-Live'}</strong>
                        <p>{t.text}</p>
                      </article>
                    ))}
                  </>
                )}
              </div>
              {newText && (
                <button
                  className="secondary latest"
                  onClick={() => {
                    const pane = transcript.current;
                    if (pane) pane.scrollTop = pane.scrollHeight;
                    following.current = true;
                    setNewText(false);
                  }}
                >
                  Jump to latest
                </button>
              )}
            </div>
            {video.error && (
              <p className="video-error warning" role="alert">
                {video.error}
              </p>
            )}
            <footer className="controls">
              <div className="media-actions">
                {sources.map(({ source, label, Icon }) => (
                  <button
                    className="secondary"
                    key={source}
                    aria-pressed={video.source === source}
                    disabled={
                      (active && !live) ||
                      video.pending ||
                      !video.available ||
                      (source !== 'camera' && !navigator.mediaDevices?.getDisplayMedia)
                    }
                    onClick={() => share(source)}
                    title={source === 'window' ? 'Choose a single application window' : label}
                  >
                    <Icon />
                    <span>{label}</span>
                  </button>
                ))}
              </div>
              <div className="call-actions">
                {live && (
                  <>
                    <button
                      className="secondary"
                      aria-pressed={muted}
                      aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                      onClick={() => {
                        session.current?.setMuted(!muted);
                        setMuted(!muted);
                      }}
                    >
                      {muted ? <MicOff /> : <Mic />}
                    </button>
                    <button
                      className="secondary"
                      aria-pressed={speakerMuted}
                      aria-label={speakerMuted ? 'Unmute speaker' : 'Mute speaker'}
                      onClick={() => {
                        session.current?.setSpeakerMuted(!speakerMuted);
                        setSpeakerMuted(!speakerMuted);
                      }}
                    >
                      {speakerMuted ? <VolumeX /> : <Volume2 />}
                    </button>
                  </>
                )}
                {active ? (
                  <button
                    className="end"
                    disabled={phase === 'closing'}
                    onClick={() => void session.current?.stop()}
                  >
                    {phase === 'closing' ? <LoaderCircle className="spin" /> : <PhoneOff />}
                    {phase === 'connecting' ? 'Cancel' : phase === 'closing' ? 'Ending…' : 'End conversation'}
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={
                      !config?.configured || !options || Boolean(issue) || video.pending || loadingTools
                    }
                    onClick={start}
                  >
                    <Mic />
                    {hasTranscript ? 'New conversation' : 'Start conversation'}
                  </button>
                )}
              </div>
            </footer>
            <p className="disclosure">
              {video.pending
                ? 'Choose a video source in your browser.'
                : video.stream && !active
                  ? 'Local preview only. Starting will send this video and microphone audio to OpenAI.'
                  : 'Audio and shared video go to OpenAI. API charges apply.'}
            </p>
          </section>
          {config && options && <UsagePanel config={config} view={view} limits={view.limits ?? options} />}
        </div>
        <aside className="sidebar panel" aria-label="Session controls">
          <nav aria-label="Session panels">
            <button aria-pressed={tab === 'settings'} onClick={() => setTab('settings')}>
              <Settings2 />
              Setup
            </button>
            <button aria-pressed={tab === 'activity'} onClick={() => setTab('activity')}>
              <History />
              Activity
              {Boolean(view.usage?.toolCalls) && <span className="count">{view.usage?.toolCalls}</span>}
            </button>
          </nav>
          <div hidden={tab !== 'settings'} className="sidebar-scroll">
            {config && options && (
              <Setup
                config={config}
                options={options}
                mode={mode}
                onMode={setMode}
                onChange={setOptions}
                active={active}
                loading={loadingTools}
                onLoading={setLoadingTools}
              />
            )}
          </div>
          <div hidden={tab !== 'activity'} className="sidebar-scroll">
            <ActivityLog view={view} />
          </div>
        </aside>
      </main>
      <audio ref={audio} autoPlay playsInline hidden />
      <dialog className="devices" ref={deviceSettings} aria-labelledby="device-title">
        <div className="dialog-head">
          <h2 id="device-title">Devices</h2>
          <button aria-label="Close devices" className="icon" onClick={() => deviceSettings.current?.close()}>
            <X />
          </button>
        </div>
        {devicePicker('Microphone', 'audioinput', inputDevice, setInputDevice, active)}
        {devicePicker(
          'Speaker',
          'audiooutput',
          outputDevice,
          setOutputDevice,
          active || !audio.current || !('setSinkId' in audio.current),
        )}
        {devicePicker('Camera', 'videoinput', camera, setCamera, video.pending || video.source === 'camera')}
        <p>
          Device names appear after permission. Stop camera sharing before switching cameras. Change audio
          devices between sessions.
        </p>
        <label>
          Volume · {volume}%
          <input
            type="range"
            min="0"
            max="100"
            value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
          />
        </label>
      </dialog>
      <dialog ref={details} aria-labelledby="details-title">
        <div className="dialog-head">
          <h2 id="details-title">Session information</h2>
          <button aria-label="Close information" className="icon" onClick={() => details.current?.close()}>
            <X />
          </button>
        </div>
        <dl>
          <div>
            <dt>Voice model</dt>
            <dd>{config?.model}</dd>
          </div>
          <div>
            <dt>Backend</dt>
            <dd>{config?.backendModel}</dd>
          </div>
        </dl>
        <h3>Delegation</h3>
        <p>
          <strong>Managed by Live</strong> lets Live supply context to Responses.{' '}
          <strong>Managed by app</strong> sends a transcript from your local server to Responses. Both modes
          use the enabled tools and prompts.
        </p>
        <h3>Data and permissions</h3>
        <p>
          Microphone audio and shared video go to OpenAI. Select a source to preview it before a session or
          share it during a call. Screen sharing never captures system audio.
        </p>
        <p>
          The local console keeps transcripts and activity in memory. Enabled tools can send arguments to MCP
          servers, change data and return results to OpenAI. Check tool permissions before enabling them.
        </p>
        <h3>Automatic stop</h3>
        <p>
          Muting does not stop billing. The server ends a call at its time or estimated budget limit, or if
          another tool call would exceed the cap. Pending charges may arrive later. Select the usage panel for
          the breakdown.
        </p>
      </dialog>
    </div>
  );
}
