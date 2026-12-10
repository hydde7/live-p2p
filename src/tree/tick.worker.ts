import { SESSION_TIMING, type WorkerScope } from '../contracts';

const scope = self as unknown as WorkerScope;
// The worker wakes the session. The window checks each deadline against its own monotonic clock.
globalThis.setInterval(() => scope.postMessage(null), SESSION_TIMING.tickMs);
