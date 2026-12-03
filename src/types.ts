export type PoolKey = { sessionID: string; modelID: string; cwd: string; agent?: string };
export type AcpUpdate = { sessionUpdate: string } & Record<string, any>;
export type AcpStopReason = "end_turn" | "max_tokens" | "cancelled" | "refusal";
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
export type AcpFatalError = Error & { readonly kind: "acp-fatal" };
export type AcpRestartError = Error & { readonly kind: "acp-restart" };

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
