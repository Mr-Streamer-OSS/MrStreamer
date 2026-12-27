import { phoneTransport, type TransportConfig } from "@mrstreamer/mobile/telemetry/transport";
import { CaptureEvent } from "./model.ts";

/** The capture this build may use for the app's events, or null when it sends nothing. */
export const analyticsTransport = (config: TransportConfig) =>
  phoneTransport(config, { schema: CaptureEvent, ownProperties });

/** Copies each event's own fixed fields by name. */
function ownProperties(event: CaptureEvent) {
  switch (event.event) {
    case "app_active_day":
      return { activity_date: event.properties.activity_date };
    case "stream_started":
      return { stream_type: event.properties.stream_type };
    case "stream_stopped":
      return {
        stream_type: event.properties.stream_type,
        watch_duration_seconds: event.properties.watch_duration_seconds,
      };
    case "stream_error":
      return { stream_type: event.properties.stream_type, error_type: event.properties.error_type };
    case "feature_opened":
      return { feature: event.properties.feature };
    default:
      return {};
  }
}
