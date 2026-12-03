import { describe, expect, it, vi } from "vitest";
import { fromOpencodeMessages, toAcpPrompt } from "../src/prompt.js";

const MB = 1024 * 1024;

function textBlocks(blocks: unknown[]): string[] {
  return blocks
    .filter((block): block is { type: "text"; text: string } => {
      const record = block as { type?: unknown; text?: unknown };
      return record.type === "text" && typeof record.text === "string";
    })
    .map((block) => block.text);
}

function base64Length(blob: string): number {
  return Buffer.from(blob, "base64").length;
}

describe("toAcpPrompt system context", () => {
  it("prepends one text block with every system part on the first turn", () => {
    const blocks = toAcpPrompt({
      system: ["You are a coding agent.", "Never echo this context."],
      firstTurn: true,
      messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    });

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: "text" });
    const system = textBlocks(blocks)[0]!;
    expect(system.startsWith("[client system context]")).toBe(true);
    expect(system).toContain("You are a coding agent.");
    expect(system).toContain("Never echo this context.");
    expect(blocks[1]).toEqual({ type: "text", text: "hello" });
  });

  it("does not repeat the system block after the first turn", () => {
    const blocks = toAcpPrompt({
      system: ["You are a coding agent."],
      firstTurn: false,
      messages: [{ role: "user", parts: [{ type: "text", text: "again" }] }],
    });

    expect(blocks).toEqual([{ type: "text", text: "again" }]);
  });

  it("omits the system block when there are no system parts", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: true,
      messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
    });

    expect(blocks).toEqual([{ type: "text", text: "hello" }]);
  });
});

describe("toAcpPrompt text parts", () => {
  it("concatenates a message's text parts into one text block", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "user",
          parts: [
            { type: "text", text: "first" },
            { type: "text", text: "second" },
          ],
        },
      ],
    });

    expect(blocks).toEqual([{ type: "text", text: "first\nsecond" }]);
  });

  it("emits one text block per message and keeps message order", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        { role: "user", parts: [{ type: "text", text: "question" }] },
        { role: "assistant", parts: [{ type: "text", text: "answer" }] },
      ],
    });

    expect(blocks).toEqual([
      { type: "text", text: "question" },
      { type: "text", text: "answer" },
    ]);
  });
});

describe("toAcpPrompt attachments", () => {
  it("maps a text file attachment to a resource_link with a file:// URI and mimeType", () => {
    const readAttachment = vi.fn(() => {
      throw new Error("text attachments must not be read");
    });

    const blocks = toAcpPrompt(
      {
        system: [],
        firstTurn: false,
        messages: [
          {
            role: "user",
            parts: [
              {
                type: "file",
                data: new URL("file:///tmp/notes.txt"),
                mediaType: "text/plain",
                filename: "notes.txt",
              },
            ],
          },
        ],
      },
      { readAttachment },
    );

    expect(blocks).toEqual([
      { type: "resource_link", uri: "file:///tmp/notes.txt", name: "notes.txt", mimeType: "text/plain" },
    ]);
    expect(readAttachment).not.toHaveBeenCalled();
  });

  it("inlines a small image as an ACP image block", () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);

    const blocks = toAcpPrompt(
      {
        system: [],
        firstTurn: false,
        messages: [
          {
            role: "user",
            parts: [
              { type: "file", data: new URL("file:///tmp/small.png"), mediaType: "image/png", filename: "small.png" },
            ],
          },
        ],
      },
      { readAttachment: () => ({ data: bytes, mimeType: "image/png" }) },
    );

    expect(blocks).toHaveLength(1);
    const block = blocks[0] as any;
    expect(block.type).toBe("image");
    expect(block.mimeType).toBe("image/png");
    expect(base64Length(block.data)).toBe(bytes.length);
  });

  it("maps an image larger than 2MB to a resource block with base64 bytes", () => {
    const bytes = new Uint8Array(2 * MB + 1);
    bytes[0] = 0x89;

    const blocks = toAcpPrompt(
      {
        system: [],
        firstTurn: false,
        messages: [
          {
            role: "user",
            parts: [
              { type: "file", data: new URL("file:///tmp/big.png"), mediaType: "image/png", filename: "big.png" },
            ],
          },
        ],
      },
      { readAttachment: () => ({ data: bytes, mimeType: "image/png" }) },
    );

    expect(blocks).toHaveLength(1);
    const block = blocks[0] as any;
    expect(block.type).toBe("resource");
    expect(block.resource.uri).toBe("file:///tmp/big.png");
    expect(block.resource.mimeType).toBe("image/png");
    expect(typeof block.resource.blob).toBe("string");
    expect(base64Length(block.resource.blob)).toBe(bytes.length);
  });

  it("treats ArrayBuffer data as inline bytes instead of dropping the part", () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "user",
          parts: [
            {
              type: "file",
              data: bytes.buffer.slice(0) as ArrayBuffer,
              mediaType: "application/pdf",
              filename: "doc.pdf",
            },
          ],
        },
      ],
    });

    expect(blocks).toHaveLength(1);
    const block = blocks[0] as any;
    expect(block.type).toBe("resource");
    expect(block.resource.mimeType).toBe("application/pdf");
    expect(typeof block.resource.blob).toBe("string");
    expect(base64Length(block.resource.blob)).toBe(bytes.length);
  });

  it("classifies ArrayBuffer image data by mediaType exactly like Uint8Array", () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);

    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "user",
          parts: [
            { type: "file", data: bytes, mediaType: "image/png", filename: "view.png" },
            { type: "file", data: bytes.buffer.slice(0) as ArrayBuffer, mediaType: "image/png", filename: "buffer.png" },
          ],
        },
      ],
    });

    expect(blocks).toHaveLength(2);
    const [fromBytes, fromBuffer] = blocks as any[];
    expect(fromBytes.type).toBe("image");
    expect(fromBuffer.type).toBe("image");
    expect(fromBuffer.mimeType).toBe("image/png");
    expect(fromBuffer.data).toBe(fromBytes.data);
    expect(base64Length(fromBuffer.data)).toBe(bytes.length);
  });

  it("degrades to a path text block when the attachment cannot be read", () => {
    const blocks = toAcpPrompt(
      {
        system: [],
        firstTurn: false,
        messages: [
          {
            role: "user",
            parts: [
              { type: "file", data: new URL("file:///tmp/missing.pdf"), mediaType: "application/pdf", filename: "missing.pdf" },
            ],
          },
        ],
      },
      {
        readAttachment: () => {
          throw new Error("ENOENT");
        },
      },
    );

    expect(blocks).toHaveLength(1);
    const block = blocks[0] as any;
    expect(block.type).toBe("text");
    expect(block.text).toContain("/tmp/missing.pdf");
    expect(block.text).toContain("application/pdf");
  });
});

describe("toAcpPrompt tool folding", () => {
  it("folds a tool call and its result into one text block", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "assistant",
          parts: [
            { type: "tool-call", toolCallId: "t1", toolName: "read", input: { path: "/tmp/a.txt" } },
            { type: "text", text: "checking" },
          ],
        },
        {
          role: "tool",
          parts: [
            {
              type: "tool-result",
              toolCallId: "t1",
              toolName: "read",
              output: { type: "text", value: "hello" },
            },
          ],
        },
      ],
    });

    expect(textBlocks(blocks)).toContain('[tool read] {"path":"/tmp/a.txt"} → hello');
    expect(blocks.every((block: any) => block.type === "text")).toBe(true);
  });

  it("truncates folded tool text at 2000 characters with a visible marker", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "assistant",
          parts: [{ type: "tool-call", toolCallId: "t1", toolName: "bash", input: { command: "cat huge" } }],
        },
        {
          role: "tool",
          parts: [
            {
              type: "tool-result",
              toolCallId: "t1",
              toolName: "bash",
              output: { type: "text", value: "x".repeat(5000) },
            },
          ],
        },
      ],
    });

    const folded = textBlocks(blocks)[0]!;
    expect(folded.length).toBeLessThanOrEqual(2000);
    expect(folded.startsWith("[tool bash]")).toBe(true);
    expect(folded.toLowerCase()).toContain("truncated");
  });

  it("never emits raw tool parts to Devin", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "assistant",
          parts: [
            { type: "tool-call", toolCallId: "t1", toolName: "grep", input: { pattern: "x" } },
            { type: "tool-result", toolCallId: "t1", toolName: "grep", output: { type: "json", value: { hits: 2 } } },
          ],
        },
      ],
    });

    const types = blocks.map((block: any) => block.type);
    expect(types).not.toContain("tool-call");
    expect(types).not.toContain("tool-result");
    expect(textBlocks(blocks)).toContain('[tool grep] {"pattern":"x"} → {"hits":2}');
  });

  it("folds a result that arrives without a matching call", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "tool",
          parts: [
            { type: "tool-result", toolCallId: "orphan", toolName: "write", output: { type: "error-text", value: "denied" } },
          ],
        },
      ],
    });

    expect(textBlocks(blocks)).toEqual(["[tool write] → denied"]);
  });
});

describe("toAcpPrompt reasoning and unknown parts", () => {
  it("drops reasoning parts", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "assistant",
          parts: [
            { type: "reasoning", text: "secret chain of thought" },
            { type: "text", text: "visible answer" },
          ],
        },
      ],
    });

    expect(blocks).toEqual([{ type: "text", text: "visible answer" }]);
  });

  it("skips unknown part types instead of throwing", () => {
    const blocks = toAcpPrompt({
      system: [],
      firstTurn: false,
      messages: [
        {
          role: "user",
          parts: [{ type: "source", url: "https://example.com" }, { type: "text", text: "kept" }],
        },
      ],
    });

    expect(blocks).toEqual([{ type: "text", text: "kept" }]);
  });
});

describe("fromOpencodeMessages media", () => {
  it("turns ref and payload-less media into visible placeholders", () => {
    const parts = fromOpencodeMessages([
      {
        role: "user",
        content: [
          { type: "media", media: { source: { type: "ref", provider: "p", id: "file-42" }, mediaType: "image/png" } },
          { type: "media", filename: "clip.wav", media: { source: { type: "bytes", mediaType: "audio/wav" } } },
        ],
      },
    ]);

    expect(textBlocks(toAcpPrompt({ system: [], messages: parts, firstTurn: false }))).toEqual([
      "[attachment ref file-42] (image/png)",
      "[attachment clip.wav] (audio/wav)",
    ]);
  });
});
