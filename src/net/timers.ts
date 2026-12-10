import { localNow } from '../contracts';
import type { TimerPort } from '../contracts';

export const browserTimers: TimerPort = {
  now: localNow,
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (handle) => window.clearTimeout(handle),
  every(ms, fn) {
    const handle = window.setInterval(fn, ms);
    return () => window.clearInterval(handle);
  },
};
