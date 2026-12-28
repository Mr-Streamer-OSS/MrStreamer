// Importing this has `vi.waitFor` look again every 5 ms, in place of Vitest's 50, unless a call says
// otherwise. A test that waits for one thing after another then waits only for those.
import { type } from "arktype";
import { vi } from "vitest";

const waitFor = vi.waitFor;

vi.waitFor = (check, options) =>
  waitFor(check, {
    interval: 5,
    ...(type.number.allows(options) ? { timeout: options } : options),
  });
