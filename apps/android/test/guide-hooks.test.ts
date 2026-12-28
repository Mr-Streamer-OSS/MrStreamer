// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { Window } from "happy-dom";
import { expect, it, vi } from "vitest";

// Android has no DOM types or renderer dependency; Vitest shares the desktop React install.
const { document } = new Window();
const REACT_DOM = "react-dom/client";

const { createRoot } = (await import(REACT_DOM)) as {
  createRoot(container: ReturnType<typeof document.createElement>): {
    render(node: ReactNode): void;
    unmount(): void;
  };
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const service = vi.hoisted(() => ({
  schedule: vi.fn(),
  programmeAt: vi.fn(),
  start: vi.fn(async () => {}),
}));

const awake = await vi.hoisted(async () => {
  const { store } = await import("../src/platform/store.ts");
  const told = store(true);
  let value = true;

  return {
    get: () => value,
    subscribe: told.subscribe,
    /** Changes `get` alone, as a read finds it before React hears of it. */
    setUntold(next: boolean) {
      value = next;
    },
    set(next: boolean) {
      value = next;
      told.set(next);
    },
  };
});

vi.mock("../src/bootstrap/sources.ts", () => ({ sources: {} }));

vi.mock("../src/guide/runtime.ts", () => ({ startGuide: service.start }));

vi.mock("../src/guide/guide-sources.ts", () => ({ guides: {} }));

vi.mock("../src/guide/guide.ts", () => ({
  guide: {
    ...service,
    awake,
    listingRevision: { subscribe: () => () => {}, get: () => 0 },
    withdrawals: { subscribe: () => () => {} },
    withdrawn: () => 0,
    programmeStatus: () => null,
  },
}));

import { useProgramme, useSchedule } from "../src/guide/hooks.ts";

// A component displays each hook's public state, with its public retry wired to a button.
it("keeps shown schedule rows on failure and makes the read retryable", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const day = { from: 1, until: 2 };
  service.schedule.mockResolvedValue({ programmes: [{ title: "News" }], cursor: null });

  function Schedule() {
    const read = useSchedule("source:1", day);

    return createElement(
      "button",
      { onClick: read.retry },
      `${read.failed ? "Failed" : "Ready"}: ${read.programmes.map((p) => p.title).join()}`,
    );
  }

  try {
    await act(async () => root.render(createElement(Schedule)));
    expect(container.textContent).toBe("Ready: News");
    service.schedule.mockRejectedValue(new Error("disk"));
    await act(async () => container.querySelector("button")!.click());
    expect(container.textContent).toBe("Failed: News");
    service.schedule.mockResolvedValue({ programmes: [{ title: "Updated" }], cursor: null });
    await act(async () => container.querySelector("button")!.click());
    expect(container.textContent).toBe("Ready: Updated");
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows unknown programme reads as failed and retries rather than declaring absence", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  service.programmeAt.mockResolvedValue(undefined);

  function Programme() {
    const read = useProgramme("source:1", 1);

    return createElement(
      "button",
      { onClick: read.retry },
      read.failed ? "Failed" : (read.value?.title ?? "Absent"),
    );
  }

  try {
    await act(async () => root.render(createElement(Programme)));
    expect(container.textContent).toBe("Failed");
    service.programmeAt.mockResolvedValue({ title: "News" });
    await act(async () => container.querySelector("button")!.click());
    expect(container.textContent).toBe("News");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps a programme failure visible during retry until the replacement read settles", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let finish!: (value: { title: string }) => void;
  service.programmeAt.mockRejectedValueOnce(new Error("disk"));

  function Programme() {
    const read = useProgramme("source:1", 1);

    return createElement(
      "button",
      { onClick: read.retry },
      read.failed ? "Failed" : read.pending ? "Loading" : (read.value?.title ?? "Absent"),
    );
  }

  try {
    await act(async () => root.render(createElement(Programme)));
    expect(container.textContent).toBe("Failed");
    service.programmeAt.mockReturnValueOnce(
      new Promise<{ title: string }>((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(container.textContent).toBe("Failed");
    await act(async () => finish({ title: "News" }));
    expect(container.textContent).toBe("News");
  } finally {
    await act(async () => root.unmount());
  }
});

it("ignores an older programme response after the selected programme fails", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let finish!: (value: { title: string }) => void;
  service.programmeAt.mockReturnValueOnce(
    new Promise<{ title: string }>((resolve) => {
      finish = resolve;
    }),
  );

  function Programme({ start }: { start: number }) {
    const read = useProgramme("source:1", start);

    return createElement(
      "span",
      null,
      read.failed ? "Failed" : read.pending ? "Loading" : (read.value?.title ?? "Absent"),
    );
  }

  try {
    await act(async () => root.render(createElement(Programme, { start: 1 })));
    expect(container.textContent).toBe("Loading");
    service.programmeAt.mockRejectedValueOnce(new Error("disk"));
    await act(async () => root.render(createElement(Programme, { start: 2 })));
    expect(container.textContent).toBe("Failed");
    await act(async () => finish({ title: "Old news" }));
    expect(container.textContent).toBe("Failed");
    service.programmeAt.mockResolvedValueOnce({ title: "New news" });
    await act(async () => root.render(createElement(Programme, { start: 3 })));
    expect(container.textContent).toBe("New news");
  } finally {
    await act(async () => root.unmount());
  }
});

it("defers guide startup while its screen previews and resumes on exit", async () => {
  const { enterPreview, exitPreview } = await import("../src/preview/session.ts");
  const { useGuideStart } = await import("../src/guide/hooks.ts");
  const container = document.createElement("div");
  const root = createRoot(container);

  function Screen() {
    useGuideStart();

    return null;
  }

  service.start.mockClear();
  enterPreview();

  try {
    await act(async () => root.render(createElement(Screen)));
    expect(service.start).not.toHaveBeenCalled();
    await act(async () => exitPreview());
    expect(service.start).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    exitPreview();
  }
});

it.each(["answer", "fail"] as const)(
  "shows nothing of reads that %s in the background before a render follows it",
  async (settle) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const day = { from: 1, until: 2 };
    const page = Promise.withResolvers<{ programmes: []; cursor: null }>();
    const programme = Promise.withResolvers<null>();
    service.schedule.mockReset().mockReturnValueOnce(page.promise);
    service.programmeAt.mockReset().mockReturnValueOnce(programme.promise);
    let retry = () => {};

    function Screen() {
      const schedule = useSchedule("source:1", day);
      const read = useProgramme("source:1", 1);
      retry = schedule.retry;

      return createElement(
        "p",
        null,
        schedule.loading ? "Loading" : schedule.failed ? "Failed" : "Empty",
        read.pending ? " Loading" : read.failed ? " Failed" : " Absent",
      );
    }

    try {
      await act(async () => root.render(createElement(Screen)));
      await act(async () => {
        awake.setUntold(false);

        if (settle === "answer") {
          page.resolve({ programmes: [], cursor: null });
          programme.resolve(null);
        } else {
          page.reject(new Error("disk"));
          programme.reject(new Error("disk"));
        }

        for (let n = 0; n < 10; n++) await Promise.resolve();
        retry();
      });
      await act(async () => awake.set(false));
      expect(container.textContent).toBe("Loading Loading");
      expect(service.schedule).toHaveBeenCalledTimes(1);
    } finally {
      awake.set(true);
      await act(async () => root.unmount());
    }
  },
);

it("stops reading in the background and shows no empty day or failure for the read it overtook", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const day = { from: 1, until: 2 };
  let overtake!: (page: { programmes: { title: string }[]; cursor: null }) => void;
  let lose!: (value: undefined) => void;
  service.schedule.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      overtake = resolve;
    }),
  );
  service.programmeAt.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      lose = resolve;
    }),
  );

  function Screen() {
    const schedule = useSchedule("source:1", day);
    const programme = useProgramme("source:1", 1);

    return createElement(
      "p",
      null,
      schedule.loading ? "Loading" : `Day: ${schedule.programmes.map((p) => p.title).join()}`,
      programme.failed ? " Failed" : programme.pending ? " Loading" : ` ${programme.value?.title}`,
    );
  }

  try {
    await act(async () => root.render(createElement(Screen)));
    await act(async () => awake.set(false));
    // What guide.ts answers for a read the background overtook.
    await act(async () => {
      overtake({ programmes: [], cursor: null });
      lose(undefined);
    });
    expect(container.textContent).toBe("Loading Loading");
    expect(service.schedule).toHaveBeenCalledTimes(1);
    service.schedule.mockResolvedValue({ programmes: [{ title: "News" }], cursor: null });
    service.programmeAt.mockResolvedValue({ title: "News" });
    await act(async () => awake.set(true));
    expect(container.textContent).toBe("Day: News News");
    // Rows shown stay through the background, unread until the return.
    await act(async () => awake.set(false));
    expect(container.textContent).toBe("Day: News News");
    expect(service.schedule).toHaveBeenCalledTimes(2);
  } finally {
    awake.set(true);
    await act(async () => root.unmount());
  }
});
