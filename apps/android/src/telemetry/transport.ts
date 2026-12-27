import { phoneTransport, type TransportConfig } from "@mrstreamer/mobile/telemetry/transport";
import { CaptureEvent } from "./model.ts";

/** The capture this build may use for the app's events, or null when it sends nothing. */
export const analyticsTransport = (config: TransportConfig) =>
  phoneTransport(config, { schema: CaptureEvent, ownProperties });

/** Copies each event's own fixed fields by name. */
const ownProperties = (event: CaptureEvent) =>
  event.event === "feature_opened" ? { feature: event.properties.feature } : {};
