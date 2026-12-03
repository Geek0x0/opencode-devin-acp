import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPlugin } from "../../src/index.js";

/**
 * Gated end-to-end test: it uses the real plugin wiring, the real `devin`
 * binary, the real account and the real network. Without `DEVIN_E2E` the whole
 * suite is skipped, so `npx vitest run` never needs auth or connectivity.
 *
 * Run with `DEVIN_E2E=1 npx vitest run test/e2e` (or `npm run test:e2e`).
 * `DEVIN_E2E_MODEL` overrides the model id; the default is a Free variant so
 * the two turns do not consume paid quota.
 */
const ENABLED = Boolean(process.env.DEVIN_E2E);
const MODEL_ID = process.env.DEVIN_E2E_MODEL ?? "swe-2-1-medium";
const SETUP_TIMEOUT_MS = 120_000;
const READ_TURN_TIMEOUT_MS = 180_000;
const PERMISSION_TURN_TIMEOUT_MS = 240_000;
const OPENCODE_SESSION = "ses_devin_e2e";

type PermissionCall = {
  sessionID: string;
  agent?: string;
  action: string;
  resources: string[];
};

type RunTurnOptions = {
  /**
   * A rejected permission may still end the turn with an `error` part. The
   * permission scenario only asserts the artifact, so it tolerates that;
   * infrastructure failures are still caught by the permission-call assertion.
   */
  tolerateError?: boolean;
};

describe.skipIf(!ENABLED)("devin ACP end-to-end", () => {
  let sessionDir: string;
  let outsideDir: string;
  let artifactPath: string;
  let dispose: (() => Promise<void> | void) | undefined;
  let model: LanguageModelV3;
  const permissionCalls: PermissionCall[] = [];
  const logs: string[] = [];

  beforeAll(async () => {
    sessionDir = await mkdtemp(join(tmpdir(), "devin-e2e-session-"));
    outsideDir = await mkdtemp(join(tmpdir(), "devin-e2e-outside-"));
    artifactPath = join(outsideDir, "permission-artifact.txt");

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

    const cleanup = await createPlugin({
      log: (message) => logs.push(message),
      env: process.env,
    }).setup(ctx);
    if (typeof cleanup === "function") dispose = cleanup;

    expect(sdkCallback).toBeDefined();
    const event: any = { package: "devin", options: {} };
    sdkCallback!(event);
    model = event.sdk.languageModel(MODEL_ID);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await dispose?.();
    if (sessionDir !== undefined) await rm(sessionDir, { recursive: true, force: true });
    if (outsideDir !== undefined) await rm(outsideDir, { recursive: true, force: true });
  }, 60_000);

  async function runTurn(text: string, timeoutMs: number, options: RunTurnOptions = {}): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
    const deltas: string[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.type === "text-delta") deltas.push(value.delta);
        if (value.type === "error" && !options.tolerateError) {
          const error = (value as { error?: unknown }).error;
          throw error instanceof Error ? error : new Error(String(error));
        }
      }
    } finally {
      clearTimeout(timer);
    }

    if (controller.signal.aborted) throw new Error(`Devin turn exceeded ${timeoutMs} ms`);
    return deltas.join("");
  }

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

      // The prompt must exercise the bridge: the ACP session defaults to
      // `accept-edits`, so only Exec / out-of-workspace writes raise a request.
      expect(
        permissionCalls.length,
        `no permission request was raised; plugin logs:\n${logs.join("\n")}`,
      ).toBeGreaterThan(0);
      // Only outcome assertion: whether Devin continued or aborted the turn
      // after the rejection, the target must not exist.
      expect(existsSync(artifactPath)).toBe(false);
    },
    PERMISSION_TURN_TIMEOUT_MS + 30_000,
  );
});
