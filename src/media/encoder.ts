// The encoder never stops the capture tracks: after stop() the CaptureHandle stays live with no consumer (back to reserve).
import {
  MEDIA,
  QUALITIES,
  localNow,
  type DiagnosticCode,
  type EncoderEvents,
  type EncoderPort,
  type EncoderStartParams,
  type EncoderState,
  type EncoderStats,
  type Epoch,
  type Quality,
  type Seq,
  type StreamId,
  type TimerPort,
  type Unsubscribe,
} from '../contracts';
import { ENCODER_TUNING as T, type WindowToWorker, type WorkerStats, type WorkerToWindow } from './encoder-protocol';
import { EventHub } from './host-emitter';

export { probeEncoderSupport, type EncoderSupport } from './encoder-codecs';
export { nextFragmentBoundary } from './encoder-timeline';
export { wireMessage, wireMessages } from './encoder-wire';

export interface EncoderStatsDetail extends EncoderStats {
  readonly epoch: Epoch | null;
  readonly streamId: StreamId | null;
  readonly worker: WorkerStats | null;
  readonly workerClockOffsetMs: number | null;
  readonly workerClockRttMs: number | null;
}

export type EncoderStartErrorCode = DiagnosticCode | 'invalid-params' | 'cancelled';

export class EncoderStartError extends Error {
  constructor(
    readonly code: EncoderStartErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EncoderStartError';
  }
}

export interface WorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: (event: Event) => void): void;
  terminate(): void;
}

export interface EncoderDeps {
  readonly timers?: Pick<TimerPort, 'setTimeout' | 'clearTimeout'>;
  readonly createWorker?: () => WorkerLike;
}

export interface HostEncoder extends EncoderPort {
  readonly lastStats: EncoderStatsDetail;
}

const defaultTimers: Pick<TimerPort, 'setTimeout' | 'clearTimeout'> = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

const createEncoderWorker = (): WorkerLike => new Worker(new URL('./encoder.worker.ts', import.meta.url), { type: 'module', name: 'live-p2p-encoder' });

const UINT32_MAX = 0xffff_ffff;
const isId = (value: number): boolean => Number.isInteger(value) && value >= 1 && value <= UINT32_MAX;

export function normalizeQualities(qualities: readonly Quality[]): Quality[] | null {
  if (!Array.isArray(qualities) || qualities.length === 0) return null;
  const set = new Set<Quality>();
  for (const quality of qualities) {
    if (!QUALITIES.includes(quality) || set.has(quality)) return null;
    set.add(quality);
  }
  return QUALITIES.filter((quality) => set.has(quality));
}

function validate(params: EncoderStartParams): Quality[] {
  const qualities = normalizeQualities(params.qualities);
  if (!qualities) throw new EncoderStartError('invalid-params', 'qualities must be a non-empty subset of the supported profiles without repeats');
  if (!isId(params.epoch)) throw new EncoderStartError('invalid-params', 'epoch must be a uint32 >= 1');
  if (!isId(params.streamId)) throw new EncoderStartError('invalid-params', 'streamId must be a uint32 >= 1');
  const { offsetMs, driftPpm, referenceLocalMs } = params.clock;
  if (![offsetMs, driftPpm, referenceLocalMs].every(Number.isFinite)) throw new EncoderStartError('invalid-params', 'clock model must be finite');
  if (params.startAt !== null && !(Number.isFinite(params.startAt) && params.startAt > 0)) {
    throw new EncoderStartError('invalid-params', 'startAt must be null or a positive common-clock instant');
  }
  return qualities;
}

interface PendingPing {
  readonly resolve: (workerNow: number) => void;
  readonly reject: (error: Error) => void;
}

type StopReason = Extract<WorkerToWindow, { t: 'finished' }>['reason'];

interface Run {
  readonly params: EncoderStartParams;
  readonly qualities: readonly Quality[];
  readonly worker: WorkerLike;
  readonly pings: Map<number, PendingPing>;
  readonly lastSeq: Partial<Record<Quality, Seq | null>>;
  resolveStart: () => void;
  rejectStart: (error: EncoderStartError) => void;
  startSettled: boolean;
  startSent: boolean;
  stopReason: StopReason | null;
  stopPromise: Promise<void> | null;
  resolveStop: (() => void) | null;
  terminal: boolean;
  timers: number[];
  unsubscribeCapture: Unsubscribe | null;
  workerStats: WorkerStats | null;
  workerClockOffsetMs: number | null;
  workerClockRttMs: number | null;
}

export function createEncoder(deps: EncoderDeps = {}): HostEncoder {
  const timers = deps.timers ?? defaultTimers;
  const spawn = deps.createWorker ?? createEncoderWorker;
  const hub = new EventHub<EncoderEvents>();
  let state: EncoderState = 'idle';
  let run: Run | null = null;

  const snapshot = (): EncoderStatsDetail => {
    const worker = run?.workerStats ?? null;
    const bitrate: Partial<Record<Quality, number>> = {};
    if (worker) {
      for (const quality of QUALITIES) {
        const stats = worker.qualities[quality];
        if (stats) bitrate[quality] = stats.bitrate;
      }
    }
    return {
      state,
      hardware: worker?.hardware ?? null,
      inputFps: worker?.inputFps ?? 0,
      droppedFrames: worker?.droppedBusy ?? 0,
      bitrate,
      epoch: run?.params.epoch ?? null,
      streamId: run?.params.streamId ?? null,
      worker,
      workerClockOffsetMs: run?.workerClockOffsetMs ?? null,
      workerClockRttMs: run?.workerClockRttMs ?? null,
    };
  };

  const setState = (next: EncoderState): void => {
    if (state === next) return;
    state = next;
    hub.emit('stats', snapshot());
  };

  const clearRunTimers = (r: Run): void => {
    for (const handle of r.timers) timers.clearTimeout(handle);
    r.timers = [];
  };

  const release = (r: Run): void => {
    r.terminal = true;
    clearRunTimers(r);
    for (const ping of r.pings.values()) ping.reject(new Error('encoder worker closed'));
    r.pings.clear();
    r.unsubscribeCapture?.();
    r.unsubscribeCapture = null;
    try {
      r.worker.terminate();
    } catch {
      // Already gone.
    }
  };

  const failRun = (r: Run, code: DiagnosticCode, message: string): void => {
    if (run !== r || r.terminal) return;
    release(r);
    setState('failed');
    hub.emit('error', { code, message });
    if (!r.startSettled) {
      r.startSettled = true;
      r.rejectStart(new EncoderStartError(code, message));
    }
    r.resolveStop?.();
  };

  const completeRun = (r: Run, message: Extract<WorkerToWindow, { t: 'finished' }>): void => {
    if (run !== r || r.terminal) return;
    release(r);
    setState('stopped');
    if (message.error) hub.emit('error', { code: 'encoder-error', message: message.error });
    let lastSeq: Seq | null = null;
    for (const quality of r.qualities) {
      const seq = message.lastSeq[quality] ?? r.lastSeq[quality] ?? null;
      if (seq !== null && (lastSeq === null || seq > lastSeq)) lastSeq = seq;
    }
    hub.emit('finished', { epoch: r.params.epoch, streamId: r.params.streamId, lastSeq });
    if (!r.startSettled) {
      r.startSettled = true;
      const ended = message.reason === 'capture-ended' || r.stopReason === 'capture-ended';
      r.rejectStart(new EncoderStartError(ended ? 'capture-ended' : 'cancelled', ended ? 'the capture ended before the encoder was ready' : 'stop() was called before the encoder was ready'));
    }
    r.resolveStop?.();
  };

  const onWorkerMessage = (r: Run, message: WorkerToWindow): void => {
    if (run !== r || r.terminal) return;
    switch (message.t) {
      case 'pong': {
        const ping = r.pings.get(message.id);
        r.pings.delete(message.id);
        ping?.resolve(message.workerNow);
        break;
      }
      case 'phase':
        if (r.stopReason) break;
        setState(message.phase);
        if (message.phase === 'running' && !r.startSettled) {
          r.startSettled = true;
          clearRunTimers(r);
          r.resolveStart();
        }
        break;
      case 'init':
        hub.emit('init', {
          epoch: r.params.epoch,
          streamId: r.params.streamId,
          quality: message.quality,
          mime: message.mime,
          width: message.width,
          height: message.height,
          init: message.init,
          mediaZeroCaptureTs: message.mediaZeroCaptureTs,
          fragmentDurationMs: MEDIA.fragmentDurationMs,
        });
        break;
      case 'fragment':
        r.lastSeq[message.quality] = message.seq;
        hub.emit('fragment', {
          key: { epoch: r.params.epoch, streamId: r.params.streamId, quality: message.quality, seq: message.seq },
          captureTs: message.captureTs,
          fragmentBytes: message.fragmentBytes,
          chunkCount: message.chunkCount,
          wire: message.wire,
        });
        break;
      case 'stats':
        r.workerStats = message.stats;
        hub.emit('stats', snapshot());
        break;
      case 'error':
        failRun(r, message.code, message.message);
        break;
      case 'finished':
        completeRun(r, message);
        break;
    }
  };

  const post = (r: Run, message: WindowToWorker, transfer: Transferable[] = []): void => {
    r.worker.postMessage(message, transfer);
  };

  const ping = (r: Run, id: number): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      r.pings.set(id, { resolve, reject });
      post(r, { t: 'ping', id });
    });

  const measureWorkerClock = async (r: Run): Promise<void> => {
    let best: { rtt: number; offset: number } | null = null;
    for (let id = 0; id < T.workerPings; id++) {
      const t1 = localNow();
      const workerNow = await ping(r, id);
      const t4 = localNow();
      const rtt = t4 - t1;
      const offset = workerNow - (t1 + t4) / 2;
      if (!best || rtt < best.rtt) best = { rtt, offset };
    }
    r.workerClockOffsetMs = best ? best.offset : 0;
    r.workerClockRttMs = best ? best.rtt : null;
  };

  const startRun = async (r: Run): Promise<void> => {
    const loadTimer = timers.setTimeout(() => failRun(r, 'encoder-error', 'the encoder worker did not answer (failed to load?)'), T.workerLoadTimeoutMs);
    r.timers.push(loadTimer);
    await measureWorkerClock(r);
    timers.clearTimeout(loadTimer);
    if (r.terminal || r.stopReason) return;
    const capture = r.params.capture;
    if (capture.state !== 'live') {
      completeRun(r, { t: 'finished', reason: 'capture-ended', lastSeq: {}, error: null });
      return;
    }
    const { video, audio } = capture.takeReadables();
    try {
      post(
        r,
        {
          t: 'start',
          config: {
            epoch: r.params.epoch,
            streamId: r.params.streamId,
            qualities: r.qualities,
            clock: r.params.clock,
            workerToWindowMs: -(r.workerClockOffsetMs ?? 0),
            startAt: r.params.startAt,
            fragmentDurationMs: MEDIA.fragmentDurationMs,
          },
          video,
          audio,
        },
        audio ? [video, audio] : [video],
      );
    } catch (error) {
      // A failed transfer leaves the processors in the window. Release any stream still owned here.
      if (video instanceof MessagePort) {
        video.postMessage(null);
        video.close();
      } else if (!video.locked) void video.cancel().catch(() => undefined);
      if (audio && !audio.locked) void audio.cancel().catch(() => undefined);
      throw error;
    }
    r.startSent = true;
    r.timers.push(timers.setTimeout(() => failRun(r, 'encoder-error', 'the captured tracks did not start in time'), T.startTimeoutMs));
  };

  const stopRun = (r: Run, reason: StopReason): Promise<void> => {
    if (r.terminal) return Promise.resolve();
    if (r.stopPromise) return r.stopPromise;
    r.stopReason = reason;
    r.stopPromise = new Promise<void>((resolve) => {
      r.resolveStop = resolve;
    });
    setState('stopping');
    clearRunTimers(r);
    if (!r.startSent) {
      completeRun(r, { t: 'finished', reason, lastSeq: {}, error: null });
      return r.stopPromise;
    }
    r.timers.push(
      timers.setTimeout(
        () => completeRun(r, { t: 'finished', reason, lastSeq: { ...r.lastSeq }, error: 'the encoder worker did not finalize in time and was terminated' }),
        T.stopTimeoutMs,
      ),
    );
    try {
      post(r, { t: 'stop' });
    } catch (error) {
      failRun(r, 'encoder-error', String(error));
    }
    return r.stopPromise;
  };

  const port: HostEncoder = {
    on: (event, handler) => hub.on(event, handler),

    get state() {
      return state;
    },

    get lastStats() {
      return snapshot();
    },

    start(params: EncoderStartParams): Promise<void> {
      if (run && !run.terminal) return Promise.reject(new EncoderStartError('invalid-params', `encoder is ${state}`));
      let qualities: Quality[];
      try {
        qualities = validate(params);
      } catch (error) {
        return Promise.reject(error);
      }
      if (params.capture.state !== 'live') return Promise.reject(new EncoderStartError('capture-ended', 'the capture is not live'));
      let worker: WorkerLike;
      try {
        worker = spawn();
      } catch (error) {
        return Promise.reject(new EncoderStartError('encoder-error', `cannot create the encoder worker: ${String(error)}`));
      }
      let resolveStart: () => void = () => undefined;
      let rejectStart: (error: EncoderStartError) => void = () => undefined;
      const started = new Promise<void>((resolve, reject) => {
        resolveStart = resolve;
        rejectStart = reject;
      });
      const r: Run = {
        params,
        qualities,
        worker,
        pings: new Map(),
        lastSeq: {},
        resolveStart,
        rejectStart,
        startSettled: false,
        startSent: false,
        stopReason: null,
        stopPromise: null,
        resolveStop: null,
        terminal: false,
        timers: [],
        unsubscribeCapture: null,
        workerStats: null,
        workerClockOffsetMs: null,
        workerClockRttMs: null,
      };
      run = r;
      worker.addEventListener('message', (event) => onWorkerMessage(r, (event as MessageEvent<WorkerToWindow>).data));
      worker.addEventListener('error', (event) => {
        const detail = event instanceof ErrorEvent ? event.message : 'worker error';
        failRun(r, 'encoder-error', detail || 'worker error');
      });
      worker.addEventListener('messageerror', () => failRun(r, 'encoder-error', 'a worker message could not be deserialized'));
      // The worker sees the end of the streams too; this only makes sure the run winds down.
      r.unsubscribeCapture = params.capture.on('ended', () => {
        if (run === r) void stopRun(r, 'capture-ended');
      });
      setState('starting');
      if (!r.terminal) {
        startRun(r).catch((error: unknown) => failRun(r, 'encoder-error', error instanceof Error ? error.message : String(error)));
      }
      return started;
    },

    forceKeyframe(): void {
      const r = run;
      if (!r || r.terminal || !r.startSent || state !== 'running') return;
      try {
        post(r, { t: 'keyframe' });
      } catch (error) {
        failRun(r, 'encoder-error', String(error));
      }
    },

    stop(): Promise<void> {
      return run ? stopRun(run, 'stopped') : Promise.resolve();
    },
  };
  return port;
}

