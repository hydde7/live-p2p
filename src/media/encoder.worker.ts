import {
  AudioSample,
  AudioSampleSource,
  EncodedAudioPacketSource,
  Mp4OutputFormat,
  NullTarget,
  Output,
  Quality as EncodingQuality,
  VideoSample,
  VideoSampleSource,
  type EncodedPacket,
} from 'mediabunny';
import { MAX_FRAGMENT_BYTES, MEDIA, QUALITY_PROFILES, localNow, type CommonMs, type DiagnosticCode, type Quality, type Seq, type WorkerScope } from '../contracts';
import { largestProfile, probeAudioCodec, probeVideoCodec, type AudioCodecChoice, type VideoCodecChoice } from './encoder-codecs';
import {
  ENCODER_TUNING as T,
  type WindowToWorker,
  type WorkerQualityStats,
  type WorkerStartConfig,
  type WorkerStats,
  type WorkerToWindow,
} from './encoder-protocol';
import { AudioTimeline, DriftTracker, OffsetCalibrator, WindowStat, commonFromLocal, planSilence } from './encoder-timeline';
import { buildFragmentWire } from './encoder-wire';
import { inspectFragment, inspectInit, type InitInfo } from './fmp4-inspect';

const scope = self as unknown as WorkerScope;
const workerNow = localNow;

function post(message: WorkerToWindow, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

const describe = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : typeof error === 'string' ? error : JSON.stringify(error);

interface Rendition {
  readonly quality: Quality;
  readonly width: number;
  readonly height: number;
  readonly output: Output;
  readonly video: VideoSampleSource;
  readonly audioEncoder: AudioSampleSource | null;
  readonly audioPackets: EncodedAudioPacketSource | null;
  mime: Promise<string | null>;
  mimeValue: string | null;
  ftyp: Uint8Array | null;
  init: InitInfo | null;
  pendingMoof: Uint8Array | null;
  seq: number;
  lastSeq: Seq | null;
  lastCaptureTs: number;
  /** Init and fragments leave in this order (the init waits for getMimeType()). */
  outbox: Promise<void>;
  /** Serializes resize + add of the video samples of this quality. */
  chain: Promise<void>;
  inFlight: number;
  fanout: Promise<void>;
  readonly addTimes: Map<number, number>;
  fragments: number;
  readonly recent: { readonly bytes: number; readonly durationS: number }[];
  lastFragmentBytes: number | null;
  readonly emitDelay: WindowStat;
  readonly encodeMs: WindowStat;
  readonly fragmentDuration: WindowStat;
  encoderConfig: WorkerQualityStats['encoderConfig'];
}

interface PendingFragment {
  readonly rendition: Rendition;
  readonly message: Extract<WorkerToWindow, { t: 'fragment' }>;
  readonly durationS: number;
}

interface Session {
  readonly config: WorkerStartConfig;
  readonly videoReader: ReadableStreamDefaultReader<VideoFrame>;
  readonly audioReader: ReadableStreamDefaultReader<AudioData> | null;
  readonly videoCal: OffsetCalibrator;
  readonly audioCal: OffsetCalibrator;
  readonly drift: DriftTracker;
  readonly audioTimeline: AudioTimeline;
  renditions: Rendition[];
  phase: WorkerStats['phase'];
  setup: Promise<void> | null;
  loops: Promise<unknown> | null;
  finishing: Promise<void> | null;
  stopping: boolean;
  failed: boolean;
  videoChoice: VideoCodecChoice | null;
  audioChoice: AudioCodecChoice | null;
  mediaZero: number | null;
  lastVideoTs: number;
  lastAudioRaw: number;
  lastFrame: VideoFrame | null;
  lastFrameAt: number;
  keyframeRequested: boolean;
  audioFormat: { readonly sampleRate: number; readonly channels: number } | null;
  audioChain: Promise<void>;
  silenceBuffer: Float32Array<ArrayBuffer> | null;
  silencePending: boolean;
  readonly pendingFragments: Map<Seq, PendingFragment[]>;
  keyframeSkewMs: number | null;
  timers: number[];
  readonly startedAt: number;
  statsAt: number;
  framesWindow: number;
  framesIn: number;
  framesEncoded: number;
  droppedBusy: number;
  droppedTiming: number;
  repeatedFrames: number;
  resizedFrames: number;
  audioBlocksIn: number;
  audioBlocksDropped: number;
  silenceInsertedMs: number;
  nonKeyframeStarts: number;
  oversizeFragments: number;
  transferredBuffers: number;
  copiedBuffers: number;
}

let session: Session | null = null;

const RECENT_FRAGMENTS = 4;

function bitrateOf(recent: readonly { readonly bytes: number; readonly durationS: number }[]): number {
  let bytes = 0;
  let seconds = 0;
  for (const fragment of recent) {
    bytes += fragment.bytes;
    seconds += fragment.durationS;
  }
  return seconds > 0 ? (bytes * 8) / seconds : 0;
}

function toCommon(s: Session, workerLocalMs: number): number {
  return commonFromLocal(s.config.clock, workerLocalMs + s.config.workerToWindowMs);
}

function createRendition(s: Session, quality: Quality, video: VideoCodecChoice, audio: AudioCodecChoice | null, primary: boolean): Rendition {
  const profile = QUALITY_PROFILES[quality];
  const format = new Mp4OutputFormat({
    fastStart: 'fragmented',
    minimumFragmentDuration: T.minimumFragmentDurationS,
    onFtyp: (data) => {
      rendition.ftyp = data;
    },
    onMoov: (data) => onMoov(s, rendition, data),
    onMoof: (data) => {
      // Mediabunny owns a fresh write-tracking buffer for each callback. Keep its view until onMdat.
      rendition.pendingMoof = data;
    },
    onMdat: (data) => onMdat(s, rendition, data),
  });
  const output = new Output({ format, target: new NullTarget() });
  const videoSource = new VideoSampleSource({
    codec: video.codec,
    ...(video.fullCodecString ? { fullCodecString: video.fullCodecString } : {}),
    quality: new EncodingQuality({ bitrate: profile.videoBitrate }),
    keyFrameInterval: T.keyFrameIntervalS,
    latencyMode: 'realtime',
    hardwareAcceleration: 'no-preference',
    // Every sample is resized to the profile before add(); 'contain' is only a safety net.
    sizeChangeBehavior: 'contain',
    onEncodedPacket: (packet: EncodedPacket) => {
      const addedAt = rendition.addTimes.get(Math.round(packet.timestamp * 1e6));
      if (addedAt !== undefined) {
        rendition.encodeMs.add(workerNow() - addedAt);
        rendition.addTimes.delete(Math.round(packet.timestamp * 1e6));
      }
    },
    onEncoderConfig: (config) => {
      rendition.encoderConfig = {
        codec: config.codec,
        width: config.width,
        height: config.height,
        hardwareAcceleration: config.hardwareAcceleration ?? null,
      };
    },
  });
  output.addVideoTrack(videoSource);
  let audioEncoder: AudioSampleSource | null = null;
  let audioPackets: EncodedAudioPacketSource | null = null;
  if (audio && primary) {
    audioEncoder = new AudioSampleSource({
      codec: audio.codec,
      quality: new EncodingQuality({ bitrate: MEDIA.audioBitrate }),
      onEncodedPacket: (packet, meta) => {
        for (const other of s.renditions) {
          const target = other.audioPackets;
          if (other === rendition || !target) continue;
          other.fanout = other.fanout.then(() => target.add(packet, meta)).catch((error: unknown) => fail(s, error));
        }
      },
    });
    output.addAudioTrack(audioEncoder);
  } else if (audio) {
    audioPackets = new EncodedAudioPacketSource(audio.codec);
    output.addAudioTrack(audioPackets);
  }
  const rendition: Rendition = {
    quality,
    width: profile.width,
    height: profile.height,
    output,
    video: videoSource,
    audioEncoder,
    audioPackets,
    mime: Promise.resolve(null),
    mimeValue: null,
    ftyp: null,
    init: null,
    pendingMoof: null,
    seq: 0,
    lastSeq: null,
    lastCaptureTs: Number.NEGATIVE_INFINITY,
    outbox: Promise.resolve(),
    chain: Promise.resolve(),
    inFlight: 0,
    fanout: Promise.resolve(),
    addTimes: new Map(),
    fragments: 0,
    recent: [],
    lastFragmentBytes: null,
    emitDelay: new WindowStat(),
    encodeMs: new WindowStat(),
    fragmentDuration: new WindowStat(),
    encoderConfig: null,
  };
  return rendition;
}

async function setup(s: Session): Promise<void> {
  const [videoChoice, audioChoice] = await Promise.all([
    probeVideoCodec(largestProfile(s.config.qualities)),
    s.audioReader ? probeAudioCodec() : null,
  ]);
  s.videoChoice = videoChoice;
  s.audioChoice = audioChoice;
  if (!videoChoice) throw new EncoderFailure('encoder-error', 'Nenhum codec de vídeo disponível para codificar (H.264, AV1 ou VP9).');
  if (s.audioReader && !audioChoice) throw new EncoderFailure('encoder-error', 'Nenhum codec de áudio disponível para codificar (Opus ou AAC).');
  if (s.config.qualities.some(quality => quality !== '480p') && videoChoice.hardware === false) {
    throw new EncoderFailure('encoder-software-only', 'O navegador não encontrou um encoder de vídeo por hardware. Inicie em 480p.');
  }
  s.renditions = s.config.qualities.map((quality, index) => createRendition(s, quality, videoChoice, audioChoice, index === 0));
  for (const rendition of s.renditions) {
    await rendition.output.start();
    rendition.mime = rendition.output.getMimeType().then(
      (mime) => {
        rendition.mimeValue = mime;
        return mime;
      },
      () => null,
    );
  }
}

class EncoderFailure extends Error {
  constructor(
    readonly code: DiagnosticCode,
    message: string,
  ) {
    super(message);
    this.name = 'EncoderFailure';
  }
}

function portFrames(port: MessagePort): ReadableStream<VideoFrame> {
  return new ReadableStream<VideoFrame>({
    start(controller) {
      port.onmessage = (event: MessageEvent<VideoFrame | null>) => {
        if (event.data) {
          controller.enqueue(event.data);
          return;
        }
        port.close();
        controller.close();
      };
    },
    cancel() {
      port.postMessage(null);
      port.close();
    },
  });
}

function start(message: Extract<WindowToWorker, { t: 'start' }>): void {
  if (session) {
    post({ t: 'error', code: 'encoder-error', message: 'encoder worker already started' });
    return;
  }
  const now = workerNow();
  const s: Session = {
    config: message.config,
    videoReader: (message.video instanceof MessagePort ? portFrames(message.video) : message.video).getReader(),
    audioReader: message.audio?.getReader() ?? null,
    videoCal: new OffsetCalibrator(T.calibrationVideoFrames, T.calibrationVideoQuantile),
    audioCal: new OffsetCalibrator(T.calibrationAudioBlocks, T.calibrationAudioQuantile),
    drift: new DriftTracker(T.audioDriftWindowBlocks, T.audioDriftQuantile, T.audioDriftThresholdMs * 1000),
    audioTimeline: new AudioTimeline(),
    renditions: [],
    phase: 'starting',
    setup: null,
    loops: null,
    finishing: null,
    stopping: false,
    failed: false,
    videoChoice: null,
    audioChoice: null,
    mediaZero: null,
    lastVideoTs: Number.NEGATIVE_INFINITY,
    lastAudioRaw: Number.NEGATIVE_INFINITY,
    lastFrame: null,
    lastFrameAt: now,
    keyframeRequested: true,
    audioFormat: null,
    audioChain: Promise.resolve(),
    silenceBuffer: null,
    silencePending: false,
    pendingFragments: new Map(),
    keyframeSkewMs: null,
    timers: [],
    startedAt: now,
    statsAt: now,
    framesWindow: 0,
    framesIn: 0,
    framesEncoded: 0,
    droppedBusy: 0,
    droppedTiming: 0,
    repeatedFrames: 0,
    resizedFrames: 0,
    audioBlocksIn: 0,
    audioBlocksDropped: 0,
    silenceInsertedMs: 0,
    nonKeyframeStarts: 0,
    oversizeFragments: 0,
    transferredBuffers: 0,
    copiedBuffers: 0,
  };
  session = s;
  s.setup = setup(s);
  s.setup.then(
    () => {
      if (s.stopping || s.failed) return;
      s.phase = 'calibrating';
      post({ t: 'phase', phase: 'calibrating' });
      s.loops = Promise.allSettled([
        videoLoop(s).catch((error: unknown) => fail(s, error)),
        ...(s.audioReader ? [audioLoop(s, s.audioReader).catch((error: unknown) => fail(s, error))] : []),
      ]);
      s.timers.push(
        setInterval(() => watchdog(s), T.watchdogMs),
        setInterval(() => post({ t: 'stats', stats: statsOf(s) }), T.statsIntervalMs),
      );
    },
    (error: unknown) => fail(s, error),
  );
}

async function videoLoop(s: Session): Promise<void> {
  for (;;) {
    let result: ReadableStreamReadResult<VideoFrame>;
    try {
      result = await s.videoReader.read();
    } catch (error) {
      if (!s.stopping) fail(s, error);
      return;
    }
    if (result.done) break;
    onVideoFrame(s, result.value);
  }
  if (!s.stopping && !s.failed) void finish(s, 'capture-ended');
}

function onVideoFrame(s: Session, frame: VideoFrame): void {
  s.framesIn++;
  s.framesWindow++;
  if (s.stopping || s.failed) {
    frame.close();
    return;
  }
  if (!s.videoCal.ready) {
    s.videoCal.add(workerNow() * 1000 - frame.timestamp);
    s.droppedTiming++;
    frame.close();
    maybeRunning(s);
    return;
  }
  if (s.audioReader && !s.audioCal.ready) {
    // Start both tracks together when the capture includes audio.
    s.droppedTiming++;
    frame.close();
    return;
  }
  acceptFrame(s, frame, (frame.timestamp + s.videoCal.offset) / 1000, false);
}

/** Takes ownership of `frame`. */
function acceptFrame(s: Session, frame: VideoFrame, workerLocalMs: number, repeated: boolean): void {
  const common = toCommon(s, workerLocalMs);
  if (s.mediaZero === null) {
    const startAt = s.config.startAt;
    if (startAt !== null && common < startAt) {
      s.droppedTiming++;
      frame.close();
      return;
    }
    s.mediaZero = startAt ?? common;
  }
  const ts = (common - s.mediaZero) / 1000;
  if (ts < 0 || ts <= s.lastVideoTs) {
    s.droppedTiming++;
    frame.close();
    return;
  }
  if (s.renditions.some((r) => r.inFlight >= T.maxInFlightPerQuality)) {
    s.droppedBusy++;
    frame.close();
    return;
  }
  s.lastVideoTs = ts;
  s.lastFrameAt = workerNow();
  if (repeated) {
    s.repeatedFrames++;
  } else {
    s.lastFrame?.close();
    s.lastFrame = frame.clone();
  }
  const forceKeyFrame = s.keyframeRequested;
  s.keyframeRequested = false;
  for (const rendition of s.renditions) enqueueVideo(s, rendition, frame.clone(), ts, forceKeyFrame);
  frame.close();
  s.framesEncoded++;
  fillSilence(s, ts);
}

function enqueueVideo(s: Session, r: Rendition, frame: VideoFrame, timestampS: number, forceKeyFrame: boolean): void {
  r.inFlight++;
  r.chain = r.chain
    .then(async () => {
      let sample: VideoSample | null = null;
      try {
        if (s.failed) return;
        sample = new VideoSample(frame, { timestamp: timestampS });
        if (sample.codedWidth !== r.width || sample.codedHeight !== r.height) {
          const resized = await sample.transform({ width: r.width, height: r.height, fit: 'contain' });
          sample.close();
          sample = resized;
          s.resizedFrames++;
        }
        const key = Math.round(timestampS * 1e6);
        r.addTimes.set(key, workerNow());
        if (r.addTimes.size > 64) {
          const oldest = r.addTimes.keys().next();
          if (!oldest.done) r.addTimes.delete(oldest.value);
        }
        await r.video.add(sample, forceKeyFrame ? { keyFrame: true } : undefined);
      } finally {
        sample?.close();
        frame.close();
        r.inFlight--;
      }
    })
    .catch((error: unknown) => fail(s, error));
}

function watchdog(s: Session): void {
  if (s.phase !== 'running' || s.stopping || s.failed || s.mediaZero === null || !s.lastFrame) return;
  const now = workerNow();
  if (now - s.lastFrameAt < T.repeatFrameAfterMs) return;
  // No frame from the capture (static tab without frameRate.min): repeat the last one with a new timestamp.
  acceptFrame(s, s.lastFrame.clone(), now, true);
}

async function audioLoop(s: Session, reader: ReadableStreamDefaultReader<AudioData>): Promise<void> {
  for (;;) {
    let result: ReadableStreamReadResult<AudioData>;
    try {
      result = await reader.read();
    } catch (error) {
      if (!s.stopping) fail(s, error);
      return;
    }
    if (result.done) break;
    await onAudioData(s, result.value);
  }
  if (!s.stopping && !s.failed) void finish(s, 'capture-ended');
}

async function onAudioData(s: Session, data: AudioData): Promise<void> {
  s.audioBlocksIn++;
  if (s.stopping || s.failed) {
    data.close();
    return;
  }
  const rawUs = data.timestamp;
  const blockUs = (data.numberOfFrames / data.sampleRate) * 1e6;
  const delta = workerNow() * 1000 - rawUs;
  if (s.audioFormat?.sampleRate !== data.sampleRate || s.audioFormat.channels !== data.numberOfChannels) {
    s.audioFormat = { sampleRate: data.sampleRate, channels: data.numberOfChannels };
  }
  if (!s.audioCal.ready) {
    s.audioCal.add(delta, blockUs);
    s.audioBlocksDropped++;
    data.close();
    maybeRunning(s);
    return;
  }
  const shift = s.drift.add(delta);
  if (shift !== 0) s.audioCal.shift(shift);
  if (rawUs <= s.lastAudioRaw || s.mediaZero === null) {
    // Out-of-order block (first block of Chrome tab audio) or before media time 0.
    if (rawUs > s.lastAudioRaw) s.lastAudioRaw = rawUs;
    s.audioBlocksDropped++;
    data.close();
    return;
  }
  s.lastAudioRaw = rawUs;
  const ts = (toCommon(s, (rawUs + s.audioCal.offset) / 1000) - s.mediaZero) / 1000;
  const placed = ts < 0 ? null : s.audioTimeline.place(ts, blockUs / 1e6);
  if (placed === null) {
    s.audioBlocksDropped++;
    data.close();
    return;
  }
  const sample = new AudioSample(data);
  sample.setTimestamp(placed);
  await enqueueAudio(s, sample);
}

function enqueueAudio(s: Session, sample: AudioSample): Promise<void> {
  const encoder = s.renditions[0]?.audioEncoder;
  s.audioChain = s.audioChain
    .then(async () => {
      try {
        if (!s.failed && encoder) await encoder.add(sample);
      } finally {
        sample.close();
      }
    })
    .catch((error: unknown) => fail(s, error));
  return s.audioChain;
}

function fillSilence(s: Session, videoS: number): void {
  const format = s.audioFormat;
  if (!format || s.silencePending) return;
  // Limit queued silence even if the capture clock jumps while the machine is suspended.
  const pieces = planSilence(
    s.audioTimeline.end ?? 0,
    videoS,
    format.sampleRate,
    T.silenceAfterMs / 1000,
    T.silenceLeadMs / 1000,
    T.silenceMaxPieceFrames,
    T.silenceMaxPiecesPerBatch,
  );
  if (pieces.length === 0) return;
  const bufferLength = T.silenceMaxPieceFrames * format.channels;
  if (!s.silenceBuffer || s.silenceBuffer.length < bufferLength) s.silenceBuffer = new Float32Array(bufferLength);
  s.silencePending = true;
  for (const piece of pieces) {
    const durationS = piece.frames / format.sampleRate;
    const placed = s.audioTimeline.place(piece.timestampS, durationS);
    if (placed === null) continue;
    const data = new AudioData({
      data: s.silenceBuffer.subarray(0, piece.frames * format.channels),
      format: 'f32-planar',
      numberOfChannels: format.channels,
      numberOfFrames: piece.frames,
      sampleRate: format.sampleRate,
      timestamp: Math.round(placed * 1e6),
    });
    s.silenceInsertedMs += durationS * 1000;
    void enqueueAudio(s, new AudioSample(data));
  }
  void s.audioChain.then(() => {
    s.silencePending = false;
  });
}

function maybeRunning(s: Session): void {
  if (s.phase !== 'calibrating' || !s.videoCal.ready || (s.audioReader && !s.audioCal.ready)) return;
  s.phase = 'running';
  post({ t: 'phase', phase: 'running' });
}

function onMoov(s: Session, r: Rendition, moov: Uint8Array): void {
  const ftyp = r.ftyp;
  const mediaZero = s.mediaZero;
  if (!ftyp || mediaZero === null) {
    fail(s, new Error(`moov of ${r.quality} without ftyp or media time 0`));
    return;
  }
  const init = new Uint8Array(ftyp.byteLength + moov.byteLength);
  init.set(ftyp, 0);
  init.set(moov, ftyp.byteLength);
  r.ftyp = null;
  r.init = inspectInit(init);
  if (!r.init?.tracks.some((t) => t.kind === 'video') ||
    r.init.tracks.some((t) => t.kind === 'audio') !== (s.audioReader !== null)) {
    fail(s, new Error(`track layout of ${r.quality} doesn't match the capture`));
    return;
  }
  r.outbox = r.outbox.then(async () => {
    const mime = await r.mime;
    if (s.failed) return;
    if (!mime) throw new Error(`missing MIME type for ${r.quality}`);
    post(
      { t: 'init', quality: r.quality, mime, width: r.width, height: r.height, mediaZeroCaptureTs: mediaZero as CommonMs, init: init.buffer },
      [init.buffer],
    );
  }).catch((error: unknown) => fail(s, error));
}

function onMdat(s: Session, r: Rendition, mdat: Uint8Array): void {
  const moof = r.pendingMoof;
  r.pendingMoof = null;
  const mediaZero = s.mediaZero;
  if (!moof || !r.init || mediaZero === null) {
    fail(s, new Error(`mdat of ${r.quality} without moof or init`));
    return;
  }
  const info = inspectFragment(moof, r.init);
  if (!info) {
    fail(s, new Error(`invalid moof of ${r.quality}`));
    return;
  }
  const video = info.tracks.find((t) => t.kind === 'video' && t.samples > 0);
  if (!video) return; // Audio-only tail from finalization.
  if (video.firstIsSync !== true) {
    s.nonKeyframeStarts++;
    fail(s, new Error(`fragment of ${r.quality} does not start on a keyframe`));
    return;
  }
  const captureTs = mediaZero + video.startTime * 1000;
  if (!Number.isFinite(captureTs) || captureTs <= r.lastCaptureTs) {
    fail(s, new Error(`non-monotonic capture timestamp in ${r.quality}`));
    return;
  }
  if (moof.byteLength + mdat.byteLength > MAX_FRAGMENT_BYTES) {
    s.oversizeFragments++;
    fail(s, new Error(`fragment of ${r.quality} exceeds the wire size limit`));
    return;
  }
  r.lastCaptureTs = captureTs;
  const seq = r.seq++;
  const { wire, fragmentBytes, chunkCount } = buildFragmentWire([moof, mdat], {
    epoch: s.config.epoch,
    streamId: s.config.streamId,
    quality: r.quality,
    seq,
    captureTs: captureTs as CommonMs,
    flags: 0,
  });
  matchRenditions(s, {
    rendition: r,
    message: { t: 'fragment', quality: r.quality, seq, captureTs: captureTs as CommonMs, fragmentBytes, chunkCount, wire },
    durationS: video.duration,
  });
}

function matchRenditions(s: Session, fragment: PendingFragment): void {
  if (s.renditions.length === 1) {
    publishFragment(s, fragment);
    return;
  }
  const { seq } = fragment.message;
  let group = s.pendingFragments.get(seq);
  if (!group) {
    if (s.pendingFragments.size >= T.maxUnpairedFragments) {
      fail(s, new Error('video renditions stopped producing matching fragments'));
      return;
    }
    group = [];
    s.pendingFragments.set(seq, group);
  }
  group.push(fragment);
  if (group.length < s.renditions.length) return;
  s.pendingFragments.delete(seq);
  const captureTs = group.map((pending) => pending.message.captureTs);
  const skew = Math.max(...captureTs) - Math.min(...captureTs);
  s.keyframeSkewMs = Math.max(s.keyframeSkewMs ?? 0, skew);
  if (skew > 1) {
    fail(s, new Error(`video renditions are misaligned at fragment ${seq} (${skew} ms)`));
    return;
  }
  for (const pending of group) publishFragment(s, pending);
}

function publishFragment(s: Session, fragment: PendingFragment): void {
  const { rendition: r, message, durationS } = fragment;
  const { wire, fragmentBytes, seq, captureTs } = message;
  r.lastSeq = seq;
  r.fragments++;
  r.recent.push({ bytes: fragmentBytes, durationS });
  if (r.recent.length > RECENT_FRAGMENTS) r.recent.shift();
  r.lastFragmentBytes = fragmentBytes;
  r.fragmentDuration.add(durationS);
  r.outbox = r.outbox.then(() => {
    if (s.failed) return;
    r.emitDelay.add(toCommon(s, workerNow()) - captureTs);
    post(message, [wire]);
    if (wire.byteLength === 0) s.transferredBuffers++;
    else s.copiedBuffers++;
  }).catch((error: unknown) => fail(s, error));
}

function statsOf(s: Session): WorkerStats {
  const now = workerNow();
  const elapsed = Math.max(0.001, (now - s.statsAt) / 1000);
  s.statsAt = now;
  const inputFps = s.framesWindow / elapsed;
  s.framesWindow = 0;
  const qualities: Partial<Record<Quality, WorkerQualityStats>> = {};
  for (const r of s.renditions) {
    qualities[r.quality] = {
      fragments: r.fragments,
      bitrate: bitrateOf(r.recent),
      lastFragmentBytes: r.lastFragmentBytes,
      emitDelayMs: r.emitDelay.take(),
      encodeMs: r.encodeMs.take(),
      fragmentDurationS: r.fragmentDuration.take(),
      mime: r.mimeValue,
      encoderConfig: r.encoderConfig,
    };
  }
  return {
    phase: s.phase,
    elapsedS: (now - s.startedAt) / 1000,
    inputFps,
    framesIn: s.framesIn,
    framesEncoded: s.framesEncoded,
    droppedBusy: s.droppedBusy,
    droppedTiming: s.droppedTiming,
    repeatedFrames: s.repeatedFrames,
    resizedFrames: s.resizedFrames,
    audioBlocksIn: s.audioBlocksIn,
    audioBlocksDropped: s.audioBlocksDropped,
    silenceInsertedMs: s.silenceInsertedMs,
    audioClockMovementMs: s.drift.movementUs / 1000,
    audioReanchors: s.drift.reanchors,
    keyframeSkewMs: s.keyframeSkewMs,
    nonKeyframeStarts: s.nonKeyframeStarts,
    oversizeFragments: s.oversizeFragments,
    transferredBuffers: s.transferredBuffers,
    copiedBuffers: s.copiedBuffers,
    videoCodec: s.videoChoice?.codec ?? null,
    audioCodec: s.audioChoice?.codec ?? null,
    hardware: s.videoChoice?.hardware ?? null,
    calibration: {
      videoOffsetMs: s.videoCal.ready ? s.videoCal.offset / 1000 : null,
      audioOffsetMs: s.audioCal.ready ? s.audioCal.offset / 1000 : null,
    },
    qualities,
  };
}

function clearTimers(s: Session): void {
  for (const timer of s.timers) clearInterval(timer);
  s.timers = [];
}

async function cancelReaders(s: Session): Promise<void> {
  await Promise.allSettled([s.videoReader.cancel('encoder stopped'), s.audioReader?.cancel('encoder stopped')]);
}

function fail(s: Session, error: unknown): void {
  if (s.failed) return;
  s.failed = true;
  s.stopping = true;
  clearTimers(s);
  const code: DiagnosticCode = error instanceof EncoderFailure ? error.code : 'encoder-error';
  post({ t: 'error', code, message: describe(error) });
  s.lastFrame?.close();
  s.lastFrame = null;
  void cancelReaders(s);
  for (const r of s.renditions) void r.output.cancel().catch(() => undefined);
}

function finish(s: Session, reason: 'stopped' | 'capture-ended'): Promise<void> {
  if (s.finishing) return s.finishing;
  s.finishing = (async () => {
    s.stopping = true;
    s.phase = 'stopping';
    clearTimers(s);
    await cancelReaders(s);
    await Promise.allSettled([s.setup, s.loops]);
    s.lastFrame?.close();
    s.lastFrame = null;
    let error: string | null = null;
    try {
      await Promise.all(s.renditions.map((r) => r.chain));
      await s.audioChain;
      if (!s.failed) {
        if (s.framesEncoded === 0) {
          for (const r of s.renditions) await r.output.cancel();
        } else {
          // The first output owns the audio encoder: finalizing it flushes the last audio packets to the others.
          const [first, ...rest] = s.renditions;
          if (first) await first.output.finalize();
          for (const r of rest) {
            await r.fanout;
            await r.output.finalize();
          }
        }
      }
      await Promise.all(s.renditions.map((r) => r.outbox));
      if (s.pendingFragments.size > 0) throw new Error('video renditions ended with unmatched fragments');
    } catch (caught) {
      error = describe(caught);
    }
    if (s.failed) return;
    if (!error) post({ t: 'stats', stats: statsOf(s) });
    const lastSeq: Partial<Record<Quality, Seq | null>> = {};
    for (const r of s.renditions) lastSeq[r.quality] = r.lastSeq;
    post({ t: 'finished', reason, lastSeq, error });
  })();
  return s.finishing;
}

scope.addEventListener('message', (event: MessageEvent) => {
  const message = event.data as WindowToWorker;
  switch (message.t) {
    case 'ping':
      post({ t: 'pong', id: message.id, workerNow: workerNow() });
      break;
    case 'start':
      start(message);
      break;
    case 'keyframe':
      if (session) session.keyframeRequested = true;
      break;
    case 'stop':
      if (session) void finish(session, 'stopped');
      else post({ t: 'finished', reason: 'stopped', lastSeq: {}, error: null });
      break;
  }
});
