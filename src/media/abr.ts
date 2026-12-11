import { MEDIA, QUALITIES, QUALITY_PROFILES, type Quality } from '../contracts';

export interface AbrParams {
  readonly transferAlpha: number;
  /** A fragment has to arrive this many times faster than fragments are produced. */
  readonly downHeadroom: number;
  readonly upHeadroom: number;
  readonly minTransferSamples: number;
  readonly upMinSamples: number;
  readonly lowSignalWindowMs: number;
  readonly lowSignalsToDowngrade: number;
  readonly upStableMs: number;
  readonly cooldownMs: number;
  /** A further step down may follow this soon once fragments of the advised quality arrive. */
  readonly downCooldownMs: number;
  /** Share of the delivery budget a higher quality may use before it is advised. */
  readonly upBudgetShare: number;
  readonly lowBufferShare: number;
  readonly healthyBufferShare: number;
  /** One late fragment raises a stall, a late arrival and a low buffer: together they count once. */
  readonly signalSpacingMs: number;
}

export const ABR_DEFAULTS: AbrParams = {
  transferAlpha: 0.3,
  downHeadroom: 1.15,
  upHeadroom: 1.6,
  minTransferSamples: 3,
  upMinSamples: 6,
  lowSignalWindowMs: 6000,
  lowSignalsToDowngrade: 2,
  upStableMs: 20_000,
  cooldownMs: 10_000,
  downCooldownMs: 4000,
  upBudgetShare: 0.8,
  lowBufferShare: 0.35,
  healthyBufferShare: 0.75,
  signalSpacingMs: 900,
};

export type AbrReason = 'buffer-low' | 'buffer-healthy';

export interface AbrAdvice {
  readonly suggested: Quality;
  readonly reason: AbrReason;
}

export interface AbrFragmentSample {
  readonly quality: Quality;
  readonly transferMs: number;
  readonly slackMs: number;
  readonly repaired: boolean;
}

export interface AbrState {
  readonly current: Quality | null;
  readonly advised: Quality | null;
  /** Network time of one fragment of the current quality. */
  readonly transferMs: number | null;
  readonly transferSamples: number;
  readonly lowSignals: number;
}

export const qualityBitrate = (quality: Quality): number => QUALITY_PROFILES[quality].videoBitrate + MEDIA.audioBitrate;

export const expectedBufferAheadMs = (playoutDelayMs: number): number => Math.max(0, playoutDelayMs - MEDIA.expectedEmitDelayMs);

/** A fragment leaves the host this long after its last frame, before any network time. */
const EMIT_OVERHEAD_MS = MEDIA.expectedEmitDelayMs - MEDIA.fragmentDurationMs;

export class AbrController {
  readonly params: AbrParams;
  private current: Quality | null = null;
  private advised: Quality | null = null;
  private lastAdviceAt = -Infinity;
  private lastDowngradeAt = -Infinity;
  private lastSignalAt = -Infinity;
  private lowSignals: number[] = [];
  private lastLowAt = -Infinity;
  private transferMs: number | null = null;
  private samples = 0;
  private bufferMinima: Array<[number, number]> = [];

  constructor(params: Partial<AbrParams> = {}) {
    this.params = { ...ABR_DEFAULTS, ...params };
  }

  state(): AbrState {
    return {
      current: this.current,
      advised: this.advised,
      transferMs: this.transferMs,
      transferSamples: this.samples,
      lowSignals: this.lowSignals.length,
    };
  }

  onFragment(now: number, sample: AbrFragmentSample, playoutDelayMs: number): AbrAdvice | null {
    if (this.current !== sample.quality) {
      // Fragment sizes follow the bitrate, so the estimate carries over to the new quality.
      if (this.current !== null) {
        if (this.transferMs !== null) this.transferMs *= qualityBitrate(sample.quality) / qualityBitrate(this.current);
        this.lowSignals = [];
      }
      this.current = sample.quality;
      if (this.advised === null) this.advised = sample.quality;
    }
    if (!sample.repaired && Number.isFinite(sample.transferMs)) {
      const networkMs = Math.max(0, sample.transferMs - EMIT_OVERHEAD_MS);
      this.transferMs = this.transferMs === null ? networkMs : this.transferMs + this.params.transferAlpha * (networkMs - this.transferMs);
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
    if (bufferAheadMs < low) this.signal(now);
    return this.evaluate(now, playoutDelayMs);
  }

  onTrouble(now: number, playoutDelayMs: number): AbrAdvice | null {
    this.signal(now);
    return this.evaluate(now, playoutDelayMs);
  }

  private signal(now: number): void {
    this.lastLowAt = now;
    if (now - this.lastSignalAt < this.params.signalSpacingMs) return;
    this.lastSignalAt = now;
    this.lowSignals.push(now);
  }

  private evaluate(now: number, playoutDelayMs: number): AbrAdvice | null {
    const p = this.params;
    this.lowSignals = this.lowSignals.filter((at) => now - at < p.lowSignalWindowMs);
    const current = this.current;
    if (current === null) return null;
    const sinceAdvice = now - this.lastAdviceAt;
    const switched = current === this.advised || sinceAdvice >= p.cooldownMs;
    if (!switched || sinceAdvice < p.downCooldownMs) return null;
    // A whole fragment leaves the host at once. It has to cross the network inside the buffer the delay
    // allows, and faster than the next one is produced.
    const aheadMs = Math.max(MEDIA.appendMarginMs, expectedBufferAheadMs(playoutDelayMs));
    const budgetMs = aheadMs - MEDIA.appendMarginMs;
    const measured = this.samples >= p.minTransferSamples ? this.transferMs : null;
    const predicted = (quality: Quality): number => (measured ?? 0) * qualityBitrate(quality) / qualityBitrate(current);
    const lowerOnes = QUALITIES.slice(QUALITIES.indexOf(current) + 1);
    const tooSlow = measured !== null && measured > Math.min(aheadMs, MEDIA.fragmentDurationMs / p.downHeadroom);
    if (lowerOnes.length > 0 && (this.lowSignals.length >= p.lowSignalsToDowngrade || tooSlow)) {
      const fits = lowerOnes.find((quality) => predicted(quality) <= budgetMs) ?? lowerOnes.at(-1);
      return fits ? this.advise(now, fits, 'buffer-low') : null;
    }
    if (sinceAdvice < p.cooldownMs || this.lowSignals.length > 0 || now - this.lastLowAt < p.upStableMs ||
      now - this.lastDowngradeAt < p.upStableMs) return null;
    const healthy = p.healthyBufferShare * expectedBufferAheadMs(playoutDelayMs);
    // windowSeconds + 1 per-second buckets span at least upStableMs.
    const windowSeconds = Math.ceil(p.upStableMs / 1000);
    if (this.bufferMinima.length < windowSeconds + 1) return null;
    if (this.bufferMinima.some(([, min]) => min < healthy)) return null;
    const higher = QUALITIES[QUALITIES.indexOf(current) - 1];
    if (!higher || this.samples < p.upMinSamples || measured === null ||
      predicted(higher) > Math.min(budgetMs * p.upBudgetShare, MEDIA.fragmentDurationMs / p.upHeadroom)) return null;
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
