import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import { AcpClient, createReadFileHandler } from "./acp/client.js";
import { SessionPool } from "./acp/pool.js";
import { AcpRpc } from "./acp/rpc.js";
import { spawnDevin } from "./acp/spawn.js";
import { resolveDefaultModelID, resolveSettings } from "./config.js";
import { applySessionHooks, type HookRegistration } from "./hooks.js";
import { DevinLanguageModel } from "./model.js";
import { loadCatalog } from "./models.js";
import { createPermissionHandler } from "./permission.js";
import { createSdkHook, defaultSettings, PROVIDER_ID, registerProvider } from "./register.js";
import type { Catalog, DevinSettings, ModelInfo } from "./types.js";

const EMPTY_CATALOG: Catalog = { models: [], families: [] };

/** Stage 0 defaults, used when the catalog has no entry for a requested model. */
const DEFAULT_MODEL_INFO: ModelInfo = {
  modelID: "default",
  name: "Devin",
  family: PROVIDER_ID,
  limit: { context: 262_144, output: 32_768 },
  cost: { input: 0, output: 0, cache: { read: 0 } },
};

/**
 * Settings the pool captures when it is created (R32): the CLI flags and
 * environment a child process is spawned with, plus the ACP session mode a
 * client applies after `session/new`. A later `sdk` hook resolution that
 * differs on one of these is ignored: one pool keeps the `maxProcesses` bound
 * instead of spawning a second set of processes for another settings signature.
 */
const POOL_SETTING_KEYS = [
  "binary",
  "permissionMode",
  "sessionMode",
  "sandbox",
  "extraArgs",
  "processModel",
  "cloud",
] as const satisfies ReadonlyArray<keyof DevinSettings>;

/**
 * Keys `providers.devin.settings` can override at runtime. `maxProcesses`,
 * `idleTTLms` and `modelsTTLms` are deliberately absent: the pool and the
 * catalog timer read the bootstrap resolution, so a runtime value for them
 * cannot take effect.
 */
const RUNTIME_SETTING_KEYS = [
  "binary",
  "permissionMode",
  "sessionMode",
  "sandbox",
  "extraArgs",
  "processModel",
] as const satisfies ReadonlyArray<keyof DevinSettings>;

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

function sameSetting(a: DevinSettings, b: DevinSettings, key: keyof DevinSettings): boolean {
  return JSON.stringify(a[key]) === JSON.stringify(b[key]);
}

export type PluginDeps = {
  /** Injected for tests; production defaults to `console.warn`. */
  log?: (message: string) => void;
  /** Injected for tests; production defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Injected for tests; production defaults to `registerProvider`. */
  register?: typeof registerProvider;
  /** Injected for tests; production defaults to `spawnDevin`. */
  spawn?: typeof spawnDevin;
};

/**
 * opencode 2.4.3 plugin definition. `setup` runs once when the plugin loads
 * and returns a cleanup function that opencode calls on unload/reload.
 *
 * Registers the `devin` provider from the model catalog, the scoped `sdk`
 * hook, and the scoped session hooks. A TTL timer refreshes the catalog and
 * reloads providers. The ACP pool is created lazily by the first `sdk` hook
 * call from the resolved runtime settings (R32); cleanup disposes every
 * registration and the pool. Setup never throws.
 */
export function createPlugin(deps: PluginDeps = {}): OpenCodePlugin.Plugin {
  return {
    id: "devin",
    async setup(ctx: OpenCodePlugin.Context) {
      const log = deps.log ?? ((message: string) => console.warn(message));
      const env = deps.env ?? process.env;
      const register = deps.register ?? registerProvider;
      const spawn = deps.spawn ?? spawnDevin;
      let bootstrapOptions: Record<string, unknown> | undefined;
      let settings: DevinSettings;
      try {
        bootstrapOptions = settingsFromOptions(ctx.options);
        settings = resolveSettings(bootstrapOptions, env);
      } catch (error) {
        log(`[devin] settings resolution failed: ${errorMessage(error)}; using defaults`);
        settings = defaultSettings();
      }
      const defaultModelID = resolveDefaultModelID(env);
      const registrations: Array<{ dispose(): Promise<void> }> = [];
      const hookRegistrations: Array<Promise<HookRegistration>> = [];
      let catalog: Catalog = EMPTY_CATALOG;
      let timer: ReturnType<typeof setInterval> | undefined;

      let pool: SessionPool | undefined;
      /** The runtime resolution the live pool's spawn flags were built from. */
      let poolSettings: DevinSettings | undefined;
      let poolSettingsWarned = false;
      let runtimeSettingsWarned = false;

      const resolveRuntime = (options?: Record<string, unknown>): DevinSettings => {
        try {
          return resolveSettings({ ...(bootstrapOptions ?? {}), ...(options ?? {}) }, env);
        } catch (error) {
          log(`[devin] runtime settings resolution failed: ${errorMessage(error)}; using bootstrap settings`);
          return settings;
        }
      };

      /**
       * One log line for the first runtime resolution that differs from the
       * bootstrap layer on a key the runtime layer can actually apply. The
       * model no longer compares the merged settings with themselves, which
       * could never fire in production.
       */
      const noteRuntimeOverride = (runtime: DevinSettings): void => {
        if (runtimeSettingsWarned) return;
        const changed = RUNTIME_SETTING_KEYS.filter((key) => !sameSetting(settings, runtime, key));
        if (changed.length === 0) return;
        runtimeSettingsWarned = true;
        log(
          `[devin] providers.devin.settings override the plugin bootstrap settings (${changed.join(", ")})`,
        );
      };

      const ensurePool = (runtime: DevinSettings): SessionPool => {
        if (pool !== undefined) {
          const previous = poolSettings;
          if (!poolSettingsWarned && previous !== undefined) {
            const changed = POOL_SETTING_KEYS.filter((key) => !sameSetting(previous, runtime, key));
            if (changed.length > 0) {
              poolSettingsWarned = true;
              log(
                `[devin] ignoring provider settings change (${changed.join(", ")}); reload the plugin to apply it`,
              );
            }
          }
          return pool;
        }

        // Capture the resolution that created the pool: every client it spawns
        // must use the same binary, CLI flags and ACP session mode.
        const spawnSettings = runtime;
        poolSettings = spawnSettings;
        pool = new SessionPool({
          maxProcesses: settings.maxProcesses,
          idleTTLms: settings.idleTTLms,
          createClient: (key) => {
            const rpc = new AcpRpc({
              spawn: () =>
                spawn({
                  settings: spawnSettings,
                  modelID: key.modelID,
                  cwd: key.cwd,
                  env,
                }),
            });
            // Construct the client before starting the transport so its
            // notification/request handlers are attached to the first line.
            const client = new AcpClient(rpc, {
              cwd: key.cwd,
              sessionMode: spawnSettings.sessionMode,
            });
            client.setPermissionHandler(
              createPermissionHandler(ctx.permission, {
                sessionID: key.sessionID,
                agent: key.agent,
                log,
              }),
            );
            // Every pool client (including crash rebuilds) serves ACP fs reads
            // through node fs, resolving relative paths against the session's
            // own cwd; the client has no default reader.
            client.setReadFileHandler(createReadFileHandler(key.cwd));
            rpc.start();
            return client;
          },
        });
        return pool;
      };

      const modelInfoFor = (modelID: string): ModelInfo => {
        const fromCatalog = catalog.models.find((model) => model.modelID === modelID);
        return fromCatalog ?? { ...DEFAULT_MODEL_INFO, modelID, name: modelID };
      };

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
              createModel: (modelID: string, options?: Record<string, unknown>) => {
                const runtime = resolveRuntime(options);
                noteRuntimeOverride(runtime);
                return new DevinLanguageModel({
                  pool: ensurePool(runtime),
                  modelInfo: modelInfoFor(modelID),
                  settings: runtime,
                  hookOptions: options,
                  env,
                  resolveAgent: (headers) => {
                    const agent = headers["x-opencode-agent"];
                    return agent === undefined || agent === "" ? {} : { agent };
                  },
                  log,
                });
              },
            }),
            { providerID: PROVIDER_ID },
          ),
        );

        applySessionHooks(ctx, {
          getPool: () => pool,
          log,
          track: (registration) => hookRegistrations.push(registration),
        });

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
        for (const pending of hookRegistrations) {
          try {
            const registration = await pending;
            await registration.dispose();
          } catch (error) {
            log(`[devin] session hook cleanup failed: ${errorMessage(error)}`);
          }
        }
        const activePool = pool;
        pool = undefined;
        if (activePool !== undefined) {
          try {
            await activePool.dispose();
          } catch (error) {
            log(`[devin] ACP pool cleanup failed: ${errorMessage(error)}`);
          }
        }
      };
    },
  };
}

export const Plugin = createPlugin();

export default Plugin;
