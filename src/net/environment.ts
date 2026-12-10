import { getRelaySockets, joinRoom } from '@trystero-p2p/nostr';
import type { JoinRoomConfig } from '@trystero-p2p/nostr';
import type { PeerRoomConfig, PeerRoomEnvironment, RoomLike } from './peer-room';
import { LOCAL_ADDRESS_KINDS } from './vpn';

export function productionEnvironment(): PeerRoomEnvironment {
  return {
    joinRoom: (config: PeerRoomConfig, roomId: string) => joinRoom(config as unknown as JoinRoomConfig, roomId) as unknown as RoomLike,
    relaySockets: getRelaySockets,
    PeerConnection: RTCPeerConnection,
    relayUrls: null,
    localKinds: () => LOCAL_ADDRESS_KINDS,
    remoteKinds: () => LOCAL_ADDRESS_KINDS,
  };
}
