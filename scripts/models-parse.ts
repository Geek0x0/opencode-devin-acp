/**
 * Devin model catalog loader.
 *
 * `loadCatalog(settings)` is the module Task 5 consumes (provider registration):
 * it reads a fresh `.cache/models.json`, otherwise shells
 * `devin models list --format json`, caches the payload for `settings.modelsTTLms`
 * (default 24h) and returns `{ models, families }`.
 *
 * The implementation lives in `src/models.ts` so it is part of the compiled
 * package (`tsconfig.build.json` only includes `src`); this module re-exports it
 * and adds a manual CLI entry point:
 *
 *   node --experimental-strip-types scripts/models-parse.ts
 *
 * prints the parsed catalog for the default settings. Note that, like every
 * module in this repo, relative imports use `.js` specifiers, so the CLI needs a
 * TS-aware runner (vitest/tsx) rather than bare `node --experimental-strip-types`.
 */
import { pathToFileURL } from "node:url";
import { loadCatalog } from "../src/models.js";
import type { Catalog, DevinSettings } from "../src/types.js";

export { loadCatalog };

/** Spec §8 defaults plus the Task 0 session-mode default (R10). */
export const DEFAULT_SETTINGS: DevinSettings = {
  binary: "devin",
  permissionMode: "normal",
  sessionMode: "accept-edits",
  sandbox: false,
  processModel: "in-process",
  modelsTTLms: 86_400_000,
  maxProcesses: 8,
  idleTTLms: 1_800_000,
  extraArgs: [],
  cloud: false,
};

async function main(): Promise<void> {
  const catalog: Catalog = await loadCatalog(DEFAULT_SETTINGS);
  process.stdout.write(`${JSON.stringify(catalog, null, 2)}\n`);
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
