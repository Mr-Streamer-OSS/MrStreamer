// Shared DOM selectors, assertions, viewport sizing, input and guide helpers for verification scripts.
import type { Json } from "../../../../packages/contracts/src/json.ts";
import { MODIFIERS } from "../../../../apps/desktop/test/e2e/app.ts";
import type { Driver, Observations } from "./language.ts";

/** The first `selector` match inside `within` whose trimmed text equals `text`. */
export const byText = (selector: string, text: string, within = "document") =>
  `[...(${within})?.querySelectorAll(${JSON.stringify(selector)}) ?? []].find(e => e.textContent.trim() === ${JSON.stringify(text)})`;

/** Fails the scenario when `ok` is false, appending `seen` as JSON when provided. */
export function expect(
  ok: boolean,
  message: string,
  seen?: Observations | Observations[string] | readonly (Json | undefined)[],
): asserts ok {
  if (!ok) throw new Error(`${message}${seen === undefined ? "" : `: ${JSON.stringify(seen)}`}`);
}

/** Sets the page viewport size over CDP and waits until the window reports it. */
export async function size(
  d: Pick<Driver, "action" | "send" | "wait" | "evaluate">,
  width: number,
  height: number,
  scale = 1,
): Promise<void> {
  d.action(`Size the page ${width} × ${height}`);
  await d.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: false,
  });
  await d.wait(() => d.evaluate<boolean>(`innerWidth === ${width} && innerHeight === ${height}`));
}

/** Sends `text` one character at a time for native select type-ahead. */
export async function typeAhead(d: Pick<Driver, "send">, text: string): Promise<void> {
  for (const char of text) {
    await d.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char });
    await d.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
  }
}

type CdpSend = (
  method: string,
  params?: Record<string, Json | undefined>,
) => Promise<Json | { result?: Json | undefined; error?: Json | undefined } | undefined>;

/** Selects the focused field's text and replaces it with `text`, including on macOS. */
export async function replaceText(send: CdpSend, text: string): Promise<void> {
  await send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "a",
    windowsVirtualKeyCode: 65,
    modifiers: MODIFIERS.main,
    // CDP's macOS key injection needs the native editing command as well as Command-A.
    commands: ["selectAll"],
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "a",
    windowsVirtualKeyCode: 65,
    modifiers: MODIFIERS.main,
  });
  await send("Input.insertText", { text });
}

/** Opens global Search, types `name`, waits for the matching selected result and presses Enter. */
export async function searchChannel(
  d: Pick<Driver, "click" | "action" | "send" | "wait" | "evaluate" | "key">,
  name: string,
): Promise<void> {
  const match = name.replace(/^TEST \| /, "");
  await d.click("Open global Search", "document.querySelector('button[aria-label=Search]')");
  d.action(`Search ${name}`);
  await d.send("Input.insertText", { text: name });
  await d.wait(() =>
    d.evaluate<boolean>(
      `document.querySelector('[aria-label="Search results"] [aria-selected=true]')?.textContent.includes(${JSON.stringify(match)}) ?? false`,
    ),
  );
  await d.key("Enter", 13);
}

/** Plays `name` from global Search and waits for Watch past one second. */
export async function playChannel(
  d: Pick<Driver, "click" | "action" | "send" | "wait" | "evaluate" | "key">,
  name: string,
  timeout?: number,
): Promise<void> {
  await searchChannel(d, name);
  await d.wait(
    () =>
      d.evaluate<boolean>(
        "!!document.querySelector('[data-view=watch]') && (document.querySelector('video')?.currentTime ?? 0) >= 1",
      ),
    timeout,
  );
}

/** Presses a subscription row up to three times until its details region opens. */
export async function openRow(
  d: Pick<Driver, "click" | "wait" | "exists">,
  who: string,
  row: string,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await d.click(`Open ${who} (attempt ${attempt})`, `(${row})?.querySelector('button')`);

    const opened = await d
      .wait(() => d.exists(`(${row})?.querySelector('[role=region]')`), 3000)
      .then(
        () => true,
        () => false,
      );

    if (opened) return;

    if (attempt === 3) throw new Error(`${who}'s row didn't open.`);
  }
}

/** Formats a Unix timestamp in milliseconds as an XMLTV UTC timestamp. */
export const xmltvTime = (at: number) =>
  `${new Date(at).toISOString().slice(0, 19).replace(/[-T:]/g, "")} +0000`;

/** Builds an XMLTV document of one-minute programmes across `ids` starting at `firstMinute`. */
export function minuteGuide(
  ids: readonly string[],
  minutes: number,
  firstMinute: number,
  label: string,
): string {
  const parts = ['<?xml version="1.0" encoding="utf-8"?><tv>'];

  for (const id of ids) {
    parts.push(`<channel id="${id}"><display-name>${id}</display-name></channel>`);

    for (let minute = 0; minute < minutes; minute++) {
      const start = firstMinute + minute * 60_000;
      parts.push(
        `<programme start="${xmltvTime(start)}" stop="${xmltvTime(start + 60_000)}" channel="${id}"><title>${label} ${minute % 97}</title></programme>`,
      );
    }
  }

  parts.push("</tv>");

  return parts.join("\n");
}
