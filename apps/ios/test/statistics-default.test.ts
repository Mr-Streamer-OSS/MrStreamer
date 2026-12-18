import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { File, Paths, native } from "./native-files.ts";
import { Analytics } from "../src/telemetry/analytics.ts";
import { readAnalyticsRecord } from "../src/telemetry/storage.ts";
import { writeJson, removeJson } from "../src/files.ts";
import type { AnalyticsRecord, CaptureEvent } from "../src/telemetry/model.ts";

vi.mock("expo-file-system", () => import("./native-files.ts"));

const sent: CaptureEvent[] = [];

const record = (choice: AnalyticsRecord["choice"]): AnalyticsRecord => ({
  format: 1,
  choice,
  installationId: null,
  lastDay: null,
  pending: [],
  unfinished: null,
});

let sequence = 0;

function launch(configured = true) {
  return new Analytics({
    store: { load: readAnalyticsRecord, save: (value) => writeJson("analytics.json", value) },
    transport: configured
      ? {
          kind: "local",
          send: async (event) => {
            sent.push(event);

            return "accepted" as const;
          },
        }
      : null,
    // Saved events must pass the numeric build check on the next launch.
    build: { app_version: "0.1.0", app_build: "1", os: "ios" },
    monotonic: () => performance.now(),
    uuid: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  });
}

beforeEach(() => {
  sent.length = 0;
  sequence = 0;
  removeJson("analytics.json");
});

afterEach(() => {
  native.sync = null;
  vi.restoreAllMocks();
  removeJson("analytics.json");
  vi.useRealTimers();
});

it("enables only a new install, saves the default and honors an opt-out across launch", async () => {
  const app = launch();
  expect(app.settings.get()).toEqual({ enabled: true, transport: "local" });
  expect(readAnalyticsRecord()).toMatchObject({ choice: "on" });
  app.setForeground(true);
  await vi.waitFor(() =>
    expect(sent.map((event) => event.event)).toEqual(["installation_observed", "app_active_day"]),
  );
  app.configure(false);
  app.setForeground(false);
  expect(readAnalyticsRecord()).toMatchObject({ choice: "off", pending: [], unfinished: null });
  const next = launch();
  expect(next.settings.get().enabled).toBe(false);
  next.noteAction("search_used");
  expect(sent).toHaveLength(2);
});

it.each(["on", "off", null] as const)("preserves the saved %s choice", (choice) => {
  writeJson("analytics.json", record(choice));
  expect(launch().settings.get().enabled).toBe(choice === "on");
  expect(readAnalyticsRecord()).toMatchObject({ choice });
});

it.each(["{broken", "null", JSON.stringify({ format: 99 })])(
  "fails closed without replacing corrupt storage: %s",
  (text) => {
    const file = new File(Paths.document, "analytics.json");
    file.writeSync(text);
    const app = launch();
    expect(app.settings.get()).toEqual({ enabled: false, transport: "unavailable" });
    app.noteAction("search_used");
    expect(file.textSync()).toBe(text);
    expect(sent).toEqual([]);
  },
);

it("does not fall back from unreadable saved Off to a pending On", () => {
  writeJson("analytics.json", record("off"));
  new File(Paths.document, "analytics.json.next").writeSync(JSON.stringify(record("on")));
  native.sync = (operation, path) => {
    if (operation === "text" && path.endsWith("/analytics.json")) throw new Error("unreadable");
  };

  expect(launch().settings.get()).toEqual({ enabled: false, transport: "unavailable" });
  native.sync = null;
  expect(readAnalyticsRecord()).toMatchObject({ choice: "off" });
});

it("honors a saved Off left by an interrupted write", () => {
  new File(Paths.document, "analytics.json.next").writeSync(JSON.stringify(record("off")));
  expect(launch().settings.get().enabled).toBe(false);
});

it.each(["move", "move-after-delete"] as const)(
  "keeps a staged opt-out and discards queued events when %s fails",
  (failure) => {
    const before = launch();
    before.setForeground(true);

    try {
      expect(sent).toHaveLength(1);
      expect(readAnalyticsRecord()).toMatchObject({
        choice: "on",
        pending: [{ attempts: 1 }, { attempts: 0 }],
      });
      native.sync = (operation) => {
        if (operation === failure) throw new Error("interrupted");
      };

      expect(before.configure(false)).toEqual({ enabled: false, transport: "unavailable" });
    } finally {
      native.sync = null;
      before.setForeground(false);
    }

    const after = launch();
    after.setForeground(true);

    try {
      expect(after.choice).toBe("off");
      expect(readAnalyticsRecord()).toMatchObject({ choice: "off", pending: [], unfinished: null });
      expect(after.configure(true).enabled).toBe(true);
      expect(sent).toHaveLength(1);
      after.noteAction("search_used");
      expect(sent.map((event) => event.event)).toEqual(["installation_observed", "search_used"]);
    } finally {
      after.configure(false);
      after.setForeground(false);
    }
  },
);

it("does not restore withdrawn work when the viewer enables sharing after a failed opt-out", () => {
  const app = launch();
  app.setForeground(true);

  try {
    native.sync = (operation) => {
      if (operation === "write") throw new Error("unwritable");
    };

    expect(app.configure(false).enabled).toBe(false);
    native.sync = null;
    expect(app.configure(true).enabled).toBe(true);
    expect(sent).toHaveLength(1);
    expect(readAnalyticsRecord()).toMatchObject({ pending: [], unfinished: null });
  } finally {
    app.setForeground(false);
  }
});

it("keeps the withdrawal if saving a later opt-in also fails", () => {
  writeJson("analytics.json", record("on"));
  new File(Paths.document, "analytics.json.next").writeSync(JSON.stringify(record("off")));
  const app = launch();
  native.sync = (operation) => {
    if (operation === "move") throw new Error("interrupted");
  };

  expect(app.configure(true).transport).toBe("unavailable");
  native.sync = null;
  expect(launch().choice).toBe("off");
});

it("keeps a staged withdrawal through two failed changes in the same session", () => {
  const app = launch();
  let writes = 0;
  native.sync = (operation) => {
    if (operation === "write") writes++;

    if (operation === "move") throw new Error("interrupted");
  };

  expect(app.configure(false).transport).toBe("unavailable");
  expect(app.configure(true).transport).toBe("unavailable");
  native.sync = null;
  expect(writes).toBe(1);
  expect(launch().choice).toBe("off");
});

it("keeps a saved Off when an interrupted write stages On", () => {
  writeJson("analytics.json", record("off"));
  new File(Paths.document, "analytics.json.next").writeSync(JSON.stringify(record("on")));
  expect(launch().choice).toBe("off");
});

it("does not opt in after a failed move deletes the previous Off", () => {
  writeJson("analytics.json", record("off"));
  const app = launch();
  native.sync = (operation) => {
    if (operation === "move-after-delete") throw new Error("interrupted");
  };

  expect(app.configure(true).transport).toBe("unavailable");
  native.sync = null;
  expect(launch().settings.get().enabled).toBe(false);
});

it.each(["", "{broken"])(
  "only replaces torn staging data on an explicit Off retry (%j)",
  (text) => {
    writeJson("analytics.json", record("on"));
    const pending = new File(Paths.document, "analytics.json.next");
    pending.writeSync(text);
    const app = launch();
    expect(app.settings.get()).toEqual({ enabled: false, transport: "unavailable" });
    expect(app.configure(true).transport).toBe("unavailable");
    expect(pending.textSync()).toBe(text);
    expect(JSON.parse(new File(Paths.document, "analytics.json").textSync())).toEqual(record("on"));
    expect(app.configure(false)).toEqual({ enabled: false, transport: "local" });
    expect(launch().choice).toBe("off");
  },
);

it("never overwrites inaccessible staging data, even when retrying Off", () => {
  writeJson("analytics.json", record("on"));
  const pending = new File(Paths.document, "analytics.json.next");
  pending.writeSync(JSON.stringify(record("off")));
  native.sync = (op, path) => {
    if (op === "text" && path.endsWith(".next")) throw new Error("locked");
  };

  const app = launch();
  expect(app.settings.get().transport).toBe("unavailable");
  expect(app.configure(false).transport).toBe("unavailable");
  native.sync = null;
  expect(pending.textSync()).toBe(JSON.stringify(record("off")));
  expect(app.configure(false).transport).toBe("local");
  expect(launch().choice).toBe("off");
});

it("does not resume a stale queue after an opt-out during a read failure", () => {
  const before = launch();
  before.setForeground(true);
  const queued = readAnalyticsRecord();
  before.configure(false);
  before.setForeground(false);
  writeJson("analytics.json", queued);
  native.sync = (op) => {
    if (op === "text") throw new Error("locked");
  };

  const after = launch();
  expect(after.configure(false).transport).toBe("unavailable");
  native.sync = null;
  expect(after.configure(true).enabled).toBe(true);
  expect(readAnalyticsRecord()).toMatchObject({ choice: "on", pending: [] });
  expect(sent).toHaveLength(1);
});

it("disables collection if the initial default cannot be saved", () => {
  native.sync = (operation) => {
    if (operation === "write") throw new Error("unwritable");
  };

  const app = launch();
  expect(app.settings.get()).toEqual({ enabled: false, transport: "unavailable" });
  app.noteAction("search_used");
  expect(sent).toEqual([]);
});

it("saves the new default without creating events in an unconfigured build", () => {
  const app = launch(false);
  app.setForeground(true);
  app.noteAction("search_used");
  app.setForeground(false);
  expect(app.settings.get()).toEqual({ enabled: true, transport: "unconfigured" });
  expect(readAnalyticsRecord()).toEqual(record("on"));
  expect(sent).toEqual([]);
});

it("does not treat an inaccessible primary file as absent when exists reports false", () => {
  writeJson("analytics.json", record("off"));
  new File(Paths.document, "analytics.json.next").writeSync(JSON.stringify(record("on")));
  vi.spyOn(File.prototype, "exists", "get").mockReturnValue(false);
  native.sync = (operation, path) => {
    if (operation === "text" && path.endsWith("/analytics.json")) throw new Error("unreadable");
  };

  expect(launch().settings.get()).toEqual({ enabled: false, transport: "unavailable" });
  expect(sent).toEqual([]);
});

it("fails closed if the documents directory cannot be listed", () => {
  vi.spyOn(Paths.document, "list").mockImplementation(() => {
    throw new Error("unreadable");
  });
  expect(launch().settings.get()).toEqual({ enabled: false, transport: "unavailable" });
  expect(sent).toEqual([]);
});
