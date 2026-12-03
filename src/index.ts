import type { Plugin as OpenCodePlugin } from "@opencode/plugin";

/**
 * opencode 2.4.3 plugin definition. `setup` runs once when the plugin loads
 * and returns a cleanup function that opencode calls on unload/reload.
 *
 * Nothing is registered yet; provider registration and session hooks are
 * added by later tasks.
 */
export const Plugin: OpenCodePlugin.Plugin = {
  id: "devin",
  setup(_ctx: OpenCodePlugin.Context) {
    return async () => {};
  },
};

export default Plugin;
