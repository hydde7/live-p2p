import { MEDIA, QUALITY_PROFILES, localNow, type CaptureError, type CaptureEvents, type CaptureHandle, type CapturePort, type CaptureSettings, type CaptureState, type CaptureSupport, type LocalMs, type ShareOptions, type WindowAudio } from '../contracts';
import { ENCODER_TUNING } from './encoder-protocol';
import { EventHub } from './host-emitter';

type IncludeExclude = 'include' | 'exclude';

interface CaptureControllerLike {
  setFocusBehavior(behavior: 'focus-captured-surface' | 'focus-capturing-application' | 'no-focus-change'): void;
}

/** getDisplayMedia options of the Screen Capture spec that TypeScript's DOM lib does not declare yet. */
export interface TabDisplayMediaOptions {
  readonly video: MediaTrackConstraints & { readonly displaySurface?: ConstrainDOMString };
  readonly audio: (MediaTrackConstraints & {
    readonly suppressLocalAudioPlayback?: ConstrainBoolean;
    readonly restrictOwnAudio?: ConstrainBoolean;
  }) | false;
  readonly selfBrowserSurface?: IncludeExclude;
  readonly surfaceSwitching?: IncludeExclude;
  readonly systemAudio?: IncludeExclude;
  readonly windowAudio?: 'exclude' | WindowAudio;
  readonly monitorTypeSurfaces?: IncludeExclude;
  readonly controller?: CaptureControllerLike;
}

interface TrackProcessor<T> {
  readonly readable: ReadableStream<T>;
}

type TrackProcessorConstructor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => TrackProcessor<VideoFrame | AudioData>;

export interface CaptureEnvironment {
  readonly getDisplayMedia: ((options: TabDisplayMediaOptions) => Promise<MediaStream>) | null;
  readonly TrackProcessor: TrackProcessorConstructor | null;
  readonly CaptureController: (new () => CaptureControllerLike) | null;
  readonly hasEncoders: boolean;
  readonly hasVideoFrame: boolean;
  readonly hasWorker: boolean;
  readonly transferableStreams: boolean;
  readonly now: () => LocalMs;
  readonly randomId: () => string;
}

function detectTransferableStreams(): boolean {
  try {
    if (typeof ReadableStream === 'undefined' || typeof structuredClone !== 'function') return false;
    const stream = new ReadableStream();
    structuredClone(stream, { transfer: [stream] });
    return true;
  } catch {
    return false;
  }
}

export function browserCaptureEnvironment(): CaptureEnvironment {
  const g = globalThis as unknown as {
    navigator?: {
      mediaDevices?: { getDisplayMedia?: (options: unknown) => Promise<MediaStream> };
      userActivation?: { readonly isActive: boolean };
    };
    MediaStreamTrackProcessor?: TrackProcessorConstructor;
    CaptureController?: new () => CaptureControllerLike;
    VideoEncoder?: unknown;
    AudioEncoder?: unknown;
    VideoFrame?: unknown;
    Worker?: unknown;
    crypto?: Crypto;
  };
  const mediaDevices = g.navigator?.mediaDevices;
  const request = typeof mediaDevices?.getDisplayMedia === 'function' ? mediaDevices.getDisplayMedia.bind(mediaDevices) : null;
  const getDisplayMedia = request
    ? (options: TabDisplayMediaOptions) => {
        if (g.navigator?.userActivation?.isActive === false) {
          throw new DOMException('Clique para compartilhar uma aba ou janela.', 'InvalidStateError');
        }
        return request(options);
      }
    : null;
  return {
    getDisplayMedia,
    TrackProcessor: typeof g.MediaStreamTrackProcessor === 'function' ? g.MediaStreamTrackProcessor : null,
    CaptureController: typeof g.CaptureController === 'function' ? g.CaptureController : null,
    hasEncoders: typeof g.VideoEncoder === 'function' && typeof g.AudioEncoder === 'function',
    hasVideoFrame: typeof g.VideoFrame === 'function' && typeof document !== 'undefined',
    hasWorker: typeof g.Worker === 'function',
    transferableStreams: detectTransferableStreams(),
    now: localNow,
    randomId: () => (g.crypto && typeof g.crypto.randomUUID === 'function' ? g.crypto.randomUUID() : Math.random().toString(36).slice(2)),
  };
}

export function displayMediaOptions(controller: CaptureControllerLike | null, withAudio = true, windowAudio: WindowAudio = 'window'): TabDisplayMediaOptions {
  const { width, height, maxFps } = QUALITY_PROFILES['1080p'];
  return {
    video: { width: { max: width }, height: { max: height }, frameRate: { max: maxFps } },
    audio: withAudio && {
      suppressLocalAudioPlayback: true,
      restrictOwnAudio: true,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: MEDIA.audioChannels,
    },
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    systemAudio: 'exclude',
    windowAudio,
    monitorTypeSurfaces: 'exclude',
    ...(controller ? { controller } : {}),
  };
}

/** A static tab keeps producing >= 5 fps, so fragments keep closing. */
export const CAPTURE_TRACK_CONSTRAINTS: MediaTrackConstraints = {
  width: { max: QUALITY_PROFILES['1080p'].width },
  height: { max: QUALITY_PROFILES['1080p'].height },
  frameRate: { min: MEDIA.captureMinFps, max: QUALITY_PROFILES['1080p'].maxFps },
};

export interface CaptureFailure {
  readonly code: CaptureError;
  readonly name: string;
  readonly message: string;
  readonly at: LocalMs;
}

function captureErrorDetails(error: unknown): { readonly name: string; readonly message: string } {
  if (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)) return error;
  return { name: 'Error', message: String(error) };
}

/**
 * NotAllowedError is what Chromium reports when the picker is cancelled; it becomes 'denied' only when the
 * message names the system or the permissions policy.
 */
export function mapCaptureError(error: unknown): CaptureError {
  const { name, message } = captureErrorDetails(error);
  switch (name) {
    case 'NotAllowedError':
      return /system|policy|permissions|disallowed|dismissed by|blocked/i.test(message) ? 'denied' : 'cancelled';
    case 'InvalidStateError':
    case 'InvalidAccessError':
    case 'SecurityError':
      return 'denied';
    case 'NotSupportedError':
    case 'TypeError':
      return 'unsupported';
    default:
      return 'failed';
  }
}

export function captureSupportOf(env: CaptureEnvironment): CaptureSupport {
  const canHost = env.getDisplayMedia !== null && (env.TrackProcessor !== null || env.hasVideoFrame) &&
    env.hasEncoders && env.hasWorker && env.transferableStreams;
  return { canHost, reason: canHost ? null : 'browser-cannot-host' };
}

function getDisplaySurface(track: MediaStreamTrack): string | null {
  const settings = track.getSettings() as MediaTrackSettings & { displaySurface?: string };
  return settings.displaySurface ?? null;
}

export type CaptureEndReason = 'ended' | 'stopped';

export interface TabCapture extends CaptureHandle {
  readonly endReason: CaptureEndReason | null;
  /** Which track fired `ended` first (closing the tab ends the audio track a few ms before the video). */
  readonly endedTrack: 'video' | 'audio' | null;
  readonly readablesTaken: number;
  readonly constraintError: string | null;
  readonly displaySurface: string | null;
  readonly idleSuspended: boolean;
}

class TabCaptureHandle implements TabCapture {
  private readonly hub = new EventHub<CaptureEvents>();
  private stateValue: CaptureState = 'live';
  private reason: CaptureEndReason | null = null;
  private firstEnded: 'video' | 'audio' | null = null;
  private taken = 0;
  private readonly onVideoEnded = (): void => this.end('video');
  private readonly onAudioEnded = (): void => this.end('audio');

  constructor(
    readonly id: string,
    private readonly video: MediaStreamTrack,
    private readonly audio: MediaStreamTrack | null,
    private readonly env: CaptureEnvironment,
    readonly constraintError: string | null,
    readonly idleSuspended: boolean,
    private readonly windowAudio: WindowAudio,
  ) {
    video.addEventListener('ended', this.onVideoEnded);
    audio?.addEventListener('ended', this.onAudioEnded);
    if (video.readyState === 'ended') this.end('video');
    else if (audio?.readyState === 'ended') this.end('audio');
  }

  on<K extends keyof CaptureEvents>(event: K, handler: (payload: CaptureEvents[K]) => void): () => void {
    return this.hub.on(event, handler);
  }

  get state(): CaptureState {
    return this.stateValue;
  }

  get endReason(): CaptureEndReason | null {
    return this.reason;
  }

  get endedTrack(): 'video' | 'audio' | null {
    return this.firstEnded;
  }

  get readablesTaken(): number {
    return this.taken;
  }

  get displaySurface(): string | null {
    return getDisplaySurface(this.video);
  }

  get settings(): CaptureSettings {
    const video = this.video.getSettings();
    const hasAudio = this.audio?.readyState === 'live';
    const outsidePage = hasAudio && this.displaySurface !== 'browser';
    return {
      width: video.width ?? 0,
      height: video.height ?? 0,
      frameRate: video.frameRate ?? 0,
      hasAudio,
      audioChannels: hasAudio ? this.audio?.getSettings().channelCount ?? MEDIA.audioChannels : 0,
      systemAudio: outsidePage && this.windowAudio === 'system',
      windowAudio: outsidePage && this.windowAudio === 'window',
    };
  }

  takeReadables(): { readonly video: ReadableStream<VideoFrame> | MessagePort; readonly audio: ReadableStream<AudioData> | null } {
    if (this.stateValue !== 'live') throw new Error('the capture has ended');
    const Processor = this.env.TrackProcessor;
    if (!Processor) {
      this.taken++;
      return { video: elementFrames(this.video), audio: null };
    }
    const video = new Processor({ track: this.video, maxBufferSize: ENCODER_TUNING.videoProcessorBuffer }).readable as ReadableStream<VideoFrame>;
    try {
      const audio = this.audio
        ? new Processor({ track: this.audio, maxBufferSize: ENCODER_TUNING.audioProcessorBuffer }).readable as ReadableStream<AudioData>
        : null;
      this.taken++;
      return { video, audio };
    } catch (error) {
      void video.cancel().catch(() => undefined);
      throw error;
    }
  }

  stop(): void {
    if (this.stateValue === 'ended') return;
    this.release('stopped');
  }

  private end(track: 'video' | 'audio'): void {
    if (this.stateValue === 'ended') return;
    this.firstEnded = track;
    this.release('ended');
    this.hub.emit('ended', { at: this.env.now() });
  }

  private release(reason: CaptureEndReason): void {
    this.stateValue = 'ended';
    this.reason = reason;
    this.video.removeEventListener('ended', this.onVideoEnded);
    this.audio?.removeEventListener('ended', this.onAudioEnded);
    this.video.stop();
    this.audio?.stop();
  }
}

/**
 * Video for browsers without MediaStreamTrackProcessor (Firefox): a detached <video> plays the track and a
 * worker-paced tick (window timers drop to 1 Hz in the background) transfers a copy of its current picture.
 */
function elementFrames(track: MediaStreamTrack): MessagePort {
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = new MediaStream([track]);
  const { port1, port2 } = new MessageChannel();
  const ticker = new Worker(new URL('./frame-tick.worker.ts', import.meta.url), { type: 'module', name: 'live-p2p-frames' });
  const release = (): void => {
    ticker.terminate();
    track.removeEventListener('ended', onEnded);
    port1.close();
    video.srcObject = null;
  };
  const onEnded = (): void => {
    port1.postMessage(null);
    release();
  };
  track.addEventListener('ended', onEnded);
  port1.onmessage = release;
  ticker.onmessage = () => {
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    let frame: VideoFrame;
    try {
      frame = new VideoFrame(video, { timestamp: Math.round(localNow() * 1000) });
    } catch {
      return;
    }
    port1.postMessage(frame, [frame]);
  };
  void video.play().catch(() => undefined);
  return port2;
}

/**
 * Attaches a MediaStreamTrackProcessor to the video track and cancels it at once, so that Chromium sees the
 * has-consumers -> no-consumers transition and suspends the idle capture.
 */
export async function suspendIdleSource(env: CaptureEnvironment, track: MediaStreamTrack): Promise<boolean> {
  const Processor = env.TrackProcessor;
  if (!Processor) return false;
  try {
    await new Processor({ track, maxBufferSize: 1 }).readable.cancel('idle capture');
    return true;
  } catch {
    return false;
  }
}

export interface TabCapturePort extends CapturePort {
  readonly lastFailure: CaptureFailure | null;
  requestCapture(options?: ShareOptions): Promise<TabCapture>;
}

export interface CaptureOptions {
  readonly suspendIdle?: boolean;
}

export function createCapture(env: CaptureEnvironment = browserCaptureEnvironment(), options: CaptureOptions = {}): TabCapturePort {
  const support = captureSupportOf(env);
  let lastFailure: CaptureFailure | null = null;
  let pending = false;

  const failWith = (code: CaptureError, name: string, message: string): CaptureError => {
    lastFailure = { code, name, message, at: env.now() };
    return code;
  };
  const requestFailure = (error: unknown): CaptureError => {
    const { name, message } = captureErrorDetails(error);
    return failWith(mapCaptureError(error), name, message);
  };

  const stopAll = (stream: MediaStream): void => {
    for (const track of stream.getTracks()) track.stop();
  };

  async function finish(request: Promise<MediaStream>, controller: CaptureControllerLike | null, windowAudio: WindowAudio): Promise<TabCapture> {
    let stream: MediaStream;
    try {
      stream = await request;
    } catch (error) {
      throw requestFailure(error);
    }
    // Same task as the resolution: later calls throw InvalidStateError.
    try {
      controller?.setFocusBehavior('no-focus-change');
    } catch {
      // Window or screen surface, or called too late: the browser keeps its default focus behaviour.
    }
    const [video] = stream.getVideoTracks();
    if (!video || video.readyState !== 'live') {
      stopAll(stream);
      throw failWith('failed', 'NoVideoTrack', 'getDisplayMedia returned no live video track');
    }
    // Picker hints aren't enforced by every browser. Only send a selected tab or window. Firefox does not report
    // the surface (null): there the choice stays with the person, and the help asks for a window.
    const surface = getDisplaySurface(video);
    if (surface !== null && surface !== 'browser' && surface !== 'window') {
      stopAll(stream);
      throw failWith('failed', 'UnsupportedSurface', 'Escolha uma aba ou janela no seletor.');
    }
    const audio = env.TrackProcessor ? stream.getAudioTracks().find(track => track.readyState === 'live') ?? null : null;
    const needsAudio = surface === 'browser' && env.TrackProcessor !== null;
    if (!audio && needsAudio) {
      stopAll(stream);
      throw failWith('no-audio', 'NoAudioTrack', 'the shared surface has no audio (tab audio not shared)');
    }
    for (const track of stream.getTracks()) if (track !== video && track !== audio) track.stop();
    let constraintError: string | null = null;
    try {
      await video.applyConstraints(CAPTURE_TRACK_CONSTRAINTS);
    } catch (error) {
      constraintError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    const idleSuspended = options.suspendIdle === false ? false : await suspendIdleSource(env, video);
    if (video.readyState !== 'live' || (needsAudio && audio?.readyState !== 'live')) {
      stopAll(stream);
      throw failWith('cancelled', 'CaptureEnded', 'the capture ended right after it started');
    }
    lastFailure = null;
    return new TabCaptureHandle(`capture-${env.randomId()}`, video, audio?.readyState === 'live' ? audio : null, env, constraintError, idleSuspended, windowAudio);
  }

  return {
    support,
    get lastFailure() {
      return lastFailure;
    },
    requestCapture(share: ShareOptions = {}): Promise<TabCapture> {
      if (!support.canHost || !env.getDisplayMedia) {
        return Promise.reject(failWith('unsupported', 'NotSupported', 'this browser cannot share a tab or window (use Chrome, Opera GX or Firefox)'));
      }
      if (pending) return Promise.reject(failWith('failed', 'Pending', 'a capture request is already open'));
      let controller: CaptureControllerLike | null = null;
      try {
        controller = env.CaptureController ? new env.CaptureController() : null;
      } catch {
        controller = null;
      }
      const windowAudio = share.windowAudio ?? 'window';
      let request: Promise<MediaStream>;
      try {
        // Synchronous: no await before this line, so the click's transient activation is still there.
        request = env.getDisplayMedia(displayMediaOptions(controller, env.TrackProcessor !== null, windowAudio));
      } catch (error) {
        return Promise.reject(requestFailure(error));
      }
      pending = true;
      return finish(request, controller, windowAudio).finally(() => {
        pending = false;
      });
    },
  };
}
