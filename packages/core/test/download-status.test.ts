import type { Download, DownloadStatus } from "@mrstreamer/contracts/downloads";
import { expect, it } from "vitest";
import { downloadSentences } from "../src/downloads/status.ts";
import { t } from "../src/i18n.ts";

const { describeFailure, statusLine } = downloadSentences({
  t,
  describeError: (error) => `app: ${error.kind}`,
  waitingWhile: (params) => t("Waiting while {subscription} plays", params),
  receivedOf: (params) => t("{received} of {size}", params),
  freeSpace: (params) => t("Disk full. Free {size}, then retry.", params),
  restarted: () => "restarted here",
  missing: () => "missing here",
});

const download = (status: DownloadStatus, over: Partial<Download> = {}): Download => ({
  id: "d1",
  title: { kind: "movie", id: "m1" },
  subscription: { id: "s1", name: "Home IPTV" },
  name: "Paper Harbor",
  episodeName: null,
  year: null,
  duration: null,
  originalLanguage: null,
  posterUrl: null,
  wideUrl: null,
  size: null,
  status,
  progress: null,
  series: null,
  ...over,
});

const line = (status: DownloadStatus) => statusLine(download(status));

it("says how far a transfer is, its time left and that it started again", () => {
  const status = { kind: "transferring", size: 1_000_000_000, rate: 1_000_000 } as const;

  // 99.9% done still reads 99%, and a few seconds left as a minute.
  expect(line({ ...status, received: 999_000_000, restarted: true })).toBe(
    "99% · 999 MB of 1 GB · 1 min left · restarted here",
  );
  expect(line({ ...status, received: 250_000_000, rate: null, restarted: false })).toBe(
    "25% · 250 MB of 1 GB",
  );
});

it("leaves out what a transfer or a pause doesn't know yet", () => {
  const status = { kind: "transferring", size: null, rate: 5, restarted: true } as const;

  expect(line({ ...status, received: 0 })).toBe("Starting");
  expect(line({ ...status, received: 5_000_000 })).toBe("5 MB");
  expect(line({ kind: "paused", received: 0, size: 9 })).toBe("Paused");
  expect(line({ kind: "paused", received: 5_000_000, size: null })).toBe("Paused · 5 MB");
});

it("names the subscription a download waits for, while it is saved", () => {
  expect(line({ kind: "waiting" })).toBe("Waiting while Home IPTV plays");
  expect(statusLine(download({ kind: "waiting" }, { subscription: null }))).toBe(
    "Waiting for playback",
  );
});

it("says why a download stopped, with the app's own words for its errors", () => {
  expect(describeFailure({ kind: "disk-full", needed: 5_000_000 })).toBe(
    "Disk full. Free 5 MB, then retry.",
  );
  expect(describeFailure({ kind: "disk-full", needed: null })).toBe(
    "Disk full. Free some space, then retry.",
  );
  expect(
    line({ kind: "failed", failure: { kind: "app", error: { kind: "no-subscription" } } }),
  ).toBe("app: no-subscription");
  expect(line({ kind: "missing" })).toBe("missing here");
});
