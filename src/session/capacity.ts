import {
  CAPACITY_PROBE_BYTES, ROOM_LIMITS, SESSION_TIMING,
  type AuthorityView, type CapacityMessage, type LocalMs, type PeerId, type TransportPort,
} from '../contracts';

const PROBE_INTERVAL_MS = 30_000;
const MAX_SAMPLE_AGE_MS = 3 * PROBE_INTERVAL_MS;

export function createCapacityMeter(transport: TransportPort) {
  const answered = new Map<PeerId, LocalMs>();
  let payload: ArrayBuffer | null = null;
  let pending: { epoch: number; seq: number; peer: PeerId; sentAt: LocalMs } | null = null;
  let sample: { rate: number; at: LocalMs } | null = null;
  let next = 0;
  let seq = 0;

  return {
    tick(view: AuthorityView, now: LocalMs): number | null {
      const { holder, epoch, state, config } = view;
      const self = transport.selfId;
      if (state !== 'follower' || !holder || !config.members.includes(self)) return null;
      if (now >= next) {
        next = now + PROBE_INTERVAL_MS;
        payload ??= new ArrayBuffer(CAPACITY_PROBE_BYTES);
        const id = ++seq;
        pending = { peer: holder, epoch, seq: id, sentAt: now };
        if (!transport.sendControl(holder, { t: 'capacity-probe', epoch, seq: id }, payload)) {
          pending = null;
          next = now + SESSION_TIMING.metricsIntervalMs;
        }
      }
      return sample && now - sample.at < MAX_SAMPLE_AGE_MS ? sample.rate : null;
    },
    handle(view: AuthorityView, from: PeerId, message: CapacityMessage, attachment: ArrayBuffer | null, now: LocalMs): boolean {
      if (view.epoch !== message.epoch || !Number.isSafeInteger(message.seq) || message.seq < 1) return false;
      if (message.t === 'capacity-ack') {
        if (pending?.peer !== from || pending.seq !== message.seq || pending.epoch !== message.epoch) return false;
        const elapsed = now - pending.sentAt;
        pending = null;
        if (elapsed < 0 || elapsed > SESSION_TIMING.routeVerifyTimeoutMs) return false;
        const rate = Math.round(CAPACITY_PROBE_BYTES * 8000 / Math.max(1, elapsed));
        sample = { rate: sample ? Math.round((sample.rate + rate) / 2) : rate, at: now };
        return true;
      }
      if (view.holder !== transport.selfId || !view.state.startsWith('holder') || view.state === 'holder-suspended' ||
          !view.config.members.includes(from) || attachment?.byteLength !== CAPACITY_PROBE_BYTES ||
          now - (answered.get(from) ?? -Infinity) < PROBE_INTERVAL_MS / 2) return false;
      if (answered.size >= ROOM_LIMITS.maxPeers) {
        const oldest = answered.keys().next().value;
        if (oldest !== undefined) answered.delete(oldest);
      }
      answered.set(from, now);
      transport.sendControl(from, { t: 'capacity-ack', epoch: message.epoch, seq: message.seq });
      return false;
    },
    reset(): void {
      pending = sample = null;
      next = 0;
      answered.clear();
    },
  };
}
