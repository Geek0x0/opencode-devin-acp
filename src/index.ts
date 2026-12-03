import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import { resolveDefaultModelID, resolveSettings } from "./config.js";
import { loadCatalog } from "./models.js";
import { createSdkHook, defaultSettings, PROVIDER_ID, registerProvider } from "./register.js";
import type { Catalog, DevinSettings } from "./types.js";

const EMPTY_CATALOG: Catalog = { models: [], families: [] };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `ctx.options` is the plugin entry's options (`PluginOptions` in
 * `@opencode/plugin`), not `providers.devin.settings`. Those provider settings
 * are only exposed later through the `sdk` hook's `input.options` (spec §8),
 * so they are not available while the catalog loads. Accept the documented
 * `settings` object nested under the plugin options, and flat option keys as
 * a convenience; `resolveSettings` ignores everything it does not know.
 */
function settingsFromOptions(options: unknown): Record<string, unknown> | undefined {
  if (!isRecord(options)) return undefined;
  const nested = options["settings"];
  return isRecord(nested) ? nested : options;
}

export type PluginDeps = {
  /** Injected for tests; production defaults to `console.warn`. */
  log?: (message: string) => void;
  /** Injected for tests; production defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Injected for tests; production defaults to `registerProvider`. */
  register?: typeof registerProvider;
};

/**
 * opencode 2.4.3 plugin definition. `setup` runs once when the plugin loads
 * and returns a cleanup function that opencode calls on unload/reload.
 *
 * Registers the `devin` provider from the model catalog plus the scoped
 * `sdk` hook. A TTL timer refreshes the catalog and reloads providers; the
 * timer and both registrations are disposed on cleanup. Setup never throws.
 */
export function createPlugin(deps: PluginDeps = {}): OpenCodePlugin.Plugin {
  return {
    id: "devin",
    async setup(ctx: OpenCodePlugin.Context) {
      const log = deps.log ?? ((message: string) => console.warn(message));
      const env = deps.env ?? process.env;
      const register = deps.register ?? registerProvider;
      let settings: DevinSettings;
      try {
        settings = resolveSettings(settingsFromOptions(ctx.options), env);
      } catch (error) {
        log(`[devin] settings resolution failed: ${errorMessage(error)}; using defaults`);
        settings = defaultSettings();
      }
      const defaultModelID = resolveDefaultModelID(env);
      const registrations: Array<{ dispose(): Promise<void> }> = [];
      let catalog: Catalog = EMPTY_CATALOG;
      let timer: ReturnType<typeof setInterval> | undefined;

      const refresh = async (): Promise<void> => {
        try {
          catalog = await loadCatalog(settings);
          await ctx.provider.reload();
        } catch (error) {
          log(`[devin] model catalog refresh failed: ${errorMessage(error)}`);
        }
      };

      try {
        try {
          catalog = await loadCatalog(settings);
        } catch (error) {
          log(`[devin] model catalog load failed: ${errorMessage(error)}; registering without catalog models`);
        }

        registrations.push(
          await ctx.provider.transform((editor) => {
            // TODO(task-12): wire providers.devin.models once a setup-time surface exists.
            register(editor, catalog, settings, { log, defaultModelID });
          }),
        );
        registrations.push(
          await ctx.aisdk.hook(
            "sdk",
            createSdkHook({
              // TODO(task-10): return DevinLanguageModel once the ACP pool exists.
              createModel: (modelID: string, _options?: Record<string, unknown>) => {
                throw new Error(`devin language model is not wired yet (${modelID})`);
              },
            }),
            { providerID: PROVIDER_ID },
          ),
        );

        if (Number.isFinite(settings.modelsTTLms) && settings.modelsTTLms > 0) {
          timer = setInterval(() => {
            void refresh();
          }, settings.modelsTTLms);
          timer.unref?.();
        }
      } catch (error) {
        log(`[devin] provider registration failed: ${errorMessage(error)}`);
      }

      return async () => {
        if (timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
        for (const registration of registrations) {
          try {
            await registration.dispose();
          } catch (error) {
            log(`[devin] cleanup failed: ${errorMessage(error)}`);
          }
        }
      };
    },
  };
}

export const Plugin = createPlugin();

export default Plugin;
