import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import type { Lease, SessionPool } from "./acp/pool.js";
import { resolveSettings } from "./config.js";
import { toAcpPrompt } from "./prompt.js";
import { AcpRestartError } from "./types.js";
import type { AcpStopReason, AcpUpdate, AcpUsage, DevinSettings, ModelInfo, PoolKey } from "./types.js";

const HEADER_SESSION = "x-opencode-session";
const HEADER_AGENT = "x-opencode-agent";
const HEADER_CWD = "x-opencode-cwd";
const HEADER_KIND = "x-opencode-kind";

const ABORTED = Symbol("aborted");

/**
 * ACP session ids that completed a prompt, keyed by the client (one `devin acp`
 * process) that owns them. opencode may build a fresh `DevinLanguageModel` per
 * request, so this cannot live on the instance. Session ids are only unique
 * within one process, so they are never compared across clients; a crash
 * rebuild or a new pool entry has a new client and therefore starts fresh, and
 * the record is collected with the client (no cap, no eviction).
 */
const promptedSessions = new WeakMap<object, Set<string>>();

function promptedSessionsOf(client: object): Set<string> {
  let seen = promptedSessions.get(client);
  if (seen === undefined) {
    seen = new Set<string>();
    promptedSessions.set(client, seen);
  }
  return seen;
}

type ProviderOptionValues = { sessionID?: string; cwd?: string; agent?: string };

export type DevinLanguageModelDeps = {
  pool: SessionPool;
  modelInfo: ModelInfo;
  settings: DevinSettings;
  resolveAgent(headers: Record<string, string>): { agent?: string };
  log(msg: string): void;
  /**
   * Stage-5b runtime layer (`providers.devin.settings`). When non-empty it
   * wins over the setup-time bootstrap `settings`; when absent or empty the
   * bootstrap value is used unchanged.
   */
  hookOptions?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
};

function asRecord(value: unknown): Record<string, any> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeHeaders(headers: Record<string, string | undefined> | undefined): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (typeof value === "string" && value.length > 0) normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

/** Accepts the AI SDK namespace shape (`{devin:{...}}`) and a flat object. */
function readProviderOptions(providerOptions: unknown): ProviderOptionValues {
  const record = asRecord(providerOptions);
  const devin = asRecord(record?.devin) ?? {};
  const flat = record ?? {};
  return {
    sessionID:
      nonEmptyString(devin.sessionID) ??
      nonEmptyString(devin.sessionId) ??
      nonEmptyString(flat.sessionID) ??
      nonEmptyString(flat.sessionId),
    cwd: nonEmptyString(devin.cwd) ?? nonEmptyString(flat.cwd),
    agent: nonEmptyString(devin.agent) ?? nonEmptyString(flat.agent),
  };
}

function mapStopReason(stopReason: AcpStopReason): LanguageModelV3FinishReason["unified"] {
  switch (stopReason) {
    case "max_tokens":
      return "length";
    case "cancelled":
      return "other";
    case "refusal":
      return "content-filter";
    case "end_turn":
    default:
      return "stop";
  }
}

/**
 * Maps ACP `session/prompt` usage onto AI SDK v3 usage. A missing usage object
 * (or missing field) stays `undefined`; zeros are never fabricated.
 */
function mapUsage(usage: AcpUsage | undefined): LanguageModelV3Usage {
  const input = numberOrUndefined(usage?.inputTokens);
  const cachedRead = numberOrUndefined(usage?.cachedReadTokens);
  const cachedWrite = numberOrUndefined(usage?.cachedWriteTokens);
  const output = numberOrUndefined(usage?.outputTokens);
  const noCache =
    input === undefined
      ? undefined
      : cachedRead === undefined
        ? input
        : input - cachedRead >= 0
          ? input - cachedRead
          : undefined;
  return {
    inputTokens: {
      total: input,
      noCache,
      cacheRead: cachedRead,
      cacheWrite: cachedWrite,
    },
    outputTokens: {
      total: output,
      text: undefined,
      reasoning: undefined,
    },
  };
}

function finishPart(
  unified: LanguageModelV3FinishReason["unified"],
  raw: string | undefined,
  usage?: AcpUsage,
): LanguageModelV3StreamPart {
  return { type: "finish", finishReason: { unified, raw }, usage: mapUsage(usage) };
}

function textFromContent(content: unknown): string | undefined {
  if (Array.isArray(content)) {
    const parts = content
      .map((entry) => textFromContent(entry))
      .filter((text): text is string => typeof text === "string");
    return parts.length > 0 ? parts.join("") : undefined;
  }
  const record = asRecord(content);
  if (!record) return undefined;
  if (record.type === "text" && typeof record.text === "string") return record.text;
  return undefined;
}

function toolNameOf(update: Record<string, any>): string {
  const meta = asRecord(update._meta);
  return (
    nonEmptyString(meta?.["cognition.ai/inferenceToolName"]) ??
    nonEmptyString(update.kind) ??
    nonEmptyString(update.title) ??
    "tool"
  );
}

function stringifyToolInput(rawInput: unknown): string {
  if (typeof rawInput === "string") return rawInput;
  const json = JSON.stringify(rawInput ?? {});
  return json === undefined ? "{}" : json;
}

function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const lines: string[] = [];
  for (const raw of content) {
    const entry = asRecord(raw);
    if (!entry) continue;
    if (entry.type === "text" && typeof entry.text === "string") {
      lines.push(entry.text);
      continue;
    }
    if (entry.type === "content") {
      const inner = asRecord(entry.content);
      if (inner?.type === "text" && typeof inner.text === "string") lines.push(inner.text);
      continue;
    }
    if (entry.type === "diff") {
      if (typeof entry.path === "string") lines.push(entry.path);
      if (typeof entry.newText === "string") lines.push(entry.newText);
    }
  }
  return lines.join("\n");
}

function isRestartError(error: unknown): boolean {
  return asRecord(error)?.kind === "acp-restart";
}

function isAbortError(error: unknown): boolean {
  return asRecord(error)?.name === "AbortError";
}

/**
 * Applies the runtime hook options on top of the settings the plugin resolved.
 * `DevinLanguageModel` is also constructed directly (unit tests, future
 * callers), so it keeps resolving rather than trusting a pre-merged object.
 * The runtime/bootstrap disagreement is logged once by `src/index.ts`; this
 * layer only produces the effective values.
 */
function effectiveSettings(deps: DevinLanguageModelDeps): DevinSettings {
  const hookOptions = deps.hookOptions;
  if (!hookOptions || Object.keys(hookOptions).length === 0) return deps.settings;

  // Overlay per key so bootstrap-only values (binary, maxProcesses, TTLs, …)
  // survive while runtime hook options win where both set the same key.
  const merged = { ...deps.settings, ...hookOptions };
  return resolveSettings(merged, deps.env ?? process.env);
}

/**
 * Buffers the ordering-sensitive stream-part state machine and serializes
 * writes so a synchronous `onUpdate` callback cannot interleave deltas.
 */
class TurnWriter {
  private textId: string | null = null;
  private reasoningId: string | null = null;
  private textCount = 0;
  private reasoningCount = 0;
  private readonly toolNames = new Map<string, string>();
  private readonly closedTools = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private disabled = false;
  private emittedParts = 0;

  constructor(private readonly writer: WritableStreamDefaultWriter<LanguageModelV3StreamPart>) {}

  /** Parts queued for the consumer so far (across every attempt). */
  get emitted(): number {
    return this.emittedParts;
  }

  update(update: AcpUpdate): void {
    if (this.disabled) return;
    try {
      switch (update.sessionUpdate) {
        case "agent_message_chunk": {
          const text = textFromContent(update.content);
          if (text !== undefined) this.text(text);
          break;
        }
        case "agent_thought_chunk": {
          const text = textFromContent(update.content);
          if (text !== undefined) this.reasoning(text);
          break;
        }
        case "tool_call":
          this.toolCall(update);
          break;
        case "tool_call_update":
          this.toolCallUpdate(update);
          break;
        case "plan":
          this.plan(update);
          break;
        default:
          // session_info_update / usage_update / config_option_update / etc.
          break;
      }
    } catch {
      // A malformed update must never tear down the turn.
    }
  }

  /** Ignore updates after the turn result settled (or after an abort). */
  disable(): void {
    this.disabled = true;
  }

  async close(): Promise<void> {
    const parts: LanguageModelV3StreamPart[] = [];
    if (this.reasoningId !== null) {
      parts.push({ type: "reasoning-end", id: this.reasoningId });
      this.reasoningId = null;
    }
    if (this.textId !== null) {
      parts.push({ type: "text-end", id: this.textId });
      this.textId = null;
    }
    // A tool still running when the turn ends (crash, abort, end_turn) gets a
    // synthetic error result so consumers pairing calls with results never
    // wait for one that cannot arrive.
    for (const [toolCallId, toolName] of this.toolNames) {
      if (this.closedTools.has(toolCallId)) continue;
      this.closedTools.add(toolCallId);
      parts.push({
        type: "tool-result",
        toolCallId,
        toolName,
        result: { error: "turn ended before the tool completed" },
        isError: true,
      });
    }
    this.emit(parts);
    await this.chain.catch(() => {});
  }

  private emit(parts: LanguageModelV3StreamPart[]): void {
    if (parts.length === 0) return;
    this.emittedParts += parts.length;
    this.chain = this.chain
      .then(async () => {
        for (const part of parts) await this.writer.write(part);
      })
      // A consumer cancel rejects every later write; absorb it here so the
      // chain never carries an unhandled rejection.
      .catch(() => {
        this.disabled = true;
      });
  }

  private text(delta: string): void {
    if (delta.length === 0) return;
    const parts: LanguageModelV3StreamPart[] = [];
    if (this.reasoningId !== null) {
      parts.push({ type: "reasoning-end", id: this.reasoningId });
      this.reasoningId = null;
    }
    if (this.textId === null) {
      this.textId = `text-${this.textCount++}`;
      parts.push({ type: "text-start", id: this.textId });
    }
    parts.push({ type: "text-delta", id: this.textId, delta });
    this.emit(parts);
  }

  private reasoning(delta: string): void {
    if (delta.length === 0) return;
    const parts: LanguageModelV3StreamPart[] = [];
    if (this.textId !== null) {
      parts.push({ type: "text-end", id: this.textId });
      this.textId = null;
    }
    if (this.reasoningId === null) {
      this.reasoningId = `reasoning-${this.reasoningCount++}`;
      parts.push({ type: "reasoning-start", id: this.reasoningId });
    }
    parts.push({ type: "reasoning-delta", id: this.reasoningId, delta });
    this.emit(parts);
  }

  private toolCall(update: Record<string, any>): void {
    const toolCallId = nonEmptyString(update.toolCallId);
    if (toolCallId === undefined || this.toolNames.has(toolCallId)) return;

    const toolName = toolNameOf(update);
    this.toolNames.set(toolCallId, toolName);
    const input = stringifyToolInput(update.rawInput);

    const parts: LanguageModelV3StreamPart[] = [];
    if (this.reasoningId !== null) {
      parts.push({ type: "reasoning-end", id: this.reasoningId });
      this.reasoningId = null;
    }
    if (this.textId !== null) {
      parts.push({ type: "text-end", id: this.textId });
      this.textId = null;
    }
    parts.push({ type: "tool-input-start", id: toolCallId, toolName, providerExecuted: true });
    parts.push({ type: "tool-input-delta", id: toolCallId, delta: input });
    parts.push({ type: "tool-input-end", id: toolCallId });
    parts.push({
      type: "tool-call",
      toolCallId,
      toolName,
      input,
      providerExecuted: true,
    });
    this.emit(parts);
  }

  private toolCallUpdate(update: Record<string, any>): void {
    const toolCallId = nonEmptyString(update.toolCallId);
    if (toolCallId === undefined) return;
    if (update.status !== "completed" && update.status !== "failed") return;
    if (this.closedTools.has(toolCallId)) return;
    this.closedTools.add(toolCallId);

    const toolName = this.toolNames.get(toolCallId) ?? toolNameOf(update);
    const text = toolContentText(update.content);
    const rejected = asRecord(update._meta)?.["cognition.ai/rejected"] === true;

    if (update.status === "failed") {
      const error = text.length > 0 ? text : rejected ? "rejected by user" : "tool failed";
      this.emit([{ type: "tool-result", toolCallId, toolName, result: { error }, isError: true }]);
      return;
    }

    this.emit([{ type: "tool-result", toolCallId, toolName, result: text.length > 0 ? text : {} }]);
  }

  private plan(update: Record<string, any>): void {
    const entries = Array.isArray(update.entries) ? update.entries : [];
    const lines: string[] = [];
    for (const raw of entries) {
      const content = nonEmptyString(asRecord(raw)?.content);
      if (content !== undefined) lines.push(`[plan] ${content}`);
    }
    if (lines.length === 0) return;
    // Keep separate plan updates in separate reasoning blocks; otherwise
    // consecutive `[plan]` lines would concatenate without a separator.
    if (this.reasoningId !== null) {
      this.emit([{ type: "reasoning-end", id: this.reasoningId }]);
      this.reasoningId = null;
    }
    this.reasoning(lines.join("\n"));
  }
}

/**
 * AI SDK v3 language model over one Devin ACP session. The pool owns process
 * and ACP session lifetime; this class maps `session/update` notifications to
 * stream parts and never throws from `doStream` (failures become an `error`
 * part followed by `finish` with reason `other`).
 */
export class DevinLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "devin";
  readonly modelId: string;
  readonly supportedUrls = {};
  /** Runtime settings (hook options when present, else bootstrap settings). */
  readonly settings: DevinSettings;

  private readonly deps: DevinLanguageModelDeps;

  constructor(deps: DevinLanguageModelDeps) {
    this.deps = deps;
    this.modelId = deps.modelInfo.modelID;
    this.settings = effectiveSettings(deps);
  }

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    throw new Error("Devin provider supports streaming only");
  }

  async doStream(
    options: LanguageModelV3CallOptions,
  ): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
    const transform = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>();
    const writer = transform.writable.getWriter();

    void this.pump(options, writer)
      .catch(async (error: unknown) => {
        try {
          await writer.write({ type: "error", error });
          await writer.write(finishPart("other", "error"));
        } catch {
          // The consumer cancelled the stream; nothing left to report to.
        }
      })
      .finally(() => {
        void writer.close().catch(() => {});
      });

    return { stream: transform.readable };
  }

  private async pump(
    options: LanguageModelV3CallOptions,
    writer: WritableStreamDefaultWriter<LanguageModelV3StreamPart>,
  ): Promise<void> {
    // AI SDK v3 streams open with `stream-start`, on every path. Queued, not
    // awaited: the write settles only once the consumer reads, and acquiring
    // the session must not wait for that.
    void writer.write({ type: "stream-start", warnings: [] }).catch(() => {});

    // opencode 2.4.3 does not set `abortSignal`; on user abort it cancels the
    // readable reader instead. Derive an internal abort from that cancellation
    // and combine it with any host-provided signal.
    const internal = new AbortController();
    writer.closed.catch(() => internal.abort());
    const signal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, internal.signal])
      : internal.signal;
    if (signal.aborted) {
      await writeIgnoringCancel(writer, finishPart("other", "aborted"));
      return;
    }

    const headers = normalizeHeaders(options.headers);
    // Spec §14.C: only primary turns run inside the user's ACP session.
    // Title/generate requests are answered by session hooks; one that still
    // reaches the model must not start a Devin agent turn. A compaction request
    // here is opencode's fallback after the compaction hook left no result: it
    // runs on a fresh ACP session (invalidated below).
    const kind = headers[HEADER_KIND];
    if (kind !== undefined && kind !== "primary" && kind !== "compaction") {
      this.deps.log(`[devin] refusing a "${kind}" model request: only primary turns run through ACP`);
      await writeIgnoringCancel(writer, {
        type: "error",
        error: new Error(`devin provider does not run "${kind}" requests through Devin`),
      });
      await writeIgnoringCancel(writer, finishPart("other", "error"));
      return;
    }

    const key = this.buildKey(headers, options.providerOptions);
    if (key === undefined) {
      this.deps.log("[devin] refusing a model request without an opencode session id");
      await writeIgnoringCancel(writer, {
        type: "error",
        error: new Error(
          "devin provider: missing opencode session id (x-opencode-session header); refusing to share an ACP session",
        ),
      });
      await writeIgnoringCancel(writer, finishPart("other", "error"));
      return;
    }

    if (kind === "compaction") {
      // Bounded by the pool (R27): waits for an in-flight turn to finish, up
      // to its invalidation timeout, then drops the entry so the next acquire
      // creates a new ACP session that receives the system block and history.
      try {
        await this.deps.pool.invalidateSession(key.sessionID);
      } catch (error) {
        this.deps.log(`[devin] compaction: invalidating the ACP session failed: ${String(error)}`);
      }
    }
    // One writer for the whole stream: a restart retry continues the same
    // block ids instead of reusing `text-0` after it was already ended.
    const turn = new TurnWriter(writer);
    // The retry must reuse the exact same callbacks: no new permission
    // handler, no new update sink.
    const onUpdate = (update: AcpUpdate): void => turn.update(update);
    let usage: AcpUsage | undefined;
    const onUsage = (value: AcpUsage): void => {
      usage = value;
    };
    let attempt = 0;

    for (;;) {
      let lease: Lease;
      const acquiring = this.deps.pool.acquire(key);
      try {
        const acquired = await raceAbort(acquiring, signal);
        if (acquired === ABORTED) {
          // The pool keeps starting the process; hand the lease straight back
          // so the entry is not held by a turn that no longer exists.
          void acquiring.then(
            (late) => late.release(),
            () => {},
          );
          await writeIgnoringCancel(writer, finishPart("other", "aborted"));
          return;
        }
        lease = acquired;
      } catch (error) {
        await writer.write({ type: "error", error });
        await writer.write(finishPart("other", "error"));
        return;
      }

      if (signal.aborted) {
        // Aborted between acquire settling and here: never send the prompt.
        lease.release();
        await writeIgnoringCancel(writer, finishPart("other", "aborted"));
        return;
      }

      usage = undefined;
      let retrying = false;
      let abortPromise: Promise<void> | undefined;
      let leaseReleased = false;
      const releaseLease = (): void => {
        if (leaseReleased) return;
        leaseReleased = true;
        lease.release();
      };

      const abortTurn = (): Promise<void> => {
        abortPromise ??= (async () => {
          try {
            await lease.client.cancel(lease.sessionId);
          } catch {
            // Cancellation is best effort; the stream still closes locally.
          }
          // Release before invalidating: the pool waits for `active === 0`, and
          // `invalidateSession` marks/detaches synchronously before its first
          // await, so a queued acquire cannot slip into this entry. This keeps
          // the abort path from paying the full 3s R27 bound.
          releaseLease();
          try {
            // Drop the entry instead of releasing it back for reuse while the
            // abandoned turn may still be streaming inside the ACP session.
            await this.deps.pool.invalidateSession(lease.key.sessionID);
          } catch {
            // The lease release above is idempotent; nothing else to undo.
          }
        })();
        return abortPromise;
      };
      const onAbort = (): void => {
        void abortTurn();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        const prompted = promptedSessionsOf(lease.client);
        const newSession = !prompted.has(lease.sessionId);
        const blocks = this.buildBlocks(options, newSession);
        const promptPromise = lease.client.prompt(lease.sessionId, blocks, {
          signal,
          onUpdate,
          onUsage,
        });

        const stopReason = await raceAbort(promptPromise, signal);
        turn.disable();

        if (stopReason === ABORTED) {
          await abortTurn();
          await turn.close();
          await writeIgnoringCancel(writer, finishPart("other", "aborted"));
          return;
        }

        // Marked only once a prompt completed: a failed first prompt leaves
        // the session unmarked so the next turn still sends system + history.
        // A compaction session is dropped below and never reused.
        if (kind !== "compaction") prompted.add(lease.sessionId);
        await turn.close();
        await writer.write(finishPart(mapStopReason(stopReason), stopReason, usage));
        return;
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          turn.disable();
          await abortTurn();
          await turn.close();
          await writeIgnoringCancel(writer, finishPart("other", "aborted"));
          return;
        }

        // Replay only while the consumer has seen nothing from this turn: a
        // retry after a streamed part would duplicate output and re-run the
        // first attempt's side effects (approved writes, exec).
        if (isRestartError(error) && attempt === 0 && turn.emitted === 0) {
          attempt += 1;
          retrying = true;
          await turn.close();
          continue;
        }

        turn.disable();
        await turn.close();
        // A crash after a streamed part is surfaced with a message that does
        // not promise a replay the code will not perform.
        const surfaced =
          isRestartError(error) && turn.emitted > 0
            ? new AcpRestartError(
                "Devin ACP process crashed after streaming began; the turn ended without replay",
                { cause: error },
              )
            : error;
        await writer.write({ type: "error", error: surfaced });
        await writer.write(finishPart("other", "error"));
        return;
      } finally {
        signal.removeEventListener("abort", onAbort);
        releaseLease();
        if (kind === "compaction" && !retrying) {
          // The compaction session holds opencode's summarizer prompt and the
          // uncompacted history; drop it so the next primary turn starts a
          // fresh session with its own system prompt and compacted history.
          try {
            await this.deps.pool.invalidateSession(key.sessionID);
          } catch (error) {
            this.deps.log(`[devin] compaction: dropping the compaction ACP session failed: ${String(error)}`);
          }
        }
      }
    }
  }

  /**
   * Returns `undefined` when no opencode session id is known: sharing one
   * fallback ACP session across opencode sessions would leak context. The
   * `process.cwd()` fallback only applies when `model.request` could not
   * resolve the session directory (the hook logs that failure); every turn of
   * that session then lands in the server's working directory.
   */
  private buildKey(
    headers: Record<string, string>,
    providerOptions: unknown,
  ): PoolKey | undefined {
    const fallback = readProviderOptions(providerOptions);
    const sessionID = headers[HEADER_SESSION] ?? fallback.sessionID;
    if (sessionID === undefined) return undefined;
    const resolvedAgent = this.deps.resolveAgent(headers);
    const agent = resolvedAgent?.agent ?? headers[HEADER_AGENT] ?? fallback.agent;
    return {
      sessionID,
      modelID: this.modelId,
      cwd: headers[HEADER_CWD] ?? fallback.cwd ?? process.cwd(),
      ...(agent !== undefined ? { agent } : {}),
    };
  }

  /**
   * A new ACP session (first turn of a key, restart replay, after an abort or
   * a key change) gets the system block plus the full folded history. A
   * reused session already holds that context, so it only gets the messages
   * after the last assistant/tool message: the new user input.
   */
  private buildBlocks(options: LanguageModelV3CallOptions, newSession: boolean): unknown[] {
    const system: string[] = [];
    const messages: Array<{ role: string; parts: any[] }> = [];

    for (const message of options.prompt ?? []) {
      if (message.role === "system") {
        if (typeof message.content === "string" && message.content.length > 0) system.push(message.content);
        continue;
      }
      const content: unknown = (message as { content?: unknown }).content;
      messages.push({ role: message.role, parts: Array.isArray(content) ? content : [] });
    }

    if (newSession) return toAcpPrompt({ system, messages, firstTurn: true });
    const fresh = newTurnMessages(messages);
    if (fresh.length === 0) {
      // Continue/retry with no new user message. Re-sending the last user
      // message would make Devin redo work (and side effects) it already did.
      throw new Error("devin provider: no new user message to send to the live ACP session");
    }
    return toAcpPrompt({ system, messages: fresh, firstTurn: false });
  }
}

/** Messages after the last assistant or tool message (the new user input). */
function newTurnMessages<T extends { role: string }>(messages: T[]): T[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const role = messages[index]!.role;
    if (role === "assistant" || role === "tool") return messages.slice(index + 1);
  }
  return messages;
}

async function writeIgnoringCancel(
  writer: WritableStreamDefaultWriter<LanguageModelV3StreamPart>,
  part: LanguageModelV3StreamPart,
): Promise<void> {
  try {
    await writer.write(part);
  } catch {
    // The consumer cancelled the stream; there is no reader left to observe it.
  }
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | typeof ABORTED> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Nobody awaits `promise` after an abort; observe its rejection here.
    promise.catch(() => {});
    return ABORTED;
  }

  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => {});
      resolve(ABORTED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
