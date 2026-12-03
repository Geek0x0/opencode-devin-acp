import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import { SessionPool } from "../src/acp/pool.js";
import { MAX_TIMER_DELAY_MS } from "../src/config.js";
import Plugin, { createPlugin, Plugin as NamedPlugin } from "../src/index.js";

const mocks = vi.hoisted(() => ({ loadCatalog: vi.fn() }));

vi.mock("../src/models.js", () => ({ loadCatalog: mocks.loadCatalog }));

beforeEach(() => {
  mocks.loadCatalog.mockReset();
});

function fakeContext(options: Record<string, unknown> = {}) {
  const added: unknown[] = [];
  const disposals: Array<ReturnType<typeof vi.fn>> = [];
  const sessionDisposals: Array<ReturnType<typeof vi.fn>> = [];
  const transform = vi.fn(async (callback: (editor: { add(input: unknown): void }) => void) => {
    callback({ add: (input) => added.push(input) });
    const dispose = vi.fn(async () => {});
    disposals.push(dispose);
    return { dispose };
  });
  const hook = vi.fn(
    async (_name: string, _callback: (...args: any[]) => unknown, _options?: unknown) => {
      const dispose = vi.fn(async () => {});
      disposals.push(dispose);
      return { dispose };
    },
  );
  const sessionHook = vi.fn(async (_name: string, _callback?: unknown, _options?: unknown) => {
    const dispose = vi.fn(async () => {});
    sessionDisposals.push(dispose);
    return { dispose };
  });
  const sessionGet = vi.fn(async ({ sessionID }: { sessionID: string }) => ({
    id: sessionID,
    location: { directory: "/tmp/work" },
  }));
  const reload = vi.fn(async () => {});
  const permissionAssert = vi.fn(async () => {});
  const ctx = {
    options,
    provider: { transform, reload },
    aisdk: { hook },
    session: { hook: sessionHook, get: sessionGet },
    permission: { assert: permissionAssert },
  } as unknown as OpenCodePlugin.Context;
  return {
    ctx,
    added,
    disposals,
    sessionDisposals,
    transform,
    hook,
    sessionHook,
    sessionGet,
    reload,
    permissionAssert,
  };
}

function testPlugin(log = vi.fn()) {
  return createPlugin({ log, env: {} });
}

/**
 * Minimal stdio child for the ACP transport. `pid` stays undefined so
 * `AcpRpc.close()` returns without waiting on an exit event; nothing is ever
 * written to or read from a real process.
 */
function fakeChild(): any {
  const stdout = new EventEmitter() as any;
  stdout.setEncoding = () => {};
  const stderr = new EventEmitter() as any;
  stderr.setEncoding = () => {};
  const stdin = new EventEmitter() as any;
  stdin.write = vi.fn(() => true);
  stdin.end = vi.fn();

  const child = new EventEmitter() as any;
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = stdin;
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const TEST_MODEL = {
  modelID: "test-model",
  name: "Test Model",
  family: "test",
  limit: { context: 1_000, output: 1_000 },
  cost: { input: 0, output: 0, cache: { read: 0 } },
};

const TEST_CATALOG = { models: [TEST_MODEL], families: ["test"] };

type FakeAcpChild = {
  child: any;
  written: any[];
  requestsOf(method: string): any[];
};

/**
 * Scripted stdio child for index-level wiring tests. It answers the session
 * handshake and every prompt, and optionally asks for permission before the
 * prompt completes. `pid` stays undefined so `AcpRpc.close()` returns without
 * waiting on an exit event.
 */
function fakeAcpChild(opts: { sessionId?: string; askPermission?: boolean } = {}): FakeAcpChild {
  const sessionId = opts.sessionId ?? "acp-session-1";
  const stdout = new EventEmitter() as any;
  stdout.setEncoding = () => {};
  const stderr = new EventEmitter() as any;
  stderr.setEncoding = () => {};
  const written: any[] = [];

  let nextServerRequestId = 9000;
  let permissionRequestId: number | undefined;
  let promptId: number | string | undefined;

  const send = (message: unknown): void => {
    queueMicrotask(() => stdout.emit("data", `${JSON.stringify(message)}\n`));
  };
  const reply = (id: number | string, result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };

  const handle = (message: any): void => {
    // A response to our own `session/request_permission`; finish the prompt.
    if (message.id !== undefined && message.method === undefined) {
      if (permissionRequestId !== undefined && message.id === permissionRequestId) {
        permissionRequestId = undefined;
        if (promptId !== undefined) {
          const id = promptId;
          promptId = undefined;
          reply(id, { stopReason: "end_turn" });
        }
      }
      return;
    }
    if (typeof message.method !== "string" || message.id === undefined) return;

    switch (message.method) {
      case "initialize":
        reply(message.id, { protocolVersion: 1, agentCapabilities: {} });
        return;
      case "session/new":
        reply(message.id, { sessionId });
        return;
      case "session/set_config_option":
        reply(message.id, { configOptions: [] });
        return;
      case "session/prompt":
        promptId = message.id;
        if (opts.askPermission) {
          // Real Devin emits `tool_call` before asking, which is how the
          // client enriches the request with title/kind/rawInput.
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "toolu_1",
                title: "Edit file",
                kind: "edit",
                rawInput: { path: "/tmp/x" },
              },
            },
          });
          permissionRequestId = nextServerRequestId++;
          send({
            jsonrpc: "2.0",
            id: permissionRequestId,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: {
                toolCallId: "toolu_1",
                title: "Edit file",
                kind: "edit",
                rawInput: { path: "/tmp/x" },
              },
              options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
            },
          });
        } else {
          promptId = undefined;
          reply(message.id, { stopReason: "end_turn" });
        }
        return;
      default:
        reply(message.id, {});
    }
  };

  const stdin = new EventEmitter() as any;
  stdin.write = vi.fn((chunk: string) => {
    for (const line of String(chunk).split("\n")) {
      if (line.trim().length === 0) continue;
      const message = JSON.parse(line);
      written.push(message);
      handle(message);
    }
    return true;
  });
  stdin.end = vi.fn();

  const child = new EventEmitter() as any;
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = stdin;
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();

  return {
    child,
    written,
    requestsOf: (method) => written.filter((entry) => entry.method === method),
  };
}

/** Runs the scoped sdk hook for one event and returns that event. */
function sdkEvent(hook: ReturnType<typeof fakeContext>["hook"], options: Record<string, unknown> = {}): any {
  const call = hook.mock.calls.find((entry) => entry[0] === "sdk");
  expect(call).toBeDefined();
  const event: any = { package: "devin", options };
  call![1](event);
  return event;
}

/** Drives one language-model stream to completion. */
async function runPrompt(model: any, headers: Record<string, string> = { "x-opencode-session": "ses_test" }): Promise<void> {
  const { stream } = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    headers,
  });
  const reader = stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

describe("opencode-devin-plugin entrypoint", () => {
  it("default-exports the named plugin definition", () => {
    expect(Plugin).toBe(NamedPlugin);
    expect(Plugin.id).toBe("devin");
    expect(typeof Plugin.setup).toBe("function");
  });

  it("registers the provider and the scoped sdk hook, then disposes both", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const { ctx, added, disposals, transform, hook } = fakeContext();

    const dispose = await testPlugin().setup(ctx);

    expect(transform).toHaveBeenCalledTimes(1);
    expect(added).toHaveLength(1);
    expect(hook).toHaveBeenCalledWith("sdk", expect.any(Function), { providerID: "devin" });

    expect(typeof dispose).toBe("function");
    await dispose?.();
    expect(disposals).toHaveLength(2);
    for (const disposeRegistration of disposals) expect(disposeRegistration).toHaveBeenCalledTimes(1);
  });

  it("clears the TTL refresh timer on cleanup", async () => {
    vi.useFakeTimers();
    try {
      mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
      const { ctx } = fakeContext();

      const dispose = await testPlugin().setup(ctx);
      expect(vi.getTimerCount()).toBe(1);

      await dispose?.();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never throws out of setup when registration fails", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const ctx = {
      options: {},
      provider: {
        transform: vi.fn(async () => {
          throw new Error("provider unavailable");
        }),
        reload: vi.fn(async () => {}),
      },
      aisdk: { hook: vi.fn(async () => ({ dispose: async () => {} })) },
    } as unknown as OpenCodePlugin.Context;

    const dispose = await testPlugin().setup(ctx);

    expect(typeof dispose).toBe("function");
    await expect(dispose?.()).resolves.toBeUndefined();
  });

  it("resolves settings from plugin options and env, then loads the catalog with them", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const { ctx } = fakeContext({
      settings: { binary: "/opt/devin", maxProcesses: 2, modelsTTLms: 1_234 },
    });
    const plugin = createPlugin({ log: vi.fn(), env: { DEVIN_BIN: "/env/devin" } });

    const dispose = await plugin.setup(ctx);

    expect(mocks.loadCatalog).toHaveBeenCalledWith(
      expect.objectContaining({ binary: "/env/devin", maxProcesses: 2, modelsTTLms: 1_234 }),
    );
    await dispose?.();
  });

  it("also accepts flat plugin options as settings", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const { ctx } = fakeContext({ binary: "/flat/devin", permissionMode: "smart" });

    const dispose = await testPlugin().setup(ctx);

    expect(mocks.loadCatalog).toHaveBeenCalledWith(
      expect.objectContaining({ binary: "/flat/devin", permissionMode: "smart" }),
    );
    await dispose?.();
  });

  it("passes the resolved settings to registerProvider", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const { ctx } = fakeContext({ settings: { binary: "/opt/devin", maxProcesses: 2 } });
    const register = vi.fn();
    const plugin = createPlugin({ log: vi.fn(), env: {}, register });

    const dispose = await plugin.setup(ctx);

    expect(register).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ binary: "/opt/devin", maxProcesses: 2 }),
      expect.objectContaining({ defaultModelID: "default" }),
    );
    await dispose?.();
  });

  it("falls back to defaults when the options object cannot be read", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const options: Record<string, unknown> = {};
    Object.defineProperty(options, "settings", {
      get() {
        throw new Error("options exploded");
      },
    });
    const { ctx, added } = fakeContext(options);
    const log = vi.fn();

    const dispose = await testPlugin(log).setup(ctx);

    expect(added).toHaveLength(1);
    expect(log.mock.calls.some(([message]) => String(message).includes("settings resolution failed"))).toBe(true);
    await dispose?.();
  });

  it("clamps a 30-day TTL and refreshes only at Node's maximum timer delay", async () => {
    vi.useFakeTimers();
    try {
      mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
      const { ctx } = fakeContext({ settings: { modelsTTLms: 2_592_000_000 } });
      const plugin = createPlugin({ log: vi.fn(), env: {} });

      const dispose = await plugin.setup(ctx);
      expect(mocks.loadCatalog).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS - 1);
      expect(mocks.loadCatalog).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.loadCatalog).toHaveBeenCalledTimes(2);

      await dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not claim fallback models when the catalog load fails", async () => {
    mocks.loadCatalog.mockRejectedValue(new Error("catalog exploded"));
    const log = vi.fn();
    const { ctx } = fakeContext();

    const dispose = await testPlugin(log).setup(ctx);

    const messages = log.mock.calls.map(([message]) => String(message));
    expect(messages.some((message) => message.includes("catalog exploded"))).toBe(true);
    expect(messages.some((message) => message.includes("registering without catalog models"))).toBe(true);
    expect(messages.some((message) => message.includes("fallback models"))).toBe(false);
    await dispose?.();
  });

  it("keeps setup logs out of console.warn when a logger is injected", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { ctx } = fakeContext();
      const dispose = await testPlugin().setup(ctx);
      await dispose?.();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("registers the four devin-scoped session hooks and disposes them", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [], families: [] });
    const { ctx, sessionHook, sessionDisposals } = fakeContext();

    const dispose = await testPlugin().setup(ctx);

    expect(sessionHook).toHaveBeenCalledTimes(4);
    for (const call of sessionHook.mock.calls) {
      expect(call[2]).toEqual({ providerID: "devin" });
    }
    expect(sessionDisposals).toHaveLength(4);

    await dispose?.();
    for (const disposeHook of sessionDisposals) expect(disposeHook).toHaveBeenCalledTimes(1);
  });

  it("spawns with the runtime permissionMode from the sdk hook event", async () => {
    mocks.loadCatalog.mockResolvedValue({
      models: [
        {
          modelID: "test-model",
          name: "Test Model",
          family: "test",
          limit: { context: 1_000, output: 1_000 },
          cost: { input: 0, output: 0, cache: { read: 0 } },
        },
      ],
      families: ["test"],
    });
    const spawn = vi.fn(() => fakeChild());
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);

    const sdkCall = hook.mock.calls.find((call) => call[0] === "sdk");
    expect(sdkCall).toBeDefined();
    const event: any = { package: "devin", options: { permissionMode: "smart" } };
    sdkCall![1](event);

    const model = event.sdk.languageModel("test-model");
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session": "ses_test" },
    });

    await waitFor(() => spawn.mock.calls.length > 0);
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ permissionMode: "smart" }),
        modelID: "test-model",
      }),
    );

    await stream.cancel();
    await dispose?.();
  });

  it("applies the configured session mode when the pool creates a client", async () => {
    mocks.loadCatalog.mockResolvedValue(TEST_CATALOG);
    const fake = fakeAcpChild();
    const spawn = vi.fn(() => fake.child);
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);

    await runPrompt(sdkEvent(hook, { sessionMode: "ask" }).sdk.languageModel("test-model"));

    expect(fake.requestsOf("session/set_config_option").map((entry) => entry.params)).toEqual([
      { sessionId: "acp-session-1", configId: "mode", value: "ask" },
    ]);
    await dispose?.();
  });

  it("sends no session mode override for the default accept-edits mode", async () => {
    mocks.loadCatalog.mockResolvedValue(TEST_CATALOG);
    const fake = fakeAcpChild();
    const spawn = vi.fn(() => fake.child);
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);

    await runPrompt(sdkEvent(hook).sdk.languageModel("test-model"));

    expect(fake.requestsOf("session/set_config_option")).toHaveLength(0);
    await dispose?.();
  });

  it("reuses one pool and one spawned process across languageModel calls", async () => {
    mocks.loadCatalog.mockResolvedValue(TEST_CATALOG);
    const fake = fakeAcpChild();
    const spawn = vi.fn(() => fake.child);
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);

    const event = sdkEvent(hook);
    await runPrompt(event.sdk.languageModel("test-model"));
    await runPrompt(event.sdk.languageModel("test-model"));

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(fake.requestsOf("session/new")).toHaveLength(1);
    await dispose?.();
  });

  it("disposes the ACP pool on cleanup", async () => {
    mocks.loadCatalog.mockResolvedValue(TEST_CATALOG);
    const fake = fakeAcpChild();
    const spawn = vi.fn(() => fake.child);
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);
    await runPrompt(sdkEvent(hook).sdk.languageModel("test-model"));

    const disposeSpy = vi.spyOn(SessionPool.prototype, "dispose");
    try {
      await dispose?.();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    } finally {
      disposeSpy.mockRestore();
    }
  });

  it("logs one line when a later settings resolution differs on a pool-captured key", async () => {
    mocks.loadCatalog.mockResolvedValue(TEST_CATALOG);
    const fake = fakeAcpChild();
    const spawn = vi.fn(() => fake.child);
    const log = vi.fn();
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log, env: {}, spawn }).setup(ctx);

    await runPrompt(sdkEvent(hook, { permissionMode: "smart" }).sdk.languageModel("test-model"));
    await runPrompt(sdkEvent(hook, { permissionMode: "dangerous" }).sdk.languageModel("test-model"));
    await runPrompt(sdkEvent(hook, { permissionMode: "autonomous" }).sdk.languageModel("test-model"));

    const warnings = log.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("ignoring provider settings change"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("permissionMode");
    expect(warnings[0]).not.toContain("sessionMode");
    await dispose?.();
  });

  it("logs one runtime-settings override naming the differing key", async () => {
    mocks.loadCatalog.mockResolvedValue(TEST_CATALOG);
    const log = vi.fn();
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log, env: {} }).setup(ctx);

    // The log is emitted when the runtime layer is resolved, before any turn.
    sdkEvent(hook, { sessionMode: "ask" }).sdk.languageModel("test-model");
    sdkEvent(hook, { sessionMode: "plan" }).sdk.languageModel("test-model");

    const overrides = log.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes("override the plugin bootstrap settings"));
    expect(overrides).toHaveLength(1);
    expect(overrides[0]).toContain("sessionMode");
    await dispose?.();
  });

  it("installs the permission handler on the created client", async () => {
    mocks.loadCatalog.mockResolvedValue(TEST_CATALOG);
    const fake = fakeAcpChild({ askPermission: true });
    const spawn = vi.fn(() => fake.child);
    const { ctx, hook, permissionAssert } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);

    await runPrompt(sdkEvent(hook).sdk.languageModel("test-model"), {
      "x-opencode-session": "ses_1",
      "x-opencode-agent": "build",
    });

    expect(permissionAssert).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "ses_1",
        agent: "build",
        action: "edit",
        resources: ["/tmp/x"],
      }),
    );
    await dispose?.();
  });
});
