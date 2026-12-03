import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import type { SessionPool } from "./acp/pool.js";
import { fromOpencodeMessages, toAcpPrompt } from "./prompt.js";
import type { AcpUpdate } from "./types.js";

/** Correlation headers read back by `DevinLanguageModel.buildKey` (lowercase). */
const HEADER_SESSION = "x-opencode-session";
const HEADER_AGENT = "x-opencode-agent";
const HEADER_KIND = "x-opencode-kind";
const HEADER_CWD = "x-opencode-cwd";

/** Spec §14.C: titles never run a Devin turn. */
const TITLE_MAX_CHARS = 60;

export type HookRegistration = { dispose(): Promise<void> | void };

export type SessionHooksDeps = {
  /**
   * The pool is created lazily by the first `sdk` hook call, so hooks resolve
   * it per call instead of capturing it at registration time.
   */
  getPool(): SessionPool | undefined;
  log(message: string): void;
  /** Hands each registration to the plugin so cleanup can dispose it. */
  track(registration: Promise<HookRegistration>): void;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
}

/** Lowercases existing header names so our own keys replace any casing variant. */
function normalizeHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (typeof value === "string") normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

/** Text of a message's content array; string content (system) is ignored. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    const part = asRecord(raw);
    if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

/** Text of the first `user` message in the request. */
function firstUserText(messages: ReadonlyArray<{ role: string; content: unknown }>): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    return messageText(message.content);
  }
  return undefined;
}

/**
 * Removes the markdown markers a chat title can carry (`#`, `>`, `*`, `_`,
 * backtick). Emphasis/code markers are removed in pairs first so identifiers
 * with underscores survive.
 */
function stripMarkdown(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s*|>\s*|\*\s+)+/, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, "$1$2")
    .replace(/`/g, "");
}

/** First non-empty line after marker stripping, truncated to 60 characters. */
function buildTitle(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = stripMarkdown(raw).trim();
    if (line.length > 0) return line.slice(0, TITLE_MAX_CHARS).trimEnd();
  }
  return undefined;
}

/** Text carried by one `session/update` notification. */
function updateText(update: AcpUpdate): string {
  const content = update.content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => {
        const record = asRecord(entry);
        return record?.type === "text" && typeof record.text === "string" ? record.text : "";
      })
      .join("");
  }
  const record = asRecord(content);
  return record?.type === "text" && typeof record.text === "string" ? record.text : "";
}

/**
 * Runs the compaction request through the ACP pool as a normal prompt and
 * returns the streamed summary. Any failure leaves `result` unset so opencode
 * falls back to its own compaction request (kind `compaction`), which
 * `DevinLanguageModel` runs on a freshly invalidated ACP session (spec §14.C).
 */
async function runCompaction(
  ctx: OpenCodePlugin.Context,
  input: {
    sessionID: string;
    agent?: string;
    model: { id: string };
    system?: ReadonlyArray<unknown>;
    messages: ReadonlyArray<{ role: string; content: unknown }>;
  },
  deps: SessionHooksDeps,
): Promise<string | undefined> {
  const pool = deps.getPool();
  if (pool === undefined) {
    deps.log("[devin] compaction skipped: the ACP pool is not created yet");
    return undefined;
  }

  const key = {
    sessionID: input.sessionID,
    modelID: input.model.id,
    cwd: "",
    ...(input.agent !== undefined ? { agent: input.agent } : {}),
  };
  try {
    // cwd is part of the pool key: a moved session must get its own process.
    key.cwd = await sessionDirectoryFor(ctx, input.sessionID);
  } catch (error) {
    deps.log(`[devin] compaction skipped: could not resolve the session directory (${errorMessage(error)})`);
    return undefined;
  }

  let lease;
  try {
    lease = await pool.acquire(key);
  } catch (error) {
    deps.log(`[devin] compaction skipped: ${errorMessage(error)}`);
    return undefined;
  }

  const parts: string[] = [];
  try {
    // opencode's compaction instructions may live only in `input.system`; the
    // ACP session's first-turn system block holds the primary prompt instead,
    // so send them in front of the compaction body.
    const blocks = toAcpPrompt({
      system: [],
      messages: fromOpencodeMessages(input.messages),
      firstTurn: false,
    });
    const instructions = systemText(input.system);
    if (instructions !== undefined) blocks.unshift({ type: "text", text: instructions });
    await lease.client.prompt(lease.sessionId, blocks, {
      onUpdate: (update) => {
        if (update.sessionUpdate !== "agent_message_chunk") return;
        parts.push(updateText(update));
      },
    });
  } catch (error) {
    deps.log(`[devin] compaction failed: ${errorMessage(error)}`);
    return undefined;
  } finally {
    lease.release();
  }

  const summary = parts.join("").trim();
  return summary.length > 0 ? summary : undefined;
}

/** Joined text of opencode `SystemPart`s (or plain strings); `undefined` when empty. */
function systemText(system: ReadonlyArray<unknown> | undefined): string | undefined {
  const parts: string[] = [];
  for (const raw of system ?? []) {
    const text = typeof raw === "string" ? raw : asRecord(raw)?.text;
    if (typeof text === "string" && text.trim().length > 0) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** `session.location.directory` (stage 0: `Session.Info` has no top-level directory). */
async function sessionDirectoryFor(ctx: OpenCodePlugin.Context, sessionID: string): Promise<string> {
  const session = await ctx.session.get({ sessionID });
  return session.location.directory;
}

/**
 * Registers the `devin`-scoped session hooks (spec §13.11, §14.C):
 *
 * - `model.request` injects the correlation headers the language model reads
 *   (`session`/`agent`/`kind`/`cwd`); `cwd` is the session's location, so a
 *   moved session produces a new pool key.
 * - `title` answers from the first user line locally.
 * - `generate` is rejected locally.
 * - `compaction` runs through the pool as a normal prompt and never
 *   invalidates the ACP session (R4).
 *
 * Registrations are handed to `deps.track`; `deps.log` receives failures.
 */
export function applySessionHooks(ctx: OpenCodePlugin.Context, deps: SessionHooksDeps): void {
  const register = (registration: Promise<HookRegistration>): void => {
    // Never let a registration rejection surface as an unhandled rejection;
    // the plugin awaits the same promise during cleanup and logs there.
    void registration.catch(() => {});
    deps.track(registration);
  };

  register(
    ctx.session.hook(
      "model.request",
      async (input) => {
        const headers = normalizeHeaders(input.headers);
        headers[HEADER_SESSION] = input.sessionID;
        if (input.agent !== undefined && input.agent !== "") headers[HEADER_AGENT] = input.agent;
        headers[HEADER_KIND] = input.kind;
        try {
          headers[HEADER_CWD] = await sessionDirectoryFor(ctx, input.sessionID);
        } catch (error) {
          deps.log(`[devin] could not resolve the session directory: ${errorMessage(error)}`);
        }
        input.headers = headers;
      },
      { providerID: "devin" },
    ),
  );

  register(
    ctx.session.hook(
      "title",
      (input) => {
        const title = buildTitle(firstUserText(input.messages));
        if (title !== undefined) input.result = title;
      },
      { providerID: "devin" },
    ),
  );

  register(
    ctx.session.hook(
      "generate",
      async () => {
        throw new Error("devin provider does not support generate");
      },
      { providerID: "devin" },
    ),
  );

  register(
    ctx.session.hook(
      "compaction",
      async (input) => {
        const summary = await runCompaction(
          ctx,
          {
            sessionID: input.sessionID,
            agent: input.agent,
            model: input.model,
            system: input.system,
            messages: input.messages,
          },
          deps,
        );
        if (summary !== undefined) input.result = { summary };
      },
      { providerID: "devin" },
    ),
  );
}
