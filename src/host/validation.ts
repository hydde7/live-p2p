import {
  MEDIA, QUALITIES, ROOM_LIMITS,
  type MembershipConfig, type PeerCapabilities, type PeerId, type PeerMetrics, type Quality, type RoomSettings,
} from '../contracts';

export const UINT_MAX = 0xffff_ffff;

export function uint(value: unknown, min = 0, max = UINT_MAX): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function numberIn(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function peerId(value: unknown): value is PeerId {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value !== 'all';
}

export function peerList(value: unknown, max: number = ROOM_LIMITS.maxPeers): value is readonly PeerId[] {
  return Array.isArray(value) && value.length <= max && value.every(peerId) && new Set(value).size === value.length;
}

export function quality(value: unknown): value is Quality {
  return QUALITIES.some(option => option === value);
}

export function isConfig(value: unknown): value is MembershipConfig {
  return record(value) && uint(value['version'], 1) && peerList(value['members']) && value['members'].length > 0;
}

export function sameConfig(a: MembershipConfig, b: MembershipConfig): boolean {
  return a.version === b.version && a.members.length === b.members.length && a.members.every(id => b.members.includes(id));
}

export function advancesConfig(current: MembershipConfig, next: MembershipConfig): boolean {
  if (next.version !== current.version + 1 || Math.abs(current.members.length - next.members.length) !== 1) return false;
  const [small, large] = current.members.length < next.members.length ? [current, next] : [next, current];
  return small.members.every(id => large.members.includes(id));
}

export function isSettings(value: unknown): value is RoomSettings {
  if (!record(value)) return false;
  const qualities = value['qualities'];
  return typeof value['roomName'] === 'string' && value['roomName'].length <= ROOM_LIMITS.roomNameMax &&
    typeof value['hasPassword'] === 'boolean' && typeof value['listed'] === 'boolean' &&
    Array.isArray(qualities) && qualities.length > 0 && qualities.length <= QUALITIES.length &&
    qualities.every(quality) && new Set(qualities).size === qualities.length &&
    numberIn(value['playoutDelayMs'], MEDIA.minPlayoutDelayMs, MEDIA.maxPlayoutDelayMs) &&
    numberIn(value['timelineAnchor'], 1) &&
    (value['allowTakeover'] === undefined || typeof value['allowTakeover'] === 'boolean');
}

export function isCapabilities(value: unknown): value is PeerCapabilities {
  if (!record(value)) return false;
  const browser = value['browser'];
  return (browser === 'chrome' || browser === 'edge' || browser === 'opera' || browser === 'firefox' ||
    browser === 'other') && uint(value['protocol'], 1) && typeof value['canHost'] === 'boolean' &&
    (value['hardwareEncoder'] === null || typeof value['hardwareEncoder'] === 'boolean');
}

export function isMetrics(value: unknown): value is PeerMetrics {
  if (!record(value) || !record(value['rttMs'])) return false;
  const rtts = Object.entries(value['rttMs']);
  return (value['uploadBps'] === null || numberIn(value['uploadBps'], 0)) &&
    (value['sentBps'] === undefined || numberIn(value['sentBps'], 0)) &&
    (value['downloadBps'] === null || numberIn(value['downloadBps'], 0)) &&
    (value['receivedBps'] === undefined || numberIn(value['receivedBps'], 0)) &&
    rtts.length <= ROOM_LIMITS.maxPeers && rtts.every(([id, rtt]) => peerId(id) && numberIn(rtt, 0)) &&
    numberIn(value['bufferAheadMs'], 0) && quality(value['quality']) &&
    typeof value['reserveReady'] === 'boolean' &&
    (value['captureReady'] === undefined || typeof value['captureReady'] === 'boolean') && uint(value['missedFragments']) &&
    uint(value['repairedChunks']) && (value['queueDrops'] === undefined || uint(value['queueDrops'])) &&
    numberIn(value['joinedAt'], 1);
}

export function comparePeers(a: PeerId, b: PeerId): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
