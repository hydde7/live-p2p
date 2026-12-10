import type { DiscoveryPort, TimerPort } from '../contracts';
import { productionEnvironment } from '../net/environment';
import { browserTimers } from '../net/timers';
import { createDiscoveryWith } from './discovery';

export function createDiscovery(deps: { readonly timers: TimerPort } = { timers: browserTimers }): DiscoveryPort {
  return createDiscoveryWith(deps, productionEnvironment());
}
