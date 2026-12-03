import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDefaultModelID, resolveSettings } from "../src/config.js";

const DEFAULTS = {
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveSettings", () => {
  it("returns the spec §8 defaults plus sessionMode for empty input", () => {
    expect(resolveSettings(undefined, {})).toEqual(DEFAULTS);
  });

  it("honours every documented settings key and ignores unknown keys", () => {
    const raw = {
      binary: "/opt/devin",
      permissionMode: "smart",
      sessionMode: "plan",
      sandbox: true,
      processModel: "daemon",
      modelsTTLms: 1_234,
      maxProcesses: 3,
      idleTTLms: 5_678,
      extraArgs: ["--foo", "bar"],
      cloud: true,
      unknownKey: "ignored",
    };

    const settings = resolveSettings(raw, {});

    expect(settings).toEqual({
      binary: "/opt/devin",
      permissionMode: "smart",
      sessionMode: "plan",
      sandbox: true,
      processModel: "daemon",
      modelsTTLms: 1_234,
      maxProcesses: 3,
      idleTTLms: 5_678,
      extraArgs: ["--foo", "bar"],
      cloud: true,
    });
    expect(settings.extraArgs).not.toBe(raw.extraArgs);
  });

  it("lets DEVIN_BIN override the settings binary", () => {
    expect(resolveSettings({ binary: "/settings/devin" }, { DEVIN_BIN: "/env/devin" }).binary).toBe("/env/devin");
  });

  it("ignores an empty DEVIN_BIN", () => {
    expect(resolveSettings({ binary: "/settings/devin" }, { DEVIN_BIN: "" }).binary).toBe("/settings/devin");
    expect(resolveSettings(undefined, { DEVIN_BIN: "   " }).binary).toBe("devin");
  });

  it("falls back to normal for an invalid permissionMode and logs a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(resolveSettings({ permissionMode: "yolo" }, {}).permissionMode).toBe("normal");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("permissionMode"));
  });

  it("falls back to accept-edits for an invalid sessionMode and logs a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(resolveSettings({ sessionMode: "auto" }, {}).sessionMode).toBe("accept-edits");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("sessionMode"));
  });

  it("falls back to in-process for an invalid processModel and logs a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(resolveSettings({ processModel: "remote" }, {}).processModel).toBe("in-process");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("processModel"));
  });

  it("uses the default maxProcesses for missing or non-numeric values", () => {
    expect(resolveSettings(undefined, {}).maxProcesses).toBe(8);
    expect(resolveSettings({ maxProcesses: "3" }, {}).maxProcesses).toBe(8);
  });

  it("clamps maxProcesses at or below zero and non-finite numbers to 1", () => {
    expect(resolveSettings({ maxProcesses: 0 }, {}).maxProcesses).toBe(1);
    expect(resolveSettings({ maxProcesses: -3 }, {}).maxProcesses).toBe(1);
    expect(resolveSettings({ maxProcesses: Number.NaN }, {}).maxProcesses).toBe(1);
    expect(resolveSettings({ maxProcesses: Number.POSITIVE_INFINITY }, {}).maxProcesses).toBe(1);
    expect(resolveSettings({ maxProcesses: Number.NEGATIVE_INFINITY }, {}).maxProcesses).toBe(1);
    expect(resolveSettings({ maxProcesses: 2.9 }, {}).maxProcesses).toBe(2);
  });

  it("clamps TTLs to Node's maximum timer delay", () => {
    const settings = resolveSettings({ modelsTTLms: 2_592_000_000, idleTTLms: 2_592_000_000 }, {});

    expect(settings.modelsTTLms).toBe(2_147_483_647);
    expect(settings.idleTTLms).toBe(2_147_483_647);
  });

  it("leaves TTLs below the maximum timer delay unchanged", () => {
    const settings = resolveSettings({ modelsTTLms: 1_234, idleTTLms: 5_678 }, {});

    expect(settings.modelsTTLms).toBe(1_234);
    expect(settings.idleTTLms).toBe(5_678);
  });

  it("defaults invalid scalar types without throwing", () => {
    const settings = resolveSettings(
      {
        binary: "",
        sandbox: "yes",
        modelsTTLms: -1,
        idleTTLms: Number.POSITIVE_INFINITY,
        extraArgs: "--not-an-array",
        cloud: 1,
      },
      {},
    );

    expect(settings).toEqual(DEFAULTS);
  });

  it("does not mutate raw or env", () => {
    const raw = Object.freeze({ binary: "/settings/devin", extraArgs: Object.freeze(["a"]) });
    const env = Object.freeze({ DEVIN_BIN: "/env/devin" });

    const settings = resolveSettings(raw, env);

    expect(settings.binary).toBe("/env/devin");
    expect(settings.extraArgs).toEqual(["a"]);
    expect(raw).toEqual({ binary: "/settings/devin", extraArgs: ["a"] });
    expect(env).toEqual({ DEVIN_BIN: "/env/devin" });
  });
});

describe("resolveDefaultModelID", () => {
  it("returns the built-in default when DEVIN_MODEL is unset or blank", () => {
    expect(resolveDefaultModelID({})).toBe("default");
    expect(resolveDefaultModelID({ DEVIN_MODEL: "" })).toBe("default");
    expect(resolveDefaultModelID({ DEVIN_MODEL: "   " })).toBe("default");
  });

  it("lets DEVIN_MODEL override the default model id", () => {
    expect(resolveDefaultModelID({ DEVIN_MODEL: "swe-2-1-high" })).toBe("swe-2-1-high");
  });
});
