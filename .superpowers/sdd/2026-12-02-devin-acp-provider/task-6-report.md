# Task 6 report — Prompt mapping

Status: DONE

## Files

- Created `src/prompt.ts` (replaced the throwing stub)
- Created `test/prompt.test.ts`

No other file changed. `src/types.ts`, `src/acp/client.ts`, `src/models.ts`,
`src/register.ts`, `src/config.ts` untouched.

## Interface delivered

```ts
export function toAcpPrompt(
  input: { system: string[]; messages: Array<{ role: string; parts: any[] }>; firstTurn: boolean },
  deps?: { readAttachment?(path: string): { data: string | Uint8Array; mimeType?: string } },
): unknown[];
```

Exactly the amended §Interfaces signature. Synchronous; the only side effect is
`deps.readAttachment`, defaulting to `fs.readFileSync`. `ToAcpPromptInput` is
exported as a structural alias for the input object (no shape change); Task 7's
`toAcpPrompt({system, messages, firstTurn})` call type-checks unchanged.

## Behaviour

- **System parts**: one text block, only when `firstTurn === true`, text is
  `[client system context]\n\n` + non-empty system parts joined by `\n\n`.
  Empty/absent system parts emit no block. Re-injection on a new ACP session
  (pool key change / compaction) is the caller's `firstTurn`, as specified.
- **Text parts**: all text parts of a message concatenate into exactly one text
  block per message (joined by `\n`), emitted at the position of the message's
  first text part.
- **Attachments** (`type: "file"`), data forms `URL | base64 string | Uint8Array`:
  - text-ish mime (`text/*`, `application/json`, `*+json`) with a `file://`
    source → `resource_link {uri, name, mimeType}`; text files are never read
    (no I/O on this path).
  - `image/*` with byte size ≤ 2 MiB → `image {mimeType, data(base64), uri}`.
  - `image/*` > 2 MiB, and every other non-text mime → `resource
    {resource:{uri, mimeType, blob(base64)}}` (the brief's ">2MB image yields
    `resource` with base64").
  - remote (`http(s)`) attachments → `resource_link` (cannot be read locally).
  - `readAttachment` throwing (missing/unreadable file) degrades to a visible
    path text block `[attachment <path>] (<mime>)`.
  - inline-only parts (no path) get an I/O-free `file://` URI derived from the
    filename via `pathToFileURL`, matching opencode's own ACP content mapper.
- **Tool parts**: `tool-call` + matching `tool-result` (matched by `toolCallId`,
  results pre-collected across messages) fold into one text block
  `[tool <name>] <input> → <result>`. Orphan results fold without an input;
  calls without results fold without an arrow. Result output supports
  `text`/`error-text`/`json`/`error-json`/`execution-denied`/`content`.
  Raw `tool-call`/`tool-result` blocks are never emitted.
- **Truncation**: folded tool text is capped at 2000 chars total, cut with the
  visible marker ` …[truncated]` (resulting length ≤ 2000).
- **Reasoning** parts dropped. Unknown part types (e.g. `source`,
  `tool-approval-response`) skipped; nothing throws on unknown input.

## Step 2 — failing run (real output)

Command: `npx vitest run test/prompt.test.ts` against the original throwing stub.

```
 RUN  v3.2.7 /home/kshi/workspace/code/opencode-devin-plugin

 ❯ test/prompt.test.ts (15 tests | 15 failed) 5ms
   × toAcpPrompt system context > prepends one text block with every system part on the first turn 3ms
     → not implemented: toAcpPrompt
   × toAcpPrompt system context > does not repeat the system block after the first turn 0ms
     → not implemented: toAcpPrompt
   × toAcpPrompt system context > omits the system block when there are no system parts 0ms
     → not implemented: toAcpPrompt
   × toAcpPrompt text parts > concatenates a message's text parts into one text block 0ms
     → not implemented: toAcpPrompt
   × toAcpPrompt text parts > emits one text block per message and keeps message order 0ms
     → not implemented: toAcpPrompt
   × toAcpPrompt attachments > maps a text file attachment to a resource_link with a file:// URI and mimeType 0ms
     → not implemented: toAcpPrompt
   × toAcpPrompt attachments > inlines a small image as an ACP image block 0ms
     → not implemented: toAcpPrompt
   × toAcpPrompt attachments > maps an image larger than 2MB to a resource block with base64 bytes 0ms
     → not implemented: toAcpPrompt
   …
 Test Files  1 failed (1)
      Tests  15 failed (15)
   Duration  229ms
```

(15/15 failed, every failure `Error: not implemented: toAcpPrompt` from the stub.)

## Step 4 — verification (real output)

`npx vitest run test/prompt.test.ts`:

```
 RUN  v3.2.7 /home/kshi/workspace/code/opencode-devin-plugin

 ✓ test/prompt.test.ts (15 tests) 7ms

 Test Files  1 passed (1)
      Tests  15 passed (15)
```

`npx vitest run` (full suite):

```
 ✓ test/config.test.ts (15 tests) 6ms
 ✓ test/prompt.test.ts (15 tests) 11ms
 ✓ test/register.test.ts (9 tests) 9ms
 ✓ test/index.test.ts (11 tests) 9ms
 ✓ test/models.test.ts (13 tests) 43ms
 ✓ test/acp/rpc.test.ts (12 tests) 532ms
 ✓ test/acp/client.test.ts (23 tests) 1365ms

 Test Files  7 passed (7)
      Tests  98 passed (98)
```

`npx tsc --noEmit`: exit 0, no output.

## Tests added (15)

- system: first-turn block with all parts + prefix; no repeat when `firstTurn`
  false; no block for empty system.
- text: per-message concatenation; one block per message, order preserved.
- attachments: text file → `resource_link` (and `readAttachment` not called);
  small image → `image`; >2 MiB image → `resource` blob with correct byte
  count; unreadable attachment → path text fallback.
- tools: call+result fold; 2000-char truncation with visible marker; no raw
  tool part types; orphan result fold.
- reasoning dropped; unknown part type skipped without throwing.

All tests use the injected `readAttachment` fake; none touch the disk.

## Concerns

1. The brief's ">2MB image yields `resource` with base64" is implemented
   literally, even though opencode's own ACP client mapper sends images as
   `image` blocks. Large images therefore travel as embedded blob resources;
   a future Devin build that prefers `image` blocks would need this swapped.
2. Text attachments are never read, so `resource_link` carries no `size` field.
   Adding it would force a `stat`/read and break the "no I/O for text" property.
3. Inline-only attachments (no path) receive a synthetic `file://` URI derived
   from the filename relative to the process cwd. This mirrors opencode's own
   `packages/cli/src/acp/content.ts` behaviour but the URI does not name a real
   file; it exists only to satisfy the ACP `resource`/`image` `uri` field.
4. `system` is typed `string[]` per the locked interface but defensively also
   accepts `{text}` objects at runtime, matching the brief's `SystemPart[]`
   wording without changing the signature.

## Fix round 1 — `ArrayBuffer` file data silently dropped

Reviewer finding: `resolveAttachment` handled `URL`, `string`, and `Uint8Array`
but fell through to `return undefined` for `ArrayBuffer` (a documented AI SDK
`DataContent` form), and the `case "file"` branch then skipped the part with no
fallback, losing the attachment silently.

### Change

`src/prompt.ts` — added an `ArrayBuffer` branch after the `Uint8Array` branch in
`resolveAttachment`:

```ts
// `DataContent` also allows a bare `ArrayBuffer`; view it without copying.
if (data instanceof ArrayBuffer) {
  return {
    inline: new Uint8Array(data),
    name: nameFromPath(undefined, undefined, filename),
    mimeType: mediaType,
  };
}
```

No other behaviour changed: the signature, the `deps.readAttachment` injection,
text-file `resource_link`, >2MB image → `resource`, truncation, system injection
and tool folding are untouched. Deferred Minor findings left alone.

### Covering tests added

- `toAcpPrompt attachments > treats ArrayBuffer data as inline bytes instead of dropping the part`
  — `application/pdf` `ArrayBuffer` yields one `resource` block with a base64
  `blob` whose decoded length matches the input (previously the part was
  dropped).
- `toAcpPrompt attachments > classifies ArrayBuffer image data by mediaType exactly like Uint8Array`
  — an `ArrayBuffer` `image/png` part yields an `image` block identical to the
  `Uint8Array` part's block (previously dropped).

### Red phase (real output)

Command: `npx vitest run test/prompt.test.ts`

```
 RUN  v3.2.7 /home/kshi/workspace/code/opencode-devin-plugin

 ❯ test/prompt.test.ts (17 tests | 2 failed) 11ms
   …
   × toAcpPrompt attachments > treats ArrayBuffer data as inline bytes instead of dropping the part 4ms
     → expected [] to have a length of 1 but got +0
   × toAcpPrompt attachments > classifies ArrayBuffer image data by mediaType exactly like Uint8Array 0ms
     → expected [] to have a length of 2 but got +1
 Test Files  1 failed (1)
      Tests  2 failed | 15 passed (17)
```

### Green phase (real output)

Command: `npx vitest run test/prompt.test.ts`

```
 RUN  v3.2.7 /home/kshi/workspace/code/opencode-devin-plugin

 ✓ test/prompt.test.ts (17 tests) 7ms

 Test Files  1 passed (1)
      Tests  17 passed (17)
```

Command: `npx tsc --noEmit`

```
tsc_exit=0
```

(no output; clean)
