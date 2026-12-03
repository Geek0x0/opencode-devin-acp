import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ProviderEditor } from "@opencode/plugin/promise/provider";
import type { Catalog, DevinSettings, ModelInfo } from "./types.js";

export const PROVIDER_ID = "devin";
export const PROVIDER_NAME = "Devin";
/** Stage 0: empty and `file://` packages fail at language-model init. */
export const PROVIDER_PACKAGE = "aisdk:devin";

/** Stage 0 defaults used until the catalog supplies real limits. */
const DEFAULT_CONTEXT_TOKENS = 262_144;
const DEFAULT_OUTPUT_TOKENS = 32_768;
const DEFAULT_MODELS_TTL_MS = 86_400_000;
const DEFAULT_MAX_PROCESSES = 8;
const DEFAULT_IDLE_TTL_MS = 1_800_000;

type ProviderInput = Parameters<ProviderEditor["add"]>[0];
type OpenCodeModelInfo = ProviderInput["models"][number];

export type RegisterDeps = {
  /**
   * Hand-written `providers.devin.models` entries. Config parsing lands with
   * task 5b, so production callers pass nothing and get the single `default`
   * model when the catalog is unusable.
   */
  fallbackModels?: readonly ModelInfo[];
  log?: (message: string) => void;
};

/** The last-resort model so provider load never produces a blank model list. */
const DEFAULT_MODEL: ModelInfo = {
  modelID: "default",
  name: "Default",
  family: PROVIDER_ID,
  limit: { context: DEFAULT_CONTEXT_TOKENS, output: DEFAULT_OUTPUT_TOKENS },
  cost: { input: 0, output: 0, cache: { read: 0 } },
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerInfo(): ProviderInput["info"] {
  return {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    activation: "auto",
    package: PROVIDER_PACKAGE,
  } as unknown as ProviderInput["info"];
}

/**
 * One catalog entry becomes one opencode model (spec §14.A): no filtering, no
 * dedupe. `variants` stays empty; `cost` is the opencode array shape and
 * `cache.write` is unknown for Devin, so it is zero.
 */
function toOpenCodeModel(model: ModelInfo): OpenCodeModelInfo {
  return {
    id: model.modelID,
    modelID: model.modelID,
    providerID: PROVIDER_ID,
    name: model.name,
    family: model.family,
    limit: { context: model.limit.context, output: model.limit.output },
    cost: [
      {
        input: model.cost.input,
        output: model.cost.output,
        cache: { read: model.cost.cache.read, write: 0 },
      },
    ],
    variants: [],
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    time: { released: 0 },
    status: "active",
    enabled: true,
  } as unknown as OpenCodeModelInfo;
}

/**
 * Register the `devin` provider with every catalog entry. The fallback chain is
 * catalog → hand-written models → a single `default` model plus a warning; it
 * never throws, so a broken catalog cannot block plugin load.
 *
 * `settings` is part of the locked signature; provider-level options are
 * consumed by later tasks.
 */
export function registerProvider(
  editor: ProviderEditor,
  catalog: Catalog,
  settings: DevinSettings,
  deps: RegisterDeps = {},
): void {
  void settings;
  const log = deps.log ?? (() => {});

  let models: OpenCodeModelInfo[] = [];
  try {
    models = catalog.models.map(toOpenCodeModel);
  } catch (error) {
    log(`[devin] model catalog unusable (${errorMessage(error)}); falling back`);
  }

  if (models.length === 0 && deps.fallbackModels !== undefined && deps.fallbackModels.length > 0) {
    log("[devin] model catalog is empty; using hand-written models");
    try {
      models = deps.fallbackModels.map(toOpenCodeModel);
    } catch (error) {
      log(`[devin] hand-written models unusable (${errorMessage(error)}); using the default model`);
      models = [];
    }
  }

  if (models.length === 0) {
    log("[devin] no models available; registering a single default model");
    models = [toOpenCodeModel(DEFAULT_MODEL)];
  }

  editor.add({ info: providerInfo(), models });
}

export type SdkHookEvent = { package: string; sdk?: unknown };

export type CreateSdkHookDeps = {
  /** Task 7 replaces the placeholder with `DevinLanguageModel`. */
  createModel: (modelID: string) => LanguageModelV3;
};

/**
 * Scoped `sdk` hook. Stage 0: opencode strips the `aisdk:` prefix before the
 * hook runs, so the match is `evt.package === "devin"`.
 */
export function createSdkHook(deps: CreateSdkHookDeps): (event: SdkHookEvent) => void {
  return (event: SdkHookEvent): void => {
    if (event.package !== PROVIDER_ID) return;
    event.sdk = {
      languageModel: (modelID: string): LanguageModelV3 => deps.createModel(modelID),
    };
  };
}

/** TODO(task-5b): `resolveSettings` replaces this local default. */
export function defaultSettings(): DevinSettings {
  return {
    binary: "devin",
    permissionMode: "normal",
    sessionMode: "accept-edits",
    sandbox: false,
    processModel: "in-process",
    modelsTTLms: DEFAULT_MODELS_TTL_MS,
    maxProcesses: DEFAULT_MAX_PROCESSES,
    idleTTLms: DEFAULT_IDLE_TTL_MS,
    extraArgs: [],
    cloud: false,
  };
}
