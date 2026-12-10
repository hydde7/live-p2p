import type { Emitter, Unsubscribe } from '../contracts';

export interface EmitterHub<Events extends object> extends Emitter<Events> {
  emit<K extends keyof Events>(event: K, payload: Events[K]): void;
  clear(): void;
}

/**
 * A handler that throws does not stop the other handlers nor the caller (the clock or the player loop):
 * the error is rethrown in a microtask, so it still reaches the console and window.onerror.
 */
export function createEmitter<Events extends object>(): EmitterHub<Events> {
  const handlers = new Map<keyof Events, Set<(payload: never) => void>>();
  return {
    on(event, handler) {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      const entry = handler as (payload: never) => void;
      set.add(entry);
      const off: Unsubscribe = () => {
        set.delete(entry);
      };
      return off;
    },
    emit(event, payload) {
      const set = handlers.get(event);
      if (!set || set.size === 0) return;
      for (const handler of [...set]) {
        try {
          (handler as (value: typeof payload) => void)(payload);
        } catch (error) {
          queueMicrotask(() => {
            throw error;
          });
        }
      }
    },
    clear() {
      handlers.clear();
    },
  };
}
