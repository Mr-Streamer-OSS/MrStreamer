import { requireNativeModule } from "expo";
import type {
  Activation as SharedActivation,
  GuidePort,
  GuideProblem,
} from "@mrstreamer/mobile/guide/native";

/** Android's activation also says why a saved guide couldn't be read. */
export interface Activation extends SharedActivation {
  readonly error?: GuideProblem | null;
}

export type GuideNative = GuidePort<
  Activation,
  { readonly subscriptionId: string; readonly activation: Activation }
>;

/** Expo installs modules before JS starts. Lazy lookup also keeps Node service tests independent. */
export function nativeGuide(): GuideNative {
  const raw = requireNativeModule<
    Omit<GuideNative, "prepare" | "query"> & {
      prepareRequest(args: {
        lease: string;
        job: string;
        url: string;
        headers: Readonly<Record<string, string>>;
        login: readonly string[];
        uncertain: readonly string[];
        now: number;
        from: number;
        until: number;
      }): ReturnType<GuideNative["prepare"]>;
      queryRequest(args: {
        lease: string;
        generation: string;
        job: string;
        ids: readonly string[];
        at: number;
        mode: "listing" | "day" | "detail";
        from: number;
        until: number;
        after: number;
      }): ReturnType<GuideNative["query"]>;
    }
  >("Guide");

  return {
    restore: (ids, kept) => raw.restore(ids, kept),
    attach: (id, revision) => raw.attach(id, revision),
    revoke: (id) => raw.revoke(id),
    forget: (id) => raw.forget(id),
    begin: (lease, job) => raw.begin(lease, job),
    cancel: (job) => raw.cancel(job),
    publish: (lease, job, candidate) => raw.publish(lease, job, candidate),
    current: (lease, generation, job, at) => raw.current(lease, generation, job, at),
    search: (lease, generation, job, ids, words, at, limit) =>
      raw.search(lease, generation, job, ids, words, at, limit),
    addListener: (event, listener) => raw.addListener?.(event, listener) ?? { remove() {} },
    prepare: (lease, job, url, headers, login, uncertain, now, from, until) =>
      raw.prepareRequest({ lease, job, url, headers, login, uncertain, now, from, until }),
    query: (lease, generation, job, ids, at, mode, from, until, after) =>
      raw.queryRequest({ lease, generation, job, ids, at, mode, from, until, after }),
  };
}
