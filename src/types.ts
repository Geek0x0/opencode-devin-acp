export type PoolKey = { sessionID: string; modelID: string; cwd: string; agent?: string };
export type AcpUpdate = { sessionUpdate: string } & Record<string, any>;
export type AcpStopReason = "end_turn" | "max_tokens" | "cancelled" | "refusal";
/**
 * Optional `usage` carried by a `session/prompt` result (stage 0: present in
 * this Devin build). `inputTokens` includes cached reads, so the non-cached
 * count is `inputTokens - cachedReadTokens`. `usage_update` notifications are
 * session-cumulative and must not be mapped to per-turn usage.
 */
export type AcpUsage = {
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
};
export type PermissionRequest = {
  sessionId: string;
  toolCall: { toolCallId: string; title?: string; kind?: string; rawInput?: unknown; permissionRule?: string };
  options: Array<{ optionId: string; name: string; kind: string }>;
};
// Note: the wire request carries only toolCallId + _meta["cognition.ai/permissionRule"].
// AcpClient enriches title/kind/rawInput from its toolCallId -> tool_call map before
// invoking the permission handler (stage 0 finding).
export type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
export type DevinSettings = {
  binary: string;
  permissionMode: "normal" | "accept-edits" | "smart" | "dangerous" | "autonomous";
  sessionMode: "accept-edits" | "smart" | "ask" | "plan" | "bypass";
  sandbox: boolean;
  processModel: "in-process" | "daemon";
  modelsTTLms: number;
  maxProcesses: number;
  idleTTLms: number;
  extraArgs: string[];
  cloud: boolean;
};
/**
 * Thrown for the turn whose ACP process died while its one-shot restart was
 * still available. `model.ts` retries such a turn exactly once.
 */
export class AcpRestartError extends Error {
  readonly kind = "acp-restart" as const;

  constructor(message = "Devin ACP process crashed; restarting the turn", options?: ErrorOptions) {
    super(message, options);
    this.name = "AcpRestartError";
  }
}

/**
 * Thrown once an entry's single restart has already been spent. The entry is
 * never recreated, so a later acquire for the same pool key fails the same way.
 */
export class AcpFatalError extends Error {
  readonly kind = "acp-fatal" as const;

  constructor(message = "Devin ACP process crashed again after its restart", options?: ErrorOptions) {
    super(message, options);
    this.name = "AcpFatalError";
  }
}

/**
 * Locked catalog-entry type: one normalized model produced by `parseCatalog`
 * and consumed by provider registration and `DevinLanguageModel`.
 */
export type ModelInfo = {
  modelID: string;
  name: string;
  family: string;
  limit: { context: number; output: number };
  cost: { input: number; output: number; cache: { read: number } };
};

/** Locked catalog shape returned by `parseCatalog` (ledger ruling R1). */
export type Catalog = { models: ModelInfo[]; families: string[] };
