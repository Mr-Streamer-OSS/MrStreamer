// GitHub Actions step output and summary writers. Release jobs run scripts that import this with
// plain node before installing packages, so it imports only node: modules.
import { appendFileSync } from "node:fs";

/** Writes key=value lines to GITHUB_OUTPUT when set, and logs them unless `options.log` is false. */
export function output(values: Record<string, string>, options?: { readonly log?: boolean }): void {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);

  if (options?.log ?? true) console.log(lines.join("\n"));
  const file = process.env["GITHUB_OUTPUT"];

  if (file) appendFileSync(file, `${lines.join("\n")}\n`);
}

/** Appends a Markdown block to GITHUB_STEP_SUMMARY when set. */
export function summary(markdown: string): void {
  const file = process.env["GITHUB_STEP_SUMMARY"];

  if (file) appendFileSync(file, `${markdown}\n`);
}
