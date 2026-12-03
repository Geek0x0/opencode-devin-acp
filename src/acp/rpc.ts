import type { ChildProcessWithoutNullStreams } from "node:child_process";

export class AcpRpc {
  constructor(_opts: { spawn: () => ChildProcessWithoutNullStreams; requestTimeoutMs?: number }) {}

  start(): void {
    throw new Error("not implemented: AcpRpc.start");
  }

  async request<T>(
    _method: string,
    _params: unknown,
    _opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    throw new Error("not implemented: AcpRpc.request");
  }

  notify(_method: string, _params: unknown): void {
    throw new Error("not implemented: AcpRpc.notify");
  }

  onNotification(_fn: (method: string, params: unknown) => void): void {
    throw new Error("not implemented: AcpRpc.onNotification");
  }

  onRequest(_fn: (method: string, params: unknown) => Promise<unknown>): void {
    throw new Error("not implemented: AcpRpc.onRequest");
  }

  async close(): Promise<void> {
    throw new Error("not implemented: AcpRpc.close");
  }
}
