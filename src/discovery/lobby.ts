import { LOBBY_LIMITS, PROTOCOL_VERSION, QUALITIES, ROOM_LIMITS, asLocalMs, isValidRoomCode } from '../contracts';
import type { DiscoveredRoom, DurationMs, LobbyAnnouncement, Quality, RoomCode, RouteKind } from '../contracts';

export const ANNOUNCE_REFRESH_MS: DurationMs = 15_000;
export const ANNOUNCE_TTL_MS: DurationMs = 3 * ANNOUNCE_REFRESH_MS;
const RTT_SAMPLES = 3;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const cleanText = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > max || CONTROL_CHARS.test(text)) return null;
  return text;
};

export function parseAnnouncement(value: unknown): LobbyAnnouncement | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const room = value as Record<string, unknown>;
  if (room['proto'] !== PROTOCOL_VERSION) return null;
  const code = room['code'];
  if (typeof code !== 'string' || !isValidRoomCode(code)) return null;
  const roomName = cleanText(room['roomName'], ROOM_LIMITS.roomNameMax);
  const hostNick = cleanText(room['hostNick'], ROOM_LIMITS.nicknameMax);
  if (!roomName || !hostNick) return null;
  const viewers = room['viewers'];
  if (typeof viewers !== 'number' || !Number.isInteger(viewers) || viewers < 0 || viewers > ROOM_LIMITS.maxPeers) return null;
  const hasPassword = room['hasPassword'];
  if (typeof hasPassword !== 'boolean') return null;
  const qualities = room['qualities'];
  if (!Array.isArray(qualities) || qualities.length === 0 || qualities.length > QUALITIES.length) return null;
  const seen = new Set<Quality>();
  for (const quality of qualities) {
    if (!QUALITIES.includes(quality as Quality) || seen.has(quality as Quality)) return null;
    seen.add(quality as Quality);
  }
  return { proto: PROTOCOL_VERSION, code: code as RoomCode, roomName, hostNick, viewers, hasPassword, qualities: [...seen] };
}

interface Source {
  readonly network: string;
  readonly route: RouteKind;
  announcement: LobbyAnnouncement;
  readonly firstSeen: number;
  lastSeen: number;
  rtts: number[];
}

const median = (values: readonly number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

export interface BookDiff {
  readonly changed: readonly DiscoveredRoom[];
  readonly lost: readonly { readonly code: RoomCode; readonly network: string }[];
}

export interface RoomBookOptions {
  readonly maxListed?: number;
  readonly ttlMs?: DurationMs;
}

export class RoomBook {
  private readonly sources = new Map<string, Source>();
  private listed = new Map<RoomCode, DiscoveredRoom>();
  private readonly maxListed: number;
  private readonly ttlMs: number;

  constructor(options: RoomBookOptions = {}) {
    this.maxListed = options.maxListed ?? LOBBY_LIMITS.maxListedHosts;
    this.ttlMs = options.ttlMs ?? ANNOUNCE_TTL_MS;
  }

  announce(key: string, network: string, route: RouteKind, announcement: LobbyAnnouncement, now: number): void {
    const source = this.sources.get(key);
    if (source) {
      source.announcement = announcement;
      source.lastSeen = now;
      return;
    }
    this.sources.set(key, { network, route, announcement, firstSeen: now, lastSeen: now, rtts: [] });
  }

  has(key: string): boolean {
    return this.sources.has(key);
  }

  needsPing(key: string): boolean {
    return (this.sources.get(key)?.rtts.length ?? 1) === 0;
  }

  rtt(key: string, rttMs: number): void {
    const source = this.sources.get(key);
    if (!source || !Number.isFinite(rttMs) || rttMs < 0) return;
    source.rtts.push(rttMs);
    if (source.rtts.length > RTT_SAMPLES) source.rtts.shift();
  }

  remove(key: string): void {
    this.sources.delete(key);
  }

  expire(now: number): void {
    for (const [key, source] of this.sources) if (now - source.lastSeen >= this.ttlMs) this.sources.delete(key);
  }

  diff(now: number): BookDiff {
    this.expire(now);
    const best = new Map<RoomCode, { source: Source; rtt: number }>();
    for (const source of this.sources.values()) {
      const rtt = median(source.rtts);
      if (rtt === null) continue;
      const current = best.get(source.announcement.code);
      const better = !current || rtt < current.rtt || (rtt === current.rtt && source.lastSeen > current.source.lastSeen);
      if (better) best.set(source.announcement.code, { source, rtt });
    }
    const ranked = [...best.values()]
      .sort((a, b) => a.rtt - b.rtt || a.source.firstSeen - b.source.firstSeen)
      .slice(0, this.maxListed);
    const next = new Map<RoomCode, DiscoveredRoom>();
    const changed: DiscoveredRoom[] = [];
    for (const { source, rtt } of ranked) {
      const room: DiscoveredRoom = {
        ...source.announcement,
        network: source.network,
        route: source.route,
        rttMs: Math.round(rtt * 10) / 10,
        lastSeen: asLocalMs(source.lastSeen),
      };
      next.set(room.code, room);
      const previous = this.listed.get(room.code);
      if (!previous || !sameRoom(previous, room)) changed.push(room);
    }
    const lost: { code: RoomCode; network: string }[] = [];
    for (const [code, room] of this.listed) {
      if (next.get(code)?.network !== room.network) lost.push({ code, network: room.network });
    }
    this.listed = next;
    return { changed, lost };
  }

  listedRooms(): readonly DiscoveredRoom[] {
    return [...this.listed.values()];
  }

  clear(): BookDiff {
    this.sources.clear();
    const lost = [...this.listed.values()].map((room) => ({ code: room.code, network: room.network }));
    this.listed = new Map();
    return { changed: [], lost };
  }
}

function sameRoom(a: DiscoveredRoom, b: DiscoveredRoom): boolean {
  return (
    a.roomName === b.roomName &&
    a.hostNick === b.hostNick &&
    a.viewers === b.viewers &&
    a.hasPassword === b.hasPassword &&
    a.network === b.network &&
    a.route === b.route &&
    a.rttMs === b.rttMs &&
    a.lastSeen === b.lastSeen &&
    a.qualities.join() === b.qualities.join()
  );
}
