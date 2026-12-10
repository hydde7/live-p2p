// Units: positions on the media timeline in seconds since the local anchor
// (position = (captureTs - anchor) / 1000; target = (common now - anchor - D) / 1000).
import { MEDIA } from '../contracts';

export type TimeRange = readonly [start: number, end: number];

export interface ControlParams {
  readonly seekThresholdS: number;
  readonly deadBandS: number;
  readonly gainPerSecond: number;
  readonly maxRateDelta: number;
  readonly minRateStep: number;
  readonly gapNearEndS: number;
  readonly startAheadS: number;
  readonly rangeSlackS: number;
}

export const CONTROL_DEFAULTS: ControlParams = {
  seekThresholdS: MEDIA.seekThresholdMs / 1000,
  deadBandS: MEDIA.rateDeadZoneMs / 1000,
  gainPerSecond: MEDIA.rateGainPerSecond,
  maxRateDelta: Math.min(1 - MEDIA.minPlaybackRate, MEDIA.maxPlaybackRate - 1),
  minRateStep: 0.002,
  gapNearEndS: 0.15,
  startAheadS: 0.1,
  rangeSlackS: 0.01,
};

export function readRanges(ranges: TimeRanges): TimeRange[] {
  const out: TimeRange[] = [];
  for (let i = 0; i < ranges.length; i++) out.push([ranges.start(i), ranges.end(i)]);
  return out;
}

export function rangeAt(ranges: readonly TimeRange[], t: number, slack = 0): TimeRange | null {
  for (const range of ranges) if (t >= range[0] - slack && t < range[1] + slack) return range;
  return null;
}

export function rangeAfter(ranges: readonly TimeRange[], t: number): TimeRange | null {
  for (const range of ranges) if (range[0] > t) return range;
  return null;
}

export const bufferedSpan = (ranges: readonly TimeRange[]): number => ranges.reduce((sum, [s, e]) => sum + (e - s), 0);

/** `driftS` = currentTime - target; positive = ahead of the schedule. */
export function rateFor(driftS: number, params: ControlParams = CONTROL_DEFAULTS): number {
  if (Math.abs(driftS) <= params.deadBandS) return 1;
  const delta = Math.max(-params.maxRateDelta, Math.min(params.maxRateDelta, driftS * params.gainPerSecond));
  return 1 - delta;
}

export interface ControlInput {
  readonly ranges: readonly TimeRange[];
  readonly currentTime: number;
  readonly target: number;
  readonly started: boolean;
  readonly seeking: boolean;
  readonly playbackRate: number;
  readonly canStart: boolean;
}

export type ControlPhase =
  | 'buffering'
  | 'playing'
  | 'gap'
  | 'starved';

export interface ControlDecision {
  readonly action: 'none' | 'start' | 'gap-jump' | 'seek';
  readonly to: number | null;
  readonly rate: number | null;
  readonly wakeAt: number | null;
  readonly phase: ControlPhase;
  readonly driftS: number;
}

const decision = (partial: Partial<ControlDecision> & Pick<ControlDecision, 'phase'>): ControlDecision => ({
  action: 'none',
  to: null,
  rate: null,
  wakeAt: null,
  driftS: 0,
  ...partial,
});

/**
 * Deterministic: calling it twice at the same instant gives the same answer,
 * so the caller may run it from ticks, media events and deadline timers alike.
 */
export function decideControl(input: ControlInput, params: ControlParams = CONTROL_DEFAULTS): ControlDecision {
  const { ranges, currentTime, target } = input;
  const scheduled = rangeAt(ranges, target);
  const next = rangeAfter(ranges, target);
  if (!input.started) {
    if (input.canStart && scheduled && scheduled[1] - target >= params.startAheadS) {
      return decision({ action: 'start', to: target, rate: 1, phase: 'playing' });
    }
    return decision({ phase: 'buffering', wakeAt: input.canStart ? next?.[0] ?? null : null });
  }
  const driftS = currentTime - target;
  if (input.seeking) return decision({ phase: 'playing', driftS });

  const current = rangeAt(ranges, currentTime, params.rangeSlackS);
  const nearEnd = !current || current[1] - currentTime < params.gapNearEndS;
  if (nearEnd && scheduled && scheduled !== current && scheduled[0] > currentTime) {
    return decision({ action: 'gap-jump', to: target, rate: 1, phase: 'playing', driftS });
  }

  const needsSeek = Math.abs(driftS) > params.seekThresholdS;
  if (needsSeek && scheduled) {
    return decision({ action: 'seek', to: target, rate: 1, phase: 'playing', driftS });
  }
  if (!scheduled && (needsSeek || !current || current[1] - currentTime < params.rangeSlackS)) {
    return decision({
      phase: next ? 'gap' : 'starved',
      wakeAt: next?.[0] ?? null,
      rate: input.playbackRate === 1 ? null : 1,
      driftS,
    });
  }

  const rate = rateFor(driftS, params);
  return decision({
    phase: 'playing',
    rate: Math.abs(rate - input.playbackRate) > params.minRateStep || (rate === 1 && input.playbackRate !== 1) ? rate : null,
    wakeAt: nearEnd ? next?.[0] ?? null : null,
    driftS,
  });
}
