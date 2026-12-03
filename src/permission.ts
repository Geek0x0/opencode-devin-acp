import type { PermissionRequest } from "./types.js";

export function mapKind(_kind?: string): string {
  throw new Error("not implemented: mapKind");
}

export function toAssertInput(
  _req: PermissionRequest,
  _ctx: { sessionID: string; agent?: string },
): { sessionID: string; agent?: string; action: string; resources: string[]; metadata: Record<string, unknown> } {
  throw new Error("not implemented: toAssertInput");
}
