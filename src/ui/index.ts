import '../styles/tokens.css';
import '../styles/base.css';
import '../styles/home.css';
import type { RoomHandle } from '../contracts';
import { mountHome as mountHomeScreen, type DiscoverySource, type OpenRoom, type Unmount } from './home';

export type { DiscoverySource, OpenRoom, OpenRoomRequest, Unmount } from './home';

export interface HomeOptions {
  readonly onRoomIntent?: () => void;
}

export async function mountRoom(root: HTMLElement, room: RoomHandle): Promise<Unmount> {
  const module = await import('./room');
  return room.snapshot().phase === 'in-room' ? module.mountRoom(root, room) : () => undefined;
}

export function mountHome(root: HTMLElement, discovery: DiscoverySource, openRoom: OpenRoom, options: HomeOptions = {}): Unmount {
  return mountHomeScreen(root, discovery, openRoom, {
    mount: mountRoom,
    ...(options.onRoomIntent ? { onIntent: options.onRoomIntent } : {}),
  });
}
