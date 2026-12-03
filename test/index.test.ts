import { describe, expect, it, vi } from "vitest";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import Plugin, { Plugin as NamedPlugin } from "../src/index.js";

const mocks = vi.hoisted(() => ({ loadCatalog: vi.fn() }));

vi.mock("../src/models.js", () => ({ loadCatalog: mocks.loadCatalog }));

function fakeContext() {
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
  const ctx = { provider: { transform, reload }, aisdk: { hook } } as unknown as OpenCodePlugin.Context;
  return { ctx, added, disposals, transform, hook, reload };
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

    const dispose = await Plugin.setup(ctx);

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

      const dispose = await Plugin.setup(ctx);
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
      provider: {
        transform: vi.fn(async () => {
          throw new Error("provider unavailable");
        }),
        reload: vi.fn(async () => {}),
      },
      aisdk: { hook: vi.fn(async () => ({ dispose: async () => {} })) },
    } as unknown as OpenCodePlugin.Context;

    const dispose = await Plugin.setup(ctx);

    expect(typeof dispose).toBe("function");
    await expect(dispose?.()).resolves.toBeUndefined();
  });
});
