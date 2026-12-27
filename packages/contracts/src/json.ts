import { isCallable } from "./callable.ts";

// Plain JSON-shaped data, for values written as JSON text: a file a test writes, or a message on a
// receiver's channel. A field left undefined is left out, as JSON.stringify leaves it out.

export type Json = string | number | boolean | null | readonly Json[] | JsonObject;

export type JsonObject = { readonly [field: string]: Json | undefined };

/** Whether `value` is a JSON object, whose fields are still to be checked. An array isn't one. */
export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && value === Object(value) && !isCallable(value) && !Array.isArray(value);
}

/** `value` when it is text, or null. A String object is not text, and nothing is converted. */
export function textOf(value: Json | undefined): string | null {
  return value !== Object(value) && value === String(value) ? value : null;
}

/** Whether `value` is an array holding only text. An empty one counts. */
export function isStrings(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;

  for (let i = 0; i < value.length; i += 1) {
    if (!(i in value) || textOf(value[i]) === null) return false;
  }

  return true;
}
