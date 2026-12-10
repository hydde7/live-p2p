import { LOBBY_KDF, ROOM_KDF } from '../contracts';
import type { Invite, LobbyNetwork, TransportJoinParams } from '../contracts';

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pbkdf2(secret: string, salt: string, iterations: number, bits: number, hash: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: encoder.encode(salt), iterations, hash }, key, bits);
  return new Uint8Array(derived);
}

export async function deriveRoomJoinParams(invite: Invite): Promise<TransportJoinParams> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`${ROOM_KDF.domain}\u0000${invite.code}`));
  return { roomId: ROOM_KDF.prefix + base64url(new Uint8Array(digest)), password: `${invite.code}\u0000${invite.password ?? ''}` };
}

/** Network names are compared trimmed and in lower case (Radmin and Hamachi show them as typed). */
export const normalizeNetworkName = (name: string): string => name.trim().toLowerCase();

export const lobbySecret = (network: LobbyNetwork): string => normalizeNetworkName(network.name) + LOBBY_KDF.separator + network.password;

export async function deriveLobbyJoinParams(network: LobbyNetwork): Promise<TransportJoinParams> {
  const secret = lobbySecret(network);
  const digest = await pbkdf2(secret, LOBBY_KDF.salt, LOBBY_KDF.iterations, LOBBY_KDF.bits, LOBBY_KDF.hash);
  return { roomId: LOBBY_KDF.prefix + base64url(digest), password: secret };
}
