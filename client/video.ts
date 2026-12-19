import type { VideoSource } from '../shared/types.ts';

export interface VideoState {
  source: VideoSource | null;
  stream?: MediaStream;
  sharing: boolean;
  available: boolean;
  pending: boolean;
  error?: string;
}

export function videoSupported() {
  const codecs = window.RTCRtpSender?.getCapabilities?.('video')?.codecs;
  return Boolean(
    window.RTCPeerConnection &&
      navigator.mediaDevices &&
      (!codecs || codecs.some((codec) => codec.mimeType.toLowerCase() === 'video/h264')),
  );
}

function capture(source: VideoSource, device: string) {
  if (source === 'camera')
    return navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        ...(device ? { deviceId: { exact: device } } : {}),
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 15 },
      },
    });
  const options = {
    video: { displaySurface: source === 'window' ? 'window' : 'monitor', frameRate: { ideal: 10 } },
    audio: false,
    selfBrowserSurface: 'exclude',
    ...(source === 'window' ? { monitorTypeSurfaces: 'exclude', surfaceSwitching: 'exclude' } : {}),
  };
  return navigator.mediaDevices.getDisplayMedia(options);
}
const release = (stream?: MediaStream) => stream?.getTracks().forEach((track) => track.stop());

// Preview uses a local stream only. One negotiated sender is reused for every source.
export class VideoInput {
  private state: VideoState = { source: null, sharing: false, available: videoSupported(), pending: false };
  private sender?: RTCRtpSender;
  private generation = 0;
  private changed: (value: VideoState) => void;
  private notify: (source: VideoSource | null) => void;
  constructor(changed: (value: VideoState) => void, notify: (source: VideoSource | null) => void) {
    this.changed = changed;
    this.notify = notify;
  }
  private update(patch: Partial<VideoState>) {
    this.state = { ...this.state, ...patch };
    this.changed(this.state);
  }
  async select(source: VideoSource, cameraDevice: string) {
    if (this.state.pending || !this.state.available) return;
    const attempt = ++this.generation;
    this.update({ pending: true, error: undefined });
    let stream: MediaStream | undefined;
    try {
      // Must run directly in a user gesture for getDisplayMedia.
      stream = await capture(source, cameraDevice);
      if (attempt !== this.generation) return release(stream);
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== 'live') throw new Error();
      // displaySurface is only a picker hint. Never accept an entire screen as a window.
      if (source === 'window' && track.getSettings().displaySurface !== 'window') {
        release(stream);
        this.update({
          pending: false,
          error: 'Choose a single window in a browser that supports window capture.',
        });
        return;
      }
      const previous = this.state.stream;
      if (this.sender) await this.sender.replaceTrack(track);
      if (attempt !== this.generation) return release(stream);
      release(previous);
      track.onended = () => {
        if (this.state.stream === stream) this.stop();
      };
      this.update({ source, stream, sharing: Boolean(this.sender), pending: false });
      if (track.readyState !== 'live') return this.stop();
      if (this.sender) this.notify(source);
    } catch (error) {
      release(stream);
      if (attempt !== this.generation) return;
      this.update({
        pending: false,
        error:
          error instanceof DOMException && error.name === 'NotAllowedError'
            ? 'Sharing was cancelled or permission was denied.'
            : 'Could not open this video source. Check browser permissions and try again.',
      });
    }
  }
  async connect(sender?: RTCRtpSender) {
    this.sender = sender;
    if (!sender) {
      this.stop();
      this.update({ available: false, error: 'Video was not negotiated. You can continue by voice.' });
      return;
    }
    const { stream, source } = this.state;
    if (!stream || !source) return;
    const attempt = ++this.generation;
    this.update({ pending: true });
    try {
      await sender.replaceTrack(stream.getVideoTracks()[0]);
      if (attempt !== this.generation) return;
      this.update({ sharing: true, pending: false });
      this.notify(source);
    } catch {
      if (attempt !== this.generation) return;
      this.stop();
      this.update({ error: 'Video could not start. You can continue by voice.' });
    }
  }
  stop() {
    this.generation++;
    const { stream, sharing } = this.state;
    release(stream);
    if (this.sender) void this.sender.replaceTrack(null).catch(() => undefined);
    if (sharing) this.notify(null);
    this.update({ source: null, stream: undefined, sharing: false, pending: false, error: undefined });
  }
  reset() {
    this.stop();
    this.sender = undefined;
    this.update({ available: videoSupported() });
  }
}
