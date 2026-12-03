import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { DevinSettings } from "../../src/types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { buildSpawnArgs, spawnDevin } from "../../src/acp/spawn.js";

function settings(overrides: Partial<DevinSettings> = {}): DevinSettings {
  return {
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
    ...overrides,
  };
}

describe("buildSpawnArgs", () => {
  it("puts global flags before the acp subcommand and --model after it", () => {
    const args = buildSpawnArgs({ settings: settings(), modelID: "swe-1.6" });

    expect(args).toEqual([
      "--process-model",
      "in-process",
      "--verbosity",
      "1",
      "--permission-mode",
      "normal",
      "acp",
      "--model",
      "swe-1.6",
    ]);
  });

  it("takes process model and permission mode from settings", () => {
    const args = buildSpawnArgs({
      settings: settings({ processModel: "daemon", permissionMode: "dangerous" }),
      modelID: "m",
    });

    expect(args.slice(0, 6)).toEqual([
      "--process-model",
      "daemon",
      "--verbosity",
      "1",
      "--permission-mode",
      "dangerous",
    ]);
  });

  it("adds --sandbox before acp when sandbox is enabled", () => {
    const args = buildSpawnArgs({ settings: settings({ sandbox: true }), modelID: "m" });

    expect(args.indexOf("--sandbox")).toBe(args.indexOf("acp") - 1);
  });

  it("adds --cloud after acp when cloud is enabled", () => {
    const args = buildSpawnArgs({ settings: settings({ cloud: true }), modelID: "m" });

    expect(args.slice(args.indexOf("acp"))).toEqual(["acp", "--model", "m", "--cloud"]);
  });

  it("appends extraArgs verbatim last", () => {
    const args = buildSpawnArgs({
      settings: settings({ extraArgs: ["--agent-type", "custom", "--refusal-fallback"] }),
      modelID: "m",
    });

    expect(args.slice(-3)).toEqual(["--agent-type", "custom", "--refusal-fallback"]);
  });

  it("does not deduplicate duplicate flags from extraArgs (undefined CLI behavior)", () => {
    const args = buildSpawnArgs({
      settings: settings({ extraArgs: ["--model", "other", "--permission-mode", "smart"] }),
      modelID: "m",
    });

    expect(args.filter((arg) => arg === "--model")).toHaveLength(2);
    expect(args.filter((arg) => arg === "--permission-mode")).toHaveLength(2);
    expect(args.slice(-4)).toEqual(["--model", "other", "--permission-mode", "smart"]);
  });
});

describe("spawnDevin", () => {
  it("spawns the configured binary with the built args, cwd, and env unchanged", () => {
    const child = { stdin: null } as unknown as ChildProcessWithoutNullStreams;
    spawnMock.mockReturnValueOnce(child);
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", DEVIN_TOKEN: "secret" };

    const result = spawnDevin({ settings: settings({ binary: "/opt/devin" }), modelID: "m", cwd: "/work", env });

    expect(result).toBe(child);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(
      "/opt/devin",
      ["--process-model", "in-process", "--verbosity", "1", "--permission-mode", "normal", "acp", "--model", "m"],
      { cwd: "/work", env, stdio: ["pipe", "pipe", "pipe"] },
    );
    const options = spawnMock.mock.calls[0]![2] as { env: NodeJS.ProcessEnv };
    expect(options.env).toBe(env);
  });
});
