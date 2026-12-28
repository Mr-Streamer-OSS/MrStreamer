import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type } from "arktype";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultConcurrency,
  loadChecks,
  resolveCommand,
  runCheck,
  type Check,
} from "../scripts/check.ts";

const repository = join(import.meta.dirname, "..");
const names = ["typecheck", "fmt:check", "lint", "knip", "actionlint", "docs-references"];

/** Enough environment for the shell to find Node, without the caller's own job settings. */
const shellEnv = { PATH: process.env["PATH"], SystemRoot: process.env["SystemRoot"] };
const passed = { exitCode: 0, signal: null, stdout: "", stderr: "" };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mrstreamer-check-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Fails instead of hanging when `promise` takes longer than it ever should. */
async function awaitWithin<T>(promise: Promise<T>, what: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}.`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function writeManifest(scripts: Record<string, string>) {
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", scripts }));
}

/** Runs with the output collected and no signal of the test process listened to. */
async function run(options: Parameters<typeof runCheck>[0]) {
  let output = "";
  const signals = new EventEmitter();

  const exitCode = await runCheck({
    root,
    env: shellEnv,
    cpus: 8,
    signals,
    write: (text) => (output += text),
    ...options,
  });

  return { exitCode, output, listeners: signals.eventNames() };
}

describe("the checks", () => {
  it("are package.json's own commands, longest first", () => {
    const { scripts } = type({ scripts: { "[string]": "string" } }).assert(
      JSON.parse(readFileSync(join(repository, "package.json"), "utf8")),
    );

    expect(loadChecks()).toEqual([
      ...names.slice(0, 5).map((name) => ({ name, command: scripts[name] })),
      { name: "docs-references", command: "node scripts/docs-references.ts" },
    ]);
    expect(scripts["check"]).toBe("node scripts/check.ts");
  });

  it("follow a flag changed in package.json, and need every script", () => {
    const scripts = { typecheck: "a", "fmt:check": "b", lint: "oxlint --new", knip: "d" };

    writeManifest({ ...scripts, actionlint: "e" });
    expect(loadChecks(root)[2]).toEqual({ name: "lint", command: "oxlint --new" });

    writeManifest(scripts);
    expect(() => loadChecks(root)).toThrow('package.json has no "actionlint" script.');
  });

  it.each(["oxlint", "prettier", "knip"])("start %s's own script with Node", (tool) => {
    const { file, args, shell } = resolveCommand(`${tool} --flag a=b .`);

    expect({ file, shell }).toEqual({ file: process.execPath, shell: false });
    expect(existsSync(args[0] ?? "")).toBe(true);
    expect(args[0]).toContain(join("node_modules", tool));
    expect(args.slice(1)).toEqual(["--flag", "a=b", "."]);
  });

  it("start a Node script directly", () => {
    expect(resolveCommand("node scripts/typecheck.ts")).toEqual({
      file: process.execPath,
      args: ["scripts/typecheck.ts"],
      shell: false,
    });
  });

  it.each([
    "tsc -p a && tsc -p b",
    "oxlint || true",
    "oxlint; knip",
    "oxlint | cat",
    'oxlint "a b"',
    "oxlint $FLAGS",
    "not-installed --flag",
  ])("leave %s to the shell", (command) => {
    expect(resolveCommand(command)).toEqual({ file: command, args: [], shell: true });
  });

  it("find the installed tools from a shell command", async () => {
    symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "junction");

    const { exitCode, output } = await run({
      checks: [{ name: "typecheck", command: "tsc --version && tsc --not-an-option" }],
    });

    expect(exitCode).toBe(1);
    expect(output).toContain("Version ");
    expect(output).toContain("--not-an-option");
  });
});

describe("concurrency", () => {
  it.each([
    [1, 2],
    [4, 2],
    [5, 3],
    [6, 3],
    [7, 4],
    [64, 4],
  ])("on %i cores is %i", (cpus, expected) => {
    expect(defaultConcurrency(cpus)).toBe(expected);
  });

  it.each([
    { jobs: undefined, atOnce: 3 },
    { jobs: " ", atOnce: 3 },
    { jobs: "1", atOnce: 1 },
    { jobs: "5", atOnce: 5 },
    { jobs: "99", atOnce: 6 },
    { jobs: "0", atOnce: 3, warns: true },
    { jobs: "-1", atOnce: 3, warns: true },
    { jobs: "2.5", atOnce: 3, warns: true },
    { jobs: "many", atOnce: 3, warns: true },
  ])("runs $atOnce at once for $jobs on 6 cores", async ({ jobs, atOnce, warns = false }) => {
    const started: string[] = [];
    const waiting: (() => void)[] = [];

    const running = run({
      checks: names.map((name) => ({ name, command: name })),
      cpus: 6,
      env: { MR_STREAMER_CHECK_JOBS: jobs },
      execute: async ({ name }) => {
        started.push(name);
        await new Promise<void>((resolve) => waiting.push(resolve));

        return passed;
      },
    });

    // Each check that ends lets exactly one more start.
    for (let ended = 0; ended < names.length; ended += 1) {
      const expected = names.slice(0, atOnce + ended);

      await vi.waitFor(() => expect(started).toEqual(expected));
      waiting[ended]?.();
    }

    const { exitCode, output } = await running;

    expect(exitCode).toBe(0);
    expect(output.includes(`Ignoring MR_STREAMER_CHECK_JOBS="${jobs}"`)).toBe(warns);
  });

  it.each([
    { cpus: 4, expected: "1" },
    { cpus: 6, expected: "1" },
    { cpus: 7, expected: "2" },
    { cpus: 7, caller: "", expected: "2" },
    { cpus: 4, caller: "3", expected: "3" },
  ])("gives typecheck $expected jobs on $cpus cores", async ({ cpus, caller, expected }) => {
    const seen = new Map<string, string | undefined>();

    await run({
      checks: names.map((name) => ({ name, command: name })),
      cpus,
      env: { MR_STREAMER_TYPECHECK_JOBS: caller },
      execute: async ({ name }, { env }) => {
        seen.set(name, env["MR_STREAMER_TYPECHECK_JOBS"]);

        return passed;
      },
    });

    expect(Object.fromEntries(seen)).toEqual(
      Object.fromEntries(names.map((name) => [name, name === "typecheck" ? expected : caller])),
    );
  });
});

describe("a run", () => {
  /** Checks that each leave a file when done; the broken one writes on both streams and fails. */
  function fixture(broken?: string): Check[] {
    writeFileSync(
      join(root, "tool.mjs"),
      `import { writeFileSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      const [name, broken] = process.argv.slice(2);
      const say = (stream, text) => new Promise((done) => stream.write(text, done));
      if (broken) {
        await say(process.stdout, name + " out 1\\n");
        await setTimeout(20);
        await say(process.stdout, name + " out 2\\n");
        await say(process.stderr, name + " err\\n");
        process.exitCode = 3;
      } else await say(process.stdout, name + " is fine\\n");
      writeFileSync(name.replace(":", "-") + ".done", "");`,
    );

    return names.map((name) => ({
      name,
      command: `node tool.mjs ${name}${name === broken || broken === "all" ? " broken" : ""}`,
    }));
  }

  const done = () =>
    names.filter((name) => existsSync(join(root, `${name.replace(":", "-")}.done`)));

  it("finishes every check and names the first when it fails", async () => {
    const broken = "typecheck";

    const { exitCode, output, listeners } = await run({
      checks: fixture(broken),
      // One at a time, so the later checks have yet to start when this one fails.
      env: { ...shellEnv, MR_STREAMER_CHECK_JOBS: "1" },
    });

    expect(exitCode).toBe(1);
    expect(done()).toEqual(names);
    expect(output).toMatch(
      new RegExp(
        `\\[check\\] ${broken} failed \\(exit code 3\\) in [\\d.]+s\\n${broken} out 1\\n${broken} out 2\\n${broken} err\\n`,
      ),
    );
    expect(output.match(/ failed \(/g)).toHaveLength(1);
    expect(output.match(/ passed in /g)).toHaveLength(5);
    expect(output).not.toContain("is fine");
    expect(output.trimEnd().split("\n").at(-1)).toBe(`[check] 1 of 6 checks failed: ${broken}`);
    expect(listeners).toEqual([]);
  });

  it("keeps each failure's output together when all fail at once", async () => {
    const { exitCode, output } = await run({
      checks: fixture("all"),
      env: { ...shellEnv, MR_STREAMER_CHECK_JOBS: "6" },
    });

    expect(exitCode).toBe(1);

    for (const name of names) {
      expect(output).toContain(`s\n${name} out 1\n${name} out 2\n${name} err\n[check] `);
    }

    expect(output.trimEnd().split("\n").at(-1)).toBe(
      `[check] 6 of 6 checks failed: ${names.join(", ")}`,
    );
  });

  it("passes when every check does, and still shows a warning", async () => {
    const [first, ...others] = fixture();
    const warning = { name: "typecheck", command: `node -e "console.error('careful')"` };

    expect(first?.name).toBe(warning.name);
    const { exitCode, output } = await run({ checks: [warning, ...others] });

    expect(exitCode).toBe(0);
    expect(output).toMatch(/\[check\] typecheck passed in [\d.]+s\ncareful\n/);
    expect(output).not.toContain("failed");
  });

  it("fails when a check can't start", async () => {
    const { exitCode, output } = await run({
      root: join(root, "missing"),
      checks: [{ name: "lint", command: "node tool.mjs" }],
    });

    expect(exitCode).toBe(1);
    expect(output).toMatch(/\[check\] lint failed \(could not start: spawn .*ENOENT\)/);
    expect(output).toContain("[check] 1 of 1 checks failed: lint\n");
  });

  it.skipIf(process.platform === "win32")("fails when a check is killed", async () => {
    const { exitCode, output } = await run({
      checks: [{ name: "lint", command: `node -e "process.kill(process.pid, 'SIGKILL')" && true` }],
    });

    expect(exitCode).toBe(1);
    // The shell reports its child's signal as an exit code; a direct child reports the signal.
    expect(output).toContain("[check] lint failed (exit code 137)");

    writeFileSync(join(root, "die.mjs"), 'process.kill(process.pid, "SIGKILL");');
    const direct = await run({ checks: [{ name: "lint", command: "node die.mjs" }] });

    expect(direct.exitCode).toBe(1);
    expect(direct.output).toContain("[check] lint failed (ended by SIGKILL)");
  });
});

describe("an interrupted run", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);

      return true;
    } catch {
      return false;
    }
  };

  /** The process a stubborn check started, once it ignores signals. */
  const stubbornPid = () => {
    const file = join(root, "stubborn.pid");

    return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  };

  const started = () =>
    vi.waitFor(() => expect(stubbornPid()).toBeGreaterThan(0), { timeout: 5_000 });

  const killStubborn = () => {
    const pid = stubbornPid();

    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
  };

  beforeEach(() => {
    writeFileSync(
      join(root, "stubborn.mjs"),
      `import { renameSync, writeFileSync } from "node:fs";
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
      writeFileSync("stubborn.tmp", String(process.pid));
      renameSync("stubborn.tmp", "stubborn.pid");
      setInterval(() => {}, 60_000);`,
    );
    writeFileSync(
      join(root, "leaves.mjs"),
      `import { spawn } from "node:child_process";
      spawn(process.execPath, ["stubborn.mjs"], { stdio: "ignore" });`,
    );
    writeFileSync(join(root, "queued.mjs"), "process.exitCode = 1;");
  });

  it.each([
    ["SIGINT", 130, "node stubborn.mjs", 1_000],
    ["SIGTERM", 143, "node stubborn.mjs", 1_000],
    ["SIGHUP", 129, "node stubborn.mjs", 1_000],
    // As typecheck's chain runs: the shell, then the compiler it started.
    ["SIGTERM", 143, "node stubborn.mjs && node stubborn.mjs", 1_000],
    // The check ends at once and leaves behind a process that shares none of its pipes.
    ["SIGTERM", 143, "node leaves.mjs", 0],
  ] as const)(
    "stops on %s with %i, ending %s after %i ms",
    { timeout: 15_000 },
    async (signal, expected, command, grace) => {
      const signals = new EventEmitter();
      let output = "";

      const running = runCheck({
        root,
        env: { ...shellEnv, MR_STREAMER_CHECK_JOBS: "1" },
        checks: [
          { name: "typecheck", command },
          { name: "lint", command: "node queued.mjs" },
        ],
        signals,
        write: (text) => (output += text),
      });

      try {
        await started();
        // The time a check gets to end by itself passes at once, and no more of it than `grace`.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        signals.emit(signal);
        vi.advanceTimersByTime(grace);
        vi.useRealTimers();
        expect(await awaitWithin(running, "the interrupted run")).toBe(expected);
        expect(alive(stubbornPid())).toBe(false);
        // Neither the check that was stopped nor the one that never ran counts as failed.
        expect(output).toBe(`[check] Interrupted by ${signal}.\n`);
        expect(signals.eventNames()).toEqual([]);
      } finally {
        vi.useRealTimers();
        signals.emit(signal);
        killStubborn();
        await awaitWithin(running, "cleanup").catch(() => undefined);
      }
    },
  );

  /** A checkout holding only the real script, reached through a link as a linked folder would be. */
  function command(scripts: Record<string, string>, flags: string[] = []) {
    writeManifest(scripts);
    mkdirSync(join(root, "scripts"));
    writeFileSync(
      join(root, "scripts/check.ts"),
      readFileSync(join(repository, "scripts/check.ts")),
    );
    writeFileSync(join(root, "scripts/docs-references.ts"), "");
    symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "junction");
    symlinkSync(root, join(root, "linked"), "junction");

    const child = spawn(process.execPath, [...flags, join(root, "linked/scripts/check.ts")], {
      env: shellEnv,
      stdio: ["ignore", "ignore", "pipe"],
    });

    let output = "";

    child.stderr.setEncoding("utf8").on("data", (text: string) => (output += text));

    const ended = once(child, "close");

    /** Ends the command, so nothing still uses the folder when it is removed. */
    const end = async () => {
      child.kill("SIGKILL");
      killStubborn();
      await awaitWithin(ended, "cleanup");
    };

    return { child, ended, end, output: () => output };
  }

  it.each([{ flags: [] }, { flags: ["--preserve-symlinks-main"] }])(
    "runs as a command from a linked folder with $flags",
    { timeout: 15_000 },
    async ({ flags }) => {
      const good = "node --version";

      const { ended, end, output } = command(
        {
          typecheck: good,
          "fmt:check": good,
          lint: "node queued.mjs",
          knip: good,
          actionlint: good,
        },
        flags,
      );

      try {
        expect(await awaitWithin(ended, "the command", 10_000)).toEqual([1, null]);
        expect(output()).toContain("[check] 1 of 6 checks failed: lint\n");
      } finally {
        await end();
      }
    },
  );

  it("does nothing when imported, whatever the first argument is", () => {
    const script = pathToFileURL(join(repository, "scripts/check.ts")).href;
    const code = `await import(${JSON.stringify(script)}); console.log("imported");`;

    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", code, "not-a-file"],
      { cwd: root, env: shellEnv, encoding: "utf8", timeout: 5_000 },
    );

    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: "imported\n", stderr: "" });
  });

  it.skipIf(process.platform === "win32").each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)(
    "ends the command and its checks on a real %s",
    { timeout: 15_000 },
    async (signal, expected) => {
      const stubborn = "node stubborn.mjs";

      // The second a check gets to end by itself takes a twentieth of one in the command.
      const hurry =
        "const wait = setTimeout; globalThis.setTimeout = (run, ms) => wait(run, ms / 20);";

      const { child, ended, end, output } = command(
        {
          typecheck: stubborn,
          "fmt:check": "node --version",
          lint: "node --version",
          knip: "node --version",
          actionlint: "node --version",
        },
        ["--import", `data:text/javascript,${encodeURIComponent(hurry)}`],
      );

      try {
        await started();
        child.kill(signal);
        expect(await awaitWithin(ended, "the command")).toEqual([expected, null]);
        expect(output()).toContain(`[check] Interrupted by ${signal}.\n`);
        expect(alive(stubbornPid())).toBe(false);
      } finally {
        await end();
      }
    },
  );
});
