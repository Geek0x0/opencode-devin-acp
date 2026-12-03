import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SessionPool } from "../../src/acp/pool.js";
import { AcpRpcError } from "../../src/acp/rpc.js";
import { spawnDevin } from "../../src/acp/spawn.js";
import { createPlugin } from "../../src/index.js";
import { AcpFatalError, AcpRestartError, type PoolKey } from "../../src/types.js";

/**
 * Gated end-to-end test: it uses the real plugin wiring, the real `devin`
 * binary, the real account and the real network. Unless `DEVIN_E2E` is exactly
 * `1` the whole suite is skipped, so `npx vitest run` never needs auth or
 * connectivity.
 *
 * Run with `DEVIN_E2E=1 npx vitest run test/e2e` (or `npm run test:e2e`).
 * `DEVIN_E2E_MODEL` overrides the model id; the default is a Free variant so
 * the turns do not consume paid quota.
 */
const ENABLED = process.env.DEVIN_E2E === "1";
const MODEL_ID = process.env.DEVIN_E2E_MODEL ?? "swe-2-1-medium";
const SETUP_TIMEOUT_MS = 120_000;
const ABORT_TURN_TIMEOUT_MS = 180_000;
const READ_TURN_TIMEOUT_MS = 180_000;
const PERMISSION_TURN_TIMEOUT_MS = 240_000;
/** Spec §10: abort must leave no child process within 3 s. */
const ABORT_SHUTDOWN_MS = 3_000;
const OPENCODE_SESSION = "ses_devin_e2e";
/** Dedicated pool key so the abort case always owns the child it asserts on. */
const ABORT_SESSION = "ses_devin_e2e_abort";

type PermissionCall = {
  sessionID: string;
  agent?: string;
  action: string;
  resources: string[];
};

type RunTurnOptions = {
  /**
   * A rejected permission may still end the turn with an `error` part. Only
   * that expected rejection/abort path is tolerated: transport deaths
   * (`AcpRpcError` with `transport: true`), `AcpFatalError` and
   * `AcpRestartError` still fail the test.
   */
  tolerateError?: boolean;
};

function isInfrastructureError(error: unknown): boolean {
  if (error instanceof AcpRpcError) return error.transport;
  return error instanceof AcpFatalError || error instanceof AcpRestartError;
}

function childAlive(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe.skipIf(!ENABLED)("devin ACP end-to-end", () => {
  let sessionDir: string;
  let outsideDir: string;
  let artifactPath: string;
  let dispose: (() => Promise<void> | void) | undefined;
  let restoreAcquire: (() => void) | undefined;
  let capturedPool: SessionPool | undefined;
  let model: LanguageModelV3;
  const children: ChildProcessWithoutNullStreams[] = [];
  const permissionCalls: PermissionCall[] = [];
  const logs: string[] = [];

  beforeAll(async () => {
    sessionDir = await mkdtemp(join(tmpdir(), "devin-e2e-session-"));
    outsideDir = await mkdtemp(join(tmpdir(), "devin-e2e-outside-"));
    artifactPath = join(outsideDir, "permission-artifact.txt");

    // The pool is private to `createPlugin`; capture the instance from its
    // first `acquire` so the abort case can assert `liveCount === 0`.
    const originalAcquire = SessionPool.prototype.acquire;
    const acquireSpy = vi.spyOn(SessionPool.prototype, "acquire").mockImplementation(function (
      this: SessionPool,
      key: PoolKey,
    ) {
      capturedPool = this;
      return originalAcquire.call(this, key);
    });
    restoreAcquire = () => acquireSpy.mockRestore();

    let sdkCallback: ((event: any) => void) | undefined;
    const ctx = {
      // Bootstrap layer (spec §8): the only settings surface available while
      // the catalog loads and the pool is created.
      options: {
        settings: {
          binary: process.env.DEVIN_BIN ?? "devin",
          modelsTTLms: 86_400_000,
          maxProcesses: 2,
          idleTTLms: 1_800_000,
        },
      },
      provider: {
        transform: async (callback: (editor: { add(input: unknown): void }) => void) => {
          callback({ add: () => {} });
          return { dispose: async () => {} };
        },
        reload: async () => {},
      },
      aisdk: {
        hook: async (name: string, callback: (event: any) => void) => {
          if (name === "sdk") sdkCallback = callback;
          return { dispose: async () => {} };
        },
      },
      session: {
        hook: async () => ({ dispose: async () => {} }),
        get: async ({ sessionID }: { sessionID: string }) => ({
          id: sessionID,
          location: { directory: sessionDir },
        }),
      },
      permission: {
        assert: async (input: PermissionCall) => {
          permissionCalls.push(input);
          throw new Error("e2e: user rejected the permission request");
        },
      },
    } as unknown as OpenCodePlugin.Context;

    // Record every real child so the abort case can check it exited.
    const spawn = (opts: Parameters<typeof spawnDevin>[0]): ChildProcessWithoutNullStreams => {
      const child = spawnDevin(opts);
      children.push(child);
      return child;
    };

    const cleanup = await createPlugin({
      log: (message) => logs.push(message),
      env: process.env,
      spawn,
    }).setup(ctx);
    if (typeof cleanup === "function") dispose = cleanup;

    expect(sdkCallback).toBeDefined();
    const event: any = { package: "devin", options: {} };
    sdkCallback!(event);
    model = event.sdk.languageModel(MODEL_ID);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await dispose?.();
    } finally {
      try {
        restoreAcquire?.();
      } finally {
        try {
          if (sessionDir !== undefined) await rm(sessionDir, { recursive: true, force: true });
        } finally {
          if (outsideDir !== undefined) await rm(outsideDir, { recursive: true, force: true });
        }
      }
    }
  }, 60_000);

  async function runTurn(text: string, timeoutMs: number, options: RunTurnOptions = {}): Promise<string> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deltas: string[] = [];
    try {
      timer = setTimeout(() => controller.abort(), timeoutMs);
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        headers: {
          "x-opencode-session": OPENCODE_SESSION,
          "x-opencode-agent": "build",
          "x-opencode-cwd": sessionDir,
        },
        abortSignal: controller.signal,
      });

      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.type === "text-delta") deltas.push(value.delta);
        if (value.type === "error") {
          const error = (value as { error?: unknown }).error;
          if (!options.tolerateError || isInfrastructureError(error)) {
            throw error instanceof Error ? error : new Error(String(error));
          }
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (controller.signal.aborted) throw new Error(`Devin turn exceeded ${timeoutMs} ms`);
    return deltas.join("");
  }

  it(
    "aborts a running turn and leaves no devin acp child",
    async () => {
      // Earlier cases may have left an idle child behind, and vitest may run
      // this file's cases in any order: this case uses its own session (pool
      // key) and only asserts over children spawned by it.
      const startChildren = children.length;
      const startLive = capturedPool?.liveCount ?? 0;
      const controller = new AbortController();
      const { stream } = await model.doStream({
        prompt: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Write a detailed 3000-word essay about the history of computing. Do not use any tools.",
              },
            ],
          },
        ],
        headers: {
          "x-opencode-session": ABORT_SESSION,
          "x-opencode-agent": "build",
          "x-opencode-cwd": sessionDir,
        },
        abortSignal: controller.signal,
      });

      const reader = stream.getReader();
      let abortAt = 0;
      try {
        await waitUntil(
          () =>
            capturedPool !== undefined &&
            capturedPool.liveCount > 0 &&
            children.length > startChildren,
          ABORT_TURN_TIMEOUT_MS,
          "the devin acp child to start",
        );

        // Abort only once the turn has produced something, so the signal lands
        // mid-turn rather than before the prompt was sent. `stream-start` is
        // written before the session is acquired, so it proves nothing here.
        let first = await reader.read();
        while (!first.done && first.value?.type === "stream-start") first = await reader.read();
        expect(first.done).toBe(false);
        const part = first.value;
        if (part?.type === "error") {
          const error = (part as { error?: unknown }).error;
          throw error instanceof Error ? error : new Error(String(error));
        }

        // Measure the shutdown from the abort itself. The drain below awaits
        // `abortTurn()` -> `invalidateSession` -> `client.close()` ->
        // `rpc.close()` -> child exit, so when `read()` reports `done` the
        // children are already gone; polling `liveCount` afterwards would be a
        // no-op and a slow close could never fail the bound.
        abortAt = Date.now();
        controller.abort();
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }

      const owned = children.slice(startChildren);
      const deadline = abortAt + ABORT_SHUTDOWN_MS;
      while (
        Date.now() < deadline &&
        ((capturedPool?.liveCount ?? 0) > startLive || owned.some(childAlive))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const elapsed = Date.now() - abortAt;
      const strayPids = owned.filter(childAlive).map((child) => child.pid);
      console.log(`[devin-e2e] abort shutdown ${elapsed}ms (bound ${ABORT_SHUTDOWN_MS}ms)`);
      expect(
        elapsed,
        `abort shutdown took ${elapsed}ms, over the ${ABORT_SHUTDOWN_MS}ms bound; running pids=${JSON.stringify(strayPids)}; plugin logs:\n${logs.join("\n")}`,
      ).toBeLessThanOrEqual(ABORT_SHUTDOWN_MS);
      expect(
        capturedPool?.liveCount,
        `pool has ${capturedPool?.liveCount} live entries after abort, baseline ${startLive}; running pids=${JSON.stringify(strayPids)}; plugin logs:\n${logs.join("\n")}`,
      ).toBe(startLive);
      expect(
        strayPids,
        `devin acp children still running after abort; plugin logs:\n${logs.join("\n")}`,
      ).toEqual([]);
    },
    ABORT_TURN_TIMEOUT_MS,
  );

  it(
    "streams non-empty text for a read-only prompt",
    async () => {
      const text = await runTurn("Reply with the single word: pong. Do not use any tools.", READ_TURN_TIMEOUT_MS);
      expect(text.trim().length).toBeGreaterThan(0);
    },
    READ_TURN_TIMEOUT_MS + 30_000,
  );

  it(
    "rejects an out-of-workspace write and leaves no artifact",
    async () => {
      permissionCalls.length = 0;
      const prompt = [
        "Use your shell command tool to run exactly this command:",
        `printf 'devin-e2e' > "${artifactPath}"`,
        "Run it as a shell command. Do not create the file with a file-write or edit tool.",
      ].join("\n");

      await runTurn(prompt, PERMISSION_TURN_TIMEOUT_MS, { tolerateError: true });

      // The prompt must exercise the bridge on the target: the ACP session
      // defaults to `accept-edits`, so only Exec / out-of-workspace writes
      // raise a request, and it must name the artifact path itself (not just
      // the directory, which an `ls`/`stat` would satisfy).
      const targeted = permissionCalls.find(
        (call) =>
          (call.action === "bash" || call.action === "edit") &&
          call.resources.some((resource) => resource.includes(artifactPath)),
      );
      expect(
        targeted,
        `no bash/edit permission request targeted ${artifactPath}; captured ${JSON.stringify(permissionCalls)}; plugin logs:\n${logs.join("\n")}`,
      ).toBeDefined();
      // Only outcome assertion: whether Devin continued or aborted the turn
      // after the rejection, the target must not exist.
      expect(existsSync(artifactPath)).toBe(false);
    },
    PERMISSION_TURN_TIMEOUT_MS + 30_000,
  );
});
