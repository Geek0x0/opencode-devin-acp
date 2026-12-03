import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import { loadCatalog } from "./models.js";
import { createSdkHook, defaultSettings, PROVIDER_ID, registerProvider } from "./register.js";
import type { Catalog } from "./types.js";

const EMPTY_CATALOG: Catalog = { models: [], families: [] };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * opencode 2.4.3 plugin definition. `setup` runs once when the plugin loads
 * and returns a cleanup function that opencode calls on unload/reload.
 *
 * Registers the `devin` provider from the model catalog plus the scoped
 * `sdk` hook. A TTL timer refreshes the catalog and reloads providers; the
 * timer and both registrations are disposed on cleanup. Setup never throws.
 */
export const Plugin: OpenCodePlugin.Plugin = {
  id: "devin",
  async setup(ctx: OpenCodePlugin.Context) {
    const settings = defaultSettings(); // TODO(task-5b): resolveSettings replaces it
    const log = (message: string) => console.warn(message);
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
        log(`[devin] model catalog load failed: ${errorMessage(error)}; using fallback models`);
      }

      registrations.push(
        await ctx.provider.transform((editor) => {
          registerProvider(editor, catalog, settings, { log });
        }),
      );
      registrations.push(
        await ctx.aisdk.hook(
          "sdk",
          createSdkHook({
            // TODO(task-7): return DevinLanguageModel once the ACP pool exists.
            createModel: (modelID: string) => {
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

export default Plugin;
