import { type } from "arktype";
import { store } from "../platform/store.ts";

const Row = type({
  "+": "delete",
  id: "string",
  key: "string",
  sourceId: "string",
  title: "string",
  sourceLabel: "string",
  kind: "'movie' | 'episode'",
  mediaId: "string",
  container: "string",
  state: "'queued' | 'running' | 'paused' | 'failed' | 'complete' | 'removing'",
  bytes: "number >= 0",
  total: "number >= 0",
  reason: "string",
  "year?": "number | null",
  "duration?": "number | null",
  "season?": "number",
  "episode?": "number",
  "episodeName?": "string",
  "seriesKey?": "string",
  "seriesId?": "string",
  "order?": "string[]",
  "blocked?": "boolean",
  "poster?": "string",
  "artwork?": "string",
});

export const Snapshot = type({
  rows: Row.array(),
  free: "number >= 0",
  "notifications?": "boolean",
});

export type DownloadRow = typeof Row.infer;

/** Works `make` out once for each list of rows, however many views ask about the same one. */
export function perRows<T extends object>(make: (rows: readonly DownloadRow[]) => T) {
  const made = new WeakMap<readonly DownloadRow[], T>();

  return (rows: readonly DownloadRow[]): T => {
    let known = made.get(rows);

    if (!known) {
      known = make(rows);
      made.set(rows, known);
    }

    return known;
  };
}

export type Action = "pause" | "resume" | "retry" | "cancel" | "remove" | "up" | "down";

export interface TransferPort {
  restore(): Promise<string>;
  snapshot(): Promise<string>;
  enqueue(json: string): Promise<string>;
  cacheArtwork(id: string, address: string): Promise<void>;
  command(id: string, action: Action): Promise<void>;
  path(id: string): Promise<string>;
  filePath(id: string): Promise<string>;
  blockSource(sourceId: string, blocked: boolean): Promise<void>;
}

export interface BulkTransferPort extends TransferPort {
  review(json: string): Promise<string>;
  endReview(token: string): Promise<void>;
  admit(token: string, key: string, expected: string): Promise<string>;
}

export type DownloadState = {
  readonly rows: readonly DownloadRow[];
  readonly free: number;
  readonly loading: boolean;
  readonly notifications: boolean;
  readonly error: "read" | "write" | null;
};

/**
 * Native state is authoritative. A failed read retains the last observed rows and stays retryable.
 * `onRead` hears of each read that succeeds, also one that changed nothing, before its rows show.
 * Reads and changes take turns, so every change before it has settled.
 */
export function downloadState(port: TransferPort, onRead: () => void = () => {}) {
  const state = store<DownloadState>({
    rows: [],
    free: 0,
    loading: true,
    notifications: false,
    error: null,
  });

  let serial = Promise.resolve();
  let failedAction: (() => Promise<void>) | undefined;
  let writeFailed = false;
  let failedKey: string | (() => Promise<void>) | undefined;
  let restored = false;
  /** How often native changed outside `change`, and how many of those the published rows include. */
  let changes = 0;
  let included = 0;

  function publish(next: DownloadState) {
    if (JSON.stringify(state.get()) !== JSON.stringify(next)) state.set(next);
  }

  function run(operation: () => Promise<void>) {
    const next = serial.then(operation);
    serial = next.catch(() => {});

    return next;
  }

  async function read(restore: boolean) {
    // A change during the read can be missing from its answer.
    const before = changes;

    try {
      const parsed = Snapshot(
        JSON.parse(await (restore && !restored ? port.restore() : port.snapshot())),
      );

      if (parsed instanceof type.errors) throw new Error("snapshot");

      if (restore) restored = true;
      included = before;
      onRead();
      publish({
        ...parsed,
        notifications: parsed.notifications ?? false,
        loading: false,
        error: writeFailed ? "write" : null,
      });
    } catch {
      state.set((old) => ({ ...old, loading: false, error: "read" }));
    }
  }

  function change(
    operation: () => Promise<void>,
    key: string | (() => Promise<void>) = operation,
    retry?: () => Promise<void>,
  ) {
    return run(async () => {
      try {
        await operation();

        if (!failedAction || failedKey === key) {
          failedAction = undefined;
          failedKey = undefined;
          writeFailed = false;
        }
      } catch {
        failedAction = retry ?? (() => change(operation, key));
        failedKey = key;
        writeFailed = true;
        state.set((old) => ({ ...old, error: "write" }));

        return;
      }

      await read(false);
    });
  }

  return {
    state,
    retry: () => (failedAction ? failedAction() : run(() => read(true))),
    refresh: (restore = false) => run(() => read(restore)),
    change,
    /** Says native may have changed outside `change`, once its answer is in. */
    changed: () => void changes++,
    /** Whether such a change is still to be read, as after a refresh that failed. */
    stale: () => included < changes,
  };
}
