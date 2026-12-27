import type { Store } from "@mrstreamer/mobile/store";
import { useSyncExternalStore } from "react";

export { store, type Store } from "@mrstreamer/mobile/store";

/** The store's value, rendering again when it changes. */
export function useStore<S>(source: Store<S>): S {
  return useSyncExternalStore(source.subscribe, source.get);
}
