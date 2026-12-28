import { expect, it } from "vitest";
import {
  type CastMessage,
  decodeFrame,
  encodeFrame,
  fromBase64,
  messageReader,
  payloadOf,
  stateOf,
  toBase64,
} from "../cast/protocol.ts";

const message = (payload: string): CastMessage => ({
  sourceId: "s",
  destinationId: "d",
  namespace: "n",
  payload,
});

/** `message("{}")` as the Cast protobuf writes it, after its length in four bytes. */
const FRAME = [
  ...[0, 0, 0, 17],
  ...[8, 0], // protocol_version CASTV2_1_0
  ...[18, 1, 0x73], // source_id
  ...[26, 1, 0x64], // destination_id
  ...[34, 1, 0x6e], // namespace
  ...[40, 0], // payload_type STRING
  ...[50, 2, 0x7b, 0x7d], // payload_utf8
];

it("writes a message as the protocol's bytes, and reads it back", () => {
  expect([...encodeFrame(message("{}"))]).toEqual(FRAME);
  expect(decodeFrame(new Uint8Array(FRAME).subarray(4))).toEqual(message("{}"));

  // Long enough that its length takes more than one byte, and not all ASCII.
  const long = message(`{"title":"${"é".repeat(300)}"}`);
  expect(decodeFrame(encodeFrame(long).subarray(4))).toEqual(long);
});

it("refuses to write a message over the frame limit", () => {
  expect(() => encodeFrame(message("x".repeat(65_535)))).toThrow(RangeError);
});

it("reads messages split and joined anywhere, passing over a binary one", () => {
  const binary = [...FRAME];
  binary[binary.indexOf(40) + 1] = 1;

  const bytes = new Uint8Array([
    ...encodeFrame(message("1")),
    ...binary,
    ...encodeFrame(message("2")),
  ]);

  for (const size of [1, 5, 22, bytes.length]) {
    const read = messageReader();
    const found: CastMessage[] = [];

    for (let at = 0; at < bytes.length; at += size)
      found.push(...(read(bytes.subarray(at, at + size)) ?? []));

    expect(found, `in chunks of ${size}`).toEqual([message("1"), message("2")]);
  }
});

it("gives up on a stream whose frame is over the limit", () => {
  expect(messageReader()(new Uint8Array([0, 1, 0, 0]))).toBeNull();
});

it("carries bytes in base64 as everything else does", () => {
  for (let length = 0; length < 6; length++) {
    const bytes = Uint8Array.from({ length }, (_, index) => 250 + index);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect([...fromBase64(toBase64(bytes))]).toEqual([...bytes]);
  }
});

it.each(["[1]", "null", "3", '"text"', "{"])("reads no fields from a payload of %s", (payload) => {
  expect(payloadOf(message(payload))).toEqual({});
});

it.each([
  ["PLAYING", undefined, "playing"],
  ["PAUSED", undefined, "paused"],
  ["BUFFERING", undefined, "loading"],
  ["IDLE", undefined, "loading"],
  ["IDLE", "FINISHED", "ended"],
  ["IDLE", "ERROR", "failed"],
  ["IDLE", "CANCELLED", "stopped"],
  ["IDLE", "INTERRUPTED", "stopped"],
])("takes %s, idle for %s, as %s", (player, idle, state) => {
  expect(stateOf(player, idle)).toBe(state);
});
