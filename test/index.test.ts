import { describe, expect, it } from "vitest";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import Plugin, { Plugin as NamedPlugin } from "../src/index.js";

describe("opencode-devin-plugin scaffold", () => {
  it("default-exports the named plugin definition", () => {
    expect(Plugin).toBe(NamedPlugin);
    expect(Plugin.id).toBe("devin");
    expect(typeof Plugin.setup).toBe("function");
  });

  it("setup is a no-op that returns a dispose cleanup", async () => {
    const ctx = {} as OpenCodePlugin.Context;

    const dispose = await Plugin.setup(ctx);

    expect(typeof dispose).toBe("function");
    await dispose?.();
  });
});
