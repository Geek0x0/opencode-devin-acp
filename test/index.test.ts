import { describe, expect, it, vi } from "vitest";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import Plugin, { createPlugin, Plugin as NamedPlugin } from "../src/index.js";

const mocks = vi.hoisted(() => ({ loadCatalog: vi.fn() }));

vi.mock("../src/models.js", () => ({ loadCatalog: mocks.loadCatalog }));

function fakeContext(options: Record<string, unknown> = {}) {
  const added: unknown[] = [];
  const disposals: Array<ReturnType<typeof vi.fn>> = [];
  const transform = vi.fn(async (callback: (editor: { add(input: unknown): void }) => void) => {
    callback({ add: (input) => added.push(input) });
    const dispose = vi.fn(async () => {});
    disposals.push(dispose);
    return { dispose };
  });
  const hook = vi.fn(async () => {
    const dispose = vi.fn(async () => {});
    disposals.push(dispose);
    return { dispose };
  });
  const reload = vi.fn(async () => {});
  const ctx = { options, provider: { transform, reload }, aisdk: { hook } } as unknown as OpenCodePlugin.Context;
  return { ctx, added, disposals, transform, hook, reload };
}

function testPlugin(log = vi.fn()) {
  return createPlugin({ log, env: {} });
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
});
