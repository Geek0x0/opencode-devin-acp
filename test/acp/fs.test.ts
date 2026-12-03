import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Plugin as OpenCodePlugin } from "@opencode/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpClient, createReadFileHandler } from "../../src/acp/client.js";
import { AcpRpcError, type AcpRpc } from "../../src/acp/rpc.js";
import { createPlugin } from "../../src/index.js";

const mocks = vi.hoisted(() => ({ loadCatalog: vi.fn() }));

vi.mock("../../src/models.js", () => ({ loadCatalog: mocks.loadCatalog }));

beforeEach(() => {
  mocks.loadCatalog.mockReset();
});

type InboundResponse = { result?: unknown; error?: { code: number; message: string } };

/**
 * Minimal in-process stand-in for `AcpRpc`: records the client's handlers and
 * exposes the same inbound-request mapping the transport performs (a handler
 * error becomes a JSON-RPC error carrying its `AcpRpcError.code`, or -32603).
 * No child process is involved.
 */
class FakeRpc {
  notificationHandler: ((method: string, params: unknown) => void) | null = null;
  requestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;

  onNotification(fn: (method: string, params: unknown) => void): void {
    this.notificationHandler = fn;
  }

  onRequest(fn: (method: string, params: unknown) => Promise<unknown>): void {
    this.requestHandler = fn;
  }

  async request<T>(_method: string, _params: unknown): Promise<T> {
    return {} as T;
  }

  notify(_method: string, _params: unknown): void {}

  async close(): Promise<void> {}

  async inbound(method: string, params: unknown): Promise<InboundResponse> {
    const handler = this.requestHandler;
    if (!handler) throw new Error("no inbound request handler installed");
    try {
      return { result: await handler(method, params) };
    } catch (error) {
      return {
        error: {
          code: error instanceof AcpRpcError ? error.code : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
}

function makeClient(): { rpc: FakeRpc; client: AcpClient } {
  const rpc = new FakeRpc();
  const client = new AcpClient(rpc as unknown as AcpRpc, { cwd: process.cwd() });
  return { rpc, client };
}

const tempDirs: string[] = [];

async function tempFile(content: string, dir = tmpdir()): Promise<string> {
  const created = await mkdtemp(join(dir, "devin-fs-"));
  tempDirs.push(created);
  const path = join(created, "sample.txt");
  await writeFile(path, content, "utf8");
  return path;
}

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describe("ACP fs/readTextFile handler", () => {
  it("returns the content of an absolute path", async () => {
    const path = await tempFile("alpha\nbeta\n");
    const { rpc, client } = makeClient();
    client.setReadFileHandler(createReadFileHandler());

    const response = await rpc.inbound("fs/readTextFile", { path });

    expect(response).toEqual({ result: { content: "alpha\nbeta\n" } });
  });

  it("returns exactly the line/limit window and nothing past EOF", async () => {
    const path = await tempFile("one\ntwo\nthree\nfour\nfive\n");
    const { rpc, client } = makeClient();
    client.setReadFileHandler(createReadFileHandler());

    const middle = await rpc.inbound("fs/readTextFile", { path, line: 2, limit: 2 });
    const pastEof = await rpc.inbound("fs/readTextFile", { path, line: 10, limit: 2 });

    expect(middle).toEqual({ result: { content: "two\nthree" } });
    expect(pastEof).toEqual({ result: { content: "" } });
  });

  it("resolves a relative path against the process cwd", async () => {
    const absolute = await tempFile("relative\n", process.cwd());
    const rel = relative(process.cwd(), absolute);
    expect(rel.startsWith("..")).toBe(false);

    const { rpc, client } = makeClient();
    client.setReadFileHandler(createReadFileHandler());

    const response = await rpc.inbound("fs/readTextFile", { path: rel });

    expect(response).toEqual({ result: { content: "relative\n" } });
  });

  it("resolves a relative path against the handler's own cwd", async () => {
    const fileA = await tempFile("tree A\n");
    const fileB = await tempFile("tree B\n");
    const dirA = dirname(fileA);
    const dirB = dirname(fileB);

    const a = makeClient();
    a.client.setReadFileHandler(createReadFileHandler(dirA));
    const b = makeClient();
    b.client.setReadFileHandler(createReadFileHandler(dirB));

    expect(await a.rpc.inbound("fs/readTextFile", { path: "sample.txt" })).toEqual({
      result: { content: "tree A\n" },
    });
    expect(await b.rpc.inbound("fs/readTextFile", { path: "sample.txt" })).toEqual({
      result: { content: "tree B\n" },
    });
    // Absolute paths are unaffected by the handler's cwd.
    expect(await a.rpc.inbound("fs/readTextFile", { path: fileB })).toEqual({
      result: { content: "tree B\n" },
    });
  });

  it("answers a missing path with a JSON-RPC error", async () => {
    const missing = join(tmpdir(), `devin-fs-missing-${process.pid}-${Date.now()}-${Math.random()}`);
    const { rpc, client } = makeClient();
    client.setReadFileHandler(createReadFileHandler());

    const response = await rpc.inbound("fs/readTextFile", { path: missing });

    expect(response.result).toBeUndefined();
    expect(response.error?.code).toBe(-32603);
    expect(response.error?.message).toContain("fs/readTextFile");
  });

  it("answers inbound fs/writeTextFile with -32601", async () => {
    const { rpc, client } = makeClient();
    client.setReadFileHandler(createReadFileHandler());

    const response = await rpc.inbound("fs/writeTextFile", { path: "/tmp/x", content: "nope" });

    expect(response.result).toBeUndefined();
    expect(response.error?.code).toBe(-32601);
  });

  it("rejects reads when no handler was installed", async () => {
    // An existing file, so a default reader would succeed: the client must
    // still refuse because only an explicitly installed handler may read.
    const path = await tempFile("should not be readable\n");
    const { rpc } = makeClient();

    const response = await rpc.inbound("fs/readTextFile", { path });

    expect(response.result).toBeUndefined();
    expect(response.error?.code).toBe(-32603);
  });
});

const TEST_MODEL = {
  modelID: "test-model",
  name: "Test Model",
  family: "test",
  limit: { context: 1_000, output: 1_000 },
  cost: { input: 0, output: 0, cache: { read: 0 } },
};

function fakeContext() {
  const transform = vi.fn(async (callback: (editor: { add(input: unknown): void }) => void) => {
    callback({ add: () => {} });
    return { dispose: vi.fn(async () => {}) };
  });
  const hook = vi.fn(async (_name: string, _callback: (...args: any[]) => unknown, _options?: unknown) => ({
    dispose: vi.fn(async () => {}),
  }));
  const sessionHook = vi.fn(async () => ({ dispose: vi.fn(async () => {}) }));
  const sessionGet = vi.fn(async ({ sessionID }: { sessionID: string }) => ({
    id: sessionID,
    location: { directory: "/tmp/work" },
  }));
  const ctx = {
    options: {},
    provider: { transform, reload: vi.fn(async () => {}) },
    aisdk: { hook },
    session: { hook: sessionHook, get: sessionGet },
    permission: { assert: vi.fn(async () => {}) },
  } as unknown as OpenCodePlugin.Context;
  return { ctx, hook };
}

type FakeReadChild = { child: any; reads: InboundResponse[] };

/**
 * Fake stdio child that asks the client to read `readPath` during a prompt,
 * records the JSON-RPC answer, then finishes the turn. No real process exists.
 */
function fakeReadChild(readPath: string): FakeReadChild {
  const stdout = new EventEmitter() as any;
  stdout.setEncoding = () => {};
  const stderr = new EventEmitter() as any;
  stderr.setEncoding = () => {};

  const reads: InboundResponse[] = [];
  let nextServerRequestId = 9000;
  let readRequestId: number | undefined;
  let promptId: number | string | undefined;

  const send = (message: unknown): void => {
    queueMicrotask(() => stdout.emit("data", `${JSON.stringify(message)}\n`));
  };
  const reply = (id: number | string, result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };

  const handle = (message: any): void => {
    // Response to the fs/readTextFile request this child sent.
    if (message.id !== undefined && message.method === undefined) {
      if (readRequestId !== undefined && message.id === readRequestId) {
        readRequestId = undefined;
        reads.push(Object.hasOwn(message, "error") ? { error: message.error } : { result: message.result });
        if (promptId !== undefined) {
          const id = promptId;
          promptId = undefined;
          reply(id, { stopReason: "end_turn" });
        }
      }
      return;
    }
    if (typeof message.method !== "string" || message.id === undefined) return;

    switch (message.method) {
      case "initialize":
        reply(message.id, { protocolVersion: 1, agentCapabilities: {} });
        return;
      case "session/new":
        reply(message.id, { sessionId: "acp-session-1" });
        return;
      case "session/set_config_option":
        reply(message.id, { configOptions: [] });
        return;
      case "session/prompt":
        promptId = message.id;
        readRequestId = nextServerRequestId++;
        send({ jsonrpc: "2.0", id: readRequestId, method: "fs/readTextFile", params: { path: readPath } });
        return;
      default:
        reply(message.id, {});
    }
  };

  const stdin = new EventEmitter() as any;
  stdin.write = vi.fn((chunk: string) => {
    for (const line of String(chunk).split("\n")) {
      if (line.trim().length === 0) continue;
      handle(JSON.parse(line));
    }
    return true;
  });
  stdin.end = vi.fn();

  const child = new EventEmitter() as any;
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = stdin;
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();

  return { child, reads };
}

function sdkEvent(hook: ReturnType<typeof fakeContext>["hook"]): any {
  const call = hook.mock.calls.find((entry) => entry[0] === "sdk");
  expect(call).toBeDefined();
  const event: any = { package: "devin", options: {} };
  call![1](event);
  return event;
}

async function runPrompt(model: any, headers: Record<string, string> = {}): Promise<void> {
  const { stream } = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    headers,
  });
  const reader = stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

describe("index fs handler wiring", () => {
  it("installs the read handler on every pool-created client", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [TEST_MODEL], families: ["test"] });
    const path = await tempFile("pool read\n");
    const children: FakeReadChild[] = [];
    const spawn = vi.fn(() => {
      const fake = fakeReadChild(path);
      children.push(fake);
      return fake.child;
    });
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);
    const install = vi.spyOn(AcpClient.prototype, "setReadFileHandler");

    try {
      const event = sdkEvent(hook);
      await runPrompt(event.sdk.languageModel("test-model"), { "x-opencode-session": "ses_1" });
      await runPrompt(event.sdk.languageModel("test-model"), { "x-opencode-session": "ses_2" });

      expect(spawn).toHaveBeenCalledTimes(2);
      expect(install).toHaveBeenCalledTimes(2);
      for (const call of install.mock.calls) expect(typeof call[0]).toBe("function");
      expect(children.map((fake) => fake.reads)).toEqual([
        [{ result: { content: "pool read\n" } }],
        [{ result: { content: "pool read\n" } }],
      ]);
    } finally {
      install.mockRestore();
      await dispose?.();
    }
  });

  it("resolves a relative ACP read against each pool client's own session cwd", async () => {
    mocks.loadCatalog.mockResolvedValue({ models: [TEST_MODEL], families: ["test"] });
    const dirA = dirname(await tempFile("session A\n"));
    const dirB = dirname(await tempFile("session B\n"));
    const children: FakeReadChild[] = [];
    const spawn = vi.fn(() => {
      const fake = fakeReadChild("sample.txt");
      children.push(fake);
      return fake.child;
    });
    const { ctx, hook } = fakeContext();
    const dispose = await createPlugin({ log: vi.fn(), env: {}, spawn }).setup(ctx);

    try {
      const event = sdkEvent(hook);
      await runPrompt(event.sdk.languageModel("test-model"), {
        "x-opencode-session": "ses_a",
        "x-opencode-cwd": dirA,
      });
      await runPrompt(event.sdk.languageModel("test-model"), {
        "x-opencode-session": "ses_b",
        "x-opencode-cwd": dirB,
      });

      expect(children.map((fake) => fake.reads)).toEqual([
        [{ result: { content: "session A\n" } }],
        [{ result: { content: "session B\n" } }],
      ]);
    } finally {
      await dispose?.();
    }
  });
});
