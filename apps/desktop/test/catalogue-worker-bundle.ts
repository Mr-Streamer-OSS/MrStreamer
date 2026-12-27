// Vitest's global setup: bundles the catalogue worker once before any test runs, as the app's
// build does, and gives tests its path through `inject("catalogueWorker")`. Started from its
// source files instead, every start of the worker found and read some 150 modules one by one, a
// third or more of the start, and the tests that start the app start it again and again. Watch
// mode and runs with no selected desktop main tests make no bundle and give null: watch mode
// avoids stale bundles as source changes, and non-desktop-main runs never spawn the worker.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** The bundled catalogue worker's file, or null to start it from its source. */
    catalogueWorker: string | null;
  }
}

type CatalogueWorkerProject = Pick<TestProject, "provide"> & {
  readonly vitest: {
    readonly config: { readonly watch: boolean };
    readonly state: { getPaths(): readonly string[] };
  };
};

const normalizePath = (path: string) =>
  posix
    .normalize(path.replaceAll("\\", "/"))
    .replace(/^[A-Z]:(?=\/)/, (drive) => drive.toLowerCase())
    .replace(/\/+$/, "");

/**
 * Whether any selected test file can use the desktop main process's catalogue worker. Only tests
 * under `apps/desktop/test/` outside `apps/desktop/test/renderer/` touch it; an empty list falls
 * back to bundling so callers without collected paths do not degrade silently.
 */
export function needsCatalogueWorkerBundle(
  filepaths: readonly string[],
  desktopTestDir: string,
): boolean {
  if (filepaths.length === 0) return true;

  const base = normalizePath(desktopTestDir);
  const desktopPrefix = `${base}/`;
  const rendererPrefix = `${base}/renderer/`;

  return filepaths.some((filepath) => {
    const normalized = normalizePath(filepath);

    return normalized.startsWith(desktopPrefix) && !normalized.startsWith(rendererPrefix);
  });
}

export default async function bundleCatalogueWorker(project: CatalogueWorkerProject) {
  if (
    project.vitest.config.watch ||
    !needsCatalogueWorkerBundle(project.vitest.state.getPaths(), import.meta.dirname)
  ) {
    project.provide("catalogueWorker", null);

    return;
  }

  const outDir = await mkdtemp(join(tmpdir(), "catalogue-worker-"));
  await build({
    configFile: false,
    logLevel: "warn",
    build: {
      ssr: fileURLToPath(new URL("../src/main/ondemand/catalogue-worker.ts", import.meta.url)),
      outDir,
      target: "node24",
      minify: false,
      reportCompressedSize: false,
      rolldownOptions: { output: { entryFileNames: "catalogue-worker.js" } },
    },
    ssr: { noExternal: true },
  });
  project.provide("catalogueWorker", join(outDir, "catalogue-worker.js"));

  return () => rm(outDir, { recursive: true, force: true });
}
