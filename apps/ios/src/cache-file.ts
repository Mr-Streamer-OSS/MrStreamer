import { lazy } from "@mrstreamer/contracts/lazy";
import { type } from "arktype";
import { URL_LENGTH } from "./login-safety.ts";

/** A name part: letters, digits and "-" as they are, every other UTF-16 unit as "_" and hex. */
export const encoded = (text: string) =>
  text.replace(/[^A-Za-z0-9-]/g, (unit) => `_${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

// JSON can read 1e400 as Infinity, which a cache write would have turned into null.
// The callback takes one argument: ArkType gives any other a context, made anew for every check.
export const Finite = lazy(() => type("number").narrow((value) => Number.isFinite(value)));

export const MaybeFinite = lazy(() => Finite().or("null"));
export const Url = lazy(() => type(`string <= ${URL_LENGTH}`).or("null"));

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `operation` once the queue's earlier ones have finished; answers `fallback` when it fails.
 * A queue is forgotten once its last operation settles, keeping none of what it answered.
 */
export function queued<A>(queue: string, fallback: A, operation: () => Promise<A>) {
  const run = (queues.get(queue) ?? Promise.resolve()).then(operation).catch(() => fallback);
  queues.set(queue, run);
  void run.then(() => {
    if (queues.get(queue) === run) queues.delete(queue);
  });

  return run;
}
