import {
  GuideFault,
  type Activation,
  type GuidePort,
  type GuideProblem,
} from "@mrstreamer/mobile/guide/native";

/**
 * A source whose saved guide hits a transient read error stays on disk unpruned and returns its
 * error instead of an activation.
 */
type RestoredGuide =
  | { readonly subscriptionId: string; readonly activation: Activation }
  | { readonly subscriptionId: string; readonly error: GuideProblem };

export type GuideNative = GuidePort<Activation, RestoredGuide>;

/** Expo installs modules before JS starts. Lazy lookup also keeps Node service tests independent. */
export function nativeGuide(): GuideNative {
  const host: { expo?: { modules?: { Guide?: GuideNative } } } = globalThis;
  const found = host.expo?.modules?.Guide;

  if (!found) throw new GuideFault("unavailable");

  return found;
}
