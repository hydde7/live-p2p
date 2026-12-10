import { getRelaySockets, joinRoom } from '@trystero-p2p/nostr';
import type { JoinRoomConfig } from '@trystero-p2p/nostr';
import { STORAGE_KEYS, TRYSTERO } from '../contracts';
import type { PeerRoomConfig, PeerRoomEnvironment, RoomLike } from './peer-room';
import { LOCAL_ADDRESS_KINDS } from './vpn';

const MAX_RELAY_URL_LENGTH = 2048;
let temporaryRelayUrls: readonly string[] | null = null;

function parseRelayUrls(value: string): string[] | null {
  if (value.length > TRYSTERO.maxRelayUrls * (MAX_RELAY_URL_LENGTH + 1)) return null;
  const entries = value.trim().split(/\s+/);
  if (entries.length > TRYSTERO.maxRelayUrls) return null;
  const urls = new Set<string>();
  try {
    for (const entry of entries) {
      if (entry.length > MAX_RELAY_URL_LENGTH || !/^wss:\/\/[^@/?#\\]+(?:\/[^?#\\]*)?$/i.test(entry)) return null;
      const url = new URL(entry);
      const normalized = url.pathname === '/' ? url.origin : url.href;
      if (normalized.length > MAX_RELAY_URL_LENGTH) return null;
      urls.add(normalized);
    }
  } catch {
    return null;
  }
  return [...urls];
}

export function loadRelayUrls(): readonly string[] {
  if (temporaryRelayUrls) return temporaryRelayUrls;
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.relayUrls);
    if (stored) return parseRelayUrls(stored) ?? TRYSTERO.relayUrls;
  } catch {}
  return TRYSTERO.relayUrls;
}

export function saveRelayUrls(value: string | null): 'saved' | 'temporary' | 'invalid' {
  const urls = value === null ? TRYSTERO.relayUrls : parseRelayUrls(value);
  if (!urls) return 'invalid';
  try {
    if (value === null) localStorage.removeItem(STORAGE_KEYS.relayUrls);
    else localStorage.setItem(STORAGE_KEYS.relayUrls, urls.join('\n'));
    temporaryRelayUrls = null;
    return 'saved';
  } catch {
    temporaryRelayUrls = urls;
    return 'temporary';
  }
}

export function productionEnvironment(): PeerRoomEnvironment {
  return {
    joinRoom: (config: PeerRoomConfig, roomId: string) => joinRoom(config as unknown as JoinRoomConfig, roomId) as unknown as RoomLike,
    relaySockets: getRelaySockets,
    PeerConnection: RTCPeerConnection,
    get relayUrls() { return loadRelayUrls(); },
    localKinds: () => LOCAL_ADDRESS_KINDS,
    remoteKinds: () => LOCAL_ADDRESS_KINDS,
  };
}
