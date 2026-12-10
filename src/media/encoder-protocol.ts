import type { ClockModel, CommonMs, DiagnosticCode, Epoch, Quality, Seq, StreamId } from '../contracts';
import type { HostAudioCodec, HostVideoCodec } from './encoder-codecs';

export const ENCODER_TUNING = {
  keyFrameIntervalS: 1,
  minimumFragmentDurationS: 0.5,
  calibrationVideoFrames: 10,
  calibrationVideoQuantile: 0.1,
  calibrationAudioBlocks: 30,
  calibrationAudioQuantile: 0.5,
  /** A frame is dropped in every quality when one of them has this many pending adds (keeps GOPs aligned). */
  maxInFlightPerQuality: 4,
  maxUnpairedFragments: 2,
  repeatFrameAfterMs: 250,
  silenceAfterMs: 400,
  silenceLeadMs: 200,
  silenceMaxPieceFrames: 4800,
  silenceMaxPiecesPerBatch: 4,
  audioDriftWindowBlocks: 256,
  audioDriftQuantile: 0.1,
  audioDriftThresholdMs: 20,
  watchdogMs: 100,
  statsIntervalMs: 2000,
  workerPings: 8,
  workerOffsetWarnMs: 2,
  workerLoadTimeoutMs: 10_000,
  startTimeoutMs: 12_000,
  stopTimeoutMs: 5000,
  videoProcessorBuffer: 4,
  audioProcessorBuffer: 64,
} as const;

export interface WorkerStartConfig {
  readonly epoch: Epoch;
  readonly streamId: StreamId;
  readonly qualities: readonly Quality[];
  readonly clock: ClockModel;
  readonly workerToWindowMs: number;
  readonly startAt: CommonMs | null;
  readonly fragmentDurationMs: number;
}

export type WindowToWorker =
  | { readonly t: 'ping'; readonly id: number }
  | { readonly t: 'start'; readonly config: WorkerStartConfig; readonly video: ReadableStream<VideoFrame> | MessagePort; readonly audio: ReadableStream<AudioData> | null }
  | { readonly t: 'keyframe' }
  | { readonly t: 'stop' };

export interface WorkerQualityStats {
  readonly fragments: number;
  readonly bitrate: number;
  readonly lastFragmentBytes: number | null;
  readonly emitDelayMs: { readonly mean: number; readonly max: number } | null;
  readonly encodeMs: { readonly mean: number; readonly max: number } | null;
  readonly fragmentDurationS: { readonly mean: number; readonly max: number } | null;
  readonly mime: string | null;
  readonly encoderConfig: { readonly codec: string; readonly width: number; readonly height: number; readonly hardwareAcceleration: string | null } | null;
}

export interface WorkerStats {
  readonly phase: 'starting' | 'calibrating' | 'running' | 'stopping';
  readonly elapsedS: number;
  readonly inputFps: number;
  readonly framesIn: number;
  readonly framesEncoded: number;
  readonly droppedBusy: number;
  readonly droppedTiming: number;
  readonly repeatedFrames: number;
  readonly resizedFrames: number;
  readonly audioBlocksIn: number;
  readonly audioBlocksDropped: number;
  readonly silenceInsertedMs: number;
  readonly audioClockMovementMs: number;
  readonly audioReanchors: number;
  readonly keyframeSkewMs: number | null;
  readonly nonKeyframeStarts: number;
  readonly oversizeFragments: number;
  readonly transferredBuffers: number;
  readonly copiedBuffers: number;
  readonly videoCodec: HostVideoCodec | null;
  readonly audioCodec: HostAudioCodec | null;
  readonly hardware: boolean | null;
  readonly calibration: { readonly videoOffsetMs: number | null; readonly audioOffsetMs: number | null };
  readonly qualities: Readonly<Partial<Record<Quality, WorkerQualityStats>>>;
}

export type WorkerToWindow =
  | { readonly t: 'pong'; readonly id: number; readonly workerNow: number }
  | { readonly t: 'phase'; readonly phase: 'calibrating' | 'running' }
  | {
      readonly t: 'init';
      readonly quality: Quality;
      readonly mime: string;
      readonly width: number;
      readonly height: number;
      readonly mediaZeroCaptureTs: CommonMs;
      readonly init: ArrayBuffer;
    }
  | {
      readonly t: 'fragment';
      readonly quality: Quality;
      readonly seq: Seq;
      readonly captureTs: CommonMs;
      readonly fragmentBytes: number;
      readonly chunkCount: number;
      readonly wire: ArrayBuffer;
    }
  | { readonly t: 'stats'; readonly stats: WorkerStats }
  | { readonly t: 'error'; readonly code: DiagnosticCode; readonly message: string }
  | {
      readonly t: 'finished';
      readonly reason: 'stopped' | 'capture-ended';
      readonly lastSeq: Readonly<Partial<Record<Quality, Seq | null>>>;
      readonly error: string | null;
    };
