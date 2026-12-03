import type { PermissionOutcome, PermissionRequest } from "./types.js";

/**
 * The subset of opencode's `ctx.permission` this bridge needs. `assert`
 * resolves when the action is allowed, rejects with a `Tool.Error` when a rule
 * denies it or the user rejects with feedback, and rejects with a plain error
 * when the user rejects without feedback. Both rejections end in an ACP
 * `reject_once`; neither may be swallowed into an allow.
 */
export type PermissionAsserter = {
  assert(input: {
    sessionID: string;
    agent?: string;
    action: string;
    resources: string[];
    metadata?: Record<string, unknown>;
  }): Promise<void>;
};

export type PermissionHandlerContext = {
  /** opencode session id, not the ACP session id. */
  sessionID: string;
  agent?: string;
  /** Injected for tests; production defaults to `console.warn`. */
  log?: (message: string) => void;
};

/** ACP tool kinds that map onto opencode's built-in permission actions. */
const KIND_ACTIONS: Record<string, string | undefined> = {
  read: "read",
  edit: "edit",
  execute: "bash",
};

/** `permissionRule` verbs (Devin's `Write(...)`/`Exec(...)`/`Read(...)`). */
const RULE_ACTIONS: Record<string, string | undefined> = {
  write: "edit",
  edit: "edit",
  read: "read",
  exec: "bash",
  execute: "bash",
  bash: "bash",
};

/** rawInput keys carrying the resource, in priority order. Devin writes use `file_path`. */
const RESOURCE_KEYS = ["path", "file_path", "file", "dir", "command"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Leading identifier of a rule/kind, lowercased (`Write(/tmp/x)` -> `write`). */
function firstWord(value: string): string {
  const match = /^[A-Za-z0-9]+/.exec(value.trim());
  return (match?.[0] ?? "tool").toLowerCase();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Maps an ACP tool kind (or, when the kind is absent, Devin's
 * `permissionRule`) onto an opencode permission action. Known actions are
 * `read`, `edit`, and `bash` so user rules for opencode's built-ins apply;
 * anything else becomes `devin.<first-word>` so it stays distinguishable.
 *
 * A real request carries only `permissionRule`; `kind` is enrichment from the
 * preceding `tool_call` and wins when both are present.
 */
export function mapKind(kind?: string, permissionRule?: string): string {
  if (kind !== undefined && kind.trim() !== "") {
    const word = firstWord(kind);
    return KIND_ACTIONS[word] ?? `devin.${word}`;
  }
  if (permissionRule !== undefined && permissionRule.trim() !== "") {
    const word = firstWord(permissionRule);
    return RULE_ACTIONS[word] ?? `devin.${word}`;
  }
  return "devin.tool";
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  }
  return [];
}

/** The path/command inside `Write(/tmp/x)` or `Exec(cat)`. */
function ruleResource(permissionRule: string | undefined): string[] {
  if (permissionRule === undefined) return [];
  const open = permissionRule.indexOf("(");
  const close = permissionRule.lastIndexOf(")");
  if (open === -1 || close <= open) return [];
  return stringValues(permissionRule.slice(open + 1, close).trim());
}

/**
 * Builds the `ctx.permission.assert` input for an ACP permission request.
 * Resources prefer the rawInput path/file_path/file/dir/command, then the path inside
 * `permissionRule`, then the tool title, and finally the ACP session id.
 */
export function toAssertInput(
  req: PermissionRequest,
  ctx: { sessionID: string; agent?: string },
): { sessionID: string; agent?: string; action: string; resources: string[]; metadata: Record<string, unknown> } {
  const rawInput = asRecord(req.toolCall.rawInput);
  let resources: string[] = [];
  if (rawInput) {
    for (const key of RESOURCE_KEYS) {
      resources = stringValues(rawInput[key]);
      if (resources.length > 0) break;
    }
  }
  if (resources.length === 0) resources = ruleResource(req.toolCall.permissionRule);
  if (resources.length === 0) resources = stringValues(req.toolCall.title);
  if (resources.length === 0) resources = [req.sessionId];

  const metadata: Record<string, unknown> = {};
  if (req.toolCall.title !== undefined) metadata["title"] = req.toolCall.title;
  if (req.toolCall.kind !== undefined) metadata["kind"] = req.toolCall.kind;
  if (req.toolCall.permissionRule !== undefined) metadata["permissionRule"] = req.toolCall.permissionRule;
  metadata["acpSessionId"] = req.sessionId;
  metadata["optionIds"] = req.options.map((option) => option.optionId);

  const input: ReturnType<typeof toAssertInput> = {
    sessionID: ctx.sessionID,
    action: mapKind(req.toolCall.kind, req.toolCall.permissionRule),
    resources,
    metadata,
  };
  if (ctx.agent !== undefined) input.agent = ctx.agent;
  return input;
}

type AcpOption = PermissionRequest["options"][number];

function optionNamed(options: AcpOption[], name: string): AcpOption | undefined {
  return options.find((option) => option.kind === name) ?? options.find((option) => option.optionId === name);
}

function rejectOption(options: AcpOption[]): AcpOption | undefined {
  const named = optionNamed(options, "reject_once");
  if (named) return named;
  return options.find((option) => option.kind.startsWith("reject") || option.optionId.startsWith("reject"));
}

/**
 * Builds the `AcpClient` permission handler. Every request is answered: an
 * allow only after `permission.assert` resolves, a rejection on any thrown
 * error (reason logged), and `cancelled` when the request offers no
 * `allow_once` option or no reject option exists to express the denial.
 *
 * Returns the flat `PermissionOutcome`; `AcpClient` wraps it in ACP's
 * `{outcome:{...}}` envelope.
 */
export function createPermissionHandler(
  permission: PermissionAsserter,
  ctx: PermissionHandlerContext,
): (req: PermissionRequest) => Promise<PermissionOutcome> {
  const log = ctx.log ?? ((message: string) => console.warn(message));

  return async (req) => {
    const allow = optionNamed(req.options, "allow_once");
    if (!allow) {
      log(
        `[devin] permission request ${req.toolCall.toolCallId} offers no allow_once option; cancelling`,
      );
      return { outcome: "cancelled" };
    }

    let input: ReturnType<typeof toAssertInput>;
    try {
      input = toAssertInput(req, ctx);
    } catch (error) {
      log(
        `[devin] permission request ${req.toolCall.toolCallId} could not be mapped: ${errorMessage(error)}`,
      );
      return { outcome: "cancelled" };
    }

    try {
      await permission.assert(input);
      return { outcome: "selected", optionId: allow.optionId };
    } catch (error) {
      log(`[devin] permission denied for ${input.action}: ${errorMessage(error)}`);
      const reject = rejectOption(req.options);
      if (!reject) {
        log(`[devin] permission request ${req.toolCall.toolCallId} offers no reject option; cancelling`);
        return { outcome: "cancelled" };
      }
      return { outcome: "selected", optionId: reject.optionId };
    }
  };
}
