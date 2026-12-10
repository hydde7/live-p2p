// requestVideoFrameCallback only measures (FrameSample); it never drives the control (Firefox stops it
// when the window is covered).
import {
  MEDIA,
  type ClockPort,
  type CommonMs,
  type DiagnosticCode,
  type Epoch,
  type FragmentKey,
  type FragmentMeta,
  type FrameSample,
  type LentBytes,
  type LocalMs,
  type PlaybackHealth,
  type PlayerEvents,
  type PlayerPort,
  type PlayerState,
  type Quality,
  type StreamId,
  type StreamInit,
  type TimerPort,
  type Unsubscribe,
} from '../contracts';
import { createEmitter } from '../sync/emitter';
import { browserTimers } from '../sync/timers';
import { AbrController, type AbrAdvice, type AbrParams, type AbrState } from './abr';
import { readInitTracks, sameTrackLayout, type InitTracks } from './bmff';
import { CONTROL_DEFAULTS, bufferedSpan, decideControl, rangeAt, readRanges, type ControlParams, type TimeRange } from './timeline';

export const PLAYER_LIMITS = {
  maxPendingFragments: 4,
  maxOrphanFragments: 2,
  controlTickMs: 100,
  healthIntervalMs: 1000,
  maxIndexEntries: 64,
  maxKnownInits: 8,
  sourceOpenTimeoutMs: 5000,
  mediaErrorRecoveries: 3,
  mediaErrorWindowMs: 60_000,
  quotaBackBufferS: 5,
  minPruneS: 1,
} as const;

export type DropReason = 'late' | 'duplicate' | 'stale-epoch' | 'cut' | 'overflow' | 'no-init' | 'append-error' | 'destroyed';

export interface PlayerStats {
  readonly state: PlayerState;
  readonly anchor: CommonMs | null;
  readonly playoutDelayMs: number;
  readonly currentTime: number;
  readonly targetTime: number | null;
  readonly bufferedRanges: readonly TimeRange[];
  readonly bufferedSpanS: number;
  readonly maxBufferedSpanS: number;
  readonly pendingFragments: number;
  readonly orphanFragments: number;
  readonly indexEntries: number;
  readonly knownInits: number;
  readonly appended: number;
  readonly dropped: Readonly<Record<DropReason, number>>;
  readonly gapJumps: number;
  readonly seeks: number;
  readonly stalls: number;
  readonly prunes: number;
  readonly quotaPrunes: number;
  readonly initsApplied: number;
  readonly changeTypes: number;
  readonly mediaSources: number;
  readonly autoplayMuted: boolean;
  readonly currentQuality: Quality | null;
  readonly lastFrame: FrameSample | null;
  readonly abr: AbrState;
  readonly cut: { readonly cutTs: CommonMs; readonly next: { readonly epoch: Epoch; readonly streamId: StreamId } } | null;
}

export interface PlayerDebugPort extends PlayerPort {
  stats(): PlayerStats;
}

export interface PlayerDeps {
  readonly timers: TimerPort;
  readonly clock: ClockPort;
  /**
   * Also arm a window setTimeout for deadlines (gap jump, start) so they are met to a few ms while the tab
   * is visible; the TimerPort tick stays the fallback when hidden.
   */
  readonly preciseDeadlines?: boolean;
  readonly control?: Partial<ControlParams>;
  readonly abr?: Partial<AbrParams>;
}

interface KnownStream {
  readonly key: string;
  readonly streamKey: string;
  readonly init: StreamInit;
  readonly tracks: InitTracks | null;
}

interface StreamWindow {
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  startTs: number;
  endTs: number;
}

interface IndexEntry {
  readonly key: FragmentKey;
  readonly slot: string;
  readonly start: number;
  readonly end: number;
}

interface FragmentJob {
  readonly kind: 'fragment';
  readonly meta: FragmentMeta;
  readonly bytes: LentBytes;
  readonly slot: string;
  readonly arrivedAt: LocalMs;
  readonly resolve: () => void;
}

interface RemoveJob {
  readonly kind: 'remove';
  readonly start: number;
  readonly end: number;
  readonly reason: 'prune' | 'flush';
  readonly resolve: () => void;
}

type Job = FragmentJob | RemoveJob;
type StreamRef = Pick<FragmentKey, 'epoch' | 'streamId'>;

type Admission =
  | { readonly ok: true; readonly stream: KnownStream; readonly window: StreamWindow | undefined }
  | { readonly ok: false; readonly reason: DropReason };

interface AppliedInit {
  readonly key: string;
  readonly streamKey: string;
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  readonly mime: string;
  readonly tracks: InitTracks | null;
  readonly offset: number;
}

const streamKeyOf = (epoch: Epoch, streamId: StreamId): string => `${epoch}:${streamId}`;
const qualityKeyOf = (epoch: Epoch, streamId: StreamId, quality: Quality): string => `${epoch}:${streamId}:${quality}`;
const slotOf = (key: FragmentKey): string => `${key.epoch}:${key.streamId}:${key.seq}`;
const compareStreams = (a: StreamRef, b: StreamRef): number =>
  a.epoch !== b.epoch ? a.epoch - b.epoch : a.streamId - b.streamId;
const clampDelay = (ms: number): number =>
  Math.max(0, Math.min(MEDIA.liveLatencyMs + MEDIA.maxPlayoutDelayMs,
    Number.isFinite(ms) ? ms : MEDIA.liveLatencyMs + MEDIA.playoutDelayMs));
const errorName = (error: unknown): string => (error instanceof Error || error instanceof DOMException ? error.name : 'Error');
const errorText = (error: unknown): string => (error instanceof Error || error instanceof DOMException ? `${error.name}: ${error.message}` : String(error));
/** The iPhone has only ManagedMediaSource (iOS 17.1+), a MediaSource subclass. */
const mediaSourceClass = (): typeof MediaSource | null => {
  const g = globalThis as { MediaSource?: typeof MediaSource; ManagedMediaSource?: typeof MediaSource };
  return g.MediaSource ?? g.ManagedMediaSource ?? null;
};

class SourceBufferOpError extends Error {
  constructor(readonly causeName: string, message: string) {
    super(message);
    this.name = causeName;
  }
}

export function createPlayer(element: HTMLVideoElement, clock: ClockPort): PlayerDebugPort;
export function createPlayer(deps: PlayerDeps): PlayerDebugPort;
export function createPlayer(depsOrElement: PlayerDeps | HTMLVideoElement, attachedClock?: ClockPort): PlayerDebugPort {
  const deps: PlayerDeps = attachedClock
    ? { timers: browserTimers, clock: attachedClock, preciseDeadlines: false }
    : depsOrElement as PlayerDeps;
  const { timers, clock } = deps;
  const controlParams: ControlParams = { ...CONTROL_DEFAULTS, ...(deps.control ?? {}) };
  const preciseDeadlines = deps.preciseDeadlines ?? typeof document !== 'undefined';
  const events = createEmitter<PlayerEvents>();
  const abr = new AbrController(deps.abr ?? {});

  let video: HTMLVideoElement | null = null;
  let mediaSource: MediaSource | null = null;
  let sourceBuffer: SourceBuffer | null = null;
  let opening: Promise<boolean> | null = null;
  let cancelOpen: (() => void) | null = null;
  let cancelBufferOp: (() => void) | null = null;
  let generation = 0;
  let destroyed = false;
  let fatal = false;

  let anchor: number | null = null;
  let playoutDelayMs: number = MEDIA.liveLatencyMs + MEDIA.playoutDelayMs;
  const streams = new Map<string, KnownStream>();
  const windows = new Map<string, StreamWindow>();
  let newest: StreamRef | null = null;
  let cut: { cutTs: CommonMs; next: StreamRef; previous: StreamRef | null } | null = null;
  let applied: AppliedInit | null = null;

  let jobs: Job[] = [];
  let orphans: FragmentJob[] = [];
  let running = false;
  let prunePending = false;
  let flushPending = false;
  const pendingSlots = new Set<string>();
  let index: IndexEntry[] = [];
  const indexSlots = new Set<string>();

  let started = false;
  let switching = false;
  let starvedSince: number | null = null;
  let lastPruneAt = -Infinity;
  let lastHealthAt = -Infinity;
  let lastFrame: FrameSample | null = null;
  let maxBufferedSpanS = 0;
  let autoplayMuted = false;
  let mediaErrors: number[] = [];

  let health: PlaybackHealth = { state: 'idle', bufferAheadMs: 0, driftMs: 0, playbackRate: 1, currentKey: null };
  let targetTime: number | null = null;

  const counters = {
    appended: 0,
    gapJumps: 0,
    seeks: 0,
    stalls: 0,
    prunes: 0,
    quotaPrunes: 0,
    initsApplied: 0,
    changeTypes: 0,
    mediaSources: 0,
  };
  const dropped: Record<DropReason, number> = {
    late: 0,
    duplicate: 0,
    'stale-epoch': 0,
    cut: 0,
    overflow: 0,
    'no-init': 0,
    'append-error': 0,
    destroyed: 0,
  };

  let tickOff: Unsubscribe | null = null;
  let deadlineTimer: number | null = null;
  let nativeDeadline: ReturnType<typeof setTimeout> | null = null;
  let frameHandle: number | null = null;
  const videoListeners: Array<[string, EventListener]> = [];
  const clockOffs: Unsubscribe[] = [];

  const emitError = (code: DiagnosticCode, message: string): void => events.emit('error', { code, message });

  const nowCommon = (): number => clock.toCommon(timers.now());
  const positionOf = (common: number): number => (common - (anchor ?? 0)) / 1000;
  const targetNow = (): number | null => (anchor === null ? null : (nowCommon() - anchor - playoutDelayMs) / 1000);

  const fragmentEndTs = (stream: KnownStream, captureTs: number): number => captureTs + stream.init.fragmentDurationMs;
  const expired = (meta: FragmentMeta): boolean => clock.ready && nowCommon() > meta.captureTs + playoutDelayMs;

  const cutCoversNewest = (): boolean =>
    cut !== null && newest !== null && cut.next.epoch === newest.epoch && cut.next.streamId === newest.streamId;

  const isCutPrevious = (stream: StreamRef): boolean =>
    cutCoversNewest() && !!cut?.previous && compareStreams(stream, cut.previous) === 0;

  const recomputeWindows = (): void => {
    const list = [...windows.values()].sort(compareStreams);
    for (const w of list) {
      const isNext = cut !== null && cut.next.epoch === w.epoch && cut.next.streamId === w.streamId;
      const known = [...streams.values()].find((s) => s.streamKey === streamKeyOf(w.epoch, w.streamId));
      w.startTs = isNext && cut ? cut.cutTs : known ? known.init.mediaZeroCaptureTs : w.startTs;
    }
    for (let i = 0; i < list.length; i++) {
      const w = list[i] as StreamWindow;
      let end = Infinity;
      for (let j = i + 1; j < list.length; j++) end = Math.min(end, (list[j] as StreamWindow).startTs);
      w.endTs = end;
    }
  };

  const releaseJob = (job: FragmentJob, reason: DropReason | null): void => {
    pendingSlots.delete(job.slot);
    if (reason) dropped[reason]++;
    job.resolve();
  };

  const admit = (meta: FragmentMeta): Admission => {
    const { key } = meta;
    const stream = streams.get(qualityKeyOf(key.epoch, key.streamId, key.quality));
    const window = stream ? windows.get(stream.streamKey) : undefined;
    if (window && meta.captureTs >= window.endTs - 1) return { ok: false, reason: 'cut' };
    if (window && meta.captureTs < window.startTs - 1) return { ok: false, reason: 'cut' };
    if (newest && key.epoch < newest.epoch && !isCutPrevious(key)) {
      return { ok: false, reason: 'stale-epoch' };
    }
    if (expired(meta)) return { ok: false, reason: 'late' };
    if (!stream || anchor === null) return { ok: false, reason: 'no-init' };
    return { ok: true, stream, window };
  };

  const pendingFragmentCount = (): number => jobs.reduce((n, job) => n + (job.kind === 'fragment' ? 1 : 0), 0);

  const enqueueFragment = (job: FragmentJob): void => {
    if (pendingFragmentCount() >= PLAYER_LIMITS.maxPendingFragments) {
      const oldest = jobs.findIndex((j) => j.kind === 'fragment');
      if (oldest >= 0) {
        const [victim] = jobs.splice(oldest, 1);
        if (victim && victim.kind === 'fragment') releaseJob(victim, 'overflow');
      }
    }
    jobs.push(job);
    void pump();
  };

  const recheckQueues = (): void => {
    const keep: Job[] = [];
    for (const job of jobs) {
      if (job.kind !== 'fragment') {
        keep.push(job);
        continue;
      }
      const verdict = admit(job.meta);
      if (verdict.ok) keep.push(job);
      else if (verdict.reason === 'no-init') orphanize(job);
      else releaseJob(job, verdict.reason);
    }
    jobs = keep;
    const waiting = orphans;
    orphans = [];
    for (const job of waiting) {
      const verdict = admit(job.meta);
      if (verdict.ok) enqueueFragment(job);
      else if (verdict.reason === 'no-init') orphanize(job);
      else releaseJob(job, verdict.reason);
    }
    void pump();
  };

  const orphanize = (job: FragmentJob): void => {
    orphans.push(job);
    while (orphans.length > PLAYER_LIMITS.maxOrphanFragments) {
      const victim = orphans.shift();
      if (victim) releaseJob(victim, 'no-init');
    }
  };

  const sbOp = (sb: SourceBuffer, operation: (sb: SourceBuffer) => void): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let failure: SourceBufferOpError | null = null;
      const done = (): void => {
        cleanup();
        if (failure) reject(failure);
        else resolve();
      };
      const fail = (): void => {
        failure = new SourceBufferOpError('SourceBufferError', 'sourcebuffer error event');
      };
      const aborted = (): void => {
        failure = new SourceBufferOpError('AbortError', 'sourcebuffer operation aborted');
      };
      const cleanup = (): void => {
        cancelBufferOp = null;
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', fail);
        sb.removeEventListener('abort', aborted);
      };
      sb.addEventListener('updateend', done);
      sb.addEventListener('error', fail);
      sb.addEventListener('abort', aborted);
      cancelBufferOp = () => {
        aborted();
        done();
      };
      try {
        operation(sb);
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      if (!sb.updating) done();
    });

  const openMediaSource = async (): Promise<boolean> => {
    const element = video;
    if (!element) return false;
    const Source = mediaSourceClass();
    if (!Source) {
      fatal = true;
      emitError('mse-unsupported', 'MediaSource is not available in this browser');
      setState('error');
      return false;
    }
    const myGeneration = ++generation;
    const source = new Source();
    // ManagedMediaSource (iPhone) does not open while AirPlay could take the element; MSE cannot be cast anyway.
    element.disableRemotePlayback = true;
    const url = URL.createObjectURL(source);
    const opened = new Promise<boolean>((resolve) => {
      const finish = (ok: boolean): void => {
        timers.clearTimeout(timer);
        source.removeEventListener('sourceopen', onOpen);
        URL.revokeObjectURL(url);
        cancelOpen = null;
        resolve(ok);
      };
      const onOpen = (): void => finish(true);
      const timer = timers.setTimeout(() => finish(false), PLAYER_LIMITS.sourceOpenTimeoutMs);
      cancelOpen = () => finish(false);
      source.addEventListener('sourceopen', onOpen);
    });
    element.src = url;
    const ok = await opened;
    if (destroyed || myGeneration !== generation) return false;
    if (!ok) {
      element.removeAttribute('src');
      element.load();
      emitError('player-stall', 'MediaSource did not open');
      return false;
    }
    counters.mediaSources++;
    mediaSource = source;
    sourceBuffer = null;
    applied = null;
    index = [];
    indexSlots.clear();
    started = false;
    return true;
  };

  const ensureOpen = async (): Promise<boolean> => {
    if (destroyed || fatal || !video) return false;
    if (mediaSource && mediaSource.readyState === 'open') return true;
    if (!opening) {
      opening = openMediaSource().finally(() => {
        opening = null;
      });
    }
    return opening;
  };

  const dropMediaSource = (): void => {
    generation++;
    cancelOpen?.();
    cancelBufferOp?.();
    if (video && (mediaSource || opening)) {
      video.removeAttribute('src');
      video.load();
    }
    mediaSource = null;
    sourceBuffer = null;
    applied = null;
    index = [];
    indexSlots.clear();
    started = false;
  };

  const createSourceBuffer = (mime: string): SourceBuffer | null => {
    if (!mediaSource) return null;
    try {
      const sb = mediaSource.addSourceBuffer(mime);
      sb.mode = 'segments';
      return sb;
    } catch (error) {
      fatal = errorName(error) === 'NotSupportedError';
      emitError(fatal ? 'codec-unsupported' : 'player-stall', `addSourceBuffer(${mime}): ${errorText(error)}`);
      if (fatal) setState('error');
      return null;
    }
  };

  const applyInit = async (stream: KnownStream): Promise<boolean> => {
    const mime = stream.init.mime;
    const previous = applied;
    if (sourceBuffer && previous && previous.tracks && stream.tracks && !sameTrackLayout(previous.tracks, stream.tracks)) {
      // Different number of audio/video tracks: MSE needs a new MediaSource.
      dropMediaSource();
      if (!(await ensureOpen())) return false;
    }
    if (!sourceBuffer) {
      sourceBuffer = createSourceBuffer(mime);
      if (!sourceBuffer) return false;
    } else if (previous && previous.mime !== mime) {
      try {
        sourceBuffer.changeType(mime);
        counters.changeTypes++;
      } catch (error) {
        emitError('player-stall', `changeType(${mime}): ${errorText(error)}; recreating the MediaSource`);
        dropMediaSource();
        if (!(await ensureOpen())) return false;
        sourceBuffer = createSourceBuffer(mime);
        if (!sourceBuffer) return false;
      }
    }
    const sb = sourceBuffer;
    const offset = positionOf(stream.init.mediaZeroCaptureTs);
    try {
      sb.timestampOffset = offset;
    } catch {
      // A media segment was cut in the middle (failed append): reset the parser, then retry once.
      sb.abort();
      sb.timestampOffset = offset;
    }
    await sbOp(sb, (b) => b.appendBuffer(stream.init.init));
    counters.initsApplied++;
    applied = {
      key: stream.key,
      streamKey: stream.streamKey,
      epoch: stream.init.epoch,
      streamId: stream.init.streamId,
      mime,
      tracks: stream.tracks,
      offset,
    };
    if (previous && compareStreams(stream.init, previous) > 0) await removeOverlap(stream);
    return true;
  };

  const removeOverlap = async (stream: KnownStream): Promise<void> => {
    const window = windows.get(stream.streamKey);
    const startPos = positionOf(window ? window.startTs : stream.init.mediaZeroCaptureTs);
    let overlapEnd = -Infinity;
    for (const entry of index) {
      if (compareStreams(entry.key, stream.init) < 0 && entry.end > startPos) overlapEnd = Math.max(overlapEnd, entry.end);
    }
    if (!(overlapEnd > startPos) || !sourceBuffer) return;
    await sbOp(sourceBuffer, (b) => b.remove(Math.max(0, startPos), overlapEnd));
    index = index.flatMap((entry) => {
      if (compareStreams(entry.key, stream.init) >= 0 || entry.end <= startPos) return [entry];
      return entry.start < startPos ? [{ ...entry, end: startPos }] : [];
    });
    syncIndexSlots();
  };

  const syncIndexSlots = (): void => {
    indexSlots.clear();
    for (const entry of index) indexSlots.add(entry.slot);
  };

  const setAppendWindowEnd = (sb: SourceBuffer, endPos: number): void => {
    const end = Number.isFinite(endPos) ? Math.max(endPos, sb.appendWindowStart + 0.001) : Infinity;
    if (sb.appendWindowEnd !== end) sb.appendWindowEnd = end;
  };

  const recordAppend = (job: FragmentJob, stream: KnownStream, windowEnd: number): void => {
    const start = positionOf(job.meta.captureTs);
    const end = Math.min(windowEnd, positionOf(fragmentEndTs(stream, job.meta.captureTs)));
    const entry: IndexEntry = { key: job.meta.key, slot: job.slot, start, end };
    let at = index.length;
    while (at > 0 && (index[at - 1] as IndexEntry).start > start) at--;
    index.splice(at, 0, entry);
    if (index.length > PLAYER_LIMITS.maxIndexEntries) index.splice(0, index.length - PLAYER_LIMITS.maxIndexEntries);
    syncIndexSlots();
    counters.appended++;
    const arrivalCommon = clock.toCommon(job.arrivedAt);
    const advice = abr.onFragment(
      timers.now(),
      {
        quality: job.meta.key.quality,
        bytes: job.meta.fragmentBytes,
        transferMs: arrivalCommon - fragmentEndTs(stream, job.meta.captureTs),
        slackMs: job.meta.captureTs + playoutDelayMs - arrivalCommon,
        repaired: job.meta.repaired,
      },
      playoutDelayMs,
    );
    emitAdvice(advice);
  };

  const emitAdvice = (advice: AbrAdvice | null): void => {
    if (advice) events.emit('quality-advice', advice);
  };

  const referencePosition = (): number | null => {
    const target = targetNow();
    if (started && video) return video.currentTime;
    return target;
  };

  const runFragment = async (job: FragmentJob): Promise<void> => {
    const verdict = admit(job.meta);
    if (!verdict.ok) {
      if (verdict.reason === 'no-init') {
        orphanize(job);
        return;
      }
      releaseJob(job, verdict.reason);
      return;
    }
    const { stream } = verdict;
    try {
      if (!applied || applied.key !== stream.key || applied.offset !== positionOf(stream.init.mediaZeroCaptureTs) || !sourceBuffer) {
        if (!(await applyInit(stream))) {
          releaseJob(job, 'append-error');
          return;
        }
      }
      if (destroyed) {
        releaseJob(job, 'destroyed');
        return;
      }
      const updated = admit(job.meta);
      if (!updated.ok) {
        releaseJob(job, updated.reason);
        return;
      }
      if (!clock.ready) {
        enqueueFragment(job);
        return;
      }
      if (applied?.offset !== positionOf(stream.init.mediaZeroCaptureTs)) {
        enqueueFragment(job);
        return;
      }
      const sb = sourceBuffer;
      if (!sb) {
        releaseJob(job, 'append-error');
        return;
      }
      setAppendWindowEnd(sb, updated.window ? positionOf(updated.window.endTs) : Infinity);
      try {
        await sbOp(sb, (b) => b.appendBuffer(job.bytes));
      } catch (error) {
        if (errorName(error) !== 'QuotaExceededError') throw error;
        // Memory limit of the SourceBuffer: keep only a short back buffer and retry once.
        const ref = referencePosition();
        const ranges = readRanges(sb.buffered);
        const first = ranges[0];
        if (ref === null || !first || ref - PLAYER_LIMITS.quotaBackBufferS <= first[0]) throw error;
        const prunedTo = ref - PLAYER_LIMITS.quotaBackBufferS;
        await sbOp(sb, (b) => b.remove(0, prunedTo));
        counters.quotaPrunes++;
        pruneIndex(prunedTo);
        events.emit('quota', { prunedToSeconds: prunedTo });
        const retry = admit(job.meta);
        if (!retry.ok || destroyed || !clock.ready) {
          releaseJob(job, !retry.ok ? retry.reason : destroyed ? 'destroyed' : 'stale-epoch');
          return;
        }
        await sbOp(sb, (b) => b.appendBuffer(job.bytes));
      }
      recordAppend(job, stream, sb.appendWindowEnd);
      releaseJob(job, null);
    } catch (error) {
      releaseJob(job, destroyed ? 'destroyed' : 'append-error');
      handleAppendFailure(error);
    }
  };

  const handleAppendFailure = (error: unknown): void => {
    if (destroyed) return;
    const name = errorName(error);
    if (name === 'AbortError') return;
    emitError('player-stall', `append failed: ${errorText(error)}`);
    if (name === 'InvalidStateError' || name === 'SourceBufferError' || (mediaSource && mediaSource.readyState !== 'open')) {
      recoverMedia();
    }
  };

  const pruneIndex = (beforePos: number): void => {
    const before = index.length;
    index = index.filter((entry) => entry.end > beforePos);
    if (index.length !== before) syncIndexSlots();
  };

  const runRemove = async (job: RemoveJob): Promise<void> => {
    const sb = sourceBuffer;
    try {
      // remove() throws while the duration is NaN, i.e. before the first init segment of this MediaSource.
      const removable = sb !== null && mediaSource !== null && mediaSource.readyState === 'open' && !Number.isNaN(mediaSource.duration);
      if (removable && job.end > job.start) {
        await sbOp(sb, (b) => b.remove(Math.max(0, job.start), job.end));
        if (job.reason === 'prune') counters.prunes++;
      }
      if (job.reason === 'flush') {
        index = index.filter((entry) => entry.start >= job.end);
        syncIndexSlots();
      } else {
        pruneIndex(job.end);
      }
    } catch (error) {
      handleAppendFailure(error);
    } finally {
      if (job.reason === 'prune') prunePending = false;
      job.resolve();
    }
  };

  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (jobs.length > 0 && !destroyed && !fatal) {
        if (jobs[0]?.kind === 'fragment' && !clock.ready) break;
        if (!(await ensureOpen())) break;
        if (jobs[0]?.kind === 'fragment' && !clock.ready) break;
        const job = jobs.shift();
        if (!job) break;
        if (job.kind === 'remove') await runRemove(job);
        else await runFragment(job);
        if (job.kind === 'fragment') scheduleControlSoon();
      }
    } finally {
      running = false;
    }
  }

  /** A flush goes before the waiting fragments (they are re-appended after it); a prune goes last. */
  const enqueueRemove = (start: number, end: number, reason: RemoveJob['reason']): Promise<void> =>
    new Promise<void>((resolve) => {
      const job: RemoveJob = { kind: 'remove', start, end, reason, resolve };
      if (reason === 'flush') jobs.unshift(job);
      else jobs.push(job);
      void pump();
    });

  const recoverMedia = (): void => {
    if (destroyed || fatal) return;
    const now = timers.now();
    mediaErrors = mediaErrors.filter((at) => now - at < PLAYER_LIMITS.mediaErrorWindowMs);
    mediaErrors.push(now);
    if (mediaErrors.length > PLAYER_LIMITS.mediaErrorRecoveries) {
      fatal = true;
      emitError('codec-unsupported', 'the browser keeps failing to decode this stream');
      setState('error');
      return;
    }
    dropMediaSource();
    void pump();
  };

  const flushAll = (): void => {
    started = false;
    video?.pause();
    index = [];
    indexSlots.clear();
    const sb = sourceBuffer;
    if (sb && !flushPending) {
      flushPending = true;
      void enqueueRemove(0, Infinity, 'flush').then(() => {
        flushPending = false;
        control();
      });
    }
    recheckQueues();
  };

  const setState = (state: PlayerState): void => {
    if (health.state === state) return;
    health = { ...health, state };
    lastHealthAt = timers.now();
    events.emit('health', health);
  };

  const keyAt = (position: number): FragmentKey | null => {
    for (let i = index.length - 1; i >= 0; i--) {
      const entry = index[i] as IndexEntry;
      if (entry.start - 0.002 <= position) return position < entry.end + 0.05 ? entry.key : null;
    }
    return null;
  };

  let lastPlayAt = -Infinity;
  const play = (force = false): void => {
    const element = video;
    if (!element) return;
    const now = timers.now();
    if (!force && now - lastPlayAt < 1000) return;
    lastPlayAt = now;
    element.play().catch((error: unknown) => {
      if (video === element && started && errorName(error) === 'NotAllowedError' && !element.muted) {
        // Autoplay with sound refused (no user activation yet): keep the schedule muted; the UI offers unmute.
        element.muted = true;
        autoplayMuted = true;
        element.play().catch(() => undefined);
      }
    });
  };

  let armedLocal: number | null = null;
  const clearDeadline = (): void => {
    if (deadlineTimer !== null) timers.clearTimeout(deadlineTimer);
    deadlineTimer = null;
    if (nativeDeadline !== null) clearTimeout(nativeDeadline);
    nativeDeadline = null;
    armedLocal = null;
  };

  const armDeadline = (wakeAtPos: number): void => {
    if (anchor === null) return;
    const local = clock.toLocal((anchor + wakeAtPos * 1000 + playoutDelayMs) as CommonMs);
    if (armedLocal !== null && Math.abs(armedLocal - local) < 1 && (deadlineTimer !== null || nativeDeadline !== null)) return;
    clearDeadline();
    const delay = Math.max(1, Math.min(2_147_483_647, Math.ceil(local - timers.now())));
    armedLocal = local;
    deadlineTimer = timers.setTimeout(() => {
      deadlineTimer = null;
      control();
    }, delay);
    if (preciseDeadlines && delay < 5000) {
      nativeDeadline = setTimeout(() => {
        nativeDeadline = null;
        control();
      }, delay);
    }
  };

  let soonTimer: number | null = null;
  const scheduleControlSoon = (): void => {
    if (soonTimer !== null) return;
    soonTimer = timers.setTimeout(() => {
      soonTimer = null;
      control();
    }, 0);
  };

  function control(): void {
    if (destroyed || !video) return;
    const element = video;
    const now = timers.now();
    if (fatal) {
      setState('error');
      return;
    }
    // Chromium can defer opening a new MediaSource while the capture picker leaves this tab hidden.
    // Retry queued fragments on return, even when every reassembly buffer is already lent to this player.
    if (jobs.length && !mediaSource && !opening && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
      void pump();
    }
    orphans = orphans.filter((job) => {
      if (!expired(job.meta)) return true;
      releaseJob(job, 'late');
      return false;
    });
    if (anchor === null || streams.size === 0) {
      setState('waiting-init');
      return;
    }
    if (flushPending) {
      setState('buffering');
      return;
    }
    const target = targetNow() as number;
    targetTime = target;
    const ranges = mediaSource && mediaSource.readyState === 'open' ? readRanges(element.buffered) : [];
    const span = bufferedSpan(ranges);
    if (span > maxBufferedSpanS) maxBufferedSpanS = span;
    const decision = decideControl(
      {
        ranges,
        currentTime: element.currentTime,
        target,
        started,
        seeking: element.seeking,
        playbackRate: element.playbackRate,
        canStart: clock.ready,
      },
      controlParams,
    );
    const anchorMs = anchor;
    switch (decision.action) {
      case 'start':
        started = true;
        element.playbackRate = 1;
        element.currentTime = decision.to as number;
        play(true);
        break;
      case 'gap-jump': {
        const from = element.currentTime;
        const to = decision.to as number;
        counters.gapJumps++;
        events.emit('gap', {
          fromCommon: (anchorMs + from * 1000) as CommonMs,
          toCommon: (anchorMs + to * 1000) as CommonMs,
          durationMs: (to - from) * 1000,
        });
        if (!switching) emitAdvice(abr.onTrouble(now, playoutDelayMs));
        element.currentTime = to;
        if (element.paused) play(true);
        break;
      }
      case 'seek':
        counters.seeks++;
        events.emit('seek', { driftMs: -decision.driftS * 1000 });
        element.currentTime = decision.to as number;
        if (element.paused) play(true);
        break;
      case 'none':
        break;
    }
    if (decision.rate !== null && element.playbackRate !== decision.rate) element.playbackRate = decision.rate;
    if (started && (decision.phase === 'gap' || decision.phase === 'starved') && !element.paused) element.pause();
    if (started && decision.action === 'none' && decision.phase === 'playing' && element.paused && !element.seeking) play();

    const current = keyAt(element.currentTime);
    if (switching && newest && current && current.epoch === newest.epoch && current.streamId === newest.streamId) switching = false;

    let state: PlayerState;
    if (!started) state = 'buffering';
    else if (decision.phase === 'gap') state = switching ? 'switching' : 'stalled';
    else if (decision.phase === 'starved') state = switching ? 'switching' : 'stalled';
    else state = 'playing';
    if (decision.phase === 'starved' && started && !switching) {
      if (starvedSince === null) {
        starvedSince = now;
        counters.stalls++;
        events.emit('stall', { at: nowCommon() as CommonMs });
        emitAdvice(abr.onTrouble(now, playoutDelayMs));
      }
    } else if (decision.phase === 'playing') {
      starvedSince = null;
    }

    const playheadRange = started ? rangeAt(ranges, element.currentTime, controlParams.rangeSlackS) : rangeAt(ranges, target);
    const bufferAheadMs = playheadRange ? Math.max(0, (playheadRange[1] - (started ? element.currentTime : target)) * 1000) : 0;
    const next: PlaybackHealth = {
      state,
      bufferAheadMs,
      driftMs: started ? -decision.driftS * 1000 : 0,
      playbackRate: element.playbackRate,
      currentKey: started ? current : null,
    };
    const stateChanged = next.state !== health.state;
    health = next;
    if (stateChanged || now - lastHealthAt >= PLAYER_LIMITS.healthIntervalMs) {
      lastHealthAt = now;
      events.emit('health', health);
    }
    // ABR looks at all the data already here (a single missing fragment is one gap signal, not a low buffer).
    const playhead = started ? element.currentTime : target;
    let totalAheadS = 0;
    for (const [s, e] of ranges) if (e > playhead) totalAheadS += e - Math.max(s, playhead);
    emitAdvice(abr.onBuffer(now, totalAheadS * 1000, started && state === 'playing' && !switching, playoutDelayMs));

    if (now - lastPruneAt >= MEDIA.pruneIntervalMs && applied && !prunePending) {
      lastPruneAt = now;
      const ref = Math.max(element.currentTime, target);
      const first = ranges[0];
      const cutPos = ref - MEDIA.pruneBehindMs / 1000;
      if (first && cutPos - first[0] >= PLAYER_LIMITS.minPruneS) {
        prunePending = true;
        void enqueueRemove(0, cutPos, 'prune');
      }
      forgetOldStreams(cutPos);
    }

    if (decision.wakeAt !== null) armDeadline(decision.wakeAt);
    else clearDeadline();
  }

  const forgetOldStreams = (beforePos: number): void => {
    if (streams.size <= 2) return;
    const all = [...streams.values()].sort((a, b) => compareStreams(b.init, a.init));
    let kept = applied && streams.has(applied.key) ? 1 : 0;
    for (const stream of all) {
      if (stream.key === applied?.key) continue;
      const window = windows.get(stream.streamKey);
      if (kept >= PLAYER_LIMITS.maxKnownInits || (window && positionOf(window.endTs) < beforePos)) streams.delete(stream.key);
      else kept++;
    }
    const retained = new Set([...streams.values()].map((stream) => stream.streamKey));
    for (const key of windows.keys()) if (!retained.has(key)) windows.delete(key);
  };

  const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata): void => {
    const element = video;
    if (!element || destroyed) return;
    // The still frame shown after the first append (before the scheduled start) is not a scheduled frame.
    if (anchor !== null && started && !element.paused) {
      const commonDisplayTs = clock.toCommon((performance.timeOrigin + metadata.expectedDisplayTime) as LocalMs);
      const sample: FrameSample = {
        commonDisplayTs,
        mediaTime: metadata.mediaTime,
        key: keyAt(metadata.mediaTime),
        errorMs: commonDisplayTs - (anchor + metadata.mediaTime * 1000 + playoutDelayMs),
      };
      lastFrame = sample;
      events.emit('frame', sample);
    }
    if (video === element && !destroyed) frameHandle = element.requestVideoFrameCallback(onFrame);
  };

  const listen = (element: HTMLVideoElement, type: string, listener: EventListener): void => {
    element.addEventListener(type, listener);
    videoListeners.push([type, listener]);
  };

  const detachVideo = (): void => {
    const element = video;
    if (!element) return;
    for (const [type, listener] of videoListeners) element.removeEventListener(type, listener);
    videoListeners.length = 0;
    if (frameHandle !== null && typeof element.cancelVideoFrameCallback === 'function') element.cancelVideoFrameCallback(frameHandle);
    frameHandle = null;
    dropMediaSource();
    video = null;
  };

  const port: PlayerDebugPort = {
    on: events.on,

    attach(element: HTMLVideoElement): void {
      if (destroyed || element === video) return;
      detachVideo();
      video = element;
      listen(element, 'waiting', () => control());
      listen(element, 'seeked', () => control());
      listen(element, 'canplay', () => control());
      listen(element, 'error', () => {
        const error = element.error;
        if (!error || !mediaSource) return;
        emitError('player-stall', `media error ${error.code}: ${error.message}`);
        recoverMedia();
      });
      if (typeof element.requestVideoFrameCallback === 'function') frameHandle = element.requestVideoFrameCallback(onFrame);
      if (!tickOff) tickOff = timers.every(PLAYER_LIMITS.controlTickMs, () => control());
      if (clockOffs.length === 0) {
        clockOffs.push(clock.on('ready', () => {
          recheckQueues();
          control();
        }));
        clockOffs.push(clock.on('step', () => control()));
      }
      setState(streams.size === 0 ? 'waiting-init' : 'buffering');
      void ensureOpen().then(() => pump());
    },

    setTimeline(nextAnchor: CommonMs, delayMs: number): void {
      if (destroyed) return;
      playoutDelayMs = clampDelay(delayMs);
      if (anchor === null) anchor = nextAnchor;
      else if (Math.abs(nextAnchor - anchor) > 0.5) {
        anchor = nextAnchor;
        flushAll();
      }
      recheckQueues();
      control();
    },

    async appendInit(init: StreamInit): Promise<void> {
      if (destroyed) return;
      const streamRef = { epoch: init.epoch, streamId: init.streamId };
      const isNewer = !newest || compareStreams(streamRef, newest) > 0;
      if (!isNewer && newest && compareStreams(streamRef, newest) < 0 && !isCutPrevious(streamRef)) return;
      const key = qualityKeyOf(init.epoch, init.streamId, init.quality);
      if (streams.has(key)) return;
      const Source = mediaSourceClass();
      if (!Source) {
        fatal = true;
        emitError('mse-unsupported', 'MediaSource is not available in this browser');
        setState('error');
        return;
      }
      if (!Source.isTypeSupported(init.mime)) {
        emitError('codec-unsupported', `${Source.name}.isTypeSupported(${init.mime}) is false`);
        return;
      }
      if (anchor === null) anchor = init.mediaZeroCaptureTs;
      else if (isNewer && init.mediaZeroCaptureTs < anchor - 1) {
        // Earlier than the local anchor (a reference that never synced): re-anchor, never negative positions.
        anchor = init.mediaZeroCaptureTs;
        flushAll();
      }
      const streamKey = streamKeyOf(init.epoch, init.streamId);
      streams.set(key, { key, streamKey, init, tracks: readInitTracks(init.init) });
      if (!windows.has(streamKey)) {
        windows.set(streamKey, { epoch: init.epoch, streamId: init.streamId, startTs: init.mediaZeroCaptureTs, endTs: Infinity });
      }
      if (isNewer) {
        if (newest && started) switching = true;
        newest = streamRef;
      }
      recomputeWindows();
      forgetOldStreams(-Infinity);
      recheckQueues();
      control();
    },

    appendFragment(meta: FragmentMeta, bytes: LentBytes): Promise<void> {
      return new Promise<void>((resolve) => {
        if (destroyed) {
          dropped.destroyed++;
          resolve();
          return;
        }
        const slot = slotOf(meta.key);
        if (pendingSlots.has(slot) || indexSlots.has(slot)) {
          dropped.duplicate++;
          resolve();
          return;
        }
        const job: FragmentJob = { kind: 'fragment', meta, bytes, slot, arrivedAt: timers.now(), resolve };
        pendingSlots.add(slot);
        const verdict = admit(meta);
        if (!verdict.ok) {
          if (verdict.reason === 'no-init') orphanize(job);
          else releaseJob(job, verdict.reason);
          return;
        }
        enqueueFragment(job);
      });
    },

    scheduleCut(cutTs: CommonMs, next: { readonly epoch: Epoch; readonly streamId: StreamId }): void {
      // Windows exist only for streams whose init arrived: until the next stream's init exists the cut is
      // only announced, so an aborted handoff (the old holder keeps transmitting past cutTs) keeps playing.
      if (destroyed || (newest && compareStreams(next, newest) < 0)) return;
      const previous = cut && compareStreams(next, cut.next) === 0 ? cut.previous : newest;
      cut = { cutTs, next: { epoch: next.epoch, streamId: next.streamId }, previous };
      recomputeWindows();
      recheckQueues();
    },

    get health(): PlaybackHealth {
      return health;
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      clearDeadline();
      if (soonTimer !== null) timers.clearTimeout(soonTimer);
      tickOff?.();
      tickOff = null;
      for (const off of clockOffs) off();
      clockOffs.length = 0;
      for (const job of jobs) {
        if (job.kind === 'fragment') releaseJob(job, 'destroyed');
        else job.resolve();
      }
      jobs = [];
      for (const job of orphans) releaseJob(job, 'destroyed');
      orphans = [];
      detachVideo();
      streams.clear();
      windows.clear();
      setState('idle');
      events.clear();
    },

    stats(): PlayerStats {
      const ranges = video && mediaSource && mediaSource.readyState === 'open' ? readRanges(video.buffered) : [];
      return {
        state: health.state,
        anchor: anchor as CommonMs | null,
        playoutDelayMs,
        currentTime: video?.currentTime ?? 0,
        targetTime,
        bufferedRanges: ranges,
        bufferedSpanS: bufferedSpan(ranges),
        maxBufferedSpanS,
        pendingFragments: pendingFragmentCount(),
        orphanFragments: orphans.length,
        indexEntries: index.length,
        knownInits: streams.size,
        appended: counters.appended,
        dropped: { ...dropped },
        gapJumps: counters.gapJumps,
        seeks: counters.seeks,
        stalls: counters.stalls,
        prunes: counters.prunes,
        quotaPrunes: counters.quotaPrunes,
        initsApplied: counters.initsApplied,
        changeTypes: counters.changeTypes,
        mediaSources: counters.mediaSources,
        autoplayMuted,
        currentQuality: health.currentKey?.quality ?? null,
        lastFrame,
        abr: abr.state(),
        cut,
      };
    },
  };

  if (attachedClock) port.attach(depsOrElement as HTMLVideoElement);
  return port;
}
