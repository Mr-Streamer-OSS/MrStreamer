import type { Store } from "@mrstreamer/mobile/store";
import { useSyncExternalStore } from "react";

export { store, type Store } from "@mrstreamer/mobile/store";

/** The store's value, rendering again when it changes. */
export function useStore<S>(source: Store<S>): S {
  return useSyncExternalStore(source.subscribe, source.get);
}

/** What `select` takes from the store's value, rendering again only when that changes. */
export function useSelected<S, T>(source: Store<S>, select: (state: S) => T): T {
  return useSyncExternalStore(source.subscribe, () => select(source.get()));
}

/** Whether `state` has every field of `change` already, so setting them would change nothing. */
export const holds = <S extends object>(state: S, change: Partial<S>) =>
  (Object.keys(change) as (keyof S)[]).every((key) => Object.is(state[key], change[key]));
