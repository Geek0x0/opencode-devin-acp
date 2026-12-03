import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ProviderEditor } from "@opencode/plugin/promise/provider";
import { parseCatalog } from "../src/models.js";
import { DevinLanguageModel } from "../src/model.js";
import { createSdkHook, defaultSettings, registerProvider, type SdkHookEvent } from "../src/register.js";
import type { SessionPool } from "../src/acp/pool.js";
import type { Catalog, ModelInfo } from "../src/types.js";

const FIXTURES = new URL("./fixtures/", import.meta.url);

type AddedProvider = Parameters<ProviderEditor["add"]>[0];

function realCatalog(): Catalog {
  const payload: unknown = JSON.parse(
    readFileSync(fileURLToPath(new URL("devin-models-real.json", FIXTURES)), "utf8"),
  );
  return parseCatalog(payload);
}

function fakeEditor(): { editor: ProviderEditor; calls: AddedProvider[] } {
  const calls: AddedProvider[] = [];
  const editor = {
    add(input: AddedProvider) {
      calls.push(input);
    },
  } as unknown as ProviderEditor;
  return { editor, calls };
}

function modelInfo(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    modelID: "swe-2-1-high",
    name: "SWE 2.1 High",
    family: "swe-2",
    limit: { context: 262_144, output: 32_768 },
    cost: { input: 1.5, output: 6, cache: { read: 0.25 } },
    ...overrides,
  };
}

function catalogWith(models: ModelInfo[]): Catalog {
  return { models, families: [...new Set(models.map((model) => model.family))] };
}

describe("registerProvider", () => {
  it("adds the devin provider once with the aisdk package and the full catalog", () => {
    const { editor, calls } = fakeEditor();
    const models = [
      modelInfo(),
      modelInfo({ modelID: "adaptive", name: "Adaptive", family: "Adaptive", cost: { input: 0, output: 0, cache: { read: 0 } } }),
    ];

    registerProvider(editor, catalogWith(models), defaultSettings());

    expect(calls).toHaveLength(1);
    expect(calls[0]!.info).toMatchObject({
      id: "devin",
      name: "Devin",
      activation: "auto",
      package: "aisdk:devin",
    });
    expect(calls[0]!.models).toHaveLength(2);
  });

  it("maps every catalog entry one-to-one without filtering or deduping", () => {
    const { editor, calls } = fakeEditor();
    const catalog = realCatalog();

    registerProvider(editor, catalog, defaultSettings());

    expect(catalog.models).toHaveLength(791);
    expect(calls[0]!.models).toHaveLength(catalog.models.length);
    expect(calls[0]!.models.map((model) => model.modelID)).toEqual(
      catalog.models.map((model) => model.modelID),
    );
  });

  it("maps modelID, name, family, limit, cost and capabilities from a catalog entry", () => {
    const { editor, calls } = fakeEditor();

    registerProvider(editor, catalogWith([modelInfo()]), defaultSettings());

    expect(calls[0]!.models[0]).toMatchObject({
      id: "swe-2-1-high",
      modelID: "swe-2-1-high",
      providerID: "devin",
      name: "SWE 2.1 High",
      family: "swe-2",
      limit: { context: 262_144, output: 32_768 },
      cost: [{ input: 1.5, output: 6, cache: { read: 0.25, write: 0 } }],
      variants: [],
      capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    });
  });

  it("falls back to hand-written models and logs a warning when the catalog is unusable", () => {
    const { editor, calls } = fakeEditor();
    const log = vi.fn();
    const fallback = modelInfo({ modelID: "hand-written", name: "Hand Written" });
    const throwing = {
      get models(): ModelInfo[] {
        throw new Error("parseCatalog exploded");
      },
      families: [],
    } as unknown as Catalog;

    expect(() =>
      registerProvider(editor, throwing, defaultSettings(), { fallbackModels: [fallback], log }),
    ).not.toThrow();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.models.map((model) => model.modelID)).toEqual(["hand-written"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("parseCatalog exploded"));
  });

  it("falls back to a single default model and logs a warning when no hand-written models exist", () => {
    const { editor, calls } = fakeEditor();
    const log = vi.fn();

    expect(() =>
      registerProvider(editor, { models: [], families: [] }, defaultSettings(), { log }),
    ).not.toThrow();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.models).toHaveLength(1);
    expect(calls[0]!.models[0]).toMatchObject({
      id: "default",
      modelID: "default",
      providerID: "devin",
      variants: [],
      capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("default"));
  });

  it("uses a caller-supplied default model id when no models exist", () => {
    const { editor, calls } = fakeEditor();

    registerProvider(editor, { models: [], families: [] }, defaultSettings(), {
      log: vi.fn(),
      defaultModelID: "swe-2-1-high",
    });

    expect(calls[0]!.models).toHaveLength(1);
    expect(calls[0]!.models[0]).toMatchObject({
      id: "swe-2-1-high",
      modelID: "swe-2-1-high",
      name: "swe-2-1-high",
      providerID: "devin",
    });
  });
});

describe("createSdkHook", () => {
  it("ignores packages other than devin", () => {
    const createModel = vi.fn();
    const hook = createSdkHook({ createModel });
    const event = { package: "devin-other", sdk: undefined as unknown };

    hook(event);

    expect(event.sdk).toBeUndefined();
    expect(createModel).not.toHaveBeenCalled();
  });

  it("installs a languageModel factory for the devin package", () => {
    const sentinel = { modelId: "swe-2-1-high" } as unknown as LanguageModelV3;
    const createModel = vi.fn(() => sentinel);
    const hook = createSdkHook({ createModel });
    const event = { package: "devin", sdk: undefined as unknown };

    hook(event);

    expect(event.sdk).toBeDefined();
    const sdk = event.sdk as { languageModel(modelID: string): unknown };
    expect(sdk.languageModel("swe-2-1-high")).toBe(sentinel);
    expect(createModel).toHaveBeenCalledWith("swe-2-1-high", undefined);
  });

  it("passes event.options into the model's resolved settings", () => {
    const pool = {
      acquire: vi.fn(),
      invalidateSession: vi.fn(async (_sessionID: string) => {}),
    } as unknown as SessionPool;
    const hook = createSdkHook({
      createModel: (modelID, options) =>
        new DevinLanguageModel({
          pool,
          modelInfo: {
            modelID,
            name: modelID,
            family: "test",
            limit: { context: 1_000, output: 1_000 },
            cost: { input: 0, output: 0, cache: { read: 0 } },
          },
          settings: { ...defaultSettings(), permissionMode: "normal" },
          hookOptions: options,
          resolveAgent: () => ({}),
          log: () => {},
        }),
    });
    const event: SdkHookEvent = { package: "devin", options: { permissionMode: "smart" } };

    hook(event);

    const sdk = event.sdk as { languageModel(modelID: string): DevinLanguageModel };
    expect(sdk.languageModel("swe-2-1-high").settings.permissionMode).toBe("smart");
  });
});

describe("defaultSettings", () => {
  it("delegates to resolveSettings for the spec defaults", () => {
    expect(defaultSettings()).toEqual({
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
    });
  });
});
