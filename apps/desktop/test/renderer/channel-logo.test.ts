// @vitest-environment happy-dom
import "./support.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import { ChannelLogo } from "../../src/renderer/src/components/ChannelLogo.tsx";

const channel = (id: string, title: string, logoUrl: string | null): LiveChannel => ({
  subscriptionId: "sub-1",
  id,
  name: title,
  title,
  tags: [],
  number: 1,
  logoUrl,
  categoryIds: [],
  variants: [{ id, name: title, tags: [], quality: null }],
  catchupDays: null,
});

let cleanup = () => {};

afterEach(() => {
  cleanup();
  cleanup = () => {};
});

function mount(element: ReturnType<typeof createElement>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const render = async (next: ReturnType<typeof createElement>) => {
    await act(async () => root.render(next));
  };

  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };

  return { container, render, initial: render(element) };
}

describe("ChannelLogo", () => {
  it("resets a failed logo load when the channel logo URL changes without unmounting", async () => {
    const broken = channel("1", "Alpha News", "https://logos.example/broken.png");
    const working = channel("2", "Beta Sports", "https://logos.example/working.png");
    const view = mount(createElement(ChannelLogo, { channel: broken }));
    await view.initial;

    const firstImg = view.container.querySelector("img");
    expect(firstImg?.getAttribute("src")).toBe(broken.logoUrl);

    await act(async () => {
      firstImg!.dispatchEvent(new Event("error"));
    });

    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toBe("AN");

    // Switching to another channel on the same mounted ChannelLogo must try the new logo.
    await view.render(createElement(ChannelLogo, { channel: working }));

    const nextImg = view.container.querySelector("img");
    expect(nextImg).not.toBeNull();
    expect(nextImg?.getAttribute("src")).toBe(working.logoUrl);

    // Switching back to the previously broken channel retries it cleanly too.
    await view.render(createElement(ChannelLogo, { channel: broken }));
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe(broken.logoUrl);
  });

  it("honors the caller's corner radius and text size on the initials fallback tile", async () => {
    const noLogo = channel("3", "VRT 1", null);

    const view = mount(
      createElement(ChannelLogo, {
        channel: noLogo,
        className: "h-5 w-6.5 rounded-sm text-[0.5625rem]",
      }),
    );

    await view.initial;

    const tile = view.container.querySelector("span");
    expect(tile).not.toBeNull();
    const classes = (tile?.getAttribute("class") ?? "").split(/\s+/);
    expect(classes).toContain("rounded-sm");
    expect(classes).not.toContain("rounded-lg");
    expect(classes).toContain("text-[0.5625rem]");
    expect(classes).not.toContain("text-[0.625rem]");

    await view.render(
      createElement(ChannelLogo, {
        channel: noLogo,
        className: "h-7 w-10 rounded-[5px]",
      }),
    );

    const updatedClasses = (
      view.container.querySelector("span")?.getAttribute("class") ?? ""
    ).split(/\s+/);

    expect(updatedClasses).toContain("rounded-[5px]");
    expect(updatedClasses).not.toContain("rounded-lg");
  });
});
