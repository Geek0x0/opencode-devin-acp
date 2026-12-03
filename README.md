# opencode-devin-acp

Use [Devin](https://devin.ai) as a provider inside opencode. The plugin registers
a `devin` provider whose models are backed by long-lived `devin acp` child
processes (Agent Client Protocol over stdio).

```
opencode session ── devin/<model> ── DevinLanguageModel ── ACP ── devin acp
                                                          ├─ streamed text / tool calls
                                                          └─ session/request_permission
```

## What this is, and what it is not

This is **co-governance plus audit**, not a tool-less model.

ACP has no client-side tool execution and no switch that disables Devin's
built-in tools. Devin executes its own tools inside its own process. opencode
receives streamed text and tool-call events, and it decides the permission
requests Devin chooses to raise. It does **not** run Devin's tools, and it
cannot stop Devin from acting where Devin does not ask.

Concretely:

- Every turn is a real Devin turn. Text is streamed as it is produced.
- Devin's `tool_call` / `tool_call_update` events are mapped into the stream as
  provider-executed tool calls, so the work is visible for audit.
- A new ACP session starts in `accept-edits` mode. **Edits inside the session
  workspace are auto-approved and never reach opencode permissions.** Only
  `Exec(...)` commands and writes outside the session directory raise
  `session/request_permission`.
- The plugin never silently allows a request. A denial is answered with
  `reject_once`; Devin treats it as a failed tool call and may continue the
  turn (measured behavior, see `docs/superpowers/notes/stage0-findings.md`).

If you need a provider that only emits tokens and never touches the filesystem,
this plugin is not that. Choose a plain model provider instead.

## Requirements

- Node.js >= 20.3 (`AbortSignal.any`).
- An opencode server using the `@opencode/plugin` 2.4.3 API (tested with
  opencode 2.4.3).
- The `devin` CLI installed **on the same machine and user** as the opencode
  server. A remote or containerized server cannot see a `devin` installed on
  your laptop.
- Devin authentication: run `devin auth login`, or provide `WINDSURF_API_KEY`.
  `devin auth status` should report `Logged in`.

## Install

### From npm

```jsonc
{
  "plugins": [
    {
      "package": "opencode-devin-acp@0.1.3",
      "options": { "settings": { "binary": "devin" } }
    }
  ],
  "providers": {
    "devin": {
      "name": "Devin",
      "models": {},
      "settings": { "permissionMode": "normal", "sessionMode": "accept-edits" }
    }
  }
}
```

### From a local checkout

This package ships only `dist/`, which is not in git, so build it first:

```sh
git clone https://github.com/<you>/opencode-devin-plugin
cd opencode-devin-plugin && npm ci && npm run build
```

Then use that directory as the plugin `package` instead of the npm name.

### Settings

`options.settings` is the **bootstrap** settings layer: it is read while the
plugin loads, before any model call. `modelsTTLms`, `maxProcesses` and
`idleTTLms` must be set there to take effect; `binary` set there is used for
the catalog load, and `binary` / `cloud` for the pool, until the runtime layer
overrides them.

```jsonc
{
  "plugins": [
    {
      "package": "opencode-devin-acp@0.1.3",
      "options": {
        "settings": {
          "binary": "devin",
          "modelsTTLms": 86400000,
          "maxProcesses": 8,
          "idleTTLms": 1800000,
          "cloud": false
        }
      }
    }
  ],
  "providers": {
    "devin": {
      "name": "Devin",
      "models": {},
      "settings": {
        "permissionMode": "normal",
        "sessionMode": "accept-edits",
        "sandbox": false,
        "processModel": "in-process",
        "extraArgs": []
      }
    }
  }
}
```

Restart opencode after changing the plugin entry. `devin/<model>` then appears
in the model picker.

## Configuration

Settings arrive on two layers, because `providers.devin.settings` is not
readable during plugin `setup`:

| Layer | Where | When it is read | Keys |
|---|---|---|---|
| Bootstrap | `plugins[].options.settings` | plugin setup, before any model call | `modelsTTLms`, `maxProcesses`, `idleTTLms`; also `binary` and `cloud` when the runtime layer leaves them unset (other keys are accepted too) |
| Runtime | `providers.devin.settings` | `sdk` hook, on the first model call | `binary`, `permissionMode`, `sessionMode`, `sandbox`, `extraArgs`, `processModel`, `cloud` |

For the runtime keys (`binary`, `permissionMode`, `sessionMode`, `sandbox`,
`extraArgs`, `processModel`) a runtime value wins per key over the bootstrap
value. A single `[devin] providers.devin.settings override the plugin bootstrap
settings` log line (it names the differing keys) records the first
disagreement. `cloud` is also read from the runtime layer when the pool is
created and forwarded as `--cloud`, but it is not one of the logged keys: a
runtime `cloud` override is applied silently. `maxProcesses`, `idleTTLms` and
`modelsTTLms` are bootstrap-only: the pool and the catalog timer read the
values resolved during setup, so a runtime value for them does not take effect.
The pool also captures the spawn-relevant settings when it is created; changing
one of them later logs `ignoring provider settings change (...)` and requires a
plugin reload, because one pool keeps the `maxProcesses` bound.

| Key | Default | Layer | Meaning |
|---|---|---|---|
| `binary` | `"devin"` | bootstrap + runtime | `devin` on `PATH` or an absolute path. The bootstrap value builds the `devin models list` catalog command; the runtime value is used for spawned `devin acp` processes. `DEVIN_BIN` wins over both. |
| `permissionMode` | `"normal"` | runtime | Global CLI flag (`--permission-mode`). It does not control the ACP session mode; see below. |
| `sessionMode` | `"accept-edits"` | runtime | ACP session mode applied after `session/new`: `accept-edits`, `smart`, `ask`, `plan`, `bypass`. |
| `sandbox` | `false` | runtime | Adds `--sandbox` to the child argv. |
| `processModel` | `"in-process"` | runtime | `in-process` or `daemon`; passed before the `acp` subcommand. |
| `modelsTTLms` | `86400000` (24 h) | bootstrap | Catalog cache TTL and refresh interval. Non-positive or non-finite values fall back to the default. |
| `maxProcesses` | `8` | bootstrap | Upper bound on live `devin acp` child processes. |
| `idleTTLms` | `1800000` (30 min) | bootstrap | Idle process reaper. Non-positive or non-finite values fall back to the default. |
| `extraArgs` | `[]` | runtime | Extra argv appended verbatim after the `acp` subcommand. |
| `cloud` | `false` | bootstrap + runtime | Adds `--cloud`; the value is read at pool creation from the runtime layer and is not included in the override log. Devin Cloud is a pass-through flag, not a supported feature of this release. |

Environment variables:

- `DEVIN_BIN` overrides `binary` from either settings layer.
- `DEVIN_MODEL` overrides the id of the last-resort fallback model (the one used
  when the catalog is empty). It is not the model selected in the picker.

`providers.devin.models` is applied by opencode after plugin transforms run, so
the plugin cannot read it during `setup`. Leave it empty; the catalog below is
the model source. The hand-written-models fallback layer exists in code but is
not wired to this config key yet.

## Models

The catalog comes from `devin models list --format json`, parsed into opencode
models and cached in `$XDG_CACHE_HOME/opencode-devin/models.json` (default
`~/.cache/opencode-devin/models.json`), never in your project. At stage 0 this
was **791 variants over 56 families**. Missing
`max_context_tokens` / `max_output_tokens` / `cost_summary` fields are defaulted
(262,144 context, 32,768 output, zero cost) rather than dropping the model.

Fallback order:

1. fresh catalog JSON (or a stale cache if the CLI call fails),
2. hand-written models (not wired to config yet),
3. a single `default` model so the provider never loads with an empty list.

Because the catalog is large, the first picker open may take a moment; the TTL
cache makes later loads fast.

## Permissions: what opencode actually gates

ACP sessions start in `accept-edits` regardless of the `--permission-mode` CLI
flag. Under `accept-edits`:

| Devin action | Reaches opencode permissions? |
|---|---|
| Edit / write inside the ACP session workspace | No — auto-approved by Devin |
| Write outside the session workspace | Yes |
| `Exec(...)` / shell command | Yes |
| `fs/readTextFile` | **No** — the plugin reads the file directly with node `fs` and never calls `ctx.permission.assert`. Any file the opencode process can read is readable by Devin; opencode's `read` permission rules are not consulted. |
| `fs/writeTextFile` | Not supported; the request is answered with a JSON-RPC error |

Requests are mapped onto opencode's permission actions (`read`, `edit`, `bash`)
so your existing rules apply; unknown kinds become `devin.<kind>`. On denial the
bridge answers `reject_once` when the request offers one (otherwise
`cancelled`), logs the denial, and does not cancel the turn. There is no
default-allow path: a missing handler or a malformed request is answered
`cancelled`.

Changing `sessionMode` changes Devin's behavior, not opencode's coverage:

- `ask` refuses edits outright (no permission request is sent).
- `plan` waits for plan approval.
- `smart` and `bypass` auto-approve more actions.
- `accept-edits` is the default described above.

## Known limitations

- **No sampling controls.** `temperature`, `top-p`, `seed`, and `stop` are not
  forwarded; Devin owns model behavior.
- **Usage is best-effort.** Per-turn usage comes from the `session/prompt`
  result when Devin sends it. `usage_update` notifications are session
  cumulative and are not treated as per-turn usage.
- **Prices are catalog values, not billing.** The picker shows the static
  `cost_summary` from `devin models list`. Free variants show `$0`, which is a
  catalog tier, not an invoice.
- **One crash restart per pool key.** A pool key is
  `session + model + cwd + agent`. Its process gets one automatic restart; a
  second crash makes that key permanently fatal for the pool's lifetime. Reload
  the plugin (or move the session) to get a new process. A process that dies
  while starting (`initialize`/`session/new`) counts as a crash the same way.
- **A crash replays the turn only before anything streamed.** If the process
  dies after the first streamed part (text, reasoning, tool call, plan), the
  turn ends with an error instead of replaying, so output is not duplicated
  and side effects already performed are not repeated. Tool calls still open
  at that point are closed with an error result.
- **The system prompt is text on the first turn only.** opencode's system
  prompt is prepended to the ACP session's first prompt. Devin may treat it as
  user text, and it is not re-sent on later turns of the same ACP session.
- **Only new turns go to a live ACP session.** A new ACP session (first turn,
  crash-restart replay, after an abort, or a new pool key) receives the full
  folded history. A reused session already holds that context, so later turns
  send only the messages after the last assistant/tool message. Requests whose
  kind is not `primary` (title, compaction, generate) never run a Devin turn
  from the model path, and a request without an opencode session id fails
  instead of sharing an ACP session.
- **Compaction can double up.** Devin may compact its own context while
  opencode also compacts; long sessions can degrade. The plugin routes
  opencode's compaction through the ACP session, but it cannot verify Devin's
  internal compaction.
- **No mid-turn model switch.** Changing models starts a different pool key and
  therefore a different `devin acp` process; the change takes effect on the next
  turn.
- **Same-machine requirement.** If the server cannot find `devin`, the provider
  loads but turns fail; install the CLI beside the server or set `binary` /
  `DEVIN_BIN`.
- **`plan` updates are defensive.** This Devin build does not emit ACP `plan`
  updates, so do not rely on them for audit.
- **Devin Cloud is not implemented.** `cloud: true` only forwards `--cloud`.

## Development

```sh
npm run typecheck   # tsc --noEmit
npm test            # vitest run; the e2e suite is skipped
npm run build       # tsc -p tsconfig.build.json
```

The end-to-end suite is gated because it needs a real account, the network, and
the `devin` binary:

```sh
devin auth status   # must say "Logged in"
npm run test:e2e    # DEVIN_E2E=1 vitest run test/e2e
```

It drives the real plugin wiring and makes three turns:

1. a long-running prompt that is aborted mid-turn; the test measures from the
   abort call and fails if the pool still reports a live entry or any spawned
   `devin acp` child has not exited within 3 s;
2. a read-only prompt that must stream non-empty text;
3. a shell command that writes outside the session workspace, which must raise a
   permission request targeting that path; the test rejects it and asserts that
   the target file does not exist, whether Devin continued or aborted the turn.

`DEVIN_E2E_MODEL` overrides the model id (default `swe-2-1-medium`, a Free
variant). Without `DEVIN_E2E`, the suite is skipped and no network or auth is
required.

## Troubleshooting

- `devin: command not found` / turns fail immediately: set `binary` in the
  bootstrap settings or `DEVIN_BIN` to an absolute path visible to the opencode
  server.
- Auth errors: run `devin auth login` as the same user that runs opencode.
- Empty model list: check `devin models list --format json` manually and inspect
  `~/.cache/opencode-devin/models.json` (or under `$XDG_CACHE_HOME`).
- Child processes: every `devin acp` process is a child of the opencode server
  and is closed when the plugin unloads or the pool is disposed. If the server
  dies, the child's stdin closes and the ACP server exits.
