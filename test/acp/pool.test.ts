import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../../src/acp/client.js";
import { SessionPool, type Lease } from "../../src/acp/pool.js";
import type { PoolKey } from "../../src/types.js";

type FakeClient = {
  init: ReturnType<typeof vi.fn>;
  newSession: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setPermissionHandler: ReturnType<typeof vi.fn>;
  setReadFileHandler: ReturnType<typeof vi.fn>;
};

type FakeFactory = {
  createClient: (key: PoolKey) => AcpClient;
  clients: FakeClient[];
};

function fakeFactory(opts: { close?: (index: number) => Promise<void> } = {}): FakeFactory {
  const clients: FakeClient[] = [];
  const createClient = vi.fn((_key: PoolKey) => {
    const index = clients.length;
    const client: FakeClient = {
      init: vi.fn(async () => {}),
      newSession: vi.fn(async () => `acp-session-${index}`),
      prompt: vi.fn(async () => "end_turn"),
      cancel: vi.fn(async () => {}),
      close: vi.fn(async () => {
        await opts.close?.(index);
      }),
      setPermissionHandler: vi.fn(),
      setReadFileHandler: vi.fn(),
    };
    clients.push(client);
    return client as unknown as AcpClient;
  });
  return { createClient: createClient as unknown as (key: PoolKey) => AcpClient, clients };
}

function key(sessionID = "sess-1", modelID = "model-a", cwd = "/tmp/work", agent?: string): PoolKey {
  return agent === undefined ? { sessionID, modelID, cwd } : { sessionID, modelID, cwd, agent };
}

async function flushMicrotasks(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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
  // Restore real timers first so dispose's bounded close can settle even if a
  // test left fake timers installed.
  vi.useRealTimers();
  await Promise.all(pools.map((pool) => pool.dispose()));
  pools.length = 0;
});

describe("SessionPool.acquire", () => {
  it("reuses a live entry and queues a second acquire behind the mutex", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient });
    const k = key();

    const first = await pool.acquire(k);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(first.sessionId).toBe("acp-session-0");

    let second: Lease | undefined;
    const pending = pool.acquire(k).then((lease) => {
      second = lease;
      return lease;
    });
    await flushMicrotasks();
    expect(second).toBeUndefined();
    expect(createClient).toHaveBeenCalledTimes(1);

    first.release();
    const lease2 = await pending;
    expect(lease2.client).toBe(first.client);
    expect(lease2.sessionId).toBe(first.sessionId);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(clients[0]!.close).not.toHaveBeenCalled();

    lease2.release();
  });

  it("keys entries by sessionID + modelID + cwd + agent", async () => {
    const { createClient } = fakeFactory();
    const pool = makePool({ createClient });

    const base = await pool.acquire(key("sess-1", "model-a", "/tmp/work"));
    const otherModel = await pool.acquire(key("sess-1", "model-b", "/tmp/work"));
    const otherCwd = await pool.acquire(key("sess-1", "model-a", "/tmp/other"));
    const otherAgent = await pool.acquire(key("sess-1", "model-a", "/tmp/work", "build"));
    const sameKey = pool.acquire(key("sess-1", "model-a", "/tmp/work"));

    expect(otherModel.client).not.toBe(base.client);
    expect(otherCwd.client).not.toBe(base.client);
    expect(otherAgent.client).not.toBe(base.client);
    // The fifth key duplicates the first one, so it queues behind its mutex;
    // it cannot resolve until the first lease is released.
    expect(createClient).toHaveBeenCalledTimes(4);

    base.release();
    const reused = await sameKey;
    expect(reused.client).toBe(base.client);

    otherModel.release();
    otherCwd.release();
    otherAgent.release();
    reused.release();
  });

  it("rejects a queued acquire when the current turn exceeds acquireTimeoutMs", async () => {
    const { createClient } = fakeFactory();
    const pool = makePool({ createClient, acquireTimeoutMs: 10 });
    const lease = await pool.acquire(key());

    await expect(pool.acquire(key())).rejects.toThrow(/previous turn/);

    lease.release();
    // The timed-out waiter must not leave the entry wedged: the next acquire
    // still succeeds after the holder releases.
    const next = await pool.acquire(key());
    expect(next.client).toBe(lease.client);
    next.release();
  });
});

describe("SessionPool LRU eviction", () => {
  it("evicts the least recently used entry and closes its client", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 2 });

    const a = await pool.acquire(key("sess-1", "a"));
    a.release();
    const b = await pool.acquire(key("sess-1", "b"));
    b.release();
    expect(pool.liveCount).toBe(2);

    const c = await pool.acquire(key("sess-1", "c"));

    await waitFor(() => pool.liveCount === 2);
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(clients[1]!.close).not.toHaveBeenCalled();
    expect(clients[2]!.close).not.toHaveBeenCalled();
    c.release();
  });
});

describe("SessionPool capacity", () => {
  it("does not close a busy evicted entry before its turn ends", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 1 });

    const a = await pool.acquire(key("sess-1", "a"));
    const bPending = pool.acquire(key("sess-1", "b"));
    await flushMicrotasks();

    // A is the only entry and it is busy: eviction must not kill it early.
    expect(clients[0]!.close).not.toHaveBeenCalled();

    a.release();
    const b = await bPending;
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(b.client).not.toBe(a.client);
    b.release();
  });

  it("never runs two processes for one key while the evicted one is still live", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 1 });

    const a = await pool.acquire(key("sess-1", "a"));
    let b: Lease | undefined;
    const bPending = pool.acquire(key("sess-1", "b")).then((lease) => {
      b = lease;
      return lease;
    });
    // Let B's capacity planner mark A evicted before A is requested again.
    await flushMicrotasks();
    let aAgain: Lease | undefined;
    const aAgainPending = pool.acquire(key("sess-1", "a")).then((lease) => {
      aAgain = lease;
      return lease;
    });

    await flushMicrotasks();
    // A (1) + B's client, created before B evicts A (2).
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(b).toBeUndefined();
    expect(aAgain).toBeUndefined();

    a.release();
    const leaseB = await bPending;
    expect(leaseB.client).not.toBe(a.client);

    // The second A must not be registered while B owns the only capacity
    // slot; it may already have pre-created a client (see round-3 accounting).
    await flushMicrotasks();
    expect(aAgain).toBeUndefined();

    leaseB.release();
    const leaseA2 = await aAgainPending;
    // A-again reused the client it pre-created while B held the slot.
    expect(createClient).toHaveBeenCalledTimes(3);
    expect(leaseA2.client).not.toBe(a.client);
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    leaseA2.release();
  });

  it("waits for the evicted key's drain even after a different entry frees a slot", async () => {
    vi.useFakeTimers();
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 2, acquireTimeoutMs: 30_000 });

    const a = await pool.acquire(key("sess-1", "a"));
    const b = await pool.acquire(key("sess-1", "b"));

    // C needs a slot: both entries are busy, so it marks the older A evicted
    // and then times out waiting for A's turn.
    const cResult = pool.acquire(key("sess-1", "c")).then(
      () => undefined,
      (error: Error) => error,
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    const cError = await cResult;
    expect(cError).toBeInstanceOf(Error);
    expect((cError as Error).message).toMatch(/at capacity/);
    expect(clients[0]!.close).not.toHaveBeenCalled();
    // A (2) + B (1) + the orphan client C pre-created before evicting.
    expect(createClient).toHaveBeenCalledTimes(3);
    expect(clients[2]!.close).toHaveBeenCalledTimes(1);

    // B frees a capacity slot while the evicted A is still live.
    b.release();
    await flushMicrotasks();
    expect(pool.liveCount).toBe(2);

    let aAgain: Lease | undefined;
    const aAgainPending = pool.acquire(key("sess-1", "a")).then((lease) => {
      aAgain = lease;
      return lease;
    });
    await flushMicrotasks();

    // The freed slot must not be used for a second A while the old A is live:
    // this is the acquire-side drain, not the capacity lock or B's eviction.
    expect(aAgain).toBeUndefined();
    expect(createClient).toHaveBeenCalledTimes(3);

    a.release();
    const leaseA2 = await aAgainPending;
    expect(createClient).toHaveBeenCalledTimes(4);
    expect(leaseA2.client).not.toBe(a.client);
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    leaseA2.release();
  });

  it("does not evict when the client factory throws", async () => {
    const factory = fakeFactory();
    const createClient = vi.fn((k: PoolKey): AcpClient => {
      if (factory.clients.length >= 1) throw new Error("spawn failed");
      return factory.createClient(k);
    });
    const pool = makePool({ createClient, maxProcesses: 1 });

    const a = await pool.acquire(key("sess-1", "a"));
    a.release();
    expect(factory.clients[0]!.close).not.toHaveBeenCalled();

    // The factory is called before eviction, so a failure must leave the warm
    // idle entry untouched.
    await expect(pool.acquire(key("sess-1", "b"))).rejects.toThrow("spawn failed");
    expect(factory.clients[0]!.close).not.toHaveBeenCalled();
    expect(pool.liveCount).toBe(1);

    const again = await pool.acquire(key("sess-1", "a"));
    expect(again.client).toBe(a.client);
    again.release();
  });

  it("prefers an idle victim over an older busy entry", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 2, acquireTimeoutMs: 50 });

    const a = await pool.acquire(key("sess-1", "a"));
    const b = await pool.acquire(key("sess-1", "b"));
    b.release();
    expect(pool.liveCount).toBe(2);

    // A is older but busy; B is newer but idle. Evicting A would wait for a
    // turn (and fail at 50ms), so the idle-first pass must pick B.
    const c = await pool.acquire(key("sess-1", "c"));
    expect(clients[1]!.close).toHaveBeenCalledTimes(1);
    expect(clients[0]!.close).not.toHaveBeenCalled();
    expect(c.client).toBe(clients[2]);
    a.release();
    c.release();
  });

  it("rejects with a capacity error instead of overshooting maxProcesses", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 2, acquireTimeoutMs: 20 });

    const a = await pool.acquire(key("sess-1", "a"));
    const b = await pool.acquire(key("sess-1", "b"));

    await expect(pool.acquire(key("sess-1", "c"))).rejects.toThrow(/at capacity/);
    // A (1) + B (2) + the orphan client C pre-created before evicting.
    expect(createClient).toHaveBeenCalledTimes(3);
    expect(clients[2]!.close).toHaveBeenCalledTimes(1);

    b.release();
    const c = await pool.acquire(key("sess-1", "c"));
    expect(createClient).toHaveBeenCalledTimes(4);
    expect(clients[1]!.close).toHaveBeenCalledTimes(1);
    a.release();
    c.release();
  });

  it("accounts for a pre-created client when a capacity acquire times out", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 2, acquireTimeoutMs: 20 });

    const a = await pool.acquire(key("sess-1", "a"));
    const b = await pool.acquire(key("sess-1", "b"));

    await expect(pool.acquire(key("sess-1", "c"))).rejects.toThrow(/at capacity/);

    // A + B registered; C's pre-created client was closed before the failure.
    const created = vi.mocked(createClient).mock.calls.length;
    const closed = clients.reduce((count, client) => count + client.close.mock.calls.length, 0);
    expect(pool.liveCount + pool.pendingCount).toBe(created - closed);
    expect(pool.pendingCount).toBe(0);
    expect(clients[2]!.close).toHaveBeenCalledTimes(1);

    await pool.dispose();
    expect(pool.liveCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
    expect(clients.every((client) => client.close.mock.calls.length === 1)).toBe(true);
    a.release();
    b.release();
  });

  it("dispose closes a pre-created client parked on capacity within the bound", async () => {
    vi.useFakeTimers();
    const { createClient, clients } = fakeFactory({
      close: async (index) => {
        if (index === 1) return new Promise<void>(() => {});
      },
    });
    const pool = makePool({ createClient, maxProcesses: 1, acquireTimeoutMs: 30_000 });

    const a = await pool.acquire(key("sess-1", "a"));
    const bPending = pool.acquire(key("sess-1", "b")).then(
      () => "lease",
      (error: Error) => error.message,
    );
    await flushMicrotasks();

    expect(createClient).toHaveBeenCalledTimes(2);
    expect(pool.liveCount).toBe(1);
    expect(pool.pendingCount).toBe(1);

    const disposed = pool.dispose();
    await vi.advanceTimersByTimeAsync(2_999);
    // B's pre-created client is still tracked while its close hangs.
    expect(pool.pendingCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await disposed;
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(clients[1]!.close).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);
    expect(pool.pendingCount).toBe(0);

    await expect(bPending).resolves.toMatch(/disposed/);
    a.release();
  });

  it("still creates the replacement when an evicted client's close rejects", async () => {
    const { createClient, clients } = fakeFactory({
      close: async (index) => {
        if (index === 0) throw new Error("close failed");
      },
    });
    const pool = makePool({ createClient, maxProcesses: 1 });

    const a = await pool.acquire(key("sess-1", "a"));
    a.release();
    const b = await pool.acquire(key("sess-1", "b"));

    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(b.client).toBe(clients[1]);
    expect(pool.liveCount).toBe(1);
    b.release();
  });
});

describe("SessionPool idle TTL", () => {
  it("closes and removes an entry after idleTTLms", async () => {
    vi.useFakeTimers();
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, idleTTLms: 1_000 });

    const lease = await pool.acquire(key());
    lease.release();
    expect(pool.liveCount).toBe(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(clients[0]!.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);

    const again = await pool.acquire(key());
    expect(again.client).not.toBe(lease.client);
    expect(again.sessionId).not.toBe(lease.sessionId);
    again.release();
  });

  it("resets the idle timer on every use", async () => {
    vi.useFakeTimers();
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, idleTTLms: 1_000 });

    const first = await pool.acquire(key());
    first.release();
    await vi.advanceTimersByTimeAsync(500);

    const second = await pool.acquire(key());
    expect(second.client).toBe(first.client);
    second.release();
    await vi.advanceTimersByTimeAsync(500);
    expect(clients[0]!.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);
  });
  it("does not close an entry whose idle timer fires during a new turn", async () => {
    vi.useFakeTimers();
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, idleTTLms: 1_000 });

    const first = await pool.acquire(key());
    first.release();
    await vi.advanceTimersByTimeAsync(500);

    // Re-acquire before the TTL fires: the timer must be cleared and the entry
    // must survive the original deadline while the turn is in flight.
    const second = await pool.acquire(key());
    expect(second.client).toBe(first.client);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clients[0]!.close).not.toHaveBeenCalled();
    expect(pool.liveCount).toBe(1);

    second.release();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);
  });
});

describe("SessionPool.invalidateSession", () => {
  it("closes every entry with that sessionID and awaits the in-flight turn first", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient });

    const inFlight = await pool.acquire(key("sess-1", "a"));
    const idleSameSession = await pool.acquire(key("sess-1", "b"));
    idleSameSession.release();
    const otherSession = await pool.acquire(key("sess-2", "a"));
    otherSession.release();

    const invalidated = pool.invalidateSession("sess-1");
    await flushMicrotasks();

    // The idle entry of the same session is closed immediately; the entry
    // with a turn in flight is left open until that turn releases.
    expect(clients[1]!.close).toHaveBeenCalledTimes(1);
    expect(clients[0]!.close).not.toHaveBeenCalled();
    expect(clients[2]!.close).not.toHaveBeenCalled();

    inFlight.release();
    await invalidated;

    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(clients[2]!.close).not.toHaveBeenCalled();
    expect(pool.liveCount).toBe(1);

    // The invalidated entry is gone: a new acquire builds a fresh process and
    // a fresh ACP session instead of resurrecting the old one.
    const fresh = await pool.acquire(key("sess-1", "a"));
    expect(fresh.client).not.toBe(inFlight.client);
    expect(fresh.sessionId).not.toBe(inFlight.sessionId);
    fresh.release();
  });

  it("does not let an acquire racing invalidate spawn a second process", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient });

    const holder = await pool.acquire(key("sess-1", "a"));
    const invalidated = pool.invalidateSession("sess-1");
    const raced = pool.acquire(key("sess-1", "a"));
    await flushMicrotasks();

    // The old process is still live: the racing acquire must wait.
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(clients[0]!.close).not.toHaveBeenCalled();

    holder.release();
    await invalidated;
    const fresh = await raced;
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(fresh.client).not.toBe(holder.client);
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    fresh.release();
  });

  it("force-closes after 3s when the in-flight turn never releases", async () => {
    vi.useFakeTimers();
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient });

    const lease = await pool.acquire(key("sess-1"));
    const invalidated = pool.invalidateSession("sess-1");

    await vi.advanceTimersByTimeAsync(2_999);
    expect(clients[0]!.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await invalidated;
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);

    // A late release must not resurrect the invalidated entry.
    lease.release();
    expect(pool.liveCount).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pool.liveCount).toBe(0);
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
  });
});

describe("SessionPool.release", () => {
  it("is idempotent and does not resurrect an invalidated entry", async () => {
    const { createClient } = fakeFactory();
    const pool = makePool({ createClient });

    const lease = await pool.acquire(key());
    lease.release();
    expect(() => lease.release()).not.toThrow();
    expect(pool.liveCount).toBe(1);

    await pool.invalidateSession("sess-1");
    expect(pool.liveCount).toBe(0);

    lease.release();
    expect(pool.liveCount).toBe(0);

    const fresh = await pool.acquire(key());
    expect(fresh.client).not.toBe(lease.client);
    fresh.release();
  });
});

describe("SessionPool.dispose", () => {
  it("closes all entries and tolerates a rejecting close", async () => {
    const { createClient, clients } = fakeFactory({
      close: async (index) => {
        if (index === 0) throw new Error("close failed");
      },
    });
    const pool = makePool({ createClient, maxProcesses: 4 });

    const a = await pool.acquire(key("sess-1", "a"));
    a.release();
    const b = await pool.acquire(key("sess-1", "b"));
    b.release();

    await expect(pool.dispose()).resolves.toBeUndefined();
    expect(clients[0]!.close).toHaveBeenCalledTimes(1);
    expect(clients[1]!.close).toHaveBeenCalledTimes(1);
    expect(pool.liveCount).toBe(0);
    await expect(pool.acquire(key("sess-1", "c"))).rejects.toThrow(/disposed/);
  });

  it("empties the pool within 3s even when close never settles", async () => {
    vi.useFakeTimers();
    const { createClient } = fakeFactory({ close: () => new Promise<void>(() => {}) });
    const pool = makePool({ createClient });

    const lease = await pool.acquire(key());
    lease.release();

    const disposed = pool.dispose();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(pool.liveCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await disposed;
    expect(pool.liveCount).toBe(0);
  });

  it("wakes queued acquires instead of waiting for the holder", async () => {
    vi.useFakeTimers();
    const { createClient } = fakeFactory();
    const pool = makePool({ createClient });

    const holder = await pool.acquire(key());
    const queued = pool.acquire(key()).then(
      () => "lease",
      (error: Error) => error.message,
    );
    await flushMicrotasks();

    const disposed = pool.dispose();
    await vi.advanceTimersByTimeAsync(0);
    await disposed;

    // Without opening the holder's gate this would wait out the 30s acquire
    // timeout, because the holder never releases.
    await expect(queued).resolves.toMatch(/disposed/);
    holder.release();
    expect(pool.liveCount).toBe(0);
  });

  it("does not leak when acquires race dispose", async () => {
    const { createClient, clients } = fakeFactory();
    const pool = makePool({ createClient, maxProcesses: 8 });

    const held = await pool.acquire(key("held"));
    held.release();

    const leases: Lease[] = [];
    const acquisitions = Array.from({ length: 6 }, async (_, index): Promise<Lease | Error> => {
      try {
        const lease = await pool.acquire(key(`sess-${index}`));
        leases.push(lease);
        return lease;
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    });

    const disposed = pool.dispose();
    const results = await Promise.all(acquisitions);
    await disposed;

    // Every racing acquire must fail because the pool is already disposing.
    expect(results.every((result) => result instanceof Error && /disposed/.test(result.message))).toBe(true);
    // No process may be created without being tracked, and every created
    // client must be closed exactly once.
    expect(vi.mocked(createClient).mock.calls.length).toBe(clients.length);
    expect(clients.length).toBeGreaterThanOrEqual(1);
    expect(clients.every((client) => client.close.mock.calls.length === 1)).toBe(true);
    for (const lease of leases) lease.release();

    expect(pool.liveCount).toBe(0);
  });
});
