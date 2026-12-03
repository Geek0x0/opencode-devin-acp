import type { AcpClient } from "./client.js";
import { AcpRpcError } from "./rpc.js";
import { AcpFatalError, AcpRestartError, type PoolKey } from "../types.js";

export type Lease = {
  readonly key: PoolKey;
  readonly client: AcpClient;
  readonly sessionId: string;
  release(): void;
};

/** Spec §13.15: a second turn on the same key waits at most 30s. */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;
/** Spec §8 default; used when `idleTTLms` is not a finite number. */
const DEFAULT_IDLE_TTL_MS = 1_800_000;
/** R27: invalidation must never block a turn unboundedly. */
const INVALIDATE_TIMEOUT_MS = 3_000;
/** `dispose()` must empty the pool even if a transport's close hangs. */
const DISPOSE_TIMEOUT_MS = 3_000;

type Entry = {
  readonly key: PoolKey;
  readonly mapKey: string;
  /** Current process; replaced in place when a crashed entry is rebuilt. */
  client: AcpClient;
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
  /** Resolved when `active` and `pending` both drop to zero, or on close. */
  idleWaiters: Array<() => void>;
  /** Gates held by the current lease and every queued acquire. */
  gates: Set<Gate>;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Task 9b: how many crash restarts this entry has consumed (0 or 1). */
  restartsUsed: number;
  /**
   * The current client died mid-turn. The entry slot stays in the map (so the
   * restart budget survives), the dead client is closed, and the next acquire
   * rebuilds the process/session before handing out a lease.
   */
  crashed: boolean;
  /** The restart budget was spent and the process died again: never recreate. */
  failed: boolean;
  /** A crashed client that is being closed before its replacement is created. */
  retired: { readonly client: AcpClient; readonly closing: Promise<void> } | undefined;
  invalidated: boolean;
  evicted: boolean;
  closed: boolean;
  closing: Promise<void> | undefined;
  /**
   * Registered before an entry leaves the lookup map, resolved once
   * `client.close()` settles. A same-key acquire waits on it, so one pool key
   * never owns two live processes (even while the old one is closing).
   */
  drain: Gate | undefined;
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
 * Non-finite values disable the bound (used by capacity waits that already
 * carry their own outer bound).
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
 * Invariant: **one pool key owns at most one live process.** An entry stays in
 * the lookup map until its `closeEntry()` starts, and every close registers a
 * per-key drain that a same-key acquire must await before creating a new entry.
 * Evicted/invalidated entries are therefore never replaced while their client
 * is still alive.
 *
 * Concurrency: an entry hands out one lease at a time. A second `acquire` for
 * a live entry queues on that entry's mutex and waits up to `acquireTimeoutMs`
 * (default 30s, spec §13.15) before failing with "previous turn".
 *
 * Lifecycle:
 * - Capacity: `maxProcesses` bounds real processes, counting both registered
 *   entries and clients that are created but not registered yet
 *   (`pendingClients`, which includes a crashed entry's replacement while it
 *   initializes). When a slot is needed the pool evicts the least
 *   recently used **idle** entry first (close, then await its drain). Only if
 *   no idle entry exists does it evict a busy LRU entry; that entry closes when
 *   its lease releases and the creating acquire waits for the drain. The wait
 *   is bounded by `acquireTimeoutMs`; on timeout the acquire fails with a
 *   "pool at capacity" error instead of silently overshooting the cap. The
 *   client factory is called before a victim is evicted (a throwing factory
 *   leaves warm entries untouched); a client created for an attempt that then
 *   times out or loses a race is closed before the acquire fails and stays
 *   tracked until that close settles.
 * - Idle TTL: each entry gets one `setTimeout`, cleared on every use (including
 *   acquire) and `unref()`d. The callback also bails when the entry is busy or
 *   pending. `idleTTLms <= 0` disables the reaper. No `setInterval`.
 * - `invalidateSession(sessionID)` takes the **opencode** session id (the pool
 *   key's `sessionID`), not the ACP `sessionId`, because `model.ts` calls it
 *   that way on abort. It invalidates the entries present at call time whose
 *   key has that session id (snapshot-scoped: an entry created after the call
 *   is unaffected): idle entries close immediately; in-flight entries close
 *   after their lease releases. The wait is bounded by 3000ms (R27), then the
 *   client is force-closed. `model.ts` releases its lease before awaiting this
 *   call, so the abort path normally closes immediately; a late `release()`
 *   cannot resurrect an invalidated entry. The key's drain keeps a same-key
 *   acquire from spawning a replacement until the old client is closed.
 * - `release()` is idempotent. Releasing an invalidated/evicted/closed entry
 *   only opens its mutex; it never re-registers the entry or schedules a TTL.
 * - `dispose()` closes every live entry and every pre-created client, and
 *   empties `liveCount`/`pendingCount` within 3000ms even if a `close()`
 *   rejects or never settles. Later acquires throw.
 *
 * `restartsUsed` is per entry, not per turn: a crash closes the dead client and
 * marks the entry for a rebuild in the same slot, so the replacement process
 * is on its last life. A crash on that last life (the replay attempt or an
 * independent later turn) marks the key failed for the pool's lifetime; every
 * later acquire throws `AcpFatalError` instead of spawning a third process.
 * Cancellation (`AbortError` / an aborted signal) is never counted as a crash.
 */
export class SessionPool {
  private readonly createClient: (key: PoolKey) => AcpClient;
  private readonly maxProcesses: number;
  private readonly idleTTLms: number;
  private readonly acquireTimeoutMs: number;

  private readonly entries = new Map<string, Entry>();
  /** Every entry whose client has not finished closing, mapped or not. */
  private readonly live = new Set<Entry>();
  /**
   * Clients created before a victim is evicted but not yet registered as an
   * entry. They are real processes, so they count toward capacity and are
   * closed by `dispose()` like live entries.
   */
  private readonly pendingClients = new Set<AcpClient>();
  /** In-flight closes for `pendingClients`; keeps close idempotent. */
  private readonly pendingCloses = new Map<AcpClient, Promise<void>>();
  /** Per-key close barriers; see `blockKey`/`openDrain`. */
  private readonly drains = new Map<string, Promise<void>>();
  /**
   * Pool keys whose one restart was spent and whose process died again. The
   * entry is closed and never recreated: a later acquire fails with
   * `AcpFatalError` instead of looping through more processes.
   */
  private readonly failedKeys = new Set<string>();
  /** Serializes capacity decisions so evictions cannot race each other. */
  private capacityTail: Promise<void> = Promise.resolve();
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
    this.idleTTLms = Number.isFinite(opts.idleTTLms) ? Math.max(0, opts.idleTTLms) : DEFAULT_IDLE_TTL_MS;
    this.acquireTimeoutMs = sanitizeTimeout(opts.acquireTimeoutMs, DEFAULT_ACQUIRE_TIMEOUT_MS);
  }

  async acquire(key: PoolKey): Promise<Lease> {
    const mapKey = poolKeyString(key);

    for (;;) {
      if (this.disposed) throw new Error("SessionPool is disposed");
      if (this.failedKeys.has(mapKey)) throw new AcpFatalError();

      let entry = this.entries.get(mapKey);
      if (entry !== undefined && isUsable(entry)) {
        entry.pending += 1;
        // M8: a queued/acquiring turn counts as use; the idle timer must not
        // fire while this entry is leased.
        this.clearTimer(entry);
      } else {
        entry = await this.reserveEntry(key, mapKey);
      }

      const previous = entry.busy;
      const leaseGate = gate();
      entry.gates.add(leaseGate);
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
        if (!isUsable(entry) || this.entries.get(mapKey) !== entry) continue;

        // The previous turn's process died: replace it in the same entry slot
        // before handing out this lease. `rebuildEntry` keeps the restart
        // budget (`restartsUsed`) that makes a second crash fatal.
        if (entry.crashed) {
          await this.rebuildEntry(entry);
          if (this.disposed) throw new Error("SessionPool is disposed");
          if (!isUsable(entry) || this.entries.get(mapKey) !== entry) continue;
        }

        try {
          await entry.ready;
        } catch (error) {
          throw await this.initFailure(entry, error);
        }

        if (this.disposed) throw new Error("SessionPool is disposed");
        if (!isUsable(entry) || this.entries.get(mapKey) !== entry) continue;

        acquired = true;
        entry.active += 1;
        this.touch(entry);
        return this.makeLease(entry, leaseGate);
      } finally {
        entry.pending = Math.max(0, entry.pending - 1);
        this.notifyIdle(entry);
        if (!acquired) {
          entry.gates.delete(leaseGate);
          leaseGate.open();
        }
      }
    }
  }

  async invalidateSession(sessionID: string): Promise<void> {
    // Snapshot-scoped: entries created after this loop are not touched.
    const affected: Entry[] = [];
    for (const entry of [...this.live]) {
      if (entry.key.sessionID !== sessionID) continue;
      entry.invalidated = true;
      this.clearTimer(entry);
      this.blockKey(entry);
      affected.push(entry);
    }

    await Promise.all(
      affected.map(async (entry) => {
        if ((entry.active > 0 || entry.pending > 0) && !entry.closed) {
          await this.whenIdle(entry, INVALIDATE_TIMEOUT_MS);
        }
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

  /** Pre-created clients that are not yet registered as entries. */
  get pendingCount(): number {
    return this.pendingClients.size;
  }

  private async doDispose(): Promise<void> {
    this.disposed = true;
    const entries = [...this.live];
    const pending = [...this.pendingClients];
    for (const entry of entries) {
      entry.invalidated = true;
      this.clearTimer(entry);
      this.blockKey(entry);
    }

    const closes = [
      ...entries.map((entry) => this.closeEntry(entry)),
      ...pending.map((client) => this.closePendingClient(client)),
    ];
    try {
      await withTimeout(Promise.all(closes), DISPOSE_TIMEOUT_MS, () => new Error("SessionPool.dispose timed out"));
    } catch {
      // Fall through: a hung close must not keep the pool alive.
    }

    for (const entry of [...this.live]) {
      entry.closed = true;
      this.live.delete(entry);
      this.clearTimer(entry);
      // Release any acquire still parked on this key; it re-checks `disposed`.
      this.openDrain(entry);
    }
    // A close that never settled is abandoned, but must not stay accounted as
    // a live process after `dispose()` resolves.
    for (const client of [...this.pendingClients]) {
      this.pendingClients.delete(client);
      this.pendingCloses.delete(client);
    }
  }

  /**
   * Returns a live entry for `mapKey` with one `pending` slot reserved for the
   * caller. The client factory runs before any victim is evicted (a throwing
   * factory leaves warm entries untouched); the entry itself is registered
   * only after same-key close barriers settle and capacity allows it.
   */
  private reserveEntry(key: PoolKey, mapKey: string): Promise<Entry> {
    return this.withCapacityLock(async () => {
      // Created before any eviction: if the factory throws, existing warm
      // entries must be left untouched. Reused across loop iterations.
      let client: AcpClient | undefined;
      try {
        for (;;) {
          if (this.disposed) throw new Error("SessionPool is disposed");
          if (this.failedKeys.has(mapKey)) throw new AcpFatalError();

          const blocked = this.drains.get(mapKey);
          if (blocked !== undefined) {
            await withTimeout(
              blocked,
              this.acquireTimeoutMs,
              () => new Error("SessionPool: timed out waiting for the previous process to close"),
            );
            continue;
          }

          const existing = this.entries.get(mapKey);
          if (existing !== undefined) {
            if (isUsable(existing)) {
              if (client !== undefined) void this.closePendingClient(client);
              existing.pending += 1;
              this.clearTimer(existing);
              return existing;
            }
            // Defensive: an unusable entry still in the map without a drain.
            await this.blockKey(existing);
            continue;
          }

          // `pendingClients` are already-spawned processes: count them against
          // the cap. A pending client may take the slot it just freed, so it
          // may register at `<= max` while a not-yet-created client needs `<`.
          const processCount = this.live.size + this.pendingClients.size;
          const canRegister = client !== undefined ? processCount <= this.maxProcesses : processCount < this.maxProcesses;
          if (this.entries.size < this.maxProcesses && canRegister) {
            client = this.ensurePendingClient(key, client);
            return this.createEntry(key, mapKey, client);
          }

          // Capacity is needed: create the client before evicting anything so
          // a throwing factory cannot destroy a warm victim for nothing. It is
          // created only when there is a victim to evict, not while waiting.
          const idle = this.pickVictim(true);
          if (idle !== undefined) {
            client = this.ensurePendingClient(key, client);
            const drain = this.markEvicted(idle);
            await withTimeout(drain, this.acquireTimeoutMs, () => this.capacityError());
            continue;
          }

          const busy = this.pickVictim(false);
          if (busy !== undefined) {
            client = this.ensurePendingClient(key, client);
            const drain = this.markEvicted(busy);
            await withTimeout(drain, this.acquireTimeoutMs, () => this.capacityError());
            continue;
          }

          // Everything is pending or already closing: wait for one of them.
          const wait = this.waitForAnySlot();
          if (wait === undefined) throw this.capacityError();
          await withTimeout(wait, this.acquireTimeoutMs, () => this.capacityError());
        }
      } catch (error) {
        // The factory succeeded but the entry was never registered (timeout,
        // dispose, ...): close it before the acquire fails, bounded so a wedged
        // transport cannot hold the caller. It stays tracked until close
        // settles; `dispose()` waits on the same promise.
        if (client !== undefined) {
          try {
            await withTimeout(
              this.closePendingClient(client),
              DISPOSE_TIMEOUT_MS,
              () => new Error("SessionPool: timed out closing an unregistered client"),
            );
          } catch {
            // Best effort: the close keeps running and stays tracked.
          }
        }
        throw error;
      }
    });
  }

  private createEntry(key: PoolKey, mapKey: string, client: AcpClient): Entry {
    if (this.disposed) throw new Error("SessionPool is disposed");

    // `reserveEntry` secured capacity and created the client before any
    // eviction, so registration cannot fail because of the factory and cannot
    // evict a warm entry. This method only records the entry.
    this.pendingClients.delete(client);
    const entry: Entry = {
      key: { ...key },
      mapKey,
      client,
      sessionId: "",
      ready: Promise.resolve(),
      busy: Promise.resolve(),
      lastUsed: ++this.useCounter,
      active: 0,
      // Reserved for the acquiring caller, so eviction cannot pick this entry
      // before its `acquire` reaches the mutex.
      pending: 1,
      idleWaiters: [],
      gates: new Set(),
      timer: undefined,
      restartsUsed: 0,
      crashed: false,
      failed: false,
      retired: undefined,
      invalidated: false,
      evicted: false,
      closed: false,
      closing: undefined,
      drain: undefined,
    };

    this.installCrashGuard(entry, client);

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

  /**
   * Wraps `client.prompt` so a transport death is observed where it is
   * actually visible: the in-flight prompt rejection. The pool owns the crash
   * accounting; the caller only sees `AcpRestartError`/`AcpFatalError`.
   */
  private installCrashGuard(entry: Entry, client: AcpClient): void {
    const prompt = client.prompt.bind(client);
    client.prompt = (...args: Parameters<AcpClient["prompt"]>): ReturnType<AcpClient["prompt"]> =>
      prompt(...args).catch((error: unknown) => {
        throw this.promptFailure(entry, error, args[2]?.signal);
      });
  }

  /**
   * Classifies a rejected `session/prompt`. Cancellation and ordinary ACP
   * errors are passed through untouched; a transport death spends the entry's
   * single restart or, once spent, marks the key failed for good.
   */
  private promptFailure(entry: Entry, error: unknown, signal: AbortSignal | undefined): unknown {
    if (isCancellation(error, signal)) return error;
    if (!isTransportFailure(error)) return error;
    // Teardown paths (abort/invalidate/evict/dispose) already own this entry;
    // a transport error observed there is not a crash to restart.
    if (entry.invalidated || entry.closed || entry.evicted || entry.crashed || entry.failed) return error;

    if (entry.restartsUsed === 0) {
      entry.restartsUsed = 1;
      entry.crashed = true;
      this.clearTimer(entry);
      this.retireClient(entry);
      return new AcpRestartError(undefined, { cause: error });
    }

    entry.failed = true;
    this.failedKeys.add(entry.mapKey);
    this.clearTimer(entry);
    // No third process: the dead client is closed and the slot is detached.
    void this.closeEntry(entry);
    return new AcpFatalError(undefined, { cause: error });
  }

  /**
   * Classifies a failed `initialize`/`session/new` on a freshly created entry.
   * A transport death is accounted like a mid-turn crash: the first one
   * spends the entry's restart (the next acquire rebuilds the slot; this
   * acquire still fails with the transport error, since no turn is replayed),
   * a later one marks the key failed. Any other failure closes the entry as
   * before.
   */
  private async initFailure(entry: Entry, error: unknown): Promise<unknown> {
    const owned =
      !this.disposed && isUsable(entry) && !entry.crashed && !entry.failed && this.entries.get(entry.mapKey) === entry;
    if (!owned || !isTransportFailure(error)) {
      await this.closeEntry(entry);
      return error;
    }

    this.clearTimer(entry);
    if (entry.restartsUsed === 0) {
      entry.restartsUsed = 1;
      entry.crashed = true;
      this.retireClient(entry);
      return error;
    }

    entry.failed = true;
    this.failedKeys.add(entry.mapKey);
    await this.closeEntry(entry);
    return new AcpFatalError(undefined, { cause: error });
  }

  /** Starts closing the crashed client exactly once. */
  private retireClient(entry: Entry): void {
    if (entry.retired !== undefined) return;
    const client = entry.client;
    const closing = (async () => {
      try {
        await client.close();
      } catch {
        // The replacement still needs to be created; close is best effort.
      }
    })();
    entry.retired = { client, closing };
  }

  /**
   * Replaces a crashed process in the same entry slot. The dead client is
   * closed first (one live process per key), then a fresh client + ACP session
   * is initialized. `restartsUsed` is deliberately not reset: the replacement
   * is the entry's last life.
   *
   * The replacement is spawned only if the entry is still owned by the pool
   * after the dead client finished closing; a concurrent `dispose()` /
   * `invalidateSession()` must not leave an untracked child behind. Until it
   * is adopted into the entry it is accounted for in `pendingClients`, so it
   * counts toward capacity and `dispose()` closes it.
   */
  private async rebuildEntry(entry: Entry): Promise<void> {
    const retired = entry.retired;
    entry.retired = undefined;
    if (retired !== undefined) {
      // AcpClient.close() is internally bounded (graceful kill + SIGKILL).
      await retired.closing;
    }

    if (this.disposed || entry.closed || this.entries.get(entry.mapKey) !== entry) {
      // The slot was closed while the dead process was going away: do not
      // spawn a replacement nobody will own.
      throw new Error("SessionPool: crashed entry closed while rebuilding");
    }

    const client = this.ensurePendingClient(entry.key, undefined);
    entry.client = client;
    entry.sessionId = "";
    this.installCrashGuard(entry, client);

    const ready = (async () => {
      await client.init();
      const sessionId = await client.newSession();
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new Error("ACP session/new did not return a sessionId");
      }
      entry.sessionId = sessionId;
    })();
    entry.ready = ready;
    // A queued acquire may time out while the rebuild is initializing.
    void ready.catch(() => {});

    try {
      await withTimeout(
        ready,
        this.acquireTimeoutMs,
        () => new Error("SessionPool: timed out rebuilding the crashed process"),
      );
    } catch (error) {
      if (isTransportFailure(error) && !this.disposed && !entry.closed) {
        // The replacement died during init: that is the second crash on this
        // key. Mark it failed so later acquires throw without spawning.
        entry.failed = true;
        this.failedKeys.add(entry.mapKey);
        entry.retired = { client, closing: this.closePendingClient(client) };
        try {
          await withTimeout(
            this.closeEntry(entry),
            DISPOSE_TIMEOUT_MS,
            () => new Error("SessionPool: timed out closing a failed replacement client"),
          );
        } catch {
          // Best effort: the close keeps running and stays tracked.
        }
        throw new AcpFatalError(undefined, { cause: error });
      }
      // Keep the slot marked crashed so the next acquire retries the rebuild;
      // never leave the failed replacement process running.
      entry.crashed = true;
      try {
        await withTimeout(
          this.closePendingClient(client),
          DISPOSE_TIMEOUT_MS,
          () => new Error("SessionPool: timed out closing a failed replacement client"),
        );
      } catch {
        // Best effort: the close keeps running and stays tracked.
      }
      throw error;
    }

    if (this.disposed || entry.closed || this.entries.get(entry.mapKey) !== entry) {
      try {
        await withTimeout(
          this.closePendingClient(client),
          DISPOSE_TIMEOUT_MS,
          () => new Error("SessionPool: timed out closing a discarded replacement client"),
        );
      } catch {
        // Disposal owns the accounting; the fresh process must not leak.
      }
      throw new Error("SessionPool is disposed");
    }
    // Adopted: the process is now accounted for by the live entry.
    this.pendingClients.delete(client);
    entry.crashed = false;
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
        this.notifyIdle(entry);

        if (entry.evicted) {
          void this.closeEntry(entry);
          return;
        }
        // Invalidated/closed entries must not be resurrected, and a pool that
        // is shutting down must not schedule new work.
        if (entry.invalidated || entry.closed || this.disposed) return;
        if (this.entries.get(entry.mapKey) !== entry) return;
        // A crashed entry is rebuilt by the next acquire; do not let the idle
        // reaper close it first, or the one-restart budget would reset.
        if (entry.crashed) return;

        this.touch(entry);
        this.scheduleIdle(entry);
      },
    };
  }

  /** Creates (once) and tracks a client that has not been registered yet. */
  private ensurePendingClient(key: PoolKey, current: AcpClient | undefined): AcpClient {
    if (current !== undefined) return current;
    const client = this.createClient(key);
    this.pendingClients.add(client);
    return client;
  }

  /**
   * Closes an unregistered client exactly once and drops it from accounting
   * when the close settles. `dispose()` awaits the same promise.
   */
  private closePendingClient(client: AcpClient): Promise<void> {
    const existing = this.pendingCloses.get(client);
    if (existing !== undefined) return existing;
    // Registered entries are owned by `closeEntry`; never double-close one.
    if (!this.pendingClients.has(client)) return Promise.resolve();

    const closing = (async () => {
      try {
        await client.close();
      } catch {
        // A rejecting close must not leak or fail the caller.
      } finally {
        this.pendingCloses.delete(client);
        this.pendingClients.delete(client);
      }
    })();
    this.pendingCloses.set(client, closing);
    return closing;
  }

  private pickVictim(idleOnly: boolean): Entry | undefined {
    let victim: Entry | undefined;
    for (const candidate of this.entries.values()) {
      if (candidate.evicted || candidate.closed || candidate.invalidated) continue;
      // Never evict an entry an acquire is still creating or queueing on:
      // that would make two acquires evict each other indefinitely.
      if (candidate.pending > 0) continue;
      if (idleOnly && candidate.active > 0) continue;
      if (victim === undefined || candidate.lastUsed < victim.lastUsed) victim = candidate;
    }
    return victim;
  }

  /** Marks `entry` evicted and returns the drain that settles when it closes. */
  private markEvicted(entry: Entry): Promise<void> {
    entry.evicted = true;
    this.clearTimer(entry);
    const drain = this.blockKey(entry);
    // The guard is what keeps a turn in flight from being killed early; a busy
    // victim is closed by `release()` instead.
    if (entry.active === 0) void this.closeEntry(entry);
    return drain;
  }

  private waitForAnySlot(): Promise<void> | undefined {
    const waits: Promise<void>[] = [];
    for (const entry of this.live) {
      if (entry.closed) continue;
      if (entry.drain !== undefined) {
        waits.push(entry.drain.promise);
      } else if (entry.active > 0 || entry.pending > 0) {
        waits.push(this.whenIdle(entry, Number.POSITIVE_INFINITY));
      }
    }
    if (waits.length === 0) return undefined;
    return Promise.race(waits);
  }

  private capacityError(): Error {
    return new Error(
      `SessionPool at capacity: ${this.live.size} live process(es) with maxProcesses ${this.maxProcesses}`,
    );
  }

  private scheduleIdle(entry: Entry): void {
    this.clearTimer(entry);
    if (this.idleTTLms <= 0) return;

    const timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.active > 0 || entry.pending > 0 || entry.invalidated || entry.evicted || entry.closed) return;
      if (this.entries.get(entry.mapKey) !== entry) return;
      // `closeEntry` registers the drain synchronously, so a same-key acquire
      // cannot spawn a replacement before this client is closed.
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

  /** Registers (idempotently) the close barrier for an entry's key. */
  private blockKey(entry: Entry): Promise<void> {
    if (entry.drain === undefined) {
      entry.drain = gate();
      this.drains.set(entry.mapKey, entry.drain.promise);
    }
    return entry.drain.promise;
  }

  private openDrain(entry: Entry): void {
    const drain = entry.drain;
    if (drain === undefined) return;
    if (this.drains.get(entry.mapKey) === drain.promise) this.drains.delete(entry.mapKey);
    drain.open();
  }

  /** Removes the entry from the lookup map; only `closeEntry` calls this. */
  private detach(entry: Entry): void {
    if (this.entries.get(entry.mapKey) === entry) this.entries.delete(entry.mapKey);
  }

  private touch(entry: Entry): void {
    entry.lastUsed = ++this.useCounter;
  }

  private notifyIdle(entry: Entry): void {
    if (entry.active > 0 || entry.pending > 0) return;
    const waiters = entry.idleWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  private whenIdle(entry: Entry, timeoutMs: number): Promise<void> {
    if (entry.active === 0 && entry.pending === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        const index = entry.idleWaiters.indexOf(finish);
        if (index >= 0) entry.idleWaiters.splice(index, 1);
        resolve();
      };
      const timer = Number.isFinite(timeoutMs) ? setTimeout(finish, timeoutMs) : undefined;
      timer?.unref?.();
      entry.idleWaiters.push(finish);
    });
  }

  private closeEntry(entry: Entry): Promise<void> {
    if (entry.closing !== undefined) return entry.closing;

    entry.closed = true;
    entry.invalidated = true;
    // Register the barrier before detaching: any acquire that observes the
    // missing map slot must also observe this promise and wait for close.
    this.blockKey(entry);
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
        const retired = entry.retired;
        // A crashed client is already being closed; awaiting the same promise
        // keeps the close single-shot while still bounding this close.
        if (retired !== undefined && retired.client === entry.client) await retired.closing;
        else await entry.client.close();
      } catch {
        // A rejecting close must not leak the entry or fail its caller.
      } finally {
        this.live.delete(entry);
        this.openDrain(entry);
      }
    })();
    entry.closing = closing;
    return closing;
  }

  private withCapacityLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.capacityTail;
    const slot = gate();
    this.capacityTail = previous.then(() => slot.promise);
    return previous.then(async () => {
      try {
        return await fn();
      } finally {
        slot.open();
      }
    });
  }
}

function isUsable(entry: Entry): boolean {
  return !entry.invalidated && !entry.evicted && !entry.closed;
}

/** A user cancel is not a crash, even if the transport also reports closed. */
function isCancellation(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true;
  return error instanceof Error && error.name === "AbortError";
}

/**
 * `AcpRpc` marks the errors it raises itself for a dead/closed/unwritable
 * transport (`AcpRpcError.transport`). A server-originated JSON-RPC error
 * response and a request timeout are not transport deaths even though they
 * also surface as `AcpRpcError`, so the numeric code must not be used here.
 */
function isTransportFailure(error: unknown): boolean {
  return error instanceof AcpRpcError && error.transport;
}

function sanitizeTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  // Clamp: 0/negative would otherwise mean "unbounded", which callers must
  // never get by accident.
  return Math.max(1, Math.floor(value));
}
