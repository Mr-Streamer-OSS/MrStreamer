import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import {
  NEXT_EPISODE_ACTION,
  TITLE_TEXT,
} from "../.cursor/skills/verify-mrstreamer/scripts/next-episode.ts";
import { resumePlaceSeconds } from "../.cursor/skills/verify-mrstreamer/scripts/recordings.ts";

describe("next-episode held Instant assertions", () => {
  function evaluateInDom(html: string, expression: string, coerce: "boolean"): boolean;
  function evaluateInDom(html: string, expression: string, coerce: "string"): string;
  function evaluateInDom(
    html: string,
    expression: string,
    coerce: "boolean" | "string",
  ): boolean | string {
    const window = new Window();
    window.document.body.innerHTML = html;

    try {
      const fn = new Function("document", `return (${expression});`);
      const value = fn(window.document);

      return coerce === "boolean" ? Boolean(value) : String(value);
    } finally {
      window.close();
    }
  }

  it("ignores Settings labels and fails when the title view has no Next episode button", () => {
    const html = `
      <div data-view="title">
        <span>Finished S1 E1</span>
        <span>Next episode</span>
        <button>Play now</button>
        <button>Cancel</button>
      </div>
      <div data-view="settings">
        <label>Next episode</label>
        <button role="checkbox" aria-label="Next episode">Next episode</button>
        <label>Next episode delay</label>
      </div>
    `;

    expect(evaluateInDom(html, NEXT_EPISODE_ACTION, "boolean")).toBe(false);
    expect(evaluateInDom(html, TITLE_TEXT, "string")).not.toContain("Next episode delay");
  });

  it("matches the Next episode action button inside the title view while Settings is open", () => {
    const html = `
      <div data-view="title">
        <span>Finished S1 E1</span>
        <button><svg></svg>Next episode</button>
        <button>Cancel</button>
      </div>
      <div data-view="settings">
        <label>Next episode</label>
        <button role="checkbox" aria-label="Next episode"></button>
      </div>
    `;

    expect(evaluateInDom(html, NEXT_EPISODE_ACTION, "boolean")).toBe(true);
    expect(evaluateInDom(html, TITLE_TEXT, "string")).toContain("Finished S1 E1");
  });
});

describe("resumePlaceSeconds", () => {
  it("parses second, minute and hour resume formats and ignores wall-clock timestamps", () => {
    expect(resumePlaceSeconds("TEST | H.264 + AAC\nRecorded · at 25 s\nResume")).toBe(25);
    expect(resumePlaceSeconds("TEST | H.264 + AAC\nRecorded · at 1 min\nResume")).toBe(60);
    expect(resumePlaceSeconds("TEST | H.264 + AAC\nRecorded · at 31 min\nResume")).toBe(1860);
    expect(resumePlaceSeconds("TEST | H.264 + AAC\nRecorded · at 2 min 15 s")).toBe(135);
    expect(resumePlaceSeconds("TEST | H.264 + AAC\nRecorded · at 1 h")).toBe(3600);
    expect(resumePlaceSeconds("TEST | H.264 + AAC\nRecorded · at 1 h 5 min")).toBe(3900);
    expect(resumePlaceSeconds("TEST | H.264 + AAC\nRecorded · at 1 h 5 min 12 s")).toBe(3912);
    expect(
      resumePlaceSeconds(
        "TEST | H.264 + AAC\nStopped · You stopped it at 09:30 PM. · at 25 s\nResume",
      ),
    ).toBe(25);
    expect(
      resumePlaceSeconds(
        "TEST | H.264 + AAC\nLess than a minute missed at 20:31. The stream stopped. · at 25 s\nResume",
      ),
    ).toBe(25);
    expect(
      resumePlaceSeconds(
        "TEST | H.264 + AAC\nStopped · You stopped it at 20:31. · at 1 min\nResume",
      ),
    ).toBe(60);
  });

  it("throws instead of defaulting to 0 or matching wall-clock timestamps", () => {
    for (const row of [
      "TEST | H.264 + AAC\nRecorded · watched",
      "TEST | H.264 + AAC\nStopped · You stopped it at 09:30 PM.\nResume",
      "TEST | H.264 + AAC\nLess than a minute missed at 20:31.",
      "TEST | H.264 + AAC\nRecorded",
      "",
    ]) {
      expect(() => resumePlaceSeconds(row)).toThrow("Could not parse resume position");
    }
  });
});
