import { mountHome, type OpenRoom } from './ui';
import { loadHostDefaults } from './ui/storage';

const openRoom: OpenRoom = async (request, ui, signal) => {
  const session = await import('./session');
  signal?.throwIfAborted();
  return request.kind === 'host'
    ? session.openRoom(request.options, ui, signal)
    : session.joinRoom(request.invite, request.nickname, ui, {
      ...(signal ? { signal } : {}), networks: request.networks ?? [], lowerQualityOnFailure: loadHostDefaults().lowerQualityOnFailure,
    });
};

const root = document.getElementById('app');
if (root) {
  mountHome(root, () => import('./discovery').then(({ createDiscovery }) => createDiscovery()), openRoom);
}
