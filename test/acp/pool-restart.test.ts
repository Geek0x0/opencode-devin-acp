import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../../src/acp/client.js";
import { SessionPool, type Lease } from "../../src/acp/pool.js";
import { AcpRpcError } from "../../src/acp/rpc.js";
import { DevinLanguageModel } from "../../src/model.js";
import {
  AcpFatalError,
  AcpRestartError,
  type AcpStopReason,
  type AcpUpdate,
  type DevinSettings,
  type ModelInfo,
  type PoolKey,
} from "../../src/types.js";

type PromptCall = {
  signal?: AbortSignal;
  onUpdate(update: AcpUpdate): void;
  onUsage?(usage: unknown): void;
};

type PromptScript = (call: PromptCall, index: number) => Promise<AcpStopReason>;

type FakeClient = {
  init: ReturnType<typeof vi.fn>;
  newSession: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setPermissionHandler: ReturnType<typeof vi.fn>;
  setReadFileHandler: ReturnType<typeof vi.fn>;
};

/**
 * The shape the real `AcpRpc` rejects pending requests with when the child
 * dies (`-32003`) or the transport is already closed (`-32002`): an
 * `AcpRpcError` flagged as transport-originated.
 */
function transportCrash(code = -32003): Promise<never> {
  return Promise.reject(new AcpRpcError("ACP child exited (code=1, signal=null)", code, undefined, true));
}

function fakeFactory(scripts: PromptScript[] = []): {
  createClient: (key: PoolKey) => AcpClient;
  clients: FakeClient[];
  permissionHandler: ReturnType<typeof vi.fn>;
} {
  const clients: FakeClient[] = [];
  // Mirrors the production factory contract: every client it creates gets the
  // plugin's one permission handler, including a crashed entry's replacement.
  const permissionHandler = vi.fn(async () => ({ outcome: "cancelled" as const }));
  const createClient = vi.fn((_key: PoolKey) => {
    const index = clients.length;
    const script = scripts[index];
    const client: FakeClient = {
      init: vi.fn(async () => {}),
      newSession: vi.fn(async () => `acp-session-${index}`),
      prompt: vi.fn(async (_sessionId: string, _blocks: unknown[], call: PromptCall) =>
        script === undefined ? "end_turn" : script(call, index),
      ),
      cancel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      setPermissionHandler: vi.fn(),
      setReadFileHandler: vi.fn(),
    };
    client.setPermissionHandler(permissionHandler);
    clients.push(client);
    return client as unknown as AcpClient;
  });
  return {
    createClient: createClient as unknown as (key: PoolKey) => AcpClient,
    clients,
    permissionHandler,
  };
}

function key(sessionID = "sess-1", modelID = "model-a", cwd = "/tmp/work"): PoolKey {
  return { sessionID, modelID, cwd };
}

function promptOn(lease: Lease, signal?: AbortSignal): Promise<AcpStopReason> {
  return lease.client.prompt(lease.sessionId, [{ type: "text", text: "hi" }], {
    signal,
    onUpdate: () => {},
  });
}

const pools: SessionPool[] = [];

function makePool(opts: {
  createClient(key: PoolKey): AcpClient;
  maxProcesses?: number;
  idleTTLms?: number;
  acquireTimeoutMs?: number;
}): SessionPool {
  const pool = new SessionPool({
    createClient: opts.createClient,
    maxProcesses: opts.maxProcesses ?? 4,
    idleTTLms: opts.idleTTLms ?? 60_000,
    acquireTimeoutMs: opts.acquireTimeoutMs,
  });
  pools.push(pool);
  return pool;
}

afterEach(async () => {
  await Promise.all(pools.map((pool) => pool.dispose()));
  pools.length = 0;
});

describe("SessionPool crash restart", () => {
  it("turns the first mid-turn crash into AcpRestartError, closes the dead client and rebuilds the slot", async () => {
    const { createClient, clients, permissionHandler } = fakeFactory([() => transportCrash()]);
    const pool = makePool({ createClient });
    const k = key();

    const first = await pool.acquire(k);
    await expect(promptOn(first)).rejects.toBeInstanceOf(AcpRestartError);
    expect(first.client).toBe(clients[0]);
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    first.release();

    const second = await pool.acquire(k);
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(second.client).not.toBe(first.client);
    expect(second.client).toBe(clients[1]);
    expect(second.sessionId).toBe("acp-session-1");
    expect(second.sessionId).not.toBe(first.sessionId);
    // The rebuilt client must be created through the same factory contract:
    // the replacement gets the identical permission handler instance.
    expect(clients[1]!.setPermissionHandler).toHaveBeenCalledWith(permissionHandler);
    expect(clients[1]!.setPermissionHandler.mock.calls[0]![0]).toBe(
      clients[0]!.setPermissionHandler.mock.calls[0]![0],
    );
    second.release();
  });

  it("makes the crash of the replay attempt fatal: no third process and later acquires throw AcpFatalError", async () => {
    const { createClient, clients } = fakeFactory([() => transportCrash(), () => transportCrash()]);
    const pool = makePool({ createClient });
    const k = key();

    const first = await pool.acquire(k);
    await expect(promptOn(first)).rejects.toBeInstanceOf(AcpRestartError);
    first.release();

    // The replay attempt runs on the restarted entry (its last life).
    const replay = await pool.acquire(k);
    expect(replay.client).toBe(clients[1]);
    await expect(promptOn(replay)).rejects.toBeInstanceOf(AcpFatalError);
    replay.release();

    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpFatalError);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("keeps the restart budget for independent later turns: a crash after a successful restart is fatal", async () => {
    let restartedCalls = 0;
    const restartedScript: PromptScript = async () => {
      restartedCalls += 1;
      return restartedCalls === 1 ? "end_turn" : transportCrash();
    };
    const { createClient, clients } = fakeFactory([() => transportCrash(), restartedScript]);
    const pool = makePool({ createClient });
    const k = key();

    const first = await pool.acquire(k);
    await expect(promptOn(first)).rejects.toBeInstanceOf(AcpRestartError);
    first.release();

    const restarted = await pool.acquire(k);
    await expect(promptOn(restarted)).resolves.toBe("end_turn");
    restarted.release();

    // A later, unrelated turn still reuses the same entry slot, whose one
    // restart has already been spent.
    const later = await pool.acquire(k);
    expect(later.client).toBe(clients[1]);
    expect(later.sessionId).toBe("acp-session-1");
    await expect(promptOn(later)).rejects.toBeInstanceOf(AcpFatalError);
    later.release();

    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpFatalError);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("does not count an AbortError as a crash", async () => {
    const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    const { createClient, clients } = fakeFactory([() => Promise.reject(abort)]);
    const pool = makePool({ createClient });
    const k = key();

    const lease = await pool.acquire(k);
    await expect(promptOn(lease)).rejects.toBe(abort);
    lease.release();

    const again = await pool.acquire(k);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(again.client).toBe(lease.client);
    expect(again.sessionId).toBe(lease.sessionId);
    expect(clients[0]!.close).not.toHaveBeenCalled();
    again.release();
  });

  it("does not count a transport rejection observed after cancellation as a crash", async () => {
    const controller = new AbortController();
    const { createClient, clients } = fakeFactory([
      () => {
        controller.abort();
        return transportCrash(-32002);
      },
    ]);
    const pool = makePool({ createClient });
    const k = key();

    const lease = await pool.acquire(k);
    await expect(promptOn(lease, controller.signal)).rejects.toBeInstanceOf(AcpRpcError);
    lease.release();

    const again = await pool.acquire(k);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(again.client).toBe(lease.client);
    expect(clients[0]!.close).not.toHaveBeenCalled();
    again.release();
  });

  it.each([-32603, -32002, -32003])(
    "does not treat a server-originated JSON-RPC error (%i) as a transport crash",
    async (code) => {
      // A healthy child answering with an application error is not a crash,
      // even when it reuses a code the transport itself raises on death: the
      // same process and session must survive and no restart may be consumed.
      const { createClient, clients } = fakeFactory([() => Promise.reject(new AcpRpcError("boom", code))]);
      const pool = makePool({ createClient });
      const k = key();

      const lease = await pool.acquire(k);
      await expect(promptOn(lease)).rejects.toBeInstanceOf(AcpRpcError);
      lease.release();

      const again = await pool.acquire(k);
      expect(createClient).toHaveBeenCalledTimes(1);
      expect(again.client).toBe(lease.client);
      expect(again.sessionId).toBe(lease.sessionId);
      expect(clients[0]!.close).not.toHaveBeenCalled();
      again.release();
    },
  );

  it("spawns no replacement when dispose() lands during the rebuild window", async () => {
    const { createClient: createBase, clients } = fakeFactory([() => transportCrash()]);
    let unblockClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      unblockClose = resolve;
    });
    const createClient = vi.fn((k: PoolKey) => {
      const client = createBase(k);
      // The dead client's close stays in flight, holding the rebuild before it
      // creates the replacement.
      if (clients.length === 1) client.close = vi.fn(() => closeGate);
      return client;
    });
    const pool = makePool({ createClient });
    const k = key();

    const lease = await pool.acquire(k);
    await expect(promptOn(lease)).rejects.toBeInstanceOf(AcpRestartError);
    lease.release();

    const rebuilding = pool.acquire(k);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const disposing = pool.dispose();
    unblockClose();

    await disposing;
    await expect(rebuilding).rejects.toThrow(/disposed|closed while rebuilding/);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
  });

  it("accounts a transport death during init as a crash: one rebuild, then AcpFatalError and fail fast", async () => {
    const { createClient: createBase, clients } = fakeFactory();
    const createClient = vi.fn((k: PoolKey) => {
      const client = createBase(k);
      client.init = vi.fn(() => transportCrash());
      return client;
    });
    const pool = makePool({ createClient });
    const k = key();

    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpRpcError);
    expect(createClient).toHaveBeenCalledTimes(1);

    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpFatalError);
    expect(createClient.mock.calls.length).toBeLessThanOrEqual(2);
    const spawned = createClient.mock.calls.length;

    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpFatalError);
    expect(createClient).toHaveBeenCalledTimes(spawned);
    for (const client of clients) expect(client.close).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
  });

  it("accounts a transport death during session/new like one during initialize", async () => {
    const { createClient: createBase } = fakeFactory();
    const createClient = vi.fn((k: PoolKey) => {
      const client = createBase(k);
      client.newSession = vi.fn(() => transportCrash());
      return client;
    });
    const pool = makePool({ createClient });
    const k = key();

    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpRpcError);
    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpFatalError);
    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpFatalError);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("recovers when only the first init dies with a transport error", async () => {
    const { createClient: createBase } = fakeFactory();
    const createClient = vi.fn((k: PoolKey) => {
      const client = createBase(k);
      if (createClient.mock.calls.length === 1) client.init = vi.fn(() => transportCrash());
      return client;
    });
    const pool = makePool({ createClient });
    const k = key();

    await expect(pool.acquire(k)).rejects.toBeInstanceOf(AcpRpcError);
    const lease = await pool.acquire(k);
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(lease.sessionId).toBe("acp-session-1");
    lease.release();
  });

  it("keeps closing the entry on a non-transport init failure without spending the restart", async () => {
    const { createClient: createBase } = fakeFactory();
    const createClient = vi.fn((k: PoolKey) => {
      const client = createBase(k);
      if (createClient.mock.calls.length === 1) client.init = vi.fn(async () => Promise.reject(new AcpRpcError("bad", -32603)));
      return client;
    });
    const pool = makePool({ createClient });
    const k = key();

    await expect(pool.acquire(k)).rejects.toThrow("bad");
    const lease = await pool.acquire(k);
    expect(createClient).toHaveBeenCalledTimes(2);
    lease.release();
  });

  it("fails a rebuild whose ready never settles within the acquire timeout", async () => {
    const { createClient: createBase, clients } = fakeFactory([() => transportCrash()]);
    const neverReady = new Promise<void>(() => {});
    const createClient = vi.fn((k: PoolKey) => {
      const client = createBase(k);
      if (clients.length === 2) client.init = vi.fn(() => neverReady);
      return client;
    });
    const pool = makePool({ createClient, acquireTimeoutMs: 50 });
    const k = key();

    const lease = await pool.acquire(k);
    await expect(promptOn(lease)).rejects.toBeInstanceOf(AcpRestartError);
    lease.release();

    const started = Date.now();
    await expect(pool.acquire(k)).rejects.toThrow(/timed out rebuilding/);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(pool.pendingCount).toBe(0);
  });
});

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

function modelClient(script: PromptScript): FakeClient {
  return {
    init: vi.fn(async () => {}),
    newSession: vi.fn(async () => "unused"),
    prompt: vi.fn(async (_sessionId: string, _blocks: unknown[], call: PromptCall) => script(call, 0)),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    setPermissionHandler: vi.fn(),
    setReadFileHandler: vi.fn(),
  };
}

function leaseFor(client: FakeClient, sessionId: string): Lease {
  return {
    key: { sessionID: "sess-1", modelID: MODEL_INFO.modelID, cwd: "/tmp/work" },
    client: client as unknown as AcpClient,
    sessionId,
    release: vi.fn(),
  };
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

function makeModel(pool: SessionPool): DevinLanguageModel {
  return new DevinLanguageModel({
    pool,
    modelInfo: MODEL_INFO,
    settings: SETTINGS,
    env: {},
    resolveAgent: () => ({}),
    log: () => {},
  });
}

function callOptions(): any {
  return {
    prompt: [
      { role: "system", content: "be nice" },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ],
    headers: { "x-opencode-session": "sess-1", "x-opencode-cwd": "/tmp/work" },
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

describe("DevinLanguageModel crash replay", () => {
  it("retries exactly once with the same blocks, signal and onUpdate after AcpRestartError", async () => {
    const options = callOptions();
    const first = modelClient(async () => {
      throw new AcpRestartError("crashed");
    });
    const second = modelClient(async (call) => {
      call.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } });
      return "end_turn";
    });
    const firstLease = leaseFor(first, "acp-first");
    const secondLease = leaseFor(second, "acp-second");
    const { pool, acquire } = poolWith([firstLease, secondLease]);
    const model = makeModel(pool);

    const parts = await collect(model, options);

    expect(acquire).toHaveBeenCalledTimes(2);
    expect(first.prompt).toHaveBeenCalledTimes(1);
    expect(second.prompt).toHaveBeenCalledTimes(1);

    const firstCall = first.prompt.mock.calls[0]!;
    const secondCall = second.prompt.mock.calls[0]!;
    // Replay re-sends the history carried by this doStream call; no cache.
    expect(secondCall[1]).toEqual(firstCall[1]);
    expect(secondCall[2].signal).toBe(firstCall[2].signal);
    // The retry reuses the same update sink; permission handlers belong to the
    // pool's client factory and are covered by the pool-level rebuild test.
    expect(secondCall[2].onUpdate).toBe(firstCall[2].onUpdate);
    expect(secondCall[2].onUsage).toBe(firstCall[2].onUsage);

    expect(parts.some((part) => part.type === "text-delta" && part.delta === "recovered")).toBe(true);
    expect(parts.find((part) => part.type === "finish").finishReason).toEqual({
      unified: "stop",
      raw: "end_turn",
    });
    expect(firstLease.release).toHaveBeenCalledTimes(1);
    expect(secondLease.release).toHaveBeenCalledTimes(1);
  });

  it("emits error plus finish other for a second AcpRestartError", async () => {
    const first = modelClient(async () => {
      throw new AcpRestartError("crashed");
    });
    const second = modelClient(async () => {
      throw new AcpRestartError("crashed again");
    });
    const { pool, acquire } = poolWith([leaseFor(first, "acp-first"), leaseFor(second, "acp-second")]);
    const model = makeModel(pool);

    const parts = await collect(model, callOptions());

    expect(acquire).toHaveBeenCalledTimes(2);
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect(parts[1].error).toBeInstanceOf(AcpRestartError);
    expect(parts[2].finishReason.unified).toBe("other");
  });

  it("does not retry AcpFatalError", async () => {
    const client = modelClient(async () => {
      throw new AcpFatalError("gave up");
    });
    const { pool, acquire } = poolWith([leaseFor(client, "acp-only")]);
    const model = makeModel(pool);

    const parts = await collect(model, callOptions());

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error", "finish"]);
    expect(parts[1].error).toBeInstanceOf(AcpFatalError);
    expect(parts[2].finishReason.unified).toBe("other");
  });
});
