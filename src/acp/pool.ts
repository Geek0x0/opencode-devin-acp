import type { AcpClient } from "./client.js";
import type { PoolKey } from "../types.js";

export type Lease = {
  readonly key: PoolKey;
  readonly client: AcpClient;
  readonly sessionId: string;
  release(): void;
};

export class SessionPool {
  constructor(_opts: {
    createClient(k: PoolKey): AcpClient;
    maxProcesses: number;
    idleTTLms: number;
    acquireTimeoutMs?: number;
  }) {}

  async acquire(_k: PoolKey): Promise<Lease> {
    throw new Error("not implemented: SessionPool.acquire");
  }

  async invalidateSession(_sessionID: string): Promise<void> {
    throw new Error("not implemented: SessionPool.invalidateSession");
  }

  async dispose(): Promise<void> {
    throw new Error("not implemented: SessionPool.dispose");
  }

  get liveCount(): number {
    throw new Error("not implemented: SessionPool.liveCount");
  }
}
