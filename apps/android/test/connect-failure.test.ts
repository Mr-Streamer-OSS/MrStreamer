import { setLanguage } from "@mrstreamer/core/i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeFailure } from "../src/connect/failure.ts";
import { sourcesOwner } from "../src/connect/sources.ts";
import type { Authority, Credentials } from "../src/platform/credentials.ts";

// Focused provider failure tests: raw Android/Java networking exceptions never reach the UI,
// safe diagnostic categories and specific refusal/recovery reasons stay intact, and Retry
// recovers a disconnected saved provider once it comes back online.

afterEach(() => {
  setLanguage({ locale: "en-US", formats: "en-US" });
});

describe("describeFailure for unreachable providers", () => {
  it.each([
    {
      name: "Android connection refusal",
      server: "http://10.0.2.2:18080/player_api.php?username=alice&password=secret-password",
      detail: "fetch failed: java.net.ConnectException: Failed to connect to /10.0.2.2:18080",
      en: "Can't reach 10.0.2.2:18080. The server refused the connection. Check the address and try again.",
      nl: "10.0.2.2:18080 is niet bereikbaar. De server weigerde de verbinding. Controleer het adres en probeer het opnieuw.",
      forbidden: [
        "fetch failed",
        "java.net",
        "ConnectException",
        "/10.0.2.2",
        "alice",
        "secret-password",
        "player_api",
      ],
    },
    {
      name: "Android socket timeout",
      server: "http://10.0.2.2:18080/live/alice/secret-password?token=tok123",
      detail:
        "Fetch failed: java.net.SocketTimeoutException: failed to connect to /10.0.2.2 (port 18080) from /10.0.2.16 (port 41234) after 10000ms",
      en: "Can't reach 10.0.2.2:18080. The server did not answer in time. Check your connection and try again.",
      nl: "10.0.2.2:18080 is niet bereikbaar. De server antwoordde niet op tijd. Controleer je verbinding en probeer het opnieuw.",
      forbidden: [
        "Fetch failed",
        "java.net",
        "SocketTimeoutException",
        "10.0.2.16",
        "41234",
        "tok123",
        "secret-password",
      ],
    },
    {
      name: "Android DNS failure (including hostname containing timeout)",
      server: "https://alice:secret-password@timeout.example.invalid:8443/get.php?token=tok123",
      detail:
        'Fetch failed: java.net.UnknownHostException: Unable to resolve host "timeout.example.invalid": No address associated with hostname',
      en: "Can't reach timeout.example.invalid:8443. The server name could not be found. Check the address and your connection.",
      nl: "timeout.example.invalid:8443 is niet bereikbaar. De servernaam kon niet worden gevonden. Controleer het adres en je verbinding.",
      forbidden: [
        "Fetch failed",
        "UnknownHostException",
        "Unable to resolve",
        "alice",
        "secret-password",
        "get.php",
        "tok123",
      ],
    },
    {
      name: "Android offline network unreachable / down",
      server: "http://10.0.2.2:18080",
      detail:
        "java.net.ConnectException: failed to connect to /10.0.2.2 (port 18080): connect failed: ENETDOWN (Network is down)",
      en: "Can't reach 10.0.2.2:18080. Check your connection and try again.",
      nl: "10.0.2.2:18080 is niet bereikbaar. Controleer je verbinding en probeer het opnieuw.",
      forbidden: ["ConnectException", "ENETDOWN", "refused", "/10.0.2.2"],
    },
    {
      name: "Android connection reset",
      server: "https://tv.example.invalid/path?key=secret",
      detail: "java.net.SocketException: Connection reset by peer",
      en: "Can't reach tv.example.invalid. The connection was reset. Check your connection and try again.",
      nl: "tv.example.invalid is niet bereikbaar. De verbinding werd verbroken. Controleer je verbinding en probeer het opnieuw.",
      forbidden: ["SocketException", "by peer", "path", "secret"],
    },
    {
      name: "Android certificate failure",
      server: "https://tv.example.invalid:443/secret",
      detail:
        "javax.net.ssl.SSLHandshakeException: java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.",
      en: "Can't reach tv.example.invalid. The server's certificate isn't valid for this address.",
      nl: "tv.example.invalid is niet bereikbaar. Het certificaat van de server is niet geldig voor dit adres.",
      forbidden: ["javax.net", "CertPathValidatorException", "Trust anchor", "secret"],
    },
    {
      name: "generic native fetch failure",
      server: "http://tv.example.invalid:8080/secret?pass=123",
      detail: "TypeError: Network request failed",
      en: "Can't reach tv.example.invalid:8080. Check your connection and try again.",
      nl: "tv.example.invalid:8080 is niet bereikbaar. Controleer je verbinding en probeer het opnieuw.",
      forbidden: ["TypeError", "Network request failed", "secret", "123"],
    },
    {
      name: "malformed or empty server with unknown native detail",
      server: "password=secret",
      detail: "java.io.IOException: Unexpected end of stream on http://10.0.2.2:18080",
      en: "Can't reach this provider. Check your connection and try again.",
      nl: "Deze provider is niet bereikbaar. Controleer je verbinding en probeer het opnieuw.",
      forbidden: ["Can't reach .", "password", "secret", "IOException", "10.0.2.2"],
    },
  ])(
    "turns $name into concise localized guidance without native noise or secrets",
    ({ server, detail, en, nl, forbidden }) => {
      const error = { kind: "unreachable", server, detail } as const;

      setLanguage({ locale: "en-US", formats: "en-US" });
      const english = describeFailure(error);
      expect(english).toBe(en);

      setLanguage({ locale: "nl-NL", formats: "nl-NL" });
      const dutch = describeFailure(error);
      expect(dutch).toBe(nl);

      for (const leaked of forbidden) {
        expect(english).not.toContain(leaked);
        expect(dutch).not.toContain(leaked);
      }
    },
  );

  it("keeps specific protocol, refusal, login, HTTP and recovery reasons intact across languages", () => {
    setLanguage({ locale: "en-US", formats: "en-US" });
    expect(
      describeFailure({
        kind: "unreachable",
        server: "https://panel.example.invalid/sub?token=secret",
        detail: "The server answered, but not like an Xtream API.",
      }),
    ).toBe("Can't reach panel.example.invalid. The server answered, but not like an Xtream API.");

    expect(
      describeFailure({
        kind: "unreachable",
        server: "https://panel.example.invalid",
        detail:
          "It redirected to an unencrypted address with your login in it, so Mr. Streamer stopped.",
      }),
    ).toBe(
      "Can't reach panel.example.invalid. It redirected to an unencrypted address with your login in it, so Mr. Streamer stopped.",
    );

    // Re-localizes previously captured core/playlist/registry reasons when the language changes.
    setLanguage({ locale: "nl-NL", formats: "nl-NL" });
    expect(
      describeFailure({
        kind: "unreachable",
        server: "https://panel.example.invalid",
        detail: "The address answered, but not with a playlist.",
      }),
    ).toBe(
      "panel.example.invalid is niet bereikbaar. Het adres reageerde, maar niet met een afspeellijst.",
    );
    expect(
      describeFailure({
        kind: "incomplete-login",
        detail: "The server address is not a valid URL.",
      }),
    ).toBe("Het serveradres is geen geldige URL.");
    expect(
      describeFailure({
        kind: "incomplete-login",
        detail:
          "Your provider refused this playlist link. Check it, or get a new one from your provider.",
      }),
    ).toBe(
      "Je provider heeft deze afspeellijstlink geweigerd. Controleer de link of vraag je provider om een nieuwe.",
    );
    expect(describeFailure({ kind: "invalid-login" })).toBe(
      "De provider weigerde deze gebruikersnaam of dit wachtwoord.",
    );
    expect(describeFailure({ kind: "provider-error", status: 503 })).toBe(
      "De provider antwoordde met een fout (HTTP 503).",
    );
    expect(
      describeFailure({
        kind: "account-inactive",
        state: "expired",
        expiresAt: null,
      }),
    ).toBe("De provider meldt dat dit abonnement is verlopen.");
    expect(
      describeFailure({
        kind: "needs-secret",
        subscriptionId: "xtream:1",
      }),
    ).toBe("Deze telefoon heeft de login niet meer. Voeg de provider opnieuw toe om in te loggen.");
    expect(describeFailure({ kind: "keychain-refused" })).toBe(
      "Deze telefoon kon de login niet veilig bewaren. Er is niets bewaard.",
    );
    expect(
      describeFailure({
        kind: "unexpected",
        detail:
          "Saved providers couldn't be read right now. Your logins and downloads weren't deleted.",
      }),
    ).toBe(
      "Opgeslagen providers konden nu niet worden gelezen. Je logins en downloads zijn niet verwijderd.",
    );
    expect(
      describeFailure({
        kind: "unexpected",
        detail: "java.io.IOException: open failed: EACCES (/data/user/0/app/files/secret)",
      }),
    ).toBe("Er ging iets mis. Probeer het opnieuw.");
  });
});

describe("disconnected saved provider through sourcesOwner", () => {
  it("formats refusal, timeout and DNS failures cleanly on restore and recovers on retry", async () => {
    const server = "http://10.0.2.2:18080/portal";

    const authority: Authority = {
      kind: "xtream",
      server,
      username: "saved-user",
      password: "saved-password",
    };

    let mode: "refused" | "timeout" | "dns" | "online" = "refused";

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);

      if (mode === "refused") {
        throw new TypeError(
          "fetch failed: java.net.ConnectException: Failed to connect to /10.0.2.2:18080",
        );
      }

      if (mode === "timeout") {
        throw new TypeError(
          "fetch failed: java.net.SocketTimeoutException: failed to connect to /10.0.2.2 (port 18080) after 10000ms",
        );
      }

      if (mode === "dns") {
        throw new TypeError(
          'fetch failed: java.net.UnknownHostException: Unable to resolve host "10.0.2.2": No address associated with hostname',
        );
      }

      if (url.includes("get_live_categories")) {
        return new Response(JSON.stringify([{ category_id: "1", category_name: "News" }]), {
          status: 200,
        });
      }

      if (url.includes("get_live_streams")) {
        return new Response(
          JSON.stringify([
            {
              stream_id: 10,
              name: "Channel One",
              num: 1,
              stream_icon: "",
              category_id: "1",
              epg_channel_id: "",
              is_adult: "0",
              tv_archive: 0,
              tv_archive_duration: 0,
            },
          ]),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          user_info: {
            auth: 1,
            status: "Active",
            exp_date: null,
            max_connections: "1",
            active_cons: "0",
          },
          server_info: { timezone: "UTC" },
        }),
        { status: 200 },
      );
    };

    const sealed = new Map<string, Authority>([["xtream:saved", authority]]);

    const registry = {
      version: 1,
      sources: [{ id: "xtream:saved", kind: "xtream" as const, label: "10.0.2.2:18080" }],
    };

    const credentials: Credentials = {
      read: async (id) => sealed.get(id) ?? null,
      write: async (id, value) => void sealed.set(id, value),
      remove: async (id) => void sealed.delete(id),
      retain: async () => {},
    };

    const owner = sourcesOwner({
      credentials,
      readJson: (_name, decode) => decode(registry),
      writeJson: () => {},
      fetch: fakeFetch,
      userAgent: "MrStreamer-Android/test",
    });

    const settled = async () => {
      await vi.waitFor(() => {
        const now = owner.state.get();
        expect(now.kind).toBe("ready");

        if (now.kind === "ready") {
          expect(now.sources[0]?.channels.kind).not.toBe("loading");
        }
      });

      const now = owner.state.get();

      if (now.kind !== "ready") throw new Error("expected ready");

      return now;
    };

    await owner.restore();

    for (const [nextMode, expected] of [
      [
        "refused",
        "Can't reach 10.0.2.2:18080. The server refused the connection. Check the address and try again.",
      ],
      [
        "timeout",
        "Can't reach 10.0.2.2:18080. The server did not answer in time. Check your connection and try again.",
      ],
      [
        "dns",
        "Can't reach 10.0.2.2:18080. The server name could not be found. Check the address and your connection.",
      ],
    ] as const) {
      if (nextMode !== "refused") {
        mode = nextMode;
        owner.retry("xtream:saved");
      }

      const state = await settled();
      const source = state.sources[0]!;
      expect(source.channels.kind).toBe("failed");

      if (source.channels.kind === "failed") {
        expect(source.channels.error.kind).toBe("unreachable");
        const message = describeFailure(source.channels.error);
        expect(message).toBe(expected);
        expect(message).not.toContain("fetch failed");
        expect(message).not.toContain("java.net");
        expect(message).not.toContain("/10.0.2.2");
        expect(message).not.toContain("portal");
        expect(message).not.toContain("saved-user");
        expect(message).not.toContain("saved-password");
      }
    }

    mode = "online";
    owner.retry("xtream:saved");
    const recovered = await settled();
    expect(recovered.sources[0]?.channels).toMatchObject({
      kind: "ready",
      rows: [expect.objectContaining({ title: "Channel One" })],
    });
  });
});
