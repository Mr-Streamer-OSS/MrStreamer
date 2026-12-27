// Runs ffmpeg on PATH with quiet output for the synthetic fixture generators.
import { execFileSync } from "node:child_process";

export function ffmpeg(...args: string[]): void {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    stdio: "inherit",
  });
}
