// @vitest-environment happy-dom
import { ipc, SAVED } from "./support.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement } from "react";
import { queryView } from "./mount.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLanguage } from "@mrstreamer/core/i18n";
import { resetForProfile } from "../../src/renderer/src/app/ui-store.ts";
import { TitlesPage } from "../../src/renderer/src/features/titles/TitlesPage.tsx";
import { queries } from "../../src/renderer/src/lib/queries.ts";

let cleanup = () => {};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  resetForProfile();
  setLanguage({ locale: "en-US", formats: "en-US" });
  ipc.reset();
  vi.useRealTimers();
});

it.each(["movie", "series"] as const)(
  "opens the complete %s catalogue for mapped-only playlists",
  async (kind) => {
    const subscription = { ...SAVED, kind: "m3u" as const, playlistMapped: true, username: "" };
    ipc.always("subscription.list", [subscription]);
    ipc.always("ondemand.status", { lists: [], metadata: null });
    ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queries.subscriptions().queryKey, [subscription]);
    const mounted = queryView(client);
    const { container } = mounted;
    cleanup = mounted.unmount;
    await mounted.render(createElement(TitlesPage, { kind, active: false }));
    await vi.waitFor(async () => {
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(container.querySelector('nav [aria-pressed="true"]')?.textContent).toBe(
        kind === "movie" ? "All movies" : "All series",
      );
      expect(container.textContent).toContain("Nothing here yet.");
      expect(ipc.argsOf("ondemand.collection")).toContainEqual(
        expect.objectContaining({ kind, id: "all", offset: 0 }),
      );
    });
  },
);

it.each([
  { locale: "nl-NL", tab: "Alle films", empty: "Hier staat nog niets." },
  { locale: "de-DE", tab: "Alle Filme", empty: "Hier ist noch nichts." },
  { locale: "fr-FR", tab: "Tous les films", empty: "Rien ici pour l'instant." },
  { locale: "es-ES", tab: "Todas las películas", empty: "Aún no hay nada aquí." },
] as const)(
  "shows an empty collection notice in $locale instead of hardcoded English",
  async ({ locale, tab, empty }) => {
    setLanguage({ locale, formats: locale });
    const subscription = { ...SAVED, kind: "m3u" as const, playlistMapped: true, username: "" };
    ipc.always("subscription.list", [subscription]);
    ipc.always("ondemand.status", { lists: [], metadata: null });
    ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queries.subscriptions().queryKey, [subscription]);
    const mounted = queryView(client);
    const { container } = mounted;
    cleanup = mounted.unmount;
    await mounted.render(createElement(TitlesPage, { kind: "movie", active: false }));
    await vi.waitFor(async () => {
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(container.querySelector('nav [aria-pressed="true"]')?.textContent).toBe(tab);
      expect(container.textContent).toContain(empty);
      expect(container.textContent).not.toContain("Nothing here yet.");
    });
  },
);
