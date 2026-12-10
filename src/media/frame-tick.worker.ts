import { QUALITY_PROFILES, type WorkerScope } from '../contracts';

const scope = self as unknown as WorkerScope;
// Worker timers keep their rate while the capturing page is in the background; window timers drop to 1 Hz.
globalThis.setInterval(() => scope.postMessage(null), 1000 / QUALITY_PROFILES['1080p'].maxFps);
