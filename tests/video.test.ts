import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { VideoInput, type VideoState } from '../client/video.ts';
import type { VideoSource } from '../shared/types.ts';

function videoFixture(t: TestContext) {
  const devices = {
    getUserMedia: async (_options: MediaStreamConstraints): Promise<MediaStream> => {
      throw new Error();
    },
    getDisplayMedia: async (_options: DisplayMediaStreamOptions): Promise<MediaStream> => {
      throw new Error();
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { RTCPeerConnection: class {} } });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(navigator, 'mediaDevices');
  });
  const sent: (VideoSource | null)[] = [];
  const replacements: (MediaStreamTrack | null)[] = [];
  const sender = {
    replaceTrack: async (track: MediaStreamTrack | null) => {
      replacements.push(track);
    },
  } as RTCRtpSender;
  let state: VideoState;
  const input = new VideoInput(
    (value) => {
      state = value;
    },
    (source) => sent.push(source),
  );
  return { devices, sent, sender, input, replacements, state: () => state };
}

function stream(surface = '') {
  let stopped = false;
  const track = {
    stop: () => {
      stopped = true;
    },
    getSettings: () => ({ displaySurface: surface }),
    get readyState() {
      return stopped ? 'ended' : 'live';
    },
    onended: null,
  } as unknown as MediaStreamTrack;
  return {
    track,
    stream: { getVideoTracks: () => [track], getTracks: () => [track] } as MediaStream,
    stopped: () => stopped,
  };
}

test('local preview, camera selection, verified window switching, browser-ended cleanup and no system audio', async (t) => {
  const { devices, input, sent, sender, replacements, state } = videoFixture(t);
  const camera = stream(),
    window = stream('window'),
    screen = stream('monitor');
  devices.getUserMedia = async (options) => {
    assert.equal(options.audio, false);
    assert.deepEqual((options.video as MediaTrackConstraints).deviceId, { exact: 'usb-cam' });
    return camera.stream;
  };
  devices.getDisplayMedia = async (options) => {
    assert.equal(options.audio, false);
    return (options.video as MediaTrackConstraints).displaySurface === 'window'
      ? window.stream
      : screen.stream;
  };
  await input.select('camera', 'usb-cam');
  assert.equal(state().sharing, false);
  assert.equal(sent.length, 0);
  await input.connect(sender);
  assert.equal(state().sharing, true);
  await input.select('screen', '');
  assert.ok(camera.stopped());
  await input.select('window', '');
  assert.ok(screen.stopped());
  window.track.onended?.(new Event('ended'));
  assert.ok(window.stopped());
  assert.equal(state().stream, undefined);
  assert.deepEqual(sent, ['camera', 'screen', 'window', null]);
  assert.deepEqual(replacements, [camera.track, screen.track, window.track, null]);
});

test('a browser choosing a monitor or an unverifiable surface cannot leak it as a window', async (t) => {
  const { devices, input, sent, sender, state } = videoFixture(t);
  await input.connect(sender);
  for (const surface of ['monitor', 'browser', '']) {
    const rejected = stream(surface);
    devices.getDisplayMedia = async () => rejected.stream;
    await input.select('window', '');
    assert.ok(rejected.stopped());
    assert.equal(sent.length, 0);
    assert.match(state().error!, /single window/);
  }
});

test('late picker resolution after hangup always releases its stream', async (t) => {
  const { devices, input, sent, sender, state } = videoFixture(t);
  await input.connect(sender);
  const late = stream('window');
  let resolvePicker!: (stream: MediaStream) => void;
  devices.getDisplayMedia = () =>
    new Promise((resolve) => {
      resolvePicker = resolve;
    });
  const switching = input.select('window', '');
  input.reset();
  resolvePicker(late.stream);
  await switching;
  assert.ok(late.stopped());
  assert.equal(state().stream, undefined);
  assert.equal(sent.length, 0);
});

test('a failed source switch keeps the old share live and clears resources on reset', async (t) => {
  const { devices, input, sent, sender, state } = videoFixture(t);
  await input.connect(sender);
  const camera = stream();
  devices.getUserMedia = async () => camera.stream;
  devices.getDisplayMedia = async () => {
    throw new DOMException('No', 'NotAllowedError');
  };
  await input.select('camera', '');
  await input.select('screen', '');
  assert.equal(state().source, 'camera');
  assert.equal(camera.stopped(), false);
  assert.deepEqual(sent, ['camera']);
  input.reset();
  assert.ok(camera.stopped());
  assert.deepEqual(sent, ['camera', null]);
});
