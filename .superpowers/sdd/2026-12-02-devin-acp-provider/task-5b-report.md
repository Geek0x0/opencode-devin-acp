# Task 5b report — settings resolution

Status: DONE_WITH_CONCERNS
Code commit: `ff73da6` — `feat: settings resolution`
Branch: `feat/devin-acp-provider`

## What was implemented

### `src/config.ts` (new)

`resolveSettings(raw, env)` with the locked signature
`(raw: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv) => DevinSettings`.

- Defaults are exactly spec §8 plus `sessionMode: "accept-edits"` (spec §15.2 /
  task brief): `binary: "devin"`, `permissionMode: "normal"`, `sandbox: false`,
  `processModel: "in-process"`, `modelsTTLms: 86400000`, `maxProcesses: 8`,
  `idleTTLms: 1800000`, `extraArgs: []`, `cloud: false`.
- `DEVIN_BIN` overrides `raw.binary`; empty/whitespace values are ignored.
- Invalid `permissionMode`, `sessionMode`, and `processModel` values fall back to
  their defaults and log `[devin] invalid <key> <value>; using "<default>"`.
- Unknown keys are ignored.
- `maxProcesses: 0` clamps to `1`; negative or non-finite values fall back to
  the default `8`; positive values are floored and clamped to at least `1`.
- `extraArgs` is copied (never aliased), and non-string entries are dropped.
- Invalid scalar types (empty binary, non-boolean `sandbox`/`cloud`, non-positive
  TTLs, non-array `extraArgs`) fall back without throwing.
- `raw` and `env` are never mutated. The only side effect is the required warning
  log; all input reading is from the arguments.

`resolveDefaultModelID(env)` is an additional pure helper because the locked
`DevinSettings` has no model field: it returns `DEVIN_MODEL` when non-empty,
otherwise `"default"`. This is the only place `DEVIN_MODEL` is consumed.

### `src/register.ts` (modified)

- `defaultSettings()` now delegates to `resolveSettings(undefined, {})`; the
  local defaults literal and the `TODO(task-5b)` comment were removed. There is
  one defaults owner.
- `registerProvider`'s locked signature is unchanged. The optional
  `deps.defaultModelID` overrides the id/name of the last-resort `default`
  model, so `DEVIN_MODEL` is actually wired.
- The existing optional `deps.fallbackModels` middle level is unchanged.

### `src/index.ts` (modified)

- Added `createPlugin({ log?, env? })`, defaulting to `console.warn` and
  `process.env`; `export const Plugin = createPlugin()` keeps the plugin API
  and default export unchanged.
- Settings are resolved from `ctx.options` and passed to `loadCatalog` and
  `registerProvider`. Both a nested `settings` object and flat option keys are
  accepted; `resolveSettings` ignores unknown keys.
- `resolveDefaultModelID(env)` is passed to `registerProvider`.
- The misleading log line was fixed:
  `...; using fallback models` became
  `...; registering without catalog models`. It now only mentions fallback
  models if they are actually supplied (currently they are not; see concerns).
- `fallbackModels` is not passed because `providers.devin.models` is not
  reachable at setup time (evidence below). A comment records this at the
  registration site.
- Setup still catches all registration errors, the TTL timer is still
  `unref()`ed and cleared on cleanup, and both registrations are disposed.

### Tests

- `test/config.test.ts` (new, 12 tests): defaults, every documented key,
  `DEVIN_BIN`, `DEVIN_MODEL`, unknown keys, invalid enums with warning spies,
  `maxProcesses` clamping, invalid scalar types, and input immutability.
- `test/index.test.ts` (8 tests): existing lifecycle tests now inject a logger
  and empty env; added settings-from-options, flat-options, fallback-log, and
  `console.warn` cleanliness tests.
- `test/register.test.ts` (9 tests): added `defaultModelID` coverage and
  updated the `defaultSettings` description.

## Config-surface evidence

Every key read is justified by a document or installed type:

| Key | Justification |
| --- | --- |
| `binary`, `permissionMode`, `sandbox`, `processModel`, `modelsTTLms`, `maxProcesses`, `idleTTLms`, `extraArgs`, `cloud` | Spec §8 settings block |
| `sessionMode` | Spec §15.2 and task brief |
| `ctx.options` | `node_modules/@opencode/plugin/dist/promise/plugin.d.ts:29` (`readonly options: PluginOptions`) and `dist/options.d.ts` (`PluginOptions = Readonly<Record<string, any>>`) |
| `input.options` (not used at setup) | `node_modules/@opencode/plugin/dist/promise/aisdk.d.ts:8` and spec §8 |

Runtime probes against opencode 2.4.3 established the reachability limits:

- `ctx.options` is exactly the plugin entry's `plugins[].options` from
  `opencode.jsonc`; it is not `providers.devin.settings`.
- A config-only `providers.devin` provider is not returned by
  `ctx.provider.get({ providerID: "devin" })` at setup (`Provider not found:
  devin`), and after a plugin `editor.add` it contains only the plugin's own
  provider info, not the config `settings` or `models`.
- `editor.get("devin")` inside `provider.transform` was `undefined` for the
  config provider, and `ctx.model.list()` at setup did not include the
  hand-written `providers.devin.models` entries.
- The provider settings do appear later in the `sdk` hook as
  `input.options = { name: "devin", binary: "/bin/echo", permissionMode:
  "smart", maxProcesses: 3 }`, matching spec §8's "settings via
  `aisdk.hook` `input.options`".

This is why settings are read from the only setup-time surface (`ctx.options`)
and why `providers.devin.models` is not passed as `fallbackModels`.

## Verification (real output)

### Step 2 — failing run before `src/config.ts` existed

```
$ npx vitest run test/config.test.ts
 RUN  v3.2.7 /home/kshi/workspace/code/opencode-devin-plugin

⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯

 FAIL  test/config.test.ts [ test/config.test.ts ]
Error: Cannot find module '../src/config.js' imported from '/home/kshi/workspace/code/opencode-devin-plugin/test/config.test.ts'
 ❯ test/config.test.ts:2:1
      1| import { afterEach, describe, expect, it, vi } from "vitest";
      2| import { resolveDefaultModelID, resolveSettings } from "../src/config.…
       | ^
      3| 
      4| const DEFAULTS = {

Caused by: Error: Failed to load url ../src/config.js (resolved id: ../src/config.js) in /home/kshi/workspace/code/opencode-devin-plugin/test/config.test.ts. Does the file exist?
 ❯ loadAndTransform node_modules/vite/dist/node/chunks/config.js:22907:33

 Test Files  1 failed (1)
      Tests  no tests
   Start at  17:52:19
   Duration  229ms (transform 24ms, setup 0ms, collect 0ms, tests 0ms, environment 0ms, prepare 69ms)
```

### Step 4 — final typecheck and full suite

```
$ npx tsc --noEmit
(no output, exit 0)

$ npx vitest run
 RUN  v3.2.7 /home/kshi/workspace/code/opencode-devin-plugin

 ✓ test/config.test.ts (12 tests) 5ms
 ✓ test/index.test.ts (8 tests) 7ms
 ✓ test/register.test.ts (9 tests) 11ms
 ✓ test/models.test.ts (13 tests) 51ms
 ✓ test/acp/rpc.test.ts (12 tests) 542ms
 ✓ test/acp/client.test.ts (23 tests) 1386ms
   ✓ AcpClient.prompt > does not apply the transport's short request timeout to a prompt  347ms

 Test Files  6 passed (6)
      Tests  77 passed (77)
   Start at  17:54:56
   Duration  1.68s (transform 184ms, setup 0ms, collect 385ms, tests 2.00s, environment 1ms, prepare 575ms)
```

The output is pristine: no stderr blocks, no `console.warn` output. `index`
tests inject a logger, and `config` tests spy on `console.warn` for the two
invalid-enum cases.

`npm run build` also exits 0.

### Manual runtime check (real opencode 2.4.3)

With `plugins: [{ "package": "<repo>", "options": { "settings": { "binary":
"/tmp/opencode/devin-manual-5b/fake-devin.sh", "modelsTTLms": 60000 } } }]`
and a fake Devin binary that writes a marker and returns a one-model catalog:

```
$ opencode models --standalone
devin/fake-model
$ cat /tmp/opencode/devin-manual-5b/used.txt
used
```

This proves the resolved `binary` reaches `loadCatalog` and the catalog is
registered. A second run with `DEVIN_BIN=/tmp/.../fake-devin.sh` and no plugin
options produced the same `devin/fake-model` / `used` result, proving the env
override.

## Concerns

1. **Spec §8's `providers.devin.settings` is not reachable at setup.** The
   installed 2.4.3 plugin API only exposes `plugins[].options` as `ctx.options`;
   provider settings arrive later in the `sdk` hook's `input.options`. The
   implementation therefore reads settings from `ctx.options` (nested
   `settings` or flat keys). Users who configure only
   `providers.devin.settings` will get defaults. Fixing this properly needs a
   follow-up decision: document plugin-option settings as the supported surface,
   or defer catalog loading until the first `sdk` hook so provider settings can
   be read.
2. **`providers.devin.models` is not reachable at setup.** opencode applies
   config models after plugin transforms run, so `fallbackModels` remains
   unwired in production and the three-level chain is still catalog → `default`
   at runtime. The middle level remains implemented and tested for callers that
   can supply models.
3. **`DEVIN_MODEL` has no field in locked `DevinSettings`.** It is implemented
   as `resolveDefaultModelID(env)` overriding the id of the last-resort fallback
   model. If the intended behavior was a settings field (for example a preferred
   model), the locked type needs an explicit amendment.
4. **"Pure" vs. the required warning.** `resolveSettings` never mutates inputs
   and performs no filesystem/network I/O, but it does call `console.warn` for
   invalid enums, as the brief requires. Tests inject/spy that output.
5. **Flat `ctx.options` fallback.** If a user puts an unrelated plugin option
   named `binary`, `sandbox`, etc. at the plugin-option root, it will be treated
   as a setting. Unknown keys are ignored; this only affects colliding names.
