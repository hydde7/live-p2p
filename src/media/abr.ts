import { MEDIA, QUALITY_PROFILES, type Quality } from '../contracts';

export interface AbrParams {
  readonly throughputAlpha: number;
  readonly minTransferMs: number;
  readonly downThroughputFactor: number;
  readonly upThroughputFactor: number;
  readonly minThroughputSamples: number;
  readonly upMinSamples: number;
  readonly lowSignalWindowMs: number;
  readonly lowSignalsToDowngrade: number;
  readonly upStableMs: number;
  readonly cooldownMs: number;
  readonly lowBufferShare: number;
  readonly healthyBufferShare: number;
  readonly bufferSignalSpacingMs: number;
}

export const ABR_DEFAULTS: AbrParams = {
  throughputAlpha: 0.3,
  minTransferMs: 50,
  downThroughputFactor: 1.15,
  upThroughputFactor: 1.6,
  minThroughputSamples: 3,
  upMinSamples: 6,
  lowSignalWindowMs: 6000,
  lowSignalsToDowngrade: 2,
  upStableMs: 20_000,
  cooldownMs: 10_000,
  lowBufferShare: 0.35,
  healthyBufferShare: 0.75,
  bufferSignalSpacingMs: 1000,
};

export type AbrReason = 'buffer-low' | 'buffer-healthy';

export interface AbrAdvice {
  readonly suggested: Quality;
  readonly reason: AbrReason;
}

export interface AbrFragmentSample {
  readonly quality: Quality;
  readonly bytes: number;
  readonly transferMs: number;
  readonly slackMs: number;
  readonly repaired: boolean;
}

export interface AbrState {
  readonly current: Quality | null;
  readonly advised: Quality | null;
  readonly throughputBps: number | null;
  readonly throughputSamples: number;
  readonly lowSignals: number;
}

export const qualityBitrate = (quality: Quality): number => QUALITY_PROFILES[quality].videoBitrate + MEDIA.audioBitrate;

export const expectedBufferAheadMs = (playoutDelayMs: number): number => Math.max(0, playoutDelayMs - MEDIA.expectedEmitDelayMs);

export class AbrController {
  readonly params: AbrParams;
  private current: Quality | null = null;
  private advised: Quality | null = null;
  private lastAdviceAt = -Infinity;
  private lastDowngradeAt = -Infinity;
  private lastBufferSignalAt = -Infinity;
  private lowSignals: number[] = [];
  private lastLowAt = -Infinity;
  private throughput: number | null = null;
  private samples = 0;
  private bufferMinima: Array<[number, number]> = [];

  constructor(params: Partial<AbrParams> = {}) {
    this.params = { ...ABR_DEFAULTS, ...params };
  }

  state(): AbrState {
    return {
      current: this.current,
      advised: this.advised,
      throughputBps: this.throughput,
      throughputSamples: this.samples,
      lowSignals: this.lowSignals.length,
    };
  }

  onFragment(now: number, sample: AbrFragmentSample, playoutDelayMs: number): AbrAdvice | null {
    if (this.current !== sample.quality) {
      this.current = sample.quality;
      if (this.advised === null) this.advised = sample.quality;
    }
    if (!sample.repaired && Number.isFinite(sample.transferMs) && sample.bytes > 0) {
      const bps = (sample.bytes * 8 * 1000) / Math.max(sample.transferMs, this.params.minTransferMs);
      this.throughput = this.throughput === null ? bps : this.throughput + this.params.throughputAlpha * (bps - this.throughput);
      this.samples++;
    }
    if (sample.slackMs < MEDIA.appendMarginMs || sample.repaired) this.signal(now);
    return this.evaluate(now, playoutDelayMs);
  }

  onBuffer(now: number, bufferAheadMs: number, playing: boolean, playoutDelayMs: number): AbrAdvice | null {
    if (!playing) return null;
    const second = Math.floor(now / 1000);
    const last = this.bufferMinima.at(-1);
    if (last && last[0] === second) last[1] = Math.min(last[1], bufferAheadMs);
    else this.bufferMinima.push([second, bufferAheadMs]);
    const keep = Math.ceil(this.params.upStableMs / 1000) + 1;
    if (this.bufferMinima.length > keep) this.bufferMinima.splice(0, this.bufferMinima.length - keep);
    const low = this.params.lowBufferShare * expectedBufferAheadMs(playoutDelayMs);
    if (bufferAheadMs < low && now - this.lastBufferSignalAt >= this.params.bufferSignalSpacingMs) {
      this.lastBufferSignalAt = now;
      this.signal(now);
    }
    return this.evaluate(now, playoutDelayMs);
  }

  onTrouble(now: number, playoutDelayMs: number): AbrAdvice | null {
    this.signal(now);
    return this.evaluate(now, playoutDelayMs);
  }

  private signal(now: number): void {
    this.lowSignals.push(now);
    this.lastLowAt = now;
  }

  private evaluate(now: number, playoutDelayMs: number): AbrAdvice | null {
    const p = this.params;
    this.lowSignals = this.lowSignals.filter((at) => now - at < p.lowSignalWindowMs);
    if (this.current === null || now - this.lastAdviceAt < p.cooldownMs) return null;
    const enoughSamples = this.samples >= p.minThroughputSamples && this.throughput !== null;
    const throughputLow = enoughSamples && this.throughput !== null && this.throughput < qualityBitrate(this.current) * p.downThroughputFactor;
    const lower = this.current === '1080p' ? '720p' : this.current === '720p' ? '480p' : null;
    if (lower && (this.lowSignals.length >= p.lowSignalsToDowngrade || throughputLow)) {
      return this.advise(now, lower, 'buffer-low');
    }
    if (this.lowSignals.length > 0 || now - this.lastLowAt < p.upStableMs || now - this.lastDowngradeAt < p.upStableMs) return null;
    const healthy = p.healthyBufferShare * expectedBufferAheadMs(playoutDelayMs);
    // windowSeconds + 1 per-second buckets span at least upStableMs.
    const windowSeconds = Math.ceil(p.upStableMs / 1000);
    if (this.bufferMinima.length < windowSeconds + 1) return null;
    if (this.bufferMinima.some(([, min]) => min < healthy)) return null;
    const higher = this.current === '480p' ? '720p' : this.current === '720p' ? '1080p' : null;
    if (!higher || this.samples < p.upMinSamples || this.throughput === null ||
      this.throughput < qualityBitrate(higher) * p.upThroughputFactor) return null;
    return this.advise(now, higher, 'buffer-healthy');
  }

  private advise(now: number, suggested: Quality, reason: AbrReason): AbrAdvice | null {
    if (this.advised === suggested) return null;
    this.advised = suggested;
    this.lastAdviceAt = now;
    if (reason === 'buffer-low') this.lastDowngradeAt = now;
    return { suggested, reason };
  }
}
