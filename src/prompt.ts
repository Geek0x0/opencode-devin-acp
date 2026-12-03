import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Leading marker on the one-off system block ACP has no native slot for. */
const SYSTEM_PREFIX = "[client system context]";
/** Folded tool text cap; ACP turns are resent on every opencode turn, so keep them small. */
const TOOL_TEXT_LIMIT = 2000;
/** Visible suffix so the model can tell the tool text was cut. */
const TRUNCATION_MARKER = " …[truncated]";
/**
 * Internal part type for an attachment Devin cannot read; emitted as its own
 * text block (not merged with the message's text parts).
 */
const ATTACHMENT_PLACEHOLDER = "devin-attachment-placeholder";
/** Images above this size are sent as embedded resources instead of image blocks. */
const INLINE_IMAGE_LIMIT = 2 * 1024 * 1024;

type AttachmentData = string | Uint8Array;

type ReadAttachment = (path: string) => { data: AttachmentData; mimeType?: string };

export type ToAcpPromptInput = {
  system: string[];
  messages: Array<{ role: string; parts: any[] }>;
  firstTurn: boolean;
};

type AttachmentSource = {
  /** URI to hand to Devin; `file://` for local paths. */
  uri?: string;
  /** Local filesystem path, when one is known. */
  path?: string;
  /** Bytes or base64 already present in the part (no I/O needed). */
  inline?: AttachmentData;
  name: string;
  mimeType: string;
};

type ToolResult = { name?: string; text: string };

function asRecord(value: unknown): Record<string, any> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, any>) : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isTextMime(mimeType: string): boolean {
  return mimeType.startsWith("text/") || mimeType === "application/json" || mimeType.endsWith("+json");
}

function toBase64(data: AttachmentData): string {
  return typeof data === "string" ? data : Buffer.from(data).toString("base64");
}

function byteLength(data: AttachmentData): number {
  return typeof data === "string" ? Buffer.from(data, "base64").length : data.length;
}

function decodeText(data: AttachmentData): string {
  return typeof data === "string" ? Buffer.from(data, "base64").toString("utf8") : Buffer.from(data).toString("utf8");
}

/** Local paths become `file://`; inline-only parts get a stable, I/O-free URI. */
function fallbackUri(name: string): string {
  try {
    return pathToFileURL(name).href;
  } catch {
    return "file:///file";
  }
}

function nameFromPath(path: string | undefined, uri: string | undefined, filename: string | undefined): string {
  if (filename) return filename;
  if (path) {
    const base = basename(path);
    if (base) return base;
  }
  if (uri) {
    try {
      const parsed = new URL(uri);
      const base = basename(parsed.pathname);
      if (base) return base;
    } catch {
      // Non-URL URI; fall through to the generic name.
    }
  }
  return "file";
}

function parseDataUrl(value: string): { mimeType?: string; data: string } | undefined {
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(value);
  if (!match) return undefined;
  return { mimeType: match[1], data: match[2] ?? "" };
}

/**
 * Normalizes the AI SDK file-part data forms (URL, base64 string, bytes) into
 * something the block builder can emit without touching the disk unless the
 * part names a local path and its bytes are actually needed.
 */
function resolveAttachment(part: Record<string, any>): AttachmentSource | undefined {
  const mediaType = nonEmptyString(part.mediaType) ?? "application/octet-stream";
  const filename = nonEmptyString(part.filename);
  const data: unknown = part.data;

  const fromUrl = (url: URL): AttachmentSource | undefined => {
    if (url.protocol === "file:") {
      let path: string | undefined;
      try {
        path = fileURLToPath(url);
      } catch {
        path = undefined;
      }
      return {
        uri: url.href,
        path,
        name: nameFromPath(path, url.href, filename),
        mimeType: mediaType,
      };
    }
    if (url.protocol === "data:") {
      const parsed = parseDataUrl(url.href);
      if (!parsed) return undefined;
      return {
        inline: parsed.data,
        name: nameFromPath(undefined, undefined, filename),
        mimeType: nonEmptyString(parsed.mimeType) ?? mediaType,
      };
    }
    return { uri: url.href, name: nameFromPath(undefined, url.href, filename), mimeType: mediaType };
  };

  if (data instanceof URL) return fromUrl(data);

  if (typeof data === "string") {
    if (data.startsWith("data:")) {
      const parsed = parseDataUrl(data);
      if (!parsed) return undefined;
      return {
        inline: parsed.data,
        name: nameFromPath(undefined, undefined, filename),
        mimeType: nonEmptyString(parsed.mimeType) ?? mediaType,
      };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(data)) {
      try {
        return fromUrl(new URL(data));
      } catch {
        // Not a usable URL; treat it as inline base64 below.
      }
    }
    return {
      inline: data,
      name: nameFromPath(undefined, undefined, filename),
      mimeType: mediaType,
    };
  }

  if (data instanceof Uint8Array) {
    return {
      inline: data,
      name: nameFromPath(undefined, undefined, filename),
      mimeType: mediaType,
    };
  }

  // `DataContent` also allows a bare `ArrayBuffer`; view it without copying.
  if (data instanceof ArrayBuffer) {
    return {
      inline: new Uint8Array(data),
      name: nameFromPath(undefined, undefined, filename),
      mimeType: mediaType,
    };
  }

  return undefined;
}

function truncateToolText(text: string): string {
  if (text.length <= TOOL_TEXT_LIMIT) return text;
  return text.slice(0, TOOL_TEXT_LIMIT - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

function stringifyValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function toolResultText(output: unknown): string {
  if (typeof output === "string") return output;
  const record = asRecord(output);
  if (!record) return stringifyValue(output);

  switch (record.type) {
    case "text":
    case "error-text":
      return stringifyValue(record.value);
    case "json":
    case "error-json":
      return stringifyValue(record.value);
    case "execution-denied":
      return nonEmptyString(record.reason) ?? "execution denied";
    case "content": {
      const parts = Array.isArray(record.value) ? record.value : [];
      return parts
        .map((entry: unknown) => {
          const content = asRecord(entry);
          if (content?.type === "text") return stringifyValue(content.text);
          if (content?.type === "file-url") return nonEmptyString(content.url) ?? "";
          return "";
        })
        .filter((text) => text.length > 0)
        .join("\n");
    }
    default:
      return stringifyValue(output);
  }
}

function foldToolText(name: string | undefined, input: unknown, result: string | undefined): string {
  let text = `[tool ${name ?? "unknown"}]`;
  if (input !== undefined) text += ` ${stringifyValue(input)}`;
  if (result !== undefined) text += ` → ${result}`;
  return truncateToolText(text);
}

function attachmentBlock(
  source: AttachmentSource,
  readAttachment: ReadAttachment,
): unknown {
  const uri = source.uri ?? fallbackUri(source.name);

  if (isTextMime(source.mimeType)) {
    if (source.uri) {
      return { type: "resource_link", uri: source.uri, name: source.name, mimeType: source.mimeType };
    }
    if (source.inline !== undefined) {
      return {
        type: "resource",
        resource: { uri, mimeType: source.mimeType, text: decodeText(source.inline) },
      };
    }
    return { type: "resource_link", uri, name: source.name, mimeType: source.mimeType };
  }

  // Remote non-file attachments cannot be read locally; link them instead.
  if (source.inline === undefined && source.path === undefined) {
    return { type: "resource_link", uri, name: source.name, mimeType: source.mimeType };
  }

  let bytes: AttachmentData | undefined = source.inline;
  if (bytes === undefined && source.path !== undefined) {
    try {
      bytes = readAttachment(source.path).data;
    } catch {
      bytes = undefined;
    }
  }

  if (bytes === undefined) {
    const target = source.path ?? source.uri ?? source.name;
    return { type: "text", text: `[attachment ${target}] (${source.mimeType})` };
  }

  const encoded = toBase64(bytes);
  if (source.mimeType.startsWith("image/") && byteLength(bytes) <= INLINE_IMAGE_LIMIT) {
    return { type: "image", mimeType: source.mimeType, data: encoded, uri };
  }
  return {
    type: "resource",
    resource: { uri, mimeType: source.mimeType, blob: encoded },
  };
}

function systemBlock(system: readonly unknown[]): unknown | undefined {
  const parts = system
    .map((part) => (typeof part === "string" ? part : nonEmptyString(asRecord(part)?.text)))
    .filter((text): text is string => typeof text === "string" && text.trim().length > 0);
  if (parts.length === 0) return undefined;
  return { type: "text", text: `${SYSTEM_PREFIX}\n\n${parts.join("\n\n")}` };
}

/** Collects every tool result up front so a call can be folded when it is emitted. */
function collectToolResults(messages: Array<{ role: string; parts: any[] }>): Map<string, ToolResult> {
  const results = new Map<string, ToolResult>();
  for (const message of messages) {
    if (!Array.isArray(message?.parts)) continue;
    for (const part of message.parts) {
      const record = asRecord(part);
      if (record?.type !== "tool-result") continue;
      const toolCallId = nonEmptyString(record.toolCallId);
      if (!toolCallId || results.has(toolCallId)) continue;
      results.set(toolCallId, {
        name: nonEmptyString(record.toolName),
        text: toolResultText(record.output),
      });
    }
  }
  return results;
}

/** opencode `ToolResultValue` → the AI SDK tool output shape `toolResultText` reads. */
function opencodeToolOutput(result: unknown): unknown {
  const record = asRecord(result);
  if (!record) return result;
  switch (record.type) {
    case "json":
      return { type: "json", value: record.value };
    case "text":
      return { type: "text", value: record.value };
    case "error":
      return { type: "error-text", value: stringifyValue(record.value) };
    case "content": {
      const parts = Array.isArray(record.value) ? record.value : [];
      return {
        type: "content",
        value: parts.map((entry: unknown) => {
          const content = asRecord(entry);
          if (content?.type === "file") return { type: "file-url", url: content.uri };
          return entry;
        }),
      };
    }
    default:
      return result;
  }
}

/**
 * opencode `MediaPart` → AI SDK file part. Media Devin cannot read (a
 * provider-side `ref`, or no payload) becomes a visible text placeholder, like
 * an unreadable local attachment.
 */
function opencodeMediaPart(part: Record<string, any>): Record<string, unknown> {
  const media = asRecord(part.media);
  const source = asRecord(media?.source);
  const mediaType =
    nonEmptyString(media?.mediaType) ?? nonEmptyString(source?.mediaType) ?? "application/octet-stream";
  const filename = nonEmptyString(part.filename);
  let data: unknown;
  switch (source?.type) {
    case "bytes":
    case "base64":
      data = source.data;
      break;
    case "url":
      data = source.url;
      break;
    case "ref":
      return {
        type: ATTACHMENT_PLACEHOLDER,
        text: `[attachment ref ${nonEmptyString(source.id) ?? "unknown"}] (${mediaType})`,
      };
    default:
      break;
  }
  if (data === undefined || data === null) {
    return { type: ATTACHMENT_PLACEHOLDER, text: `[attachment ${filename ?? "media"}] (${mediaType})` };
  }
  return { type: "file", mediaType, data, ...(filename !== undefined ? { filename } : {}) };
}

/**
 * Maps opencode `Message` parts (`tool-call {id,name,input}`,
 * `tool-result {id,name,result}`, `media`) to the AI SDK part shapes
 * `toAcpPrompt` consumes. Parts already in AI SDK shape pass through.
 * Reasoning/compaction parts pass through and are skipped by `toAcpPrompt`.
 */
export function fromOpencodeMessages(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
): Array<{ role: string; parts: any[] }> {
  return messages.map((message) => {
    const content = Array.isArray(message.content) ? message.content : [];
    const parts: any[] = [];
    for (const raw of content) {
      const part = asRecord(raw);
      if (!part) continue;
      switch (part.type) {
        case "tool-call":
          parts.push(
            part.toolCallId !== undefined
              ? part
              : { type: "tool-call", toolCallId: part.id, toolName: part.name, input: part.input },
          );
          break;
        case "tool-result":
          parts.push(
            part.toolCallId !== undefined
              ? part
              : {
                  type: "tool-result",
                  toolCallId: part.id,
                  toolName: part.name,
                  output: opencodeToolOutput(part.result),
                },
          );
          break;
        case "media":
          parts.push(opencodeMediaPart(part));
          break;
        default:
          parts.push(part);
      }
    }
    return { role: message.role, parts };
  });
}

/**
 * Converts one opencode prompt (system parts + AI SDK v3 messages) into the
 * ACP `session/prompt` content blocks Devin accepts.
 *
 * Synchronous and side-effect free apart from `deps.readAttachment`, which is
 * only called for non-text attachments that name a local path. Unknown part
 * types are skipped; reasoning is dropped; raw tool parts are never emitted.
 */
export function toAcpPrompt(
  input: ToAcpPromptInput,
  deps?: { readAttachment?(path: string): { data: string | Uint8Array; mimeType?: string } },
): unknown[] {
  const readAttachment: ReadAttachment =
    deps?.readAttachment ?? ((path) => ({ data: readFileSync(path) }));

  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const toolResults = collectToolResults(messages);
  const emittedToolCalls = new Set<string>();
  const blocks: unknown[] = [];

  if (input?.firstTurn === true) {
    const block = systemBlock(Array.isArray(input.system) ? input.system : []);
    if (block !== undefined) blocks.push(block);
  }

  for (const message of messages) {
    const parts = Array.isArray(message?.parts) ? message.parts : [];

    const textParts: string[] = [];
    for (const part of parts) {
      const record = asRecord(part);
      if (record?.type !== "text") continue;
      const text = typeof record.text === "string" ? record.text : "";
      if (text.length > 0) textParts.push(text);
    }
    let textEmitted = false;
    const emitText = (): void => {
      if (textEmitted || textParts.length === 0) return;
      textEmitted = true;
      blocks.push({ type: "text", text: textParts.join("\n") });
    };

    for (const part of parts) {
      const record = asRecord(part);
      if (!record) continue;

      switch (record.type) {
        case "text":
          emitText();
          break;

        case "file": {
          const source = resolveAttachment(record);
          if (source) blocks.push(attachmentBlock(source, readAttachment));
          break;
        }

        case ATTACHMENT_PLACEHOLDER:
          if (typeof record.text === "string") blocks.push({ type: "text", text: record.text });
          break;

        case "tool-call": {
          const toolCallId = nonEmptyString(record.toolCallId);
          if (toolCallId) {
            if (emittedToolCalls.has(toolCallId)) break;
            emittedToolCalls.add(toolCallId);
          }
          const result = toolCallId ? toolResults.get(toolCallId) : undefined;
          blocks.push({
            type: "text",
            text: foldToolText(nonEmptyString(record.toolName) ?? result?.name, record.input, result?.text),
          });
          break;
        }

        case "tool-result": {
          const toolCallId = nonEmptyString(record.toolCallId);
          if (toolCallId) {
            if (emittedToolCalls.has(toolCallId)) break;
            emittedToolCalls.add(toolCallId);
          }
          blocks.push({
            type: "text",
            text: foldToolText(nonEmptyString(record.toolName), undefined, toolResultText(record.output)),
          });
          break;
        }

        // Reasoning is provider-internal; other part types are not ACP content.
        default:
          break;
      }
    }
  }

  return blocks;
}
