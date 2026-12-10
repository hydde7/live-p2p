import type { Emitter, Unsubscribe } from '../contracts';

export interface EmitterSource<Events extends object> extends Emitter<Events> {
  emit<K extends keyof Events>(event: K, payload: Events[K]): void;
  clear(): void;
}

export function createEmitter<Events extends object>(): EmitterSource<Events> {
  const handlers = new Map<keyof Events, Set<(payload: never) => void>>();
  return {
    on(event, handler) {
      let set = handlers.get(event);
      if (!set) handlers.set(event, (set = new Set()));
      const entry = handler as (payload: never) => void;
      set.add(entry);
      const unsubscribe: Unsubscribe = () => {
        set.delete(entry);
      };
      return unsubscribe;
    },
    emit(event, payload) {
      const set = handlers.get(event);
      if (!set) return;
      for (const handler of [...set]) {
        try {
          (handler as (value: typeof payload) => void)(payload);
        } catch (error) {
          if (typeof reportError === 'function') reportError(error);
          else console.error(error);
        }
      }
    },
    clear() {
      handlers.clear();
    },
  };
}
