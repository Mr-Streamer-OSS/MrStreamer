import { type } from "arktype";
import { isJsonObject, type Json, type JsonObject } from "@mrstreamer/contracts/json";
import { concatBytes } from "@mrstreamer/core/bytes";

// The Cast protocol as the phones speak it: what a message says, its protobuf frame, and the
// base64 the native modules carry bytes in. For session.ts, which holds the conversation.

export const SENDER = "sender-0";
export const PLATFORM = "receiver-0";

export const NAMESPACE = {
  connection: "urn:x-cast:com.google.cast.tp.connection",
  heartbeat: "urn:x-cast:com.google.cast.tp.heartbeat",
  receiver: "urn:x-cast:com.google.cast.receiver",
  media: "urn:x-cast:com.google.cast.media",
} as const;

/** Google's Default Media Receiver, which needs no registration. */
export const MEDIA_RECEIVER = "CC1AD845";

/** The protocol's limit on one frame's message. */
const MAX_FRAME = 65_535;

export const TIMING = {
  connect: 6000,
  launch: 12_000,
  answer: 8000,
  close: 2500,
  ping: 5000,
  silence: 15_000,
  poll: 1000,
};

export interface CastMessage {
  readonly sourceId: string;
  readonly destinationId: string;
  readonly namespace: string;
  readonly payload: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function varint(value: number): number[] {
  const bytes = [];

  for (; value > 0x7f; value >>>= 7) bytes.push((value & 0x7f) | 0x80);

  return [...bytes, value];
}

/** A message as one frame: its length in four bytes, then a protobuf `CastMessage`. */
export function encodeFrame(message: CastMessage): Uint8Array {
  const parts: number[] = [1 << 3, 0];

  const text = (field: number, value: string) => {
    const bytes = encoder.encode(value);
    parts.push((field << 3) | 2, ...varint(bytes.length), ...bytes);
  };

  text(2, message.sourceId);
  text(3, message.destinationId);
  text(4, message.namespace);
  parts.push(5 << 3, 0);
  text(6, message.payload);

  if (parts.length > MAX_FRAME) throw new RangeError("Cast message over the frame limit");
  const frame = new Uint8Array(4 + parts.length);
  new DataView(frame.buffer).setUint32(0, parts.length);
  frame.set(parts, 4);

  return frame;
}

/** The message in one frame's body, or null when it isn't a text `CastMessage`. */
export function decodeFrame(body: Uint8Array): CastMessage | null {
  const fields = new Map<number, Uint8Array>();
  let binary = false;

  for (let at = 0; at < body.length;) {
    const tag = readVarint(body, at);

    if (!tag) return null;
    at = tag.next;
    const number = Math.floor(tag.value / 8);
    const wire = tag.value % 8;

    if (wire === 0) {
      const value = readVarint(body, at);

      if (!value) return null;

      if (number === 5 && value.value !== 0) binary = true;
      at = value.next;
    } else if (wire === 2) {
      const length = readVarint(body, at);

      if (!length || length.next + length.value > body.length) return null;
      fields.set(number, body.subarray(length.next, length.next + length.value));
      at = length.next + length.value;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else return null;
  }

  const text = (number: number) => decoder.decode(fields.get(number) ?? new Uint8Array());

  const message = {
    sourceId: text(2),
    destinationId: text(3),
    namespace: text(4),
    payload: text(6),
  };

  return binary || !message.sourceId || !message.namespace ? null : message;
}

function readVarint(bytes: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0;

  for (let index = 0; index < 10; index++) {
    const byte = bytes[at + index];

    if (byte === undefined) return null;
    value += (byte & 0x7f) * 2 ** (7 * index);

    if (byte < 0x80) return { value, next: at + index + 1 };
  }

  return null;
}

/** Turns the bytes a channel delivers into the messages they complete; null once they aren't. */
export function messageReader(): (chunk: Uint8Array) => CastMessage[] | null {
  let held = new Uint8Array();

  return (chunk) => {
    const joined = concatBytes([held, chunk]);
    const messages: CastMessage[] = [];
    let at = 0;

    while (joined.length - at >= 4) {
      const length = new DataView(joined.buffer, joined.byteOffset + at, 4).getUint32(0);

      if (length > MAX_FRAME) return null;

      if (joined.length - at - 4 < length) break;
      const message = decodeFrame(joined.subarray(at + 4, at + 4 + length));
      at += 4 + length;

      // A binary message, which nothing the app speaks sends, is passed over.
      if (message) messages.push(message);
    }

    held = joined.slice(at);

    return messages;
  };
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(bytes: Uint8Array): string {
  let out = "";

  for (let at = 0; at < bytes.length; at += 3) {
    const [a = 0, b = 0, c = 0] = [bytes[at], bytes[at + 1], bytes[at + 2]];
    const n = (a << 16) | (b << 8) | c;
    out += BASE64[n >> 18]! + BASE64[(n >> 12) & 63]!;
    out += at + 1 < bytes.length ? BASE64[(n >> 6) & 63]! : "=";
    out += at + 2 < bytes.length ? BASE64[n & 63]! : "=";
  }

  return out;
}

export function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;

  for (const char of clean) {
    value = (value << 6) | BASE64.indexOf(char);
    bits += 6;

    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >> bits) & 0xff;
    }
  }

  return out.subarray(0, at);
}

/** A JSON payload's fields, or an empty object when it isn't one. */
export function payloadOf(message: CastMessage): JsonObject {
  try {
    const value: Json = JSON.parse(message.payload);

    return isJsonObject(value) ? value : {};
  } catch {
    return {};
  }
}

export const numberOr = <T>(value: Json | undefined, fallback: T) =>
  type.keywords.number.root.allows(value) && Number.isFinite(value) ? value : fallback;

/** A media status's `playerState`, and `idleReason` when idle, as a `TvStatus` state. */
export function stateOf(player: Json | undefined, idle: Json | undefined) {
  if (player === "PLAYING") return "playing";

  if (player === "PAUSED") return "paused";

  if (player !== "IDLE") return "loading";

  if (idle === "FINISHED") return "ended";

  if (idle === "ERROR") return "failed";

  return idle === "CANCELLED" || idle === "INTERRUPTED" ? "stopped" : "loading";
}
