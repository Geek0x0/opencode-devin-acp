import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { DevinLanguageModel } from "../src/model.js";
import type { Lease, SessionPool } from "../src/acp/pool.js";
import {
  AcpFatalError,
  AcpRestartError,
  type AcpStopReason,
  type AcpUpdate,
  type AcpUsage,
  type DevinSettings,
  type ModelInfo,
  type PoolKey,
} from "../src/types.js";

const GOLDEN = new URL("./fixtures/golden/", import.meta.url);

function golden(name: string): any {
  return JSON.parse(readFileSync(fileURLToPath(new URL(name, GOLDEN)), "utf8"));
}

const MODEL_INFO: ModelInfo = {
  modelID: "test-model",
  name: "Test Model",
  family: "test",
  limit: { context: 1_000, output: 1_000 },
  cost: { input: 0, output: 0, cache: { read: 0 } },
};

const SETTINGS: DevinSettings = {
  binary: "devin",
  permissionMode: "normal",
  sessionMode: "accept-edits",
  sandbox: false,
  processModel: "in-process",
  modelsTTLms: 86_400_000,
  maxProcesses: 8,
  idleTTLms: 1_800_000,
  extraArgs: [],
  cloud: false,
};

type FakePromptOptions = {
  sessionId: string;
  blocks: unknown[];
  signal?: AbortSignal;
  onUpdate(update: AcpUpdate): void;
  onUsage?(usage: AcpUsage): void;
};

type FakeClient = {
  prompt: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
};

function scriptedClient(opts: {
  updates?: AcpUpdate[];
  stopReason?: AcpStopReason;
  usage?: AcpUsage;
  error?: unknown;
  hang?: boolean;
  never?: boolean;
}): FakeClient {
  return {
    prompt: vi.fn(async (sessionId: string, blocks: unknown[], call: FakePromptOptions) => {
      for (const update of opts.updates ?? []) call.onUpdate(update);
      if (opts.usage !== undefined) call.onUsage?.(opts.usage);
      if (opts.error !== undefined) throw opts.error;
      if (opts.never) return new Promise<AcpStopReason>(() => {});
      if (opts.hang) {
        await new Promise<void>((resolve) => {
          if (call.signal?.aborted) resolve();
          else call.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return opts.stopReason ?? "end_turn";
    }),
    cancel: vi.fn(async () => {}),
  };
}

function leaseFor(client: unknown, sessionId = "acp-session-1"): Lease {
  const key: PoolKey = { sessionID: "sess-1", modelID: MODEL_INFO.modelID, cwd: "/tmp/work" };
  return { key, client: client as any, sessionId, release: vi.fn() };
}

function poolWith(leases: Lease[]): {
  pool: SessionPool;
  acquire: ReturnType<typeof vi.fn>;
  invalidateSession: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  const acquire = vi.fn(async (_key: PoolKey) => leases[Math.min(index++, leases.length - 1)]!);
  const invalidateSession = vi.fn(async (_sessionID: string) => {});
  return { pool: { acquire, invalidateSession } as unknown as SessionPool, acquire, invalidateSession };
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeModel(opts: {
  pool: SessionPool;
  settings?: DevinSettings;
  hookOptions?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  resolveAgent?: (headers: Record<string, string>) => { agent?: string };
}): DevinLanguageModel {
  return new DevinLanguageModel({
    pool: opts.pool,
    modelInfo: MODEL_INFO,
    settings: opts.settings ?? SETTINGS,
    hookOptions: opts.hookOptions,
    env: opts.env ?? {},
    resolveAgent: opts.resolveAgent ?? (() => ({})),
    log: opts.log ?? (() => {}),
  });
}

function callOptions(overrides: Record<string, unknown> = {}): any {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    headers: {
      "x-opencode-session": "sess-1",
      "x-opencode-cwd": "/tmp/work",
    },
    ...overrides,
  };
}

async function collect(model: DevinLanguageModel, options: any): Promise<any[]> {
  const { stream } = await model.doStream(options);
  const reader = stream.getReader();
  const parts: any[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return parts;
}

/** JSON round-trip drops the `undefined` usage fields the fixtures omit. */
function jsonParts(parts: unknown[]): unknown[] {
  return JSON.parse(JSON.stringify(parts));
}

function finishOf(parts: any[]): any {
  const finish = parts.find((part) => part.type === "finish");
  expect(finish, "stream did not finish").toBeDefined();
  return finish;
}

function restartError(): AcpRestartError {
  return new AcpRestartError("restart budget spent");
}

function fatalError(): AcpFatalError {
  return new AcpFatalError("fatal acp failure");
}

describe("DevinLanguageModel.doGenerate", () => {
  it("throws exactly the streaming-only message", async () => {
    const model = makeModel({ pool: poolWith([leaseFor(scriptedClient({}))]).pool });

    await expect(model.doGenerate(callOptions())).rejects.toThrow(/^Devin provider supports streaming only$/);
  });
});

describe("DevinLanguageModel.doStream golden mappings", () => {
  it("maps agent_message_chunk twice to one stable text block", async () => {
    const fixture = golden("text.json");
    const client = scriptedClient({ updates: fixture.updates, stopReason: fixture.stopReason });
    const lease = leaseFor(client);
    const model = makeModel({ pool: poolWith([lease]).pool });

    const parts = await collect(model, callOptions());

    expect(jsonParts(parts)).toEqual(fixture.expected);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("maps agent_thought_chunk to reasoning parts", async () => {
    const fixture = golden("reasoning.json");
    const client = scriptedClient({ updates: fixture.updates, stopReason: fixture.stopReason });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(jsonParts(parts)).toEqual(fixture.expected);
  });

  it("maps tool_call to provider-executed tool input and call parts", async () => {
    const fixture = golden("tool-call.json");
    const client = scriptedClient({ updates: fixture.updates, stopReason: fixture.stopReason });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(jsonParts(parts)).toEqual(fixture.expected);
    const call = parts.find((part) => part.type === "tool-call");
    expect(call.providerExecuted).toBe(true);
    expect(JSON.parse(call.input)).toEqual(fixture.updates[0].rawInput);
  });

  it("maps completed and failed tool_call_update to tool-result and ignores running states", async () => {
    const fixture = golden("tool-updates.json");
    const client = scriptedClient({ updates: fixture.updates, stopReason: fixture.stopReason });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(jsonParts(parts)).toEqual(fixture.expected);
    const results = parts.filter((part) => part.type === "tool-result");
    expect(results).toHaveLength(2);
    expect(results[1]).toMatchObject({ isError: true, result: { error: "boom" } });
  });

  it("maps plan entries to [plan] reasoning lines without a custom part", async () => {
    const fixture = golden("plan.json");
    const client = scriptedClient({ updates: fixture.updates, stopReason: fixture.stopReason });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(jsonParts(parts)).toEqual(fixture.expected);
    expect(parts.some((part) => part.type === "plan")).toBe(false);
  });

  it("keeps streaming after a rejected tool call and ends with the real stop reason", async () => {
    const fixture = golden("reject.json");
    const client = scriptedClient({ updates: fixture.updates, stopReason: fixture.stopReason });
    const lease = leaseFor(client);
    const model = makeModel({ pool: poolWith([lease]).pool });

    const parts = await collect(model, callOptions());

    expect(jsonParts(parts)).toEqual(fixture.expected);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(finishOf(parts).finishReason).toEqual({ unified: "stop", raw: "end_turn" });
  });
});

describe("DevinLanguageModel.doStream stop reasons", () => {
  it.each([
    ["end_turn", "stop"],
    ["max_tokens", "length"],
    ["cancelled", "other"],
    ["refusal", "content-filter"],
  ] as const)("maps %s to %s", async (stopReason, unified) => {
    const client = scriptedClient({ stopReason });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(finishOf(parts).finishReason).toEqual({ unified, raw: stopReason });
  });

  it("finishes other without hanging when the turn reports cancelled", async () => {
    const client = scriptedClient({ stopReason: "cancelled" });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"]);
    expect(finishOf(parts).finishReason.unified).toBe("other");
  });
});

describe("DevinLanguageModel.doStream usage", () => {
  it("maps session/prompt usage with cached reads subtracted from input", async () => {
    const fixture = golden("usage.json");
    const client = scriptedClient({
      updates: fixture.updates,
      stopReason: fixture.stopReason,
      usage: fixture.usage,
    });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(jsonParts(parts)).toEqual(fixture.expected);
    expect(finishOf(parts).usage).toEqual({
      inputTokens: { total: 46059, noCache: 2484, cacheRead: 43575, cacheWrite: undefined },
      outputTokens: { total: 58, text: undefined, reasoning: undefined },
    });
  });

  it("leaves every usage field undefined when the prompt result carries no usage", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());
    const { usage } = finishOf(parts);

    expect(usage.inputTokens.total).toBeUndefined();
    expect(usage.inputTokens.noCache).toBeUndefined();
    expect(usage.inputTokens.cacheRead).toBeUndefined();
    expect(usage.inputTokens.cacheWrite).toBeUndefined();
    expect(usage.outputTokens.total).toBeUndefined();
    expect(usage.outputTokens.text).toBeUndefined();
    expect(usage.outputTokens.reasoning).toBeUndefined();
    expect([usage.inputTokens.total, usage.outputTokens.total]).not.toContain(0);
  });

  it("uses the input count as noCache when cachedReadTokens is absent", async () => {
    const client = scriptedClient({ stopReason: "end_turn", usage: { inputTokens: 10 } });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const { usage } = finishOf(await collect(model, callOptions()));

    expect(usage.inputTokens.total).toBe(10);
    expect(usage.inputTokens.noCache).toBe(10);
    expect(usage.inputTokens.cacheRead).toBeUndefined();
  });

  it("leaves noCache undefined when cached reads exceed input tokens", async () => {
    const client = scriptedClient({
      stopReason: "end_turn",
      usage: { inputTokens: 10, cachedReadTokens: 20 },
    });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const { usage } = finishOf(await collect(model, callOptions()));

    expect(usage.inputTokens.total).toBe(10);
    expect(usage.inputTokens.cacheRead).toBe(20);
    expect(usage.inputTokens.noCache).toBeUndefined();
  });

  it("ignores cumulative usage_update notifications for per-turn usage", async () => {
    const client = scriptedClient({
      stopReason: "end_turn",
      updates: [
        {
          sessionUpdate: "usage_update",
          used: 46117,
          size: 1_000_000,
          _meta: {
            "cognition.ai/inputTokens": 46059,
            "cognition.ai/outputTokens": 58,
            "cognition.ai/cachedReadTokens": 43575,
          },
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
      ],
    });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());
    const { usage } = finishOf(parts);

    expect(usage.inputTokens.total).toBeUndefined();
    expect(usage.outputTokens.total).toBeUndefined();
  });
});

describe("DevinLanguageModel.doStream cancellation", () => {
  it("cancels and invalidates the ACP turn and finishes other when aborted mid-stream", async () => {
    const controller = new AbortController();
    const client = scriptedClient({
      hang: true,
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } }],
    });
    const lease = leaseFor(client);
    const { pool, invalidateSession } = poolWith([lease]);
    let releasedBeforeInvalidate = false;
    invalidateSession.mockImplementation(async () => {
      releasedBeforeInvalidate = (lease.release as ReturnType<typeof vi.fn>).mock.calls.length > 0;
    });
    const model = makeModel({ pool });

    const { stream } = await model.doStream(callOptions({ abortSignal: controller.signal }));
    const reader = stream.getReader();
    const parts: any[] = [];

    // Wait until the first delta reached the consumer, then abort mid-turn.
    while (!parts.some((part) => part.type === "text-delta")) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    controller.abort();

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }

    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(client.cancel).toHaveBeenCalledWith("acp-session-1");
    expect(invalidateSession).toHaveBeenCalledTimes(1);
    expect(invalidateSession).toHaveBeenCalledWith("sess-1");
    // I4: release happens before invalidation so the pool sees active === 0.
    expect(releasedBeforeInvalidate).toBe(true);
    expect(finishOf(parts).finishReason.unified).toBe("other");
    expect(parts.filter((part) => part.type === "text-end")).toHaveLength(1);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("derives cancellation from reader.cancel() when no abortSignal is supplied", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const client = scriptedClient({ never: true });
      const lease = leaseFor(client);
      const { pool, invalidateSession } = poolWith([lease]);
      const model = makeModel({ pool });

      const { stream } = await model.doStream(callOptions());
      await waitFor(() => client.prompt.mock.calls.length > 0);

      await stream.getReader().cancel();

      await waitFor(
        () =>
          client.cancel.mock.calls.length > 0 &&
          invalidateSession.mock.calls.length > 0 &&
          (lease.release as ReturnType<typeof vi.fn>).mock.calls.length > 0,
        500,
      );
      // Give any stray rejection a turn to surface before asserting.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(client.cancel).toHaveBeenCalledTimes(1);
      expect(client.cancel).toHaveBeenCalledWith("acp-session-1");
      expect(invalidateSession).toHaveBeenCalledWith("sess-1");
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("DevinLanguageModel.doStream early abort", () => {
  it("aborting while acquire is pending finishes promptly, never prompts, and releases the late lease", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const controller = new AbortController();
      const client = {
        prompt: vi.fn(async (_id: string, _blocks: unknown[], call: FakePromptOptions) => {
          if (call.signal?.aborted) {
            const error = new Error("aborted");
            error.name = "AbortError";
            throw error;
          }
          return "end_turn" as AcpStopReason;
        }),
        cancel: vi.fn(async () => {}),
      };
      const lease = leaseFor(client);
      let resolveAcquire!: (lease: Lease) => void;
      const acquire = vi.fn(
        () =>
          new Promise<Lease>((resolve) => {
            resolveAcquire = resolve;
          }),
      );
      const pool = { acquire, invalidateSession: vi.fn(async () => {}) } as unknown as SessionPool;
      const model = makeModel({ pool });

      const { stream } = await model.doStream(callOptions({ abortSignal: controller.signal }));
      const reader = stream.getReader();
      await waitFor(() => acquire.mock.calls.length > 0);
      controller.abort();

      const parts: any[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      expect(finishOf(parts).finishReason).toEqual({ unified: "other", raw: "aborted" });

      // The pool finishes starting the process after the turn is gone.
      resolveAcquire(lease);
      await waitFor(() => (lease.release as ReturnType<typeof vi.fn>).mock.calls.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(client.prompt).not.toHaveBeenCalled();
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not prompt when the signal aborts as acquire resolves", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const controller = new AbortController();
      const client = scriptedClient({ stopReason: "end_turn" });
      const lease = leaseFor(client);
      const acquire = vi.fn(async () => {
        // Abort lands in the same tick the lease is handed out.
        controller.abort();
        return lease;
      });
      const pool = { acquire, invalidateSession: vi.fn(async () => {}) } as unknown as SessionPool;
      const model = makeModel({ pool });

      const parts = await collect(model, callOptions({ abortSignal: controller.signal }));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(finishOf(parts).finishReason.unified).toBe("other");
      expect(client.prompt).not.toHaveBeenCalled();
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("keeps the released entry reusable after a pre-prompt abort", async () => {
    const controller = new AbortController();
    const client = scriptedClient({ stopReason: "end_turn" });
    const lease = leaseFor(client);
    const acquire = vi.fn(async () => {
      // Abort lands in the same tick the lease is handed out.
      controller.abort();
      return lease;
    });
    const invalidateSession = vi.fn(async () => {});
    const pool = { acquire, invalidateSession } as unknown as SessionPool;
    const model = makeModel({ pool });

    const first = await collect(model, callOptions({ abortSignal: controller.signal }));
    expect(finishOf(first).finishReason.unified).toBe("other");
    expect(client.prompt).not.toHaveBeenCalled();
    // Nothing ran in the session, so the entry is released, not killed.
    expect(invalidateSession).not.toHaveBeenCalled();

    const second = await collect(model, callOptions());
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(client.prompt).toHaveBeenCalledTimes(1);
    expect(finishOf(second).finishReason.unified).toBe("stop");
  });
});

describe("DevinLanguageModel.doStream request guards", () => {
  it.each(["title", "generate", "auxiliary"])(
    "never acquires from the pool for a %s request",
    async (kind) => {
      const client = scriptedClient({ stopReason: "end_turn" });
      const { pool, acquire } = poolWith([leaseFor(client)]);
      const log = vi.fn();
      const model = makeModel({ pool, log });

      const parts = await collect(
        model,
        callOptions({
          headers: { "x-opencode-session": "sess-1", "x-opencode-cwd": "/tmp/work", "x-opencode-kind": kind },
        }),
      );

      expect(acquire).not.toHaveBeenCalled();
      expect(client.prompt).not.toHaveBeenCalled();
      expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(kind));
    },
  );

  it("runs a compaction request on a freshly invalidated ACP session", async () => {
    const live = scriptedClient({ stopReason: "end_turn" });
    const fresh = scriptedClient({
      stopReason: "end_turn",
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "summary" } }],
    });
    const { pool, acquire, invalidateSession } = poolWith([leaseFor(live, "acp-live"), leaseFor(fresh, "acp-fresh")]);
    const order: string[] = [];
    acquire.mockImplementation(async () => {
      order.push("acquire");
      return order.filter((entry) => entry === "acquire").length === 1
        ? leaseFor(live, "acp-live")
        : leaseFor(fresh, "acp-fresh");
    });
    invalidateSession.mockImplementation(async () => {
      order.push("invalidate");
    });
    const model = makeModel({ pool });
    const history = [
      { role: "system", content: "be nice" },
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "summarize" }] },
    ];

    await collect(model, callOptions({ prompt: history.slice(0, 2) }));
    const parts = await collect(
      model,
      callOptions({
        prompt: history,
        headers: { "x-opencode-session": "sess-1", "x-opencode-cwd": "/tmp/work", "x-opencode-kind": "compaction" },
      }),
    );

    expect(order).toEqual(["acquire", "invalidate", "acquire", "invalidate"]);
    expect(invalidateSession).toHaveBeenCalledWith("sess-1");
    expect(fresh.prompt.mock.calls[0]![1]).toEqual([
      { type: "text", text: "[client system context]\n\nbe nice" },
      { type: "text", text: "one" },
      { type: "text", text: "answer" },
      { type: "text", text: "summarize" },
    ]);
    expect(parts.some((part) => part.type === "error")).toBe(false);
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["summary"]);
    expect(finishOf(parts).finishReason).toEqual({ unified: "stop", raw: "end_turn" });
  });

  it("drops the compaction session so the next primary turn starts fresh with its own system prompt", async () => {
    const compactor = scriptedClient({
      stopReason: "end_turn",
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "summary" } }],
    });
    const primary = scriptedClient({ stopReason: "end_turn" });
    const stale = scriptedClient({ stopReason: "end_turn" });
    // Entry 0 is the pre-compaction live session; each invalidation moves to the next entry.
    const leases = [leaseFor(stale, "acp-stale"), leaseFor(compactor, "acp-compact"), leaseFor(primary, "acp-primary")];
    let invalidated = 0;
    const acquire = vi.fn(async () => leases[Math.min(invalidated, leases.length - 1)]!);
    // Like the pool: an invalidation drops the entry, so the next acquire is a new session.
    const invalidateSession = vi.fn(async (_sessionID: string) => {
      invalidated += 1;
    });
    const pool = { acquire, invalidateSession } as unknown as SessionPool;
    const model = makeModel({ pool });
    const compactHeaders = {
      "x-opencode-session": "sess-1",
      "x-opencode-cwd": "/tmp/work",
      "x-opencode-kind": "compaction",
    };

    await collect(
      model,
      callOptions({
        prompt: [
          { role: "system", content: "summarize everything" },
          { role: "user", content: [{ type: "text", text: "long history" }] },
        ],
        headers: compactHeaders,
      }),
    );
    await collect(
      model,
      callOptions({
        prompt: [
          { role: "system", content: "primary agent" },
          { role: "user", content: [{ type: "text", text: "compacted summary" }] },
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "user", content: [{ type: "text", text: "next task" }] },
        ],
        headers: { ...compactHeaders, "x-opencode-kind": "primary" },
      }),
    );

    expect(invalidateSession).toHaveBeenCalledTimes(2);
    expect(stale.prompt).not.toHaveBeenCalled();
    expect(compactor.prompt).toHaveBeenCalledTimes(1);
    expect(primary.prompt.mock.calls[0]![1]).toEqual([
      { type: "text", text: "[client system context]\n\nprimary agent" },
      { type: "text", text: "compacted summary" },
      { type: "text", text: "ok" },
      { type: "text", text: "next task" },
    ]);
  });

  it("does not leave a compaction session marked as prompted even if it is handed out again", async () => {
    // Defense in depth: if the post-compaction drop fails and the pool hands
    // back the same client + session, the primary turn still sends its system block.
    const client = scriptedClient({ stopReason: "end_turn" });
    const { pool, invalidateSession } = poolWith([leaseFor(client, "acp-same")]);
    invalidateSession.mockRejectedValue(new Error("invalidate failed"));
    const model = makeModel({ pool });

    await collect(
      model,
      callOptions({
        prompt: [{ role: "user", content: [{ type: "text", text: "history" }] }],
        headers: { "x-opencode-session": "sess-1", "x-opencode-cwd": "/tmp/work", "x-opencode-kind": "compaction" },
      }),
    );
    await collect(
      model,
      callOptions({
        prompt: [
          { role: "system", content: "primary agent" },
          { role: "user", content: [{ type: "text", text: "history" }] },
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "user", content: [{ type: "text", text: "next" }] },
        ],
      }),
    );

    expect(client.prompt.mock.calls[1]![1][0]).toEqual({
      type: "text",
      text: "[client system context]\n\nprimary agent",
    });
  });

  it("still runs the compaction turn and logs when invalidating the session fails", async () => {
    const client = scriptedClient({
      stopReason: "end_turn",
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "summary" } }],
    });
    const { pool, acquire, invalidateSession } = poolWith([leaseFor(client)]);
    invalidateSession.mockRejectedValue(new Error("invalidate failed"));
    const log = vi.fn();
    const model = makeModel({ pool, log });

    const parts = await collect(
      model,
      callOptions({
        headers: { "x-opencode-session": "sess-1", "x-opencode-cwd": "/tmp/work", "x-opencode-kind": "compaction" },
      }),
    );

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(client.prompt).toHaveBeenCalledTimes(1);
    expect(parts.some((part) => part.type === "error")).toBe(false);
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["summary"]);
    expect(finishOf(parts).finishReason).toEqual({ unified: "stop", raw: "end_turn" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("invalidate failed"));
  });

  it("fails locally instead of sending an empty prompt to a reused session", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });
    const turnOne = [{ role: "user", content: [{ type: "text", text: "one" }] }];

    await collect(model, callOptions({ prompt: turnOne }));
    const parts = await collect(
      model,
      callOptions({ prompt: [...turnOne, { role: "assistant", content: [{ type: "text", text: "answer" }] }] }),
    );

    expect(client.prompt).toHaveBeenCalledTimes(1);
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect((parts[1].error as Error).message).toMatch(/no new user message/);
  });

  it("runs a primary request through the pool", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const { pool, acquire } = poolWith([leaseFor(client)]);
    const model = makeModel({ pool });

    await collect(
      model,
      callOptions({
        headers: { "x-opencode-session": "sess-1", "x-opencode-cwd": "/tmp/work", "x-opencode-kind": "primary" },
      }),
    );

    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("fails the turn instead of sharing an ACP session when the session id is missing", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const { pool, acquire } = poolWith([leaseFor(client)]);
    const model = makeModel({ pool });

    const parts = await collect(model, callOptions({ headers: { "x-opencode-cwd": "/tmp/work" } }));

    expect(acquire).not.toHaveBeenCalled();
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect((parts[1].error as Error).message).toMatch(/missing opencode session id/);
  });
});

describe("DevinLanguageModel.doStream failures", () => {
  it("emits an error part then finish other when acquiring a lease fails", async () => {
    const acquire = vi.fn(async () => {
      throw new Error("pool exhausted");
    });
    const pool = { acquire } as unknown as SessionPool;
    const model = makeModel({ pool });

    const parts = await collect(model, callOptions());

    expect(parts[1]).toMatchObject({ type: "error" });
    expect((parts[1].error as Error).message).toBe("pool exhausted");
    expect(parts[2].type).toBe("finish");
    expect(parts[2].finishReason.unified).toBe("other");
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("retries once with the same blocks and abort signal after AcpRestartError", async () => {
    const controller = new AbortController();
    const first = scriptedClient({ error: restartError() });
    const second = scriptedClient({
      stopReason: "end_turn",
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } }],
    });
    const firstLease = leaseFor(first, "acp-first");
    const secondLease = leaseFor(second, "acp-second");
    const { pool, acquire } = poolWith([firstLease, secondLease]);
    const model = makeModel({ pool });

    const parts = await collect(model, callOptions({ abortSignal: controller.signal }));

    expect(acquire).toHaveBeenCalledTimes(2);
    expect(first.prompt).toHaveBeenCalledTimes(1);
    expect(second.prompt).toHaveBeenCalledTimes(1);
    const firstCall = first.prompt.mock.calls[0]!;
    const secondCall = second.prompt.mock.calls[0]!;
    expect(secondCall[1]).toEqual(firstCall[1]);
    expect(secondCall[2].signal).toBe(firstCall[2].signal);
    expect(secondCall[2].signal).toBeInstanceOf(AbortSignal);
    controller.abort();
    expect(secondCall[2].signal?.aborted).toBe(true);
    expect(parts.map((part) => part.type)).toContain("text-delta");
    expect(finishOf(parts).finishReason).toEqual({ unified: "stop", raw: "end_turn" });
    expect(firstLease.release).toHaveBeenCalledTimes(1);
    expect(secondLease.release).toHaveBeenCalledTimes(1);
  });

  it("replays the full history into the rebuilt ACP session after a restart on a reused session", async () => {
    let calls = 0;
    const first = {
      prompt: vi.fn(async (_id: string, _blocks: unknown[], _call: FakePromptOptions) => {
        calls += 1;
        if (calls === 2) throw restartError();
        return "end_turn" as AcpStopReason;
      }),
      cancel: vi.fn(async () => {}),
    };
    const second = scriptedClient({ stopReason: "end_turn" });
    const firstLease = leaseFor(first, "acp-reused");
    const secondLease = leaseFor(second, "acp-rebuilt");
    const { pool } = poolWith([firstLease, firstLease, secondLease]);
    const model = makeModel({ pool });
    const history = [
      { role: "system", content: "be nice" },
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
    ];

    await collect(model, callOptions({ prompt: history.slice(0, 2) }));
    const parts = await collect(model, callOptions({ prompt: history }));

    expect(first.prompt.mock.calls[1]![1]).toEqual([{ type: "text", text: "two" }]);
    expect(second.prompt.mock.calls[0]![1]).toEqual([
      { type: "text", text: "[client system context]\n\nbe nice" },
      { type: "text", text: "one" },
      { type: "text", text: "answer" },
      { type: "text", text: "two" },
    ]);
    expect(finishOf(parts).finishReason).toEqual({ unified: "stop", raw: "end_turn" });
  });

  it("emits error then finish other after a second AcpRestartError", async () => {
    const first = scriptedClient({ error: restartError() });
    const second = scriptedClient({ error: restartError() });
    const { pool, acquire } = poolWith([leaseFor(first), leaseFor(second)]);
    const model = makeModel({ pool });

    const parts = await collect(model, callOptions());

    expect(acquire).toHaveBeenCalledTimes(2);
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect(finishOf(parts).finishReason.unified).toBe("other");
  });

  it("does not replay a turn that crashed after streaming a text delta", async () => {
    const first = scriptedClient({
      error: restartError(),
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } }],
    });
    const second = scriptedClient({
      stopReason: "end_turn",
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" } }],
    });
    const firstLease = leaseFor(first, "acp-first");
    const { pool, acquire } = poolWith([firstLease, leaseFor(second, "acp-second")]);
    const model = makeModel({ pool });

    const parts = await collect(model, callOptions());

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(first.prompt).toHaveBeenCalledTimes(1);
    expect(second.prompt).not.toHaveBeenCalled();
    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-end",
      "error",
      "finish",
    ]);
    expect(parts.filter((part) => part.type === "text-start")).toHaveLength(1);
    expect(parts.find((part) => part.type === "error").error).toBeInstanceOf(AcpRestartError);
    expect(finishOf(parts).finishReason).toEqual({ unified: "other", raw: "error" });
    expect(firstLease.release).toHaveBeenCalledTimes(1);
  });

  it("does not replay a turn that crashed after a tool call and closes the dangling call", async () => {
    const first = scriptedClient({
      error: restartError(),
      updates: [{ sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute", rawInput: { command: "touch x" } }],
    });
    const second = scriptedClient({ stopReason: "end_turn" });
    const { pool, acquire } = poolWith([leaseFor(first, "acp-first"), leaseFor(second, "acp-second")]);
    const model = makeModel({ pool });

    const parts = await collect(model, callOptions());

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(second.prompt).not.toHaveBeenCalled();
    expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(1);
    expect(parts.filter((part) => part.type === "tool-result")).toEqual([
      {
        type: "tool-result",
        toolCallId: "t1",
        toolName: "execute",
        result: { error: "turn ended before the tool completed" },
        isError: true,
      },
    ]);
    expect(parts.slice(-2).map((part) => part.type)).toEqual(["error", "finish"]);
  });

  it("does not retry an AcpFatalError", async () => {
    const client = scriptedClient({ error: fatalError() });
    const lease = leaseFor(client);
    const { pool, acquire } = poolWith([lease]);
    const model = makeModel({ pool });

    const parts = await collect(model, callOptions());

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect(finishOf(parts).finishReason.unified).toBe("other");
    expect(lease.release).toHaveBeenCalledTimes(1);
  });
});

describe("DevinLanguageModel.doStream dangling tool calls", () => {
  it("closes an in-progress tool call with one synthetic error result at turn end", async () => {
    const client = scriptedClient({
      stopReason: "end_turn",
      updates: [
        { sessionUpdate: "tool_call", toolCallId: "done", kind: "execute", rawInput: { command: "ls" } },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "done",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "a.txt" } }],
        },
        { sessionUpdate: "tool_call", toolCallId: "running", kind: "execute", rawInput: { command: "sleep 9" } },
        { sessionUpdate: "tool_call_update", toolCallId: "running", status: "in_progress" },
      ],
    });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());
    const results = parts.filter((part) => part.type === "tool-result");

    expect(results).toEqual([
      { type: "tool-result", toolCallId: "done", toolName: "execute", result: "a.txt" },
      {
        type: "tool-result",
        toolCallId: "running",
        toolName: "execute",
        result: { error: "turn ended before the tool completed" },
        isError: true,
      },
    ]);
    // The synthetic result lands before the finish part.
    expect(parts.findIndex((part) => part === results[1])).toBe(parts.length - 2);
    expect(finishOf(parts).finishReason).toEqual({ unified: "stop", raw: "end_turn" });
  });
});

describe("DevinLanguageModel.doStream stream-start", () => {
  it("emits stream-start first on a successful turn", async () => {
    const client = scriptedClient({
      stopReason: "end_turn",
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }],
    });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions());

    expect(parts[0]).toEqual({ type: "stream-start", warnings: [] });
    expect(parts.filter((part) => part.type === "stream-start")).toHaveLength(1);
  });

  it("emits stream-start first when acquiring fails", async () => {
    const acquire = vi.fn(async () => {
      throw new Error("pool exhausted");
    });
    const model = makeModel({ pool: { acquire } as unknown as SessionPool });

    const parts = await collect(model, callOptions());

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect(parts[0]).toEqual({ type: "stream-start", warnings: [] });
  });

  it("emits stream-start first when the request is refused before acquiring", async () => {
    const model = makeModel({ pool: poolWith([leaseFor(scriptedClient({}))]).pool });

    const parts = await collect(model, callOptions({ headers: { "x-opencode-cwd": "/tmp/work" } }));

    expect(parts[0]).toEqual({ type: "stream-start", warnings: [] });
  });

  it("emits stream-start first on an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const client = scriptedClient({ stopReason: "end_turn" });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const parts = await collect(model, callOptions({ abortSignal: controller.signal }));

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"]);
    expect(finishOf(parts).finishReason).toEqual({ unified: "other", raw: "aborted" });
    expect(client.prompt).not.toHaveBeenCalled();
  });

  it("emits stream-start first when aborted mid-turn", async () => {
    const controller = new AbortController();
    const client = scriptedClient({ hang: true });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    const { stream } = await model.doStream(callOptions({ abortSignal: controller.signal }));
    await waitFor(() => client.prompt.mock.calls.length > 0);
    controller.abort();
    const reader = stream.getReader();
    const parts: any[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"]);
    expect(finishOf(parts).finishReason.raw).toBe("aborted");
  });
});

describe("DevinLanguageModel pool key", () => {
  it("injects the system block only on the first turn of an ACP session", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });
    const options = callOptions({
      prompt: [
        { role: "system", content: "be nice" },
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ],
    });

    await collect(model, options);
    await collect(model, options);

    expect(client.prompt.mock.calls[0]![1]).toEqual([
      { type: "text", text: "[client system context]\n\nbe nice" },
      { type: "text", text: "hi" },
    ]);
    expect(client.prompt.mock.calls[1]![1]).toEqual([{ type: "text", text: "hi" }]);
  });

  it("sends only the new user input on a reused ACP session", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });

    await collect(
      model,
      callOptions({
        prompt: [
          { role: "system", content: "be nice" },
          { role: "user", content: [{ type: "text", text: "turn one question" }] },
        ],
      }),
    );
    await collect(
      model,
      callOptions({
        prompt: [
          { role: "system", content: "be nice" },
          { role: "user", content: [{ type: "text", text: "turn one question" }] },
          {
            role: "assistant",
            content: [
              { type: "text", text: "devin turn one answer" },
              { type: "tool-call", toolCallId: "t1", toolName: "exec", input: { command: "ls" }, providerExecuted: true },
              { type: "tool-result", toolCallId: "t1", toolName: "exec", output: { type: "text", value: "a.txt" } },
            ],
          },
          { role: "user", content: [{ type: "text", text: "turn two question" }] },
        ],
      }),
    );

    expect(client.prompt.mock.calls[0]![1]).toEqual([
      { type: "text", text: "[client system context]\n\nbe nice" },
      { type: "text", text: "turn one question" },
    ]);
    const second = client.prompt.mock.calls[1]![1];
    expect(second).toEqual([{ type: "text", text: "turn two question" }]);
    const serialized = JSON.stringify(second);
    expect(serialized).not.toContain("turn one question");
    expect(serialized).not.toContain("devin turn one answer");
    expect(serialized).not.toContain("[tool exec]");
  });

  it("shares first-turn state across model instances built for the same pool", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const { pool } = poolWith([leaseFor(client)]);
    const history = [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
    ];

    await collect(makeModel({ pool }), callOptions({ prompt: history.slice(0, 1) }));
    await collect(makeModel({ pool }), callOptions({ prompt: history }));

    expect(client.prompt.mock.calls[1]![1]).toEqual([{ type: "text", text: "two" }]);
  });

  it("still treats the session as new after its first prompt failed with an RPC error", async () => {
    let calls = 0;
    const client = {
      prompt: vi.fn(async (_id: string, _blocks: unknown[], _call: FakePromptOptions) => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("rpc failure"), { code: -32603 });
        return "end_turn" as AcpStopReason;
      }),
      cancel: vi.fn(async () => {}),
    };
    const model = makeModel({ pool: poolWith([leaseFor(client)]).pool });
    const options = callOptions({
      prompt: [
        { role: "system", content: "be nice" },
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ],
    });

    const failed = await collect(model, options);
    await collect(model, options);

    expect(failed.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect(client.prompt.mock.calls[1]![1]).toEqual([
      { type: "text", text: "[client system context]\n\nbe nice" },
      { type: "text", text: "hi" },
    ]);
  });

  it("treats the same ACP session id on two different clients as two first turns", async () => {
    const first = scriptedClient({ stopReason: "end_turn" });
    const second = scriptedClient({ stopReason: "end_turn" });
    const { pool } = poolWith([leaseFor(first, "bemused-fenugreek"), leaseFor(second, "bemused-fenugreek")]);
    const model = makeModel({ pool });
    const history = [
      { role: "system", content: "be nice" },
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
    ];

    await collect(model, callOptions({ prompt: history.slice(0, 2) }));
    await collect(model, callOptions({ prompt: history }));

    expect(first.prompt.mock.calls[0]![1][0]).toEqual({ type: "text", text: "[client system context]\n\nbe nice" });
    expect(second.prompt.mock.calls[0]![1]).toEqual([
      { type: "text", text: "[client system context]\n\nbe nice" },
      { type: "text", text: "one" },
      { type: "text", text: "answer" },
      { type: "text", text: "two" },
    ]);
  });

  it("replays the full folded history into a new ACP session after a key change", async () => {
    const first = scriptedClient({ stopReason: "end_turn" });
    const second = scriptedClient({ stopReason: "end_turn" });
    const { pool } = poolWith([leaseFor(first, "acp-a"), leaseFor(second, "acp-b")]);
    const model = makeModel({ pool });
    const history = [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
    ];

    await collect(model, callOptions({ prompt: history.slice(0, 1) }));
    await collect(model, callOptions({ prompt: history }));

    expect(second.prompt.mock.calls[0]![1]).toEqual([
      { type: "text", text: "one" },
      { type: "text", text: "answer" },
      { type: "text", text: "two" },
    ]);
  });

  it("builds the key from x-opencode headers", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const { pool, acquire } = poolWith([leaseFor(client)]);
    const model = makeModel({
      pool,
      resolveAgent: () => ({ agent: "build" }),
    });

    await collect(
      model,
      callOptions({
        headers: {
          "x-opencode-session": "sess-9",
          "x-opencode-agent": "plan",
          "x-opencode-cwd": "/tmp/other",
        },
      }),
    );

    expect(acquire).toHaveBeenCalledWith({
      sessionID: "sess-9",
      modelID: "test-model",
      cwd: "/tmp/other",
      agent: "build",
    });
  });

  it("falls back to providerOptions when headers are absent", async () => {
    const client = scriptedClient({ stopReason: "end_turn" });
    const { pool, acquire } = poolWith([leaseFor(client)]);
    const model = makeModel({ pool });

    await collect(
      model,
      callOptions({
        headers: undefined,
        providerOptions: { devin: { sessionID: "sess-po", cwd: "/tmp/po", agent: "plan" } },
      }),
    );

    expect(acquire).toHaveBeenCalledWith({
      sessionID: "sess-po",
      modelID: "test-model",
      cwd: "/tmp/po",
      agent: "plan",
    });
  });
});

describe("DevinLanguageModel settings", () => {
  it("re-resolves hook options so they win over bootstrap settings", () => {
    const model = makeModel({
      pool: poolWith([leaseFor(scriptedClient({}))]).pool,
      settings: { ...SETTINGS, permissionMode: "normal" },
      hookOptions: { permissionMode: "smart" },
    });

    expect(model.settings.permissionMode).toBe("smart");
  });

  it("keeps bootstrap-only keys when hook options override one key", () => {
    const model = makeModel({
      pool: poolWith([leaseFor(scriptedClient({}))]).pool,
      settings: {
        ...SETTINGS,
        binary: "/opt/devin",
        maxProcesses: 3,
        idleTTLms: 60_000,
        permissionMode: "normal",
      },
      hookOptions: { permissionMode: "smart" },
    });

    expect(model.settings.permissionMode).toBe("smart");
    expect(model.settings.binary).toBe("/opt/devin");
    expect(model.settings.maxProcesses).toBe(3);
    expect(model.settings.idleTTLms).toBe(60_000);
  });

  it("uses bootstrap settings when hook options are empty", () => {
    const model = makeModel({
      pool: poolWith([leaseFor(scriptedClient({}))]).pool,
      settings: { ...SETTINGS, permissionMode: "dangerous" },
      hookOptions: {},
    });

    expect(model.settings.permissionMode).toBe("dangerous");
  });
});
