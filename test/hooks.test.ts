import { describe, expect, it, vi } from "vitest";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import type { Lease, SessionPool } from "../src/acp/pool.js";
import { applySessionHooks, type HookRegistration } from "../src/hooks.js";
import { DevinLanguageModel } from "../src/model.js";
import type { AcpStopReason, AcpUpdate, DevinSettings, ModelInfo, PoolKey } from "../src/types.js";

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

type HookEntry = { callback: (input: any) => Promise<void> | void; options?: unknown };

type FakePool = {
  pool: SessionPool;
  acquire: ReturnType<typeof vi.fn>;
  invalidateSession: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
};

function fakePool(opts: { updates?: AcpUpdate[]; stopReason?: AcpStopReason } = {}): FakePool {
  const prompt = vi.fn(
    async (_sessionId: string, _blocks: unknown[], call: { onUpdate(update: AcpUpdate): void }) => {
      for (const update of opts.updates ?? []) call.onUpdate(update);
      return opts.stopReason ?? "end_turn";
    },
  );
  const release = vi.fn();
  const acquire = vi.fn(
    async (key: PoolKey): Promise<Lease> => ({
      key,
      client: { prompt } as any,
      sessionId: "acp-session-1",
      release,
    }),
  );
  const invalidateSession = vi.fn(async (_sessionID: string) => {});
  return {
    pool: { acquire, invalidateSession } as unknown as SessionPool,
    acquire,
    invalidateSession,
    prompt,
    release,
  };
}

async function setup(opts: {
  directory?: string | ((sessionID: string) => string);
  pool?: SessionPool;
  log?: (message: string) => void;
}): Promise<{
  registered: Map<string, HookEntry>;
  sessionHook: ReturnType<typeof vi.fn>;
  sessionGet: ReturnType<typeof vi.fn>;
  disposals: Array<ReturnType<typeof vi.fn>>;
}> {
  const registered = new Map<string, HookEntry>();
  const disposals: Array<ReturnType<typeof vi.fn>> = [];
  const sessionHook = vi.fn(async (name: string, callback: (input: any) => Promise<void> | void, options?: unknown) => {
    registered.set(name, { callback, options });
    const dispose = vi.fn(async () => {});
    disposals.push(dispose);
    return { dispose };
  });
  const sessionGet = vi.fn(async ({ sessionID }: { sessionID: string }) => ({
    id: sessionID,
    location: {
      directory:
        typeof opts.directory === "function"
          ? opts.directory(sessionID)
          : (opts.directory ?? "/tmp/work"),
    },
  }));
  const ctx = {
    session: { hook: sessionHook, get: sessionGet },
  } as unknown as OpenCodePlugin.Context;

  const tracked: Array<Promise<HookRegistration>> = [];
  applySessionHooks(ctx, {
    getPool: () => opts.pool,
    log: opts.log ?? (() => {}),
    track: (registration) => tracked.push(registration),
  });
  await Promise.all(tracked);

  return { registered, sessionHook, sessionGet, disposals };
}

function hookFor(registered: Map<string, HookEntry>, name: string): HookEntry {
  const entry = registered.get(name);
  if (entry === undefined) throw new Error(`hook ${name} was not registered`);
  return entry;
}

async function drain(model: DevinLanguageModel, headers: Record<string, string>): Promise<any[]> {
  const { stream } = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    headers,
  });
  const reader = stream.getReader();
  const parts: any[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return parts;
}

describe("applySessionHooks", () => {
  it("registers every session hook scoped to the devin provider", async () => {
    const { registered } = await setup({ pool: fakePool().pool });

    expect([...registered.keys()].sort()).toEqual(["compaction", "generate", "model.request", "title"]);
    for (const name of registered.keys()) {
      expect(hookFor(registered, name).options).toEqual({ providerID: "devin" });
    }
  });

  it("adds correlation headers on model.request without dropping existing headers", async () => {
    const { registered } = await setup({ directory: "/tmp/work", pool: fakePool().pool });
    const input: any = {
      sessionID: "ses-1",
      agent: "build",
      model: { id: "m1", providerID: "devin" },
      kind: "primary",
      headers: { "x-existing": "keep-me", "X-Mixed-Case": "also-keep" },
    };

    await hookFor(registered, "model.request").callback(input);

    expect(input.headers).toEqual({
      "x-existing": "keep-me",
      "x-mixed-case": "also-keep",
      "x-opencode-session": "ses-1",
      "x-opencode-agent": "build",
      "x-opencode-kind": "primary",
      "x-opencode-cwd": "/tmp/work",
    });
  });

  it("keeps other headers, including an existing agent header, when the request has no agent", async () => {
    const { registered } = await setup({ directory: "/tmp/work", pool: fakePool().pool });
    const input: any = {
      sessionID: "ses-1",
      model: { id: "m1", providerID: "devin" },
      kind: "title",
      headers: { "x-existing": "keep-me", "x-opencode-agent": "existing" },
    };

    await hookFor(registered, "model.request").callback(input);

    expect(input.headers).toEqual({
      "x-existing": "keep-me",
      "x-opencode-agent": "existing",
      "x-opencode-session": "ses-1",
      "x-opencode-kind": "title",
      "x-opencode-cwd": "/tmp/work",
    });
  });

  it("titles from the first non-empty line of the first user message with markdown stripped", async () => {
    const { registered } = await setup({ pool: fakePool().pool });
    const input: any = {
      sessionID: "ses-1",
      model: { id: "m1", providerID: "devin" },
      system: [],
      messages: [
        { role: "assistant", content: [{ type: "text", text: "ignore this one" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "\n" },
            { type: "text", text: "# **Fix** the `pool` _bug_\nsecond line" },
          ],
        },
      ],
      options: {},
    };

    await hookFor(registered, "title").callback(input);

    expect(input.result).toBe("Fix the pool bug");
  });

  it("truncates the title to at most 60 characters", async () => {
    const { registered } = await setup({ pool: fakePool().pool });
    const input: any = {
      sessionID: "ses-1",
      model: { id: "m1", providerID: "devin" },
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: `# ${"a".repeat(100)}` }] }],
      options: {},
    };

    await hookFor(registered, "title").callback(input);

    expect(input.result).toBe("a".repeat(60));
  });

  it("rejects generate locally without ever touching the pool", async () => {
    const pool = fakePool();
    const { registered } = await setup({ pool: pool.pool });

    await expect(
      hookFor(registered, "generate").callback({
        sessionID: "ses-1",
        agent: "build",
        model: { id: "m1", providerID: "devin" },
        system: [],
        messages: [],
        options: {},
        tools: {},
      }),
    ).rejects.toThrow(/does not support generate/i);

    expect(pool.acquire).not.toHaveBeenCalled();
    expect(pool.invalidateSession).not.toHaveBeenCalled();
  });

  it("runs compaction through the pool as a normal prompt and never invalidates the session", async () => {
    const pool = fakePool({
      updates: [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Summary: " } },
        { sessionUpdate: "agent_message_chunk", content: [{ type: "text", text: "done" }] },
      ],
    });
    const { registered } = await setup({ directory: "/tmp/work", pool: pool.pool });
    const input: any = {
      sessionID: "ses-1",
      agent: "build",
      model: { id: "m1", providerID: "devin" },
      system: [{ type: "text", text: "system prompt" }],
      messages: [{ role: "user", content: [{ type: "text", text: "Please summarize this conversation" }] }],
      options: {},
      tools: {},
    };

    await hookFor(registered, "compaction").callback(input);

    expect(pool.acquire).toHaveBeenCalledTimes(1);
    expect(pool.acquire.mock.calls[0]![0]).toEqual({
      sessionID: "ses-1",
      modelID: "m1",
      cwd: "/tmp/work",
      agent: "build",
    });
    const blocks = pool.prompt.mock.calls[0]![1];
    expect(JSON.stringify(blocks)).toContain("Please summarize this conversation");
    expect(pool.invalidateSession).not.toHaveBeenCalled();
    expect(pool.release).toHaveBeenCalledTimes(1);
    expect(input.result).toEqual({ summary: "Summary: done" });
  });

  it("sends opencode's compaction instructions and maps opencode-shaped tool and media parts", async () => {
    const pool = fakePool({
      updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sum" } }],
    });
    const { registered } = await setup({ directory: "/tmp/work", pool: pool.pool });
    const input: any = {
      sessionID: "ses-1",
      agent: "build",
      model: { id: "m1", providerID: "devin" },
      system: [{ type: "text", text: "Summarize the conversation for a handoff." }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look at this" },
            {
              type: "media",
              filename: "shot.png",
              media: { source: { type: "base64", data: "aGVsbG8=", mediaType: "image/png" }, mediaType: "image/png" },
            },
            { type: "media", media: { source: { type: "ref", provider: "x", id: "r1" }, mediaType: "image/png" } },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool-call", id: "call-1", name: "bash", input: { command: "ls -la" } }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", id: "call-1", name: "bash", result: { type: "text", value: "README.md" } },
          ],
        },
      ],
      options: {},
      tools: {},
    };

    await hookFor(registered, "compaction").callback(input);

    const blocks = pool.prompt.mock.calls[0]![1] as any[];
    expect(blocks[0]).toEqual({ type: "text", text: "Summarize the conversation for a handoff." });
    expect(blocks).toContainEqual({ type: "text", text: "look at this" });
    // Inline media survives as an image block; a provider `ref` has no bytes Devin can read and becomes a placeholder.
    expect(blocks).toContainEqual({ type: "image", mimeType: "image/png", data: "aGVsbG8=", uri: expect.any(String) });
    expect(blocks.filter((block) => block.type === "image")).toHaveLength(1);
    expect(blocks).toContainEqual({ type: "text", text: "[attachment ref r1] (image/png)" });
    expect(blocks).toContainEqual({ type: "text", text: '[tool bash] {"command":"ls -la"} → README.md' });
    expect(JSON.stringify(blocks)).not.toContain("[tool unknown]");
    expect(input.result).toEqual({ summary: "sum" });
  });

  it("leaves compaction to the host when no pool exists yet", async () => {
    const log = vi.fn();
    const { registered } = await setup({ log });
    const input: any = {
      sessionID: "ses-1",
      agent: "build",
      model: { id: "m1", providerID: "devin" },
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "compact" }] }],
      options: {},
      tools: {},
    };

    await hookFor(registered, "compaction").callback(input);

    expect(input.result).toBeUndefined();
    expect(log).toHaveBeenCalled();
  });

  it("takes the pool key cwd from session.location.directory so a moved session uses a new key", async () => {
    const pool = fakePool();
    let directory = "/tmp/one";
    const { registered } = await setup({ directory: () => directory, pool: pool.pool });
    const model = new DevinLanguageModel({
      pool: pool.pool,
      modelInfo: MODEL_INFO,
      settings: SETTINGS,
      resolveAgent: () => ({}),
      log: () => {},
    });

    const request = async (): Promise<void> => {
      const input: any = {
        sessionID: "ses-1",
        agent: "build",
        model: { id: MODEL_INFO.modelID, providerID: "devin" },
        kind: "primary",
        headers: {},
      };
      await hookFor(registered, "model.request").callback(input);
      await drain(model, input.headers);
    };

    await request();
    directory = "/tmp/two";
    await request();

    expect(pool.acquire.mock.calls.map((call) => call[0].cwd)).toEqual(["/tmp/one", "/tmp/two"]);
  });
});
