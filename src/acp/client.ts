import type { AcpRpc } from "./rpc.js";
import type { AcpStopReason, AcpUpdate, DevinSettings, PermissionOutcome, PermissionRequest } from "../types.js";

export class AcpClient {
  constructor(_rpc: AcpRpc, _cfg: { cwd: string }) {}

  async init(): Promise<void> {
    throw new Error("not implemented: AcpClient.init");
  }

  async newSession(_opts?: { mode?: DevinSettings["sessionMode"] }): Promise<string> {
    throw new Error("not implemented: AcpClient.newSession");
  }

  async prompt(
    _sessionId: string,
    _blocks: unknown[],
    _opts: { signal?: AbortSignal; onUpdate(u: AcpUpdate): void },
  ): Promise<AcpStopReason> {
    throw new Error("not implemented: AcpClient.prompt");
  }

  async cancel(_sessionId: string): Promise<void> {
    throw new Error("not implemented: AcpClient.cancel");
  }

  setPermissionHandler(_fn: (r: PermissionRequest) => Promise<PermissionOutcome>): void {
    throw new Error("not implemented: AcpClient.setPermissionHandler");
  }

  setReadFileHandler(_fn: (path: string) => Promise<string>): void {
    throw new Error("not implemented: AcpClient.setReadFileHandler");
  }

  async close(): Promise<void> {
    throw new Error("not implemented: AcpClient.close");
  }
}
