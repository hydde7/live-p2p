// The true offset lies in [θ - δ/2, θ + δ/2] (Cristian 1989), so the window keeps the last 8 samples and
// uses the one with the smallest δ (RFC 5905 §10), with a popcorn-style suppressor (RFC 5905 A.5.2).
import { CLOCK } from '../contracts';

export interface ClockFilterOptions {
  readonly window: number;
  readonly spikeGate: number;
  readonly spikeMinMs: number;
  readonly delayFactor: number;
  readonly spikeHoldMs: number;
  readonly skewHistory: number;
  readonly skewMinSpanMs: number;
  readonly maxSkewPpm: number;
  readonly readySamples: number;
}

export const CLOCK_FILTER_DEFAULTS: ClockFilterOptions = {
  window: CLOCK.window,
  spikeGate: 3,
  spikeMinMs: 2,
  delayFactor: 1.5,
  spikeHoldMs: CLOCK.spikeHoldMs,
  skewHistory: 64,
  skewMinSpanMs: 60_000,
  maxSkewPpm: CLOCK.maxDriftPpm,
  readySamples: 4,
};

/** common = local + offset + skew × (local - at). `skew` is in ms per ms (ppm × 1e-6). */
export interface LinearClockModel {
  readonly offset: number;
  readonly skew: number;
  readonly at: number;
}

export const offsetAt = (model: LinearClockModel, local: number): number => model.offset + model.skew * (local - model.at);

export interface SampleResult {
  readonly offset: number;
  readonly delay: number;
  readonly accepted: boolean;
  readonly stepMs: number | null;
}

interface Sample {
  readonly t1: number;
  readonly t4: number;
  readonly offset: number;
  readonly delay: number;
}

interface FilteredPoint {
  readonly at: number;
  readonly offset: number;
  readonly delay: number;
}

export class ClockFilter {
  readonly options: ClockFilterOptions;
  private samples: Sample[] = [];
  private filtered: FilteredPoint[] = [];
  private current: LinearClockModel | null = null;
  private bestDelay: number | null = null;
  private jitter = 0;
  private lastAcceptedAt: number | null = null;
  private rejectedCount = 0;
  private acceptedCount = 0;

  constructor(options: Partial<ClockFilterOptions> = {}) {
    this.options = { ...CLOCK_FILTER_DEFAULTS, ...options };
  }

  reset(): void {
    this.samples = [];
    this.filtered = [];
    this.current = null;
    this.bestDelay = null;
    this.jitter = 0;
    this.lastAcceptedAt = null;
  }

  addSample(t1: number, t2: number, t3: number, t4: number): SampleResult {
    const o = this.options;
    const delay = Math.max(0, t4 - t1 - (t3 - t2));
    const offset = (t2 - t1 + (t3 - t4)) / 2;
    this.samples.push({ t1, t4, offset, delay });
    if (this.samples.length > o.window) this.samples.shift();
    let best = this.samples[0] as Sample;
    for (const sample of this.samples) if (sample.delay < best.delay) best = sample;
    const at = (best.t1 + best.t4) / 2;
    let stepMs: number | null = null;
    if (this.current !== null && this.bestDelay !== null && this.lastAcceptedAt !== null) {
      const predicted = offsetAt(this.current, at);
      const deviation = Math.abs(best.offset - predicted);
      const isSpike = deviation > Math.max(o.spikeMinMs, o.spikeGate * this.jitter);
      const worseDelay = best.delay > this.bestDelay * o.delayFactor;
      const recent = t4 - this.lastAcceptedAt < o.spikeHoldMs;
      if (isSpike && worseDelay && recent) {
        this.rejectedCount++;
        return { offset, delay, accepted: false, stepMs: null };
      }
      // A real step restarts the drift history so the fit does not average old and new offsets. Each
      // sample errs by at most δ/2, so a deviation above (δ_candidate + δ_best)/2 + spikeMinMs cannot be
      // path noise. A spike with a worse δ that got here was let through by the recency rule: a lasting
      // change of path, so the history restarts as well.
      const realStep = deviation > (best.delay + this.bestDelay) / 2 + o.spikeMinMs;
      if (realStep || (isSpike && worseDelay)) this.filtered = [];
      if (realStep) stepMs = best.offset - predicted;
      this.jitter = Math.sqrt(0.75 * this.jitter ** 2 + 0.25 * Math.min(deviation, 50) ** 2);
    }
    this.lastAcceptedAt = t4;
    this.acceptedCount++;
    const last = this.filtered.at(-1);
    if (!last || last.at !== at) {
      this.filtered.push({ at, offset: best.offset, delay: best.delay });
      if (this.filtered.length > o.skewHistory) this.filtered.shift();
    }
    this.bestDelay = best.delay;
    this.current = this.fit(best);
    return { offset, delay, accepted: true, stepMs };
  }

  private fit(best: Sample): LinearClockModel {
    const o = this.options;
    const points = this.filtered;
    const first = points[0];
    const lastPoint = points.at(-1);
    const span = first && lastPoint ? lastPoint.at - first.at : 0;
    if (!first || !lastPoint || points.length < 4 || span < o.skewMinSpanMs) {
      return { offset: best.offset, skew: 0, at: (best.t1 + best.t4) / 2 };
    }
    // Weighted least squares: low-delay points weigh more (their error is at most δ/2).
    let sw = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    const x0 = first.at;
    for (const p of points) {
      const w = 1 / (1 + p.delay) ** 2;
      const x = p.at - x0;
      sw += w;
      sx += w * x;
      sy += w * p.offset;
      sxx += w * x * x;
      sxy += w * x * p.offset;
    }
    const denominator = sw * sxx - sx * sx;
    if (denominator <= 0) return { offset: best.offset, skew: 0, at: (best.t1 + best.t4) / 2 };
    const limit = o.maxSkewPpm * 1e-6;
    const slope = Math.max(-limit, Math.min(limit, (sw * sxy - sx * sy) / denominator));
    const intercept = (sy - slope * sx) / sw;
    return { offset: intercept + slope * (lastPoint.at - x0), skew: slope, at: lastPoint.at };
  }

  get model(): LinearClockModel | null {
    return this.current;
  }

  get errorBoundMs(): number {
    return this.bestDelay === null ? Infinity : this.bestDelay / 2;
  }

  get bestDelayMs(): number | null {
    return this.bestDelay;
  }

  get jitterMs(): number {
    return this.jitter;
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  get ready(): boolean {
    return this.samples.length >= Math.min(this.options.readySamples, this.options.window);
  }

  get rejected(): number {
    return this.rejectedCount;
  }

  get accepted(): number {
    return this.acceptedCount;
  }
}
