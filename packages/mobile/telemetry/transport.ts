import { type } from "arktype";
import { loopbackEndpoint, type AnalyticsSettings } from "@mrstreamer/contracts/analytics";
import { defined } from "@mrstreamer/core/defined";

/** What every phone event carries, whichever app's schema it passes. */
interface PhoneEvent {
  readonly event: string;
  readonly uuid: string;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly properties: {
    readonly app_version: string;
    readonly app_build: string;
    readonly os: string;
    readonly os_major?: number;
  };
}

/** An app's events: their schema, and a copy by name of the properties only one event has. */
interface PhoneEvents<Event extends PhoneEvent> {
  readonly schema: () => (event: Event) => Event | type.errors;
  readonly ownProperties: (event: Event) => object;
}

type CaptureResult = "accepted" | "retry" | "discard";

export interface CaptureTransport<Event> {
  readonly kind: Exclude<AnalyticsSettings["transport"], "unconfigured" | "unavailable">;
  send(event: Event, signal: AbortSignal): Promise<CaptureResult>;
}

const PRODUCTION = {
  "https://eu.i.posthog.com": "https://eu.i.posthog.com/i/v0/e/",
  "https://us.i.posthog.com": "https://us.i.posthog.com/i/v0/e/",
} as const;

/** A PostHog project token is public and write-only; a personal API key never matches. */
const PROJECT_TOKEN = /^phc_[A-Za-z0-9_-]+$/;

/** Phones wait on slower links than desktops do; a hung request still ends. */
const REQUEST_MS = 5000;

export interface TransportConfig {
  readonly development: boolean;
  readonly releaseBuild: string | undefined;
  readonly host: string | undefined;
  readonly projectToken: string | undefined;
  readonly localEndpoint: string | undefined;
}

/**
 * The capture a build may use, from what Metro inlined (`EXPO_PUBLIC_MR_STREAMER_ANALYTICS_*`).
 * Production needs a release bundle, its explicit flag, an approved PostHog host and a project
 * token; anything missing or invalid sends nothing. A development bundle can only use a literal
 * loopback endpoint for verification, and never falls back to production.
 */
export function phoneTransport<Event extends PhoneEvent>(
  config: TransportConfig,
  events: PhoneEvents<Event>,
): CaptureTransport<Event> | null {
  if (config.development) return localCapture(config.localEndpoint, events);

  const { host, projectToken } = config;

  if (
    config.releaseBuild !== "1" ||
    config.localEndpoint ||
    (host !== "https://eu.i.posthog.com" && host !== "https://us.i.posthog.com") ||
    !projectToken ||
    !PROJECT_TOKEN.test(projectToken)
  )
    return null;

  return capture(PRODUCTION[host], projectToken, "production", events);
}

/** Verification only, and only to a loopback endpoint. */
function localCapture<Event extends PhoneEvent>(
  endpoint: string | undefined,
  events: PhoneEvents<Event>,
): CaptureTransport<Event> | null {
  const url = loopbackEndpoint(endpoint);

  return url && capture(url.href, "mrstreamer-local-verification", "local", events);
}

function capture<Event extends PhoneEvent>(
  endpoint: string,
  projectToken: string,
  kind: CaptureTransport<Event>["kind"],
  { schema, ownProperties }: PhoneEvents<Event>,
): CaptureTransport<Event> {
  return {
    kind,
    async send(event, signal) {
      const allowed = schema()(event);

      if (allowed instanceof type.errors || signal.aborted) return "discard";
      const { properties } = allowed;

      // Rebuilt by name even after validation: no caller-owned object is spread onto the wire.
      const body = JSON.stringify({
        api_key: projectToken,
        event: allowed.event,
        uuid: allowed.uuid,
        distinct_id: allowed.distinct_id,
        timestamp: allowed.timestamp,
        properties: {
          app_version: properties.app_version,
          app_build: properties.app_build,
          os: properties.os,
          ...defined({ os_major: properties.os_major }),
          $process_person_profile: false,
          $geoip_disable: true,
          ...ownProperties(allowed),
        },
      });

      const request = new AbortController();
      const abort = () => request.abort();
      signal.addEventListener("abort", abort, { once: true });
      const deadline = setTimeout(abort, REQUEST_MS);

      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal: request.signal,
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        });

        const status = response.status;

        return status >= 200 && status < 300
          ? "accepted"
          : status === 429 || status >= 500
            ? "retry"
            : "discard";
      } catch {
        return "retry";
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
