import { expect, it, vi } from "vitest";
import { downloadState, type DownloadRow, type TransferPort } from "../src/downloads/state.ts";

/** A native port whose restore and snapshot both answer with `read`. */
function port(read: () => Promise<string>): TransferPort {
  return {
    restore: read,
    snapshot: read,
    enqueue: vi.fn(),
    cacheArtwork: vi.fn(),
    command: vi.fn(),
    path: vi.fn(),
    filePath: vi.fn(),
    blockSource: vi.fn(),
  };
}

it("keeps the last queue after a failed read and allows a retry", async () => {
  let broken = false;
  const snapshot = { rows: [], free: 123 };

  const read = async () => {
    if (broken) throw new Error("read");

    return JSON.stringify(snapshot);
  };

  const model = downloadState(port(read));
  await model.refresh(true);
  expect(model.state.get()).toMatchObject({ free: 123, error: null, loading: false });
  broken = true;
  await model.refresh();
  expect(model.state.get()).toMatchObject({ free: 123, error: "read" });
  broken = false;
  await model.refresh();
  expect(model.state.get().error).toBeNull();
});

it("reports a failed command and never publishes a successful save", async () => {
  const read = vi.fn(async () => JSON.stringify({ rows: [], free: 123 }));

  const model = downloadState(port(read));
  await model.refresh();
  read.mockClear();
  await model.change(async () => {
    throw new Error("write");
  });
  expect(model.state.get().error).toBe("write");
  expect(read).not.toHaveBeenCalled();
});

it("rejects a damaged native snapshot rather than claiming an empty queue", async () => {
  const read = async () => JSON.stringify({ rows: [{ state: "complete" }], free: 0 });

  const model = downloadState(port(read));
  await model.refresh(true);
  expect(model.state.get().error).toBe("read");
});

it("keeps optional title facts and accepts ledgers created before facts were saved", async () => {
  const old = {
    id: "old",
    key: "old",
    sourceId: "source",
    title: "Title",
    sourceLabel: "Source",
    kind: "movie",
    mediaId: "one",
    container: "mkv",
    state: "queued",
    bytes: 0,
    total: 0,
    reason: "",
  };

  const facts = {
    ...old,
    id: "new",
    year: 2026,
    duration: 2700,
    season: 2,
    episode: 3,
    episodeName: "Crossing",
  };

  const read = async () => JSON.stringify({ rows: [old, facts], free: 10 });

  const model = downloadState(port(read));
  await model.refresh();
  expect(model.state.get().error).toBeNull();
  expect(model.state.get().rows).toEqual([old, facts]);
});

it("keeps mutation failure across polls, retries the action and avoids unchanged publications", async () => {
  const model = downloadState(port(async () => JSON.stringify({ rows: [], free: 10 })));
  await model.refresh();
  const listener = vi.fn();
  const unsubscribe = model.state.subscribe(listener);
  await model.refresh();
  expect(listener).not.toHaveBeenCalled();
  let broken = true;

  const operation = vi.fn(async () => {
    if (broken) throw new Error("write");
  });

  await model.change(operation);
  await model.refresh();
  expect(model.state.get().error).toBe("write");
  await model.change(async () => {});
  expect(model.state.get().error).toBe("write");
  broken = false;
  await model.retry();
  expect(operation).toHaveBeenCalledTimes(2);
  expect(model.state.get().error).toBeNull();
  unsubscribe();
});

it("accepts the row shape written by native add without exposing native authority", async () => {
  const row = {
    id: "id",
    key: "key",
    sourceId: "source",
    sourceLabel: "Source",
    title: "Title",
    kind: "movie",
    mediaId: "one",
    container: "mkv",
    state: "queued",
    bytes: 0,
    total: 0,
    reason: "",
    blocked: false,
    binding: "native-only",
    attempt: "native-only",
    etag: "native-only",
    modified: "native-only",
  };

  const model = downloadState(port(async () => JSON.stringify({ rows: [row], free: 10 })));
  await model.refresh();
  expect(model.state.get().error).toBeNull();
  expect(model.state.get().rows[0]).not.toHaveProperty("binding");
  expect(model.state.get().rows[0]).not.toHaveProperty("attempt");
});

it("restores process authority once and uses snapshots for later read retries", async () => {
  const native = port(async () => JSON.stringify({ rows: [], free: 1 }));
  const restore = vi.spyOn(native, "restore");
  const snapshot = vi.spyOn(native, "snapshot");
  const model = downloadState(native);
  await model.refresh(true);
  await model.refresh(true);
  await model.retry();
  expect(restore).toHaveBeenCalledOnce();
  expect(snapshot).toHaveBeenCalledTimes(2);
});

it("is behind a change of native's until a read that began after it succeeds", async () => {
  const answers: PromiseWithResolvers<string>[] = [];

  const model = downloadState(
    port(() => {
      const answer = Promise.withResolvers<string>();
      answers.push(answer);

      return answer.promise;
    }),
  );

  const saved = JSON.stringify({ rows: [], free: 1 });

  const refresh = async (settle: (answer: PromiseWithResolvers<string>) => void) => {
    const count = answers.length;
    const read = model.refresh();
    await vi.waitFor(() => expect(answers).toHaveLength(count + 1));
    settle(answers.at(-1)!);
    await read;
  };

  expect(model.stale()).toBe(false);
  model.changed();
  expect(model.stale()).toBe(true);
  await refresh((answer) => {
    // Native changes again while this read is under way, so its answer can miss that.
    model.changed();
    answer.resolve(saved);
  });
  expect(model.stale()).toBe(true);
  await refresh((answer) => answer.reject(new Error("read")));
  expect(model.stale()).toBe(true);
  await refresh((answer) => answer.resolve(saved));
  expect(model.stale()).toBe(false);
});

/** An episode with every field a row can have. */
const full = {
  id: "a",
  key: "a",
  sourceId: "source",
  title: "Title",
  sourceLabel: "Source",
  kind: "episode",
  mediaId: "one",
  container: "mkv",
  state: "queued",
  bytes: 0,
  total: 100,
  reason: "",
  year: 2026,
  duration: 2700,
  season: 1,
  episode: 1,
  episodeName: "Crossing",
  seriesKey: "series",
  seriesId: "7",
  order: ["one", "two"],
  blocked: false,
  poster: "https://pictures.invalid/a.jpg",
  artwork: "file:a.jpg",
} satisfies Required<DownloadRow>;

/** A state that has read `rows`, and reads each list given to `read`. */
async function reading(rows: DownloadRow[]) {
  let snapshot = { rows, free: 10 };
  const model = downloadState(port(async () => JSON.stringify(snapshot)));
  await model.refresh();

  return {
    first: model.state.get().rows,
    async read(next: DownloadRow[], free = 10) {
      snapshot = { rows: next, free };
      await model.refresh();
      expect(model.state.get()).toMatchObject(snapshot);

      return model.state.get().rows;
    },
  };
}

const [a, b, c] = ["a", "b", "c"].map((id) => ({ ...full, id })) as [
  DownloadRow,
  DownloadRow,
  DownloadRow,
];

it("keeps each row that reads the same as the object it was, in a list that is new once any changed", async () => {
  const { first, read } = await reading([a, b, c]);
  const moved = await read([a, { ...b, bytes: 40 }, c]);
  expect(moved).not.toBe(first);
  expect(moved[0]).toBe(first[0]);
  expect(moved[1]).not.toBe(first[1]);
  expect(moved[2]).toBe(first[2]);
});

it("keeps the list itself while only the free space changes", async () => {
  const { first, read } = await reading([a, b, c]);
  expect(await read([a, b, c], 5)).toBe(first);
});

it("lists rows anew when one comes, goes or moves, each still the object it was", async () => {
  const { first, read } = await reading([a, b]);
  const swapped = await read([b, a]);
  expect(swapped).not.toBe(first);
  expect(swapped[0]).toBe(first[1]);
  expect(swapped[1]).toBe(first[0]);
  const added = await read([b, a, c]);
  expect(added.slice(0, 2)).toEqual(swapped);
  expect(added[0]).toBe(swapped[0]);
  const removed = await read([b, a]);
  expect(removed).toHaveLength(2);
  expect(removed[1]).toBe(first[0]);
});

/** Another value for every field but the id, which makes it another row. */
const changed = {
  key: "b",
  sourceId: "other",
  title: "Other title",
  sourceLabel: "Other source",
  kind: "movie",
  mediaId: "two",
  container: "mp4",
  state: "paused",
  bytes: 1,
  total: 101,
  reason: "changed",
  year: 2025,
  duration: null,
  season: 2,
  episode: 2,
  episodeName: "Return",
  seriesKey: "other",
  seriesId: "8",
  order: ["one", "three"],
  blocked: true,
  poster: "https://pictures.invalid/b.jpg",
  artwork: "file:b.jpg",
} satisfies Omit<Required<DownloadRow>, "id">;

it.each(Object.entries(changed))("shows a row whose %s alone changed", async (field, value) => {
  const next = { ...full, [field]: value };
  const { read } = await reading([full, b]);
  expect((await read([next, b]))[0]).toEqual(next);
});

it("shows a picture and a series order that come and go", async () => {
  const { artwork, order, ...bare } = full;
  const { read } = await reading([bare]);
  expect(await read([{ ...bare, artwork }])).toEqual([{ ...bare, artwork }]);
  expect(await read([{ ...bare, order }])).toEqual([{ ...bare, order }]);
  expect(await read([{ ...bare, order: [...order, "three"] }])).toEqual([
    { ...bare, order: [...order, "three"] },
  ]);
  expect(await read([bare])).toEqual([bare]);
});
