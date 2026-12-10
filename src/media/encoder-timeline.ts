import type { ClockModel, CommonMs } from '../contracts';

export function quantile(values: ArrayLike<number>, q: number): number {
  const n = values.length;
  if (n === 0) return Number.NaN;
  const sorted = Float64Array.from(values).sort();
  const index = Math.min(n - 1, Math.max(0, Math.floor(q * n)));
  return sorted[index] ?? Number.NaN;
}

export function commonFromLocal(model: ClockModel, localMs: number): number {
  return localMs + model.offsetMs + model.driftPpm * 1e-6 * (localMs - model.referenceLocalMs);
}

export const IDENTITY_CLOCK = (referenceLocalMs: number): ClockModel => ({
  offsetMs: 0,
  driftPpm: 0,
  referenceLocalMs: referenceLocalMs as ClockModel['referenceLocalMs'],
});

/**
 * Video: 10th percentile (closest to the minimum delivery latency). Audio: median minus the
 * block duration, because a block is delivered only once it is full.
 */
export class OffsetCalibrator {
  private readonly deltas: number[] = [];
  private value = Number.NaN;

  constructor(
    readonly needed: number,
    readonly q: number,
  ) {}

  get ready(): boolean {
    return Number.isFinite(this.value);
  }

  get offset(): number {
    return this.value;
  }

  shift(by: number): void {
    if (this.ready) this.value += by;
  }

  add(delta: number, subtract = 0): boolean {
    if (this.ready || !Number.isFinite(delta)) return false;
    this.deltas.push(delta);
    if (this.deltas.length < this.needed) return false;
    this.value = quantile(this.deltas, this.q) - subtract;
    this.deltas.length = 0;
    return true;
  }
}

/** Keeps the audio track monotonic: the muxer rejects a timestamp below the previous one. */
export class AudioTimeline {
  private endS: number | null = null;

  constructor(readonly toleranceS = 0.002) {}

  get end(): number | null {
    return this.endS;
  }

  place(timestampS: number, durationS: number): number | null {
    if (!Number.isFinite(timestampS) || !(durationS > 0)) return null;
    if (this.endS === null) {
      this.endS = timestampS + durationS;
      return timestampS;
    }
    if (timestampS < this.endS - this.toleranceS) return null;
    const placed = Math.max(timestampS, this.endS);
    this.endS = placed + durationS;
    return placed;
  }
}

export interface SilencePiece {
  readonly timestampS: number;
  readonly frames: number;
}

/**
 * Silence to insert when the audio track stalls while video keeps coming: the fMP4 muxer only closes a
 * fragment once every track reached the keyframe.
 */
export function planSilence(
  audioEndS: number | null,
  videoS: number,
  sampleRate: number,
  afterS: number,
  leadS: number,
  maxPieceFrames: number,
  maxPieces = Infinity,
): SilencePiece[] {
  if (audioEndS === null || !(sampleRate > 0) || videoS - audioEndS <= afterS) return [];
  const targetS = videoS - leadS;
  const pieces: SilencePiece[] = [];
  let at = audioEndS;
  let remaining = Math.round((targetS - at) * sampleRate);
  while (remaining > 0 && pieces.length < maxPieces) {
    const frames = Math.min(remaining, maxPieceFrames);
    pieces.push({ timestampS: at, frames });
    at += frames / sampleRate;
    remaining -= frames;
  }
  return pieces;
}

/** The capture clock drifts against the system clock. */
export class DriftTracker {
  private readonly ring: Float64Array;
  private count = 0;
  private baseline: number | null = null;
  private first: number | null = null;
  private last: number | null = null;
  reanchors = 0;

  constructor(
    readonly windowSize = 256,
    readonly q = 0.1,
    readonly thresholdUs = 20_000,
  ) {
    this.ring = new Float64Array(windowSize);
  }

  get movementUs(): number {
    return this.first === null || this.last === null ? 0 : this.last - this.first;
  }

  add(delta: number): number {
    if (!Number.isFinite(delta)) return 0;
    this.ring[this.count % this.windowSize] = delta;
    this.count++;
    if (this.count % this.windowSize !== 0) return 0;
    const p = quantile(this.ring, this.q);
    this.last = p;
    if (this.baseline === null) {
      this.baseline = p;
      this.first = p;
      return 0;
    }
    const shift = p - this.baseline;
    if (Math.abs(shift) < this.thresholdUs) return 0;
    this.baseline = p;
    this.reanchors++;
    return shift;
  }
}

export function nextFragmentBoundary(mediaZeroCaptureTs: CommonMs, notBefore: CommonMs, fragmentMs = 1000): CommonMs {
  const k = Math.max(0, Math.ceil((notBefore - mediaZeroCaptureTs) / fragmentMs));
  return (mediaZeroCaptureTs + k * fragmentMs) as CommonMs;
}

export class WindowStat {
  private sum = 0;
  private n = 0;
  private max = Number.NEGATIVE_INFINITY;

  add(value: number): void {
    if (!Number.isFinite(value)) return;
    this.sum += value;
    this.n++;
    if (value > this.max) this.max = value;
  }

  take(): { readonly mean: number; readonly max: number; readonly count: number } | null {
    if (this.n === 0) return null;
    const out = { mean: this.sum / this.n, max: this.max, count: this.n };
    this.sum = 0;
    this.n = 0;
    this.max = Number.NEGATIVE_INFINITY;
    return out;
  }
}
