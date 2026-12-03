import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { DevinSettings } from "../types.js";

/**
 * Global CLI flags observed in stage 0. They are rejected after the `acp`
 * subcommand, so they must be emitted before it.
 */
const VERBOSITY_ARGS = ["--verbosity", "1"] as const;

/**
 * Builds the `devin` argv for an ACP child process.
 *
 * Stage-0 finding: `--process-model`, `--verbosity`, `--permission-mode` and
 * `--sandbox` are global options and must precede `acp`; `--model` and
 * `--cloud` belong to the `acp` subcommand. `extraArgs` is appended verbatim
 * and intentionally not deduplicated: repeated flags are undefined CLI
 * behaviour, and the user's ordering is preserved.
 */
export function buildSpawnArgs(opts: { settings: DevinSettings; modelID: string }): string[] {
  const { settings, modelID } = opts;
  const args: string[] = [
    "--process-model",
    settings.processModel,
    ...VERBOSITY_ARGS,
    "--permission-mode",
    settings.permissionMode,
  ];

  if (settings.sandbox) args.push("--sandbox");

  args.push("acp", "--model", modelID);

  if (settings.cloud) args.push("--cloud");

  args.push(...settings.extraArgs);
  return args;
}

/**
 * Spawns the configured Devin binary as an ACP server over stdio. `env` is
 * passed through unchanged; the caller owns cwd and environment resolution.
 */
export function spawnDevin(opts: {
  settings: DevinSettings;
  modelID: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): ChildProcessWithoutNullStreams {
  const child = spawn(opts.settings.binary, buildSpawnArgs(opts), {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return child as ChildProcessWithoutNullStreams;
}
