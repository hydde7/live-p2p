import { localNow, type TimerPort } from '../contracts';

export const browserTimers: TimerPort = {
  now: localNow,
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (handle) => window.clearTimeout(handle),
  every(ms, fn) {
    let active = true;
    let timer = window.setTimeout(tick, ms);
    function tick(): void {
      if (!active) return;
      timer = window.setTimeout(tick, ms);
      fn();
    }
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  },
};
