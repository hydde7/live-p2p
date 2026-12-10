// reset() forgets the samples but keeps the last model for toCommon/toLocal until the first sample of
// the next reference arrives, so the media timeline never jumps because of a reset.
import {
  CLOCK,
  type ClockEvents,
  type ClockMessage,
  type ClockModel,
  type ClockPort,
  type CommonMs,
  type Emitter,
  type LocalMs,
  type PeerId,
  type TimerPort,
} from '../contracts';
import { ClockFilter, offsetAt, type ClockFilterOptions, type LinearClockModel } from './clock-filter';
import { createEmitter } from './emitter';
import { browserTimers } from './timers';

export { ClockFilter, CLOCK_FILTER_DEFAULTS, offsetAt } from './clock-filter';
export type { ClockFilterOptions, LinearClockModel, SampleResult } from './clock-filter';
export { createEmitter } from './emitter';
export type { EmitterHub } from './emitter';

const UNSYNCED_RETRY_MS = 250;
const UNSYNCED_SLOW_RETRY_MS = 1000;
const UNSYNCED_SLOW_AFTER = CLOCK.burstPings + 48;
const PONG_TIMEOUT_MS = 5000;
const MAX_OUTSTANDING_PINGS = 16;
/** The reference answers at most one ping per peer in this span (a burst is 60 ms apart). */
const MIN_ANSWER_SPACING_MS = 25;
const NEGATIVE_DELAY_TOLERANCE_MS = 5;

export type ClockRole = 'idle' | 'follower' | 'reference';

export interface ClockStats {
  readonly role: ClockRole;
  readonly holder: PeerId | null;
  readonly ready: boolean;
  readonly commonNow: CommonMs;
  readonly offsetMs: number;
  readonly driftPpm: number;
  readonly errorBoundMs: number;
  readonly bestRttMs: number | null;
  readonly jitterMs: number;
  readonly windowSamples: number;
  readonly acceptedSamples: number;
  readonly rejectedSamples: number;
  readonly pingsSent: number;
  readonly pingsAnswered: number;
  readonly steps: number;
  readonly lastSampleAt: LocalMs | null;
}

interface ClockOutputEvents extends ClockEvents {
  send: { readonly to: PeerId; readonly message: ClockMessage };
}

export interface ClockDebugPort extends ClockPort {
  on: Emitter<ClockOutputEvents>['on'];
  stats(): ClockStats;
}

export interface ClockDeps {
  readonly timers: TimerPort;
  readonly send: (to: PeerId, message: ClockMessage) => void;
  readonly filter?: Partial<ClockFilterOptions>;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function createClock(): ClockDebugPort;
export function createClock(deps: ClockDeps): ClockDebugPort;
export function createClock(deps?: ClockDeps): ClockDebugPort {
  const timers = deps?.timers ?? browserTimers;
  const events = createEmitter<ClockOutputEvents>();
  const send = deps?.send ?? ((to, message) => events.emit('send', { to, message }));
  const filter = new ClockFilter(deps?.filter);

  let role: ClockRole = 'idle';
  let holder: PeerId | null = null;
  let base: LinearClockModel = { offset: 0, skew: 0, at: timers.now() };
  let frozen: LinearClockModel | null = null;
  let readyEmitted = false;
  let outstanding: number[] = [];
  let pingTimer: number | null = null;
  let cyclePings = 0;
  let pingsSent = 0;
  let pingsAnswered = 0;
  let steps = 0;
  let lastSampleAt: LocalMs | null = null;
  const lastAnswer = new Map<PeerId, number>();

  const currentModel = (): LinearClockModel => {
    if (role === 'reference' && frozen) return frozen;
    return filter.model ?? base;
  };

  const toCommon = (local: LocalMs): CommonMs => (local + offsetAt(currentModel(), local)) as CommonMs;

  const toLocal = (common: CommonMs): LocalMs => {
    const model = currentModel();
    return (model.at + (common - model.at - model.offset) / (1 + model.skew)) as LocalMs;
  };

  const stopPinging = (): void => {
    if (pingTimer !== null) timers.clearTimeout(pingTimer);
    pingTimer = null;
    outstanding = [];
  };

  const schedulePing = (delay: number): void => {
    if (pingTimer !== null) timers.clearTimeout(pingTimer);
    pingTimer = timers.setTimeout(sendPing, delay);
  };

  function sendPing(): void {
    pingTimer = null;
    if (role !== 'follower' || holder === null) return;
    const t1 = timers.now();
    outstanding = outstanding.filter((sent) => t1 - sent < PONG_TIMEOUT_MS);
    outstanding.push(t1);
    if (outstanding.length > MAX_OUTSTANDING_PINGS) outstanding.shift();
    cyclePings++;
    pingsSent++;
    try {
      send(holder, { t: 'ping', t1 });
    } catch {
      // The transport may be closing; the next ping tries again.
    }
    let next: number;
    if (cyclePings < CLOCK.burstPings) next = CLOCK.burstSpacingMs;
    else if (filter.ready) next = CLOCK.pingIntervalMs;
    else next = cyclePings < UNSYNCED_SLOW_AFTER ? UNSYNCED_RETRY_MS : UNSYNCED_SLOW_RETRY_MS;
    schedulePing(next);
  }

  const forgetSamples = (): void => {
    base = currentModel();
    filter.reset();
    readyEmitted = false;
    lastSampleAt = null;
    lastAnswer.clear();
  };

  const answerPing = (from: PeerId, t1: unknown): void => {
    if (role !== 'reference' || !isFiniteNumber(t1)) return;
    const receivedAt = timers.now();
    const previous = lastAnswer.get(from);
    if (previous !== undefined && receivedAt - previous < MIN_ANSWER_SPACING_MS) return;
    lastAnswer.set(from, receivedAt);
    if (lastAnswer.size > 64) {
      for (const [peer, at] of lastAnswer) if (receivedAt - at > 10_000) lastAnswer.delete(peer);
    }
    const t2 = toCommon(receivedAt);
    const t3 = toCommon(timers.now());
    pingsAnswered++;
    try {
      send(from, { t: 'pong', t1, t2, t3 });
    } catch {
      // Ignored: the follower pings again.
    }
  };

  const takePong = (from: PeerId, message: { readonly t1: unknown; readonly t2: unknown; readonly t3: unknown }): void => {
    if (role !== 'follower' || from !== holder) return;
    const { t1, t2, t3 } = message;
    if (!isFiniteNumber(t1) || !isFiniteNumber(t2) || !isFiniteNumber(t3)) return;
    const index = outstanding.indexOf(t1);
    if (index < 0) return;
    outstanding.splice(index, 1);
    const t4 = timers.now();
    const roundTrip = t4 - t1;
    if (roundTrip < 0 || roundTrip > PONG_TIMEOUT_MS) return;
    if (roundTrip - (t3 - t2) < -NEGATIVE_DELAY_TOLERANCE_MS) return;
    const hadModel = filter.model !== null;
    const before = hadModel ? null : base;
    const result = filter.addSample(t1, t2, t3, t4);
    lastSampleAt = t4 as LocalMs;
    if (!result.accepted) return;
    const after = filter.model;
    let stepMs: number | null = result.stepMs;
    if (before && after) {
      // First sample after reset(): compare with the model the timeline was using until now.
      const delta = offsetAt(after, t4) - offsetAt(before, t4);
      const noise = filter.errorBoundMs + filter.options.spikeMinMs;
      if (Math.abs(delta) > noise) stepMs = delta;
    }
    if (stepMs !== null) {
      steps++;
      events.emit('step', { deltaMs: stepMs });
    }
    if (!readyEmitted && filter.ready) {
      readyEmitted = true;
      events.emit('ready', { errorBoundMs: filter.errorBoundMs });
    }
  };

  const port: ClockDebugPort = {
    on: events.on,
    toCommon,
    toLocal,
    get errorBoundMs(): number {
      if (role === 'reference') return 0;
      return role === 'follower' ? filter.errorBoundMs : Infinity;
    },
    get ready(): boolean {
      if (role === 'reference') return true;
      return role === 'follower' && filter.ready;
    },
    follow(next: PeerId): void {
      if (role === 'follower' && holder === next) return;
      forgetSamples();
      frozen = null;
      stopPinging();
      role = 'follower';
      holder = next;
      cyclePings = 0;
      schedulePing(0);
    },
    reset(): void {
      stopPinging();
      forgetSamples();
      frozen = null;
      role = 'idle';
      holder = null;
      cyclePings = 0;
    },
    becomeReference(): void {
      const model = currentModel();
      stopPinging();
      frozen = model;
      role = 'reference';
      holder = null;
      if (!readyEmitted) {
        readyEmitted = true;
        events.emit('ready', { errorBoundMs: 0 });
      }
    },
    model(): ClockModel {
      const model = currentModel();
      return { offsetMs: model.offset, driftPpm: model.skew * 1e6, referenceLocalMs: model.at as LocalMs };
    },
    handle(from: PeerId, message: ClockMessage): void {
      if (typeof message !== 'object' || message === null) return;
      if (message.t === 'ping') answerPing(from, message.t1);
      else if (message.t === 'pong') takePong(from, message);
    },
    stats(): ClockStats {
      const now = timers.now();
      const model = currentModel();
      return {
        role,
        holder,
        ready: port.ready,
        commonNow: toCommon(now),
        offsetMs: offsetAt(model, now),
        driftPpm: model.skew * 1e6,
        errorBoundMs: port.errorBoundMs,
        bestRttMs: role === 'follower' ? filter.bestDelayMs : null,
        jitterMs: filter.jitterMs,
        windowSamples: filter.sampleCount,
        acceptedSamples: filter.accepted,
        rejectedSamples: filter.rejected,
        pingsSent,
        pingsAnswered,
        steps,
        lastSampleAt,
      };
    },
  };
  return port;
}
