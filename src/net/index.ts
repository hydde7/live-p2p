import { createRoomCode } from '../contracts';
import type { RoomOptions, TransportPort } from '../contracts';
import { productionEnvironment } from './environment';
import { browserTimers } from './timers';
import { createTransportWith } from './transport';
import type { TransportDeps } from './transport';

export function createTransport(options: RoomOptions): TransportPort;
export function createTransport(deps: TransportDeps): TransportPort;
export function createTransport(options: RoomOptions | TransportDeps): TransportPort {
  if ('timers' in options) return createTransportWith(options, productionEnvironment());
  const code = createRoomCode(crypto.getRandomValues(new Uint8Array(7)));
  return createTransportWith({ timers: browserTimers, microphone: null }, productionEnvironment(), { code, password: options.password });
}

export { deriveRoomJoinParams } from './secrets';
export { takeInviteFromLocation } from './invite';
