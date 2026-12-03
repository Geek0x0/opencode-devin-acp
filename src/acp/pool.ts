import type { AcpClient } from "./client.js";
import type { PoolKey } from "../types.js";

export type Lease = {
  readonly key: PoolKey;
  readonly client: AcpClient;
  readonly sessionId: string;
  release(): void;
};

/** Spec §13.15: a second turn on the same key waits at most 30s. */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;
/** R27: invalidation must never block a turn unboundedly. */
const INVALIDATE_TIMEOUT_MS = 3_000;
/** `dispose()` must empty the pool even if a transport's close hangs. */
const DISPOSE_TIMEOUT_MS = 3_000;

type Entry = {
  readonly key: PoolKey;
  readonly mapKey: string;
  readonly client: AcpClient;
  /** ACP session id; empty until `init()` + `session/new` resolve. */
  sessionId: string;
  /** Resolves once the client is initialized and the ACP session exists. */
  ready: Promise<void>;
  /**
   * Mutex chain. `acquire` awaits the current value, then replaces it with a
   * promise that settles when its own lease is released, so queued acquires
   * wake in FIFO order and a timed-out waiter cannot overtake the holder.
   */
  busy: Promise<void>;
  /** Monotonic logical clock used for LRU ordering (deterministic in tests). */
  lastUsed: number;
  /** Leases handed out and not yet released. */
  active: number;
  /** Acquires currently initializing or queued on this entry. */
  pending: number;
  /** Resolved when `active` drops to zero (used by invalidate). */
  idleWaiters: Array<() => void>;
  /** Gates held by the current lease and every queued acquire. */
  gates: Set<Gate>;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Task 9b: how many crash restarts this entry has consumed (0 or 1). */
  restartsUsed: number;
  invalidated: boolean;
  evicted: boolean;
  closed: boolean;
  closing: Promise<void> | undefined;
};

type Gate = { readonly promise: Promise<void>; open(): void };

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function poolKeyString(key: PoolKey): string {
  // JSON keeps `agent: undefined` distinct from a literal delimiter in a key
  // component; a plain concatenation could collide across fields.
  return JSON.stringify([key.sessionID, key.modelID, key.cwd, key.agent ?? null]);
}

/**
 * Rejects with `onTimeout()` after `ms`; never leaves the timer referenced.
 * `ms <= 0` (or non-finite) disables the bound.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * One `devin acp` process plus its ACP session, shared by every turn with the
 * same `PoolKey` (`sessionID + modelID + cwd + agent`).
 *
 * Concurrency: an entry hands out one lease at a time. A second `acquire` for
 * a live entry queues on that entry's mutex and waits up to `acquireTimeoutMs`
 * (default 30s, spec §13.15) before failing with "previous turn".
 *
 * Lifecycle:
 * - LRU: when `maxProcesses` live entries exist, the least recently used one
 *   is dropped. If it is idle it closes immediately; if a turn is in flight it
 *   is marked evicted and closes when that lease releases.
 * - Idle TTL: each entry gets one `setTimeout`, cleared on every use and
 *   `unref()`d. `idleTTLms <= 0` disables the reaper. No `setInterval`.
 * - `invalidateSession(sessionID)` takes the **opencode** session id (the
 *   pool key's `sessionID`), not the ACP `sessionId`, because `model.ts` calls
 *   it that way on abort. It closes every entry whose key has that session id:
 *   an idle entry immediately, an in-flight entry after its lease releases.
 *   The wait is bounded by 3000ms (R27) so a wedged turn cannot block the
 *   caller forever; after the bound the client is force-closed and a late
 *   `release()` cannot resurrect the entry. Note that `model.ts` awaits
 *   `invalidateSession` before releasing its own lease, so the abort path can
 *   wait the full 3s before the forced close — that is the accepted R27 bound,
 *   not an unbounded block.
 * - `release()` is idempotent. Releasing an invalidated/evicted/closed entry
 *   only opens its mutex; it never re-registers the entry or schedules a TTL.
 * - `dispose()` closes every entry and empties `liveCount` within 3000ms even
 *   if a client's `close()` rejects or never settles. Later acquires throw.
 *
 * `restartsUsed` is reserved for Task 9b's one-shot crash restart.
 */
export class SessionPool {
  private readonly createClient: (key: PoolKey) => AcpClient;
  private readonly maxProcesses: number;
  private readonly idleTTLms: number;
  private readonly acquireTimeoutMs: number;

  private readonly entries = new Map<string, Entry>();
  /** Every entry whose client has not finished closing, mapped or not. */
  private readonly live = new Set<Entry>();
  private useCounter = 0;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(opts: {
    createClient(k: PoolKey): AcpClient;
    maxProcesses: number;
    idleTTLms: number;
    acquireTimeoutMs?: number;
  }) {
    this.createClient = opts.createClient;
    this.maxProcesses = Number.isFinite(opts.maxProcesses) ? Math.max(1, Math.floor(opts.maxProcesses)) : 1;
    this.idleTTLms = Number.isFinite(opts.idleTTLms) ? Math.max(0, opts.idleTTLms) : 0;
    this.acquireTimeoutMs = opts.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  }

  async acquire(key: PoolKey): Promise<Lease> {
    const mapKey = poolKeyString(key);

    for (;;) {
      if (this.disposed) throw new Error("SessionPool is disposed");

      const entry = this.entryFor(key, mapKey);
      const previous = entry.busy;
      const leaseGate = gate();
      entry.gates.add(leaseGate);
      entry.pending += 1;
      entry.busy = previous.then(() => leaseGate.promise);

      let acquired = false;
      try {
        await withTimeout(
          previous,
          this.acquireTimeoutMs,
          () => new Error("SessionPool: timed out waiting for the previous turn to finish"),
        );

        if (this.disposed) throw new Error("SessionPool is disposed");
        // Invalidated or evicted while queued: start over with a fresh entry.
        if (entry.invalidated || this.entries.get(mapKey) !== entry) continue;

        try {
          await entry.ready;
        } catch (error) {
          this.detach(entry);
          await this.closeEntry(entry);
          throw error;
        }

        if (this.disposed) throw new Error("SessionPool is disposed");
        if (entry.invalidated || this.entries.get(mapKey) !== entry) continue;

        acquired = true;
        entry.active += 1;
        this.touch(entry);
        return this.makeLease(entry, leaseGate);
      } finally {
        entry.pending = Math.max(0, entry.pending - 1);
        if (!acquired) {
          entry.gates.delete(leaseGate);
          leaseGate.open();
        }
      }
    }
  }

  async invalidateSession(sessionID: string): Promise<void> {
    const affected: Entry[] = [];
    for (const entry of [...this.live]) {
      if (entry.key.sessionID !== sessionID) continue;
      entry.invalidated = true;
      this.clearTimer(entry);
      this.detach(entry);
      affected.push(entry);
    }

    await Promise.all(
      affected.map(async (entry) => {
        if (entry.active > 0 && !entry.closed) await this.whenIdle(entry, INVALIDATE_TIMEOUT_MS);
        await this.closeEntry(entry);
      }),
    );
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.doDispose();
    return this.disposePromise;
  }

  get liveCount(): number {
    return this.live.size;
  }

  private async doDispose(): Promise<void> {
    this.disposed = true;
    const entries = [...this.live];
    for (const entry of entries) {
      entry.invalidated = true;
      this.clearTimer(entry);
      this.detach(entry);
      const waiters = entry.idleWaiters.splice(0);
      for (const waiter of waiters) waiter();
    }

    const closes = entries.map((entry) => this.closeEntry(entry));
    try {
      await withTimeout(Promise.all(closes), DISPOSE_TIMEOUT_MS, () => new Error("SessionPool.dispose timed out"));
    } catch {
      // Fall through: a hung close must not keep the pool alive.
    }

    for (const entry of [...this.live]) {
      entry.closed = true;
      this.live.delete(entry);
      this.clearTimer(entry);
    }
  }

  private entryFor(key: PoolKey, mapKey: string): Entry {
    const existing = this.entries.get(mapKey);
    if (existing && !existing.invalidated) return existing;
    return this.createEntry(key, mapKey);
  }

  private createEntry(key: PoolKey, mapKey: string): Entry {
    if (this.disposed) throw new Error("SessionPool is disposed");
    this.evictForCapacity();

    const client = this.createClient(key);
    const entry: Entry = {
      key: { ...key },
      mapKey,
      client,
      sessionId: "",
      ready: Promise.resolve(),
      busy: Promise.resolve(),
      lastUsed: ++this.useCounter,
      active: 0,
      pending: 0,
      idleWaiters: [],
      gates: new Set(),
      timer: undefined,
      restartsUsed: 0,
      invalidated: false,
      evicted: false,
      closed: false,
      closing: undefined,
    };

    const ready = (async () => {
      await client.init();
      const sessionId = await client.newSession();
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new Error("ACP session/new did not return a sessionId");
      }
      entry.sessionId = sessionId;
    })();
    entry.ready = ready;
    // A queued acquire may time out before `ready` settles; suppress the
    // resulting unhandled rejection without hiding it from awaiters.
    void ready.catch(() => {});

    this.entries.set(mapKey, entry);
    this.live.add(entry);
    return entry;
  }

  private makeLease(entry: Entry, leaseGate: Gate): Lease {
    let released = false;
    return {
      key: entry.key,
      client: entry.client,
      sessionId: entry.sessionId,
      release: (): void => {
        if (released) return;
        released = true;

        entry.active = Math.max(0, entry.active - 1);
        entry.gates.delete(leaseGate);
        leaseGate.open();
        if (entry.active === 0) {
          const waiters = entry.idleWaiters.splice(0);
          for (const waiter of waiters) waiter();
        }

        if (entry.evicted) {
          void this.closeEntry(entry);
          return;
        }
        // Invalidated/closed entries must not be resurrected, and a pool that
        // is shutting down must not schedule new work.
        if (entry.invalidated || entry.closed || this.disposed) return;
        if (this.entries.get(entry.mapKey) !== entry) return;

        this.touch(entry);
        this.scheduleIdle(entry);
      },
    };
  }

  private evictForCapacity(): void {
    while (this.entries.size >= this.maxProcesses) {
      let victim: Entry | undefined;
      for (const candidate of this.entries.values()) {
        // Never evict an entry an acquire is still creating or queueing on:
        // that would make the two acquires evict each other indefinitely.
        if (candidate.pending > 0) continue;
        if (victim === undefined || candidate.lastUsed < victim.lastUsed) victim = candidate;
      }
      // All entries are mid-acquire; allow a temporary overshoot rather than
      // livelocking. The next acquire after they settle evicts down to the cap.
      if (victim === undefined) break;

      victim.evicted = true;
      this.detach(victim);
      this.clearTimer(victim);
      if (victim.active === 0) void this.closeEntry(victim);
      // A busy victim is closed by `release()` once its turn ends.
    }
  }

  private scheduleIdle(entry: Entry): void {
    this.clearTimer(entry);
    if (this.idleTTLms <= 0) return;

    const timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.active > 0 || entry.invalidated || entry.closed) return;
      if (this.entries.get(entry.mapKey) !== entry) return;
      this.detach(entry);
      void this.closeEntry(entry);
    }, this.idleTTLms);
    timer.unref?.();
    entry.timer = timer;
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  /** Removes the entry from the lookup map, leaving `live` until it closes. */
  private detach(entry: Entry): void {
    if (this.entries.get(entry.mapKey) === entry) this.entries.delete(entry.mapKey);
  }

  private touch(entry: Entry): void {
    entry.lastUsed = ++this.useCounter;
  }

  private whenIdle(entry: Entry, timeoutMs: number): Promise<void> {
    if (entry.active === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = entry.idleWaiters.indexOf(finish);
        if (index >= 0) entry.idleWaiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      entry.idleWaiters.push(finish);
    });
  }

  private closeEntry(entry: Entry): Promise<void> {
    if (entry.closing !== undefined) return entry.closing;

    entry.closed = true;
    entry.invalidated = true;
    this.clearTimer(entry);
    this.detach(entry);

    const waiters = entry.idleWaiters.splice(0);
    for (const waiter of waiters) waiter();
    // Wake queued acquires too: they re-check invalidation/disposal and either
    // start a fresh entry or fail, instead of waiting for a gate that the
    // closing entry will never open on its own.
    const gates = [...entry.gates];
    entry.gates.clear();
    for (const pending of gates) pending.open();

    const closing = (async () => {
      try {
        await entry.client.close();
      } catch {
        // A rejecting close must not leak the entry or fail its caller.
      } finally {
        this.live.delete(entry);
      }
    })();
    entry.closing = closing;
    return closing;
  }
}
