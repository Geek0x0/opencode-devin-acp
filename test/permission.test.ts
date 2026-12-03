import { describe, expect, it, vi } from "vitest";
import { createPermissionHandler, mapKind, toAssertInput, type PermissionAsserter } from "../src/permission.js";
import type { PermissionRequest } from "../src/types.js";

const ALLOW = { optionId: "allow_once", name: "Allow", kind: "allow_once" };
const ALLOW_SESSION = {
  optionId: "allow_session",
  name: "Yes, allow edits in /tmp/x (this session)",
  kind: "allow_always",
};
const REJECT = { optionId: "reject_once", name: "Reject", kind: "reject_once" };

function makeRequest(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    sessionId: "acp-session-1",
    toolCall: { toolCallId: "toolu_1" },
    options: [ALLOW, ALLOW_SESSION, REJECT],
    ...overrides,
  };
}

describe("mapKind", () => {
  it("maps the built-in acp kinds onto opencode action names", () => {
    expect(mapKind("edit")).toBe("edit");
    expect(mapKind("read")).toBe("read");
    expect(mapKind("execute")).toBe("bash");
  });

  it("namespaces unknown and missing kinds", () => {
    expect(mapKind(undefined)).toBe("devin.tool");
    expect(mapKind("web")).toBe("devin.web");
  });

  it("maps a permissionRule when kind is absent", () => {
    expect(mapKind(undefined, "Write(/tmp/x)")).toBe("edit");
    expect(mapKind(undefined, "Exec(cat)")).toBe("bash");
    expect(mapKind(undefined, "Read(/tmp/x)")).toBe("read");
  });

  it("namespaces an unknown permissionRule by its first word", () => {
    expect(mapKind(undefined, "Search(needle)")).toBe("devin.search");
    expect(mapKind(undefined, "weird rule")).toBe("devin.weird");
  });

  it("prefers kind over permissionRule", () => {
    expect(mapKind("read", "Write(/tmp/x)")).toBe("read");
    expect(mapKind("execute", "Read(/tmp/x)")).toBe("bash");
  });
});

describe("toAssertInput", () => {
  it("prefers rawInput.path and carries opencode session/agent plus metadata", () => {
    const req = makeRequest({
      toolCall: {
        toolCallId: "toolu_1",
        title: "Edit file",
        kind: "edit",
        rawInput: { path: "/tmp/x", file: "/tmp/y", dir: "/tmp/z", command: "cat" },
        permissionRule: "Write(/tmp/rule)",
      },
    });

    expect(toAssertInput(req, { sessionID: "ses_1", agent: "build" })).toEqual({
      sessionID: "ses_1",
      agent: "build",
      action: "edit",
      resources: ["/tmp/x"],
      metadata: {
        title: "Edit file",
        kind: "edit",
        permissionRule: "Write(/tmp/rule)",
        acpSessionId: "acp-session-1",
        optionIds: ["allow_once", "allow_session", "reject_once"],
      },
    });
  });

  it("falls back through rawInput.file, dir, command", () => {
    const base = { toolCallId: "toolu_1" };
    const ctx = { sessionID: "ses_1" };

    expect(toAssertInput(makeRequest({ toolCall: { ...base, rawInput: { file: "/tmp/f" } } }), ctx).resources).toEqual([
      "/tmp/f",
    ]);
    expect(toAssertInput(makeRequest({ toolCall: { ...base, rawInput: { dir: "/tmp/d" } } }), ctx).resources).toEqual([
      "/tmp/d",
    ]);
    expect(toAssertInput(makeRequest({ toolCall: { ...base, rawInput: { command: "cat" } } }), ctx).resources).toEqual([
      "cat",
    ]);
  });

  it("uses rawInput.file_path (measured Devin write shape) before the permissionRule directory", () => {
    const req = makeRequest({
      toolCall: {
        toolCallId: "toolu_1",
        rawInput: { file_path: "/tmp/stage0/x.txt", content: "hello" },
        permissionRule: "Write(/tmp/stage0)",
      },
    });

    expect(toAssertInput(req, { sessionID: "ses_1" }).resources).toEqual(["/tmp/stage0/x.txt"]);
  });

  it("falls back to the path inside permissionRule", () => {
    const req = makeRequest({
      toolCall: { toolCallId: "toolu_1", permissionRule: "Write(/tmp/x)" },
    });

    expect(toAssertInput(req, { sessionID: "ses_1" }).resources).toEqual(["/tmp/x"]);
    expect(
      toAssertInput(makeRequest({ toolCall: { toolCallId: "toolu_1", permissionRule: "Exec(cat /tmp/x)" } }), {
        sessionID: "ses_1",
      }).resources,
    ).toEqual(["cat /tmp/x"]);
  });

  it("falls back to title and then the acp sessionId", () => {
    const ctx = { sessionID: "ses_1" };

    expect(
      toAssertInput(makeRequest({ toolCall: { toolCallId: "toolu_1", title: "Do a thing" } }), ctx).resources,
    ).toEqual(["Do a thing"]);
    expect(toAssertInput(makeRequest(), ctx).resources).toEqual(["acp-session-1"]);
  });

  it("omits agent and optional metadata when absent", () => {
    const input = toAssertInput(makeRequest(), { sessionID: "ses_1" });

    expect(input.agent).toBeUndefined();
    expect(input.action).toBe("devin.tool");
    expect(input.metadata).toEqual({
      acpSessionId: "acp-session-1",
      optionIds: ["allow_once", "allow_session", "reject_once"],
    });
  });
});

describe("createPermissionHandler", () => {
  it("allows with the allow_once option after assert resolves", async () => {
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {});
    const log = vi.fn();
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log });

    await expect(handler(makeRequest())).resolves.toEqual({ outcome: "selected", optionId: "allow_once" });
    expect(assert).toHaveBeenCalledWith({
      sessionID: "ses_1",
      action: "devin.tool",
      resources: ["acp-session-1"],
      metadata: { acpSessionId: "acp-session-1", optionIds: ["allow_once", "allow_session", "reject_once"] },
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("rejects with reject_once when assert throws Tool.Error, logging the reason", async () => {
    const error = Object.assign(new Error("user rejected the tool call"), { _tag: "Tool.Error" });
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {
      throw error;
    });
    const log = vi.fn();
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log });

    await expect(handler(makeRequest())).resolves.toEqual({ outcome: "selected", optionId: "reject_once" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain("user rejected the tool call");
  });

  it("rejects with reject_once when assert throws a plain error, logging the reason", async () => {
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {
      throw new Error("step aborted");
    });
    const log = vi.fn();
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log });

    await expect(handler(makeRequest())).resolves.toEqual({ outcome: "selected", optionId: "reject_once" });
    expect(log.mock.calls[0]?.[0]).toContain("step aborted");
  });

  it("cancels when no allow_once option is offered, without prompting", async () => {
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {});
    const log = vi.fn();
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log });

    const req = makeRequest({ options: [ALLOW_SESSION, REJECT] });
    await expect(handler(req)).resolves.toEqual({ outcome: "cancelled" });
    expect(assert).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("cancels when assert denies and no reject option is offered", async () => {
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {
      throw new Error("denied");
    });
    const log = vi.fn();
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log });

    await expect(handler(makeRequest({ options: [ALLOW] }))).resolves.toEqual({ outcome: "cancelled" });
    // The denial reason and the missing reject option are both logged.
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]?.[0]).toContain("denied");
  });

  it("answers the offered option's id, not its kind", async () => {
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {});
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log: () => {} });

    await expect(
      handler(makeRequest({ options: [{ optionId: "opt-7", name: "Allow", kind: "allow_once" }, REJECT] })),
    ).resolves.toEqual({ outcome: "selected", optionId: "opt-7" });
  });

  it("cancels and logs when request enrichment throws", async () => {
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {});
    const log = vi.fn();
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log });
    const rawInput = new Proxy(
      {},
      {
        get() {
          throw new Error("bad raw input");
        },
      },
    );

    await expect(handler(makeRequest({ toolCall: { toolCallId: "toolu_1", rawInput } }))).resolves.toEqual({
      outcome: "cancelled",
    });
    expect(assert).not.toHaveBeenCalled();
    expect(log.mock.calls[0]?.[0]).toContain("bad raw input");
  });

  it("finds options by optionId when the kind is missing", async () => {
    const assert = vi.fn<PermissionAsserter["assert"]>(async () => {});
    const handler = createPermissionHandler({ assert }, { sessionID: "ses_1", log: () => {} });

    await expect(
      handler(
        makeRequest({
          options: [
            { optionId: "allow_once", name: "Allow", kind: "" },
            { optionId: "reject_once", name: "Reject", kind: "" },
          ],
        }),
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "allow_once" });
  });
});
