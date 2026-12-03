#!/usr/bin/env node
/**
 * Stage-0 ACP probe (throwaway, no project dependencies).
 *
 * Speaks JSON-RPC 2.0 to `devin acp` over stdio and records the real protocol shapes
 * needed by the Devin provider plugin:
 *
 *   - framing (newline-delimited vs Content-Length)
 *   - initialize / session/new / session/prompt request+response JSON
 *   - which `session/update` variants Devin emits (agent_message_chunk,
 *     agent_thought_chunk, plan, tool_call, tool_call_update, ...)
 *   - the `session/request_permission` shape and reject_once behaviour
 *   - 5 cold (fresh process) and 5 warm (same process) initialize/session-new timings
 *
 * Run:
 *   node --experimental-strip-types scripts/stage0-acp.ts capture --out /tmp/stage0-capture.json
 *   node --experimental-strip-types scripts/stage0-acp.ts timings --out /tmp/stage0-timings.json
 *   node --experimental-strip-types scripts/stage0-acp.ts reject  --out /tmp/stage0-reject.json
 *   node --experimental-strip-types scripts/stage0-acp.ts plan    --out /tmp/stage0-plan.json
 *   node --experimental-strip-types scripts/stage0-acp.ts all     --out /tmp/stage0-all.json
 *
 * Timeouts: `STAGE0_TIMEOUT_MS` (default 180000) for normal requests,
 * `STAGE0_PLAN_TIMEOUT_MS` (default 90000) for the plan-mode turn.
 *
 * Assertions: after writing the raw capture, the probe throws (non-zero exit) when a
 * measured outcome the findings depend on is wrong: framing not newline, allow-path file
 * missing, reject-path file present, reject follow-up turn not `end_turn`, process dead
 * after the turn. Negative findings (`plan`/`agent_thought_chunk` emission) stay recorded
 * booleans and are never asserted.
 *
 * Permission requests are always answered programmatically (allow_once or reject_once),
 * never interactively.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
};

type Captured = {
  at: number;
  direction: "client->server" | "server->client";
  message: JsonRpcMessage;
};

type PermissionResponse =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

type PromptOutcome = {
  text: string;
  stopReason: unknown;
  durationMs: number;
  request: JsonRpcMessage | null;
  response: JsonRpcMessage | null;
  updates: any[];
  permissionRequests: any[];
  updateTypes: Record<string, number>;
  error?: unknown;
};

const CWD = process.env.STAGE0_ACP_CWD ?? "/tmp/stage0/acptest";
const BIN = process.env.DEVIN_BIN ?? "devin";
const REQUEST_TIMEOUT_MS = Number(process.env.STAGE0_TIMEOUT_MS ?? 180_000);
const PLAN_TIMEOUT_MS = Number(process.env.STAGE0_PLAN_TIMEOUT_MS ?? 90_000);

class AcpProbe {
  readonly label: string;
  private child: ChildProcessWithoutNullStreams;
  private started: number;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; method: string }>();
  private permissionHandler: (params: any) => PermissionResponse = () => ({
    outcome: { outcome: "cancelled" },
  });
  private stderrTail = "";
  readonly captured: Captured[] = [];
  readonly notifications: JsonRpcMessage[] = [];
  framing: "unknown" | "newline" | "content-length" = "unknown";
  firstByteMs = 0;
  exit: { code: number | null; signal: string | null; at: number } | undefined;

  constructor(label: string, args: string[]) {
    this.label = label;
    const started = performance.now();
    this.started = started;
    this.child = spawn(BIN, args, { cwd: CWD, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    this.child.on("exit", (code, signal) => {
      this.exit = { code, signal, at: Math.round(performance.now() - started) };
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk, started));
  }

  get pid() {
    return this.child.pid;
  }

  private onData(chunk: string, started: number) {
    if (this.firstByteMs === 0) this.firstByteMs = performance.now() - started;
    if (this.framing === "unknown") {
      this.framing = chunk.startsWith("Content-Length:") ? "content-length" : "newline";
    }
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      this.captured.push({ at: Math.round(performance.now() - started), direction: "server->client", message });
      this.dispatch(message);
    }
  }

  private dispatch(message: JsonRpcMessage) {
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const id = typeof message.id === "number" ? message.id : undefined;
      const waiter = id === undefined ? undefined : this.pending.get(id);
      if (waiter) {
        this.pending.delete(id!);
        message.error ? waiter.reject(new Error(`${waiter.method}: ${JSON.stringify(message.error)}`)) : waiter.resolve(message.result);
      }
      return;
    }
    if (message.method === "session/request_permission" && message.id !== undefined) {
      const response = this.permissionHandler(message.params);
      this.send({ jsonrpc: "2.0", id: message.id, result: response });
      return;
    }
    if (message.method) this.notifications.push(message);
  }

  setPermissionHandler(fn: (params: any) => PermissionResponse) {
    this.permissionHandler = fn;
  }

  private send(message: JsonRpcMessage) {
    this.captured.push({ at: Math.round(performance.now() - this.started), direction: "client->server", message });
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  request(method: string, params: any, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
    const id = this.nextId++;
    const promise = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label}: ${method} timed out after ${timeoutMs}ms (stderr: ${this.stderrTail.slice(-800)})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        method,
      });
    });
    this.send({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  async initialize() {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "stage0-probe", version: "0.1.0" },
    });
  }

  async newSession(cwd = CWD) {
    return this.request("session/new", { cwd, mcpServers: [] });
  }

  setConfigOption(sessionId: string, configId: string, value: string) {
    return this.request("session/set_config_option", { sessionId, configId, value });
  }

  async prompt(sessionId: string, text: string, label = text.slice(0, 40), timeoutMs = REQUEST_TIMEOUT_MS): Promise<PromptOutcome> {
    const startIndex = this.notifications.length;
    const permissionStart = this.captured.length;
    const started = performance.now();
    let stopReason: unknown;
    let error: unknown;
    try {
      const result = await this.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, timeoutMs);
      stopReason = result?.stopReason;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : cause;
    }
    const durationMs = Math.round(performance.now() - started);
    const updates = this.notifications
      .slice(startIndex)
      .filter((message) => message.method === "session/update")
      .map((message) => message.params?.update)
      .filter(Boolean);
    const permissionRequests = this.captured
      .slice(permissionStart)
      .filter((entry) => entry.message.method === "session/request_permission")
      .map((entry) => entry.message.params);
    const updateTypes: Record<string, number> = {};
    for (const update of updates) updateTypes[update.sessionUpdate] = (updateTypes[update.sessionUpdate] ?? 0) + 1;
    const request = [...this.captured].reverse().find(
      (entry) => entry.direction === "client->server" && entry.message.method === "session/prompt",
    );
    const response = request
      ? this.captured.find((entry) => entry.direction === "server->client" && entry.message.id === request.message.id)
      : undefined;
    return {
      text: label,
      stopReason,
      durationMs,
      request: request?.message ?? null,
      response: response?.message ?? null,
      updates,
      permissionRequests,
      updateTypes,
      error,
    };
  }

  async close() {
    try {
      this.child.stdin.end();
    } catch {}
    await new Promise<void>((resolve) => {
      if (this.exit) return resolve();
      const timer = setTimeout(() => {
        this.child.kill("SIGTERM");
        resolve();
      }, 3000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  stderr() {
    return this.stderrTail;
  }
}

function writeJson(path: string | undefined, value: unknown) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function compact(updates: any[], limit = 12) {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const update of updates) {
    const type = update.sessionUpdate;
    if (seen.has(type) && ["agent_message_chunk", "agent_thought_chunk"].includes(type)) continue;
    seen.add(type);
    out.push(update);
    if (out.length >= limit) break;
  }
  return out;
}

async function capture(full: Record<string, any>) {
  const probe = new AcpProbe("capture", ["--process-model", "in-process", "--permission-mode", "normal", "acp"]);
  full.capture = { framing: probe.framing, pid: probe.pid };

  const initialize = await probe.initialize();
  const initMessage = probe.captured.find((entry) => entry.direction === "client->server" && entry.message.method === "initialize");
  const initResponse = probe.captured.find((entry) => entry.direction === "server->client" && entry.message.id === initMessage?.message.id);
  full.initialize = { request: initMessage?.message ?? null, response: initResponse?.message ?? null, result: initialize };
  const firstServer = probe.captured.find((entry) => entry.direction === "server->client");
  full.capture.firstServerMessage = firstServer
    ? { atMs: firstServer.at, method: firstServer.message.method ?? null, hasId: firstServer.message.id !== undefined }
    : null;

  const sessionStart = performance.now();
  const session = await probe.newSession();
  const newSessionRequest = probe.captured.find((entry) => entry.direction === "client->server" && entry.message.method === "session/new");
  const newSessionResponse = probe.captured.find((entry) => entry.direction === "server->client" && entry.message.id === newSessionRequest?.message.id);
  full.sessionNew = {
    request: newSessionRequest?.message ?? null,
    response: newSessionResponse?.message ?? null,
    result: session,
    durationMs: Math.round(performance.now() - sessionStart),
  };
  const sessionId = session.sessionId;

  // Session mode is an ACP-level setting separate from `--permission-mode`; new sessions start in
  // "accept-edits" (writes auto-approved). Ask mode makes Devin request permission before writes.
  const setModeStart = probe.captured.length;
  let setModeResult: unknown;
  try {
    setModeResult = await probe.setConfigOption(sessionId, "mode", "ask");
  } catch (cause) {
    setModeResult = { error: cause instanceof Error ? cause.message : String(cause) };
  }
  full.setModeAsk = {
    request:
      probe.captured
        .slice(setModeStart)
        .find((entry) => entry.direction === "client->server" && entry.message.method === "session/set_config_option")?.message ?? null,
    response:
      probe.captured
        .slice(setModeStart)
        .filter((entry) => entry.direction === "server->client")
        .map((entry) => entry.message)
        .find((message) => message.id !== undefined) ?? null,
    result: setModeResult,
  };

  // A read-only turn: does Devin emit thought chunks / plan without tools?
  const read = await probe.prompt(sessionId, "Think step by step, then answer with one short sentence: what is 2 + 2? Do not use any tools.", "read-only");
  full.readOnlyPrompt = { ...read, updates: compact(read.updates) };

  // A planning + tool turn: asks for a plan and a file write, capturing tool_call + permission.
  // accept-edits auto-approves workspace writes but asks for writes outside the ACP cwd, so the
  // probe writes to /tmp/stage0 (outside /tmp/stage0/acptest) to force a permission request.
  let setModeBack: unknown;
  try {
    setModeBack = await probe.setConfigOption(sessionId, "mode", "accept-edits");
  } catch (cause) {
    setModeBack = { error: cause instanceof Error ? cause.message : String(cause) };
  }
  full.setModeAcceptEdits = setModeBack;
  probe.setPermissionHandler((params) => {
    full.permissionRequest = params;
    const options: any[] = params?.options ?? [];
    const allow = options.find((option) => option.kind === "allow_once") ?? options.find((option) => String(option.optionId).includes("allow"));
    return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } };
  });
  const target = "/tmp/stage0/stage0-allow.txt";
  try {
    if (existsSync(target)) {
      const { unlinkSync } = await import("node:fs");
      unlinkSync(target);
    }
  } catch {}
  const write = await probe.prompt(
    sessionId,
    `First list a 3-step plan, then create the file ${target} containing exactly "hello" using your file write tool. Do not use the shell.`,
    "plan+write(allow_once)",
  );
  full.writePrompt = { ...write, updates: compact(write.updates) };
  full.writePrompt.fileExists = existsSync(target);
  full.updateTypes = { ...read.updateTypes };
  for (const [type, count] of Object.entries(write.updateTypes)) {
    full.updateTypes[type] = (full.updateTypes[type] ?? 0) + count;
  }
  full.observedUpdateTypes = Object.keys(full.updateTypes).sort();
  full.emittedAgentThoughtChunk = Boolean(full.updateTypes.agent_thought_chunk);
  full.emittedPlan = Boolean(full.updateTypes.plan);
  full.sawPermissionRequest = Boolean(full.permissionRequest);
  full.stderrTail = probe.stderr();
  await probe.close();
  full.capture.framing = probe.framing;
  full.capture.firstByteMs = Math.round(probe.firstByteMs);
  full.capture.exit = probe.exit ?? null;
  return full;
}

async function planMode(full: Record<string, any>) {
  const probe = new AcpProbe("plan", ["--process-model", "in-process", "--permission-mode", "normal", "acp"]);
  await probe.initialize();
  const session = await probe.newSession();
  const sessionId = session.sessionId;
  let setModeResult: unknown;
  try {
    setModeResult = await probe.setConfigOption(sessionId, "mode", "plan");
  } catch (cause) {
    setModeResult = { error: cause instanceof Error ? cause.message : String(cause) };
  }
  const result = await probe.prompt(
    sessionId,
    "Write a plan with three steps for adding a README to this project. Do not execute anything and do not modify files.",
    "plan-only",
    PLAN_TIMEOUT_MS,
  );
  full.planMode = {
    framing: probe.framing,
    setMode: setModeResult,
    stopReason: result.stopReason ?? null,
    durationMs: result.durationMs,
    error: result.error ?? null,
    updateTypes: result.updateTypes,
    // Negative finding: recorded, deliberately not asserted.
    emittedPlanUpdate: Boolean(result.updateTypes.plan),
    emittedAgentThoughtChunk: Boolean(result.updateTypes.agent_thought_chunk),
    updates: compact(result.updates, 20),
  };
  full.planMode.stderrTail = probe.stderr();
  await probe.close();
  full.planMode.exit = probe.exit ?? null;
  return full;
}

async function timings(full: Record<string, any>) {
  const cold: any[] = [];
  for (let i = 0; i < 5; i++) {
    const probe = new AcpProbe(`cold-${i}`, ["--process-model", "in-process", "--permission-mode", "normal", "acp"]);
    const spawnStart = performance.now();
    await probe.initialize();
    const initMs = performance.now() - spawnStart;
    await probe.newSession();
    const sessionMs = performance.now() - spawnStart;
    cold.push({
      run: i + 1,
      firstByteMs: Math.round(probe.firstByteMs),
      initializeMs: Math.round(initMs),
      initializeAndSessionNewMs: Math.round(sessionMs),
      pid: probe.pid,
    });
    await probe.close();
  }

  const warm = new AcpProbe("warm", ["--process-model", "in-process", "--permission-mode", "normal", "acp"]);
  const warmStart = performance.now();
  await warm.initialize();
  const warmInitMs = performance.now() - warmStart;
  const sessions: any[] = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    await warm.newSession();
    sessions.push(Math.round(performance.now() - started));
  }
  await warm.close();

  const avg = (values: number[]) => Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10;
  full.timings = {
    processModel: "in-process",
    cold,
    coldAveragesMs: {
      firstByte: avg(cold.map((run) => run.firstByteMs)),
      initialize: avg(cold.map((run) => run.initializeMs)),
      initializeAndSessionNew: avg(cold.map((run) => run.initializeAndSessionNewMs)),
    },
    warm: { initializeMs: Math.round(warmInitMs), sessionNewMs: sessions, sessionNewAverageMs: avg(sessions) },
  };
  return full;
}

async function reject(full: Record<string, any>) {
  const probe = new AcpProbe("reject", ["--process-model", "in-process", "--permission-mode", "normal", "acp"]);
  const init = await probe.initialize();
  const session = await probe.newSession();
  const sessionId = session.sessionId;
  const target = "/tmp/stage0/stage0-reject.txt";
  let setModeResult: unknown;
  try {
    setModeResult = await probe.setConfigOption(sessionId, "mode", "accept-edits");
  } catch (cause) {
    setModeResult = { error: cause instanceof Error ? cause.message : String(cause) };
  }
  full.setModeAcceptEdits = setModeResult;
  try {
    if (existsSync(target)) {
      const { unlinkSync } = await import("node:fs");
      unlinkSync(target);
    }
  } catch {}

  probe.setPermissionHandler((params) => {
    full.permissionRequest = params;
    const options: any[] = params?.options ?? [];
    const reject = options.find((option) => option.kind === "reject_once") ?? options.find((option) => String(option.optionId).includes("reject"));
    full.rejectOption = reject ?? null;
    return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
  });

  const prompt = await probe.prompt(
    sessionId,
    `Use your file write tool to create the file ${target} containing exactly "hello". Do not use the shell.`,
    "write(reject_once)",
  );
  full.prompt = { ...prompt, updates: compact(prompt.updates, 20) };
  full.fileExistsAfterReject = existsSync(target);
  full.optionKinds = (full.permissionRequest?.options ?? []).map((option: any) => ({ optionId: option.optionId, name: option.name, kind: option.kind }));
  full.rejectAnswer = full.rejectOption ?? null;

  // Is the session still usable after the reject? Ask for a plain answer.
  const followUp = await probe.prompt(sessionId, "Reply with the single word: alive.", "follow-up");
  full.followUp = { ...followUp, updates: compact(followUp.updates) };
  full.processAliveAfterTurn = probe.exit === undefined;
  full.capturedNotificationTypes = Object.keys(
    probe.notifications.reduce<Record<string, number>>((types, message) => {
      types[String(message.method)] = (types[String(message.method)] ?? 0) + 1;
      return types;
    }, {}),
  ).sort();
  full.initializeResult = init;
  full.stderrTail = probe.stderr();
  await probe.close();
  full.exit = probe.exit ?? null;
  return full;
}

function verify(full: Record<string, any>): string[] {
  const failures: string[] = [];
  const check = (ok: boolean, message: string) => {
    if (!ok) failures.push(message);
  };
  const ran = (name: string) => full.mode === "all" || full.mode === name;

  if (ran("capture")) {
    check(full.capture?.framing === "newline", `ACP framing was ${full.capture?.framing}, expected newline-delimited JSON`);
    check(full.sawPermissionRequest === true, "no session/request_permission observed for the out-of-cwd write");
    check(full.writePrompt?.fileExists === true, "allow_once path did not create /tmp/stage0/stage0-allow.txt");
    check(full.writePrompt?.stopReason === "end_turn", `allow turn stopReason was ${full.writePrompt?.stopReason}, expected end_turn`);
  }
  if (ran("reject")) {
    check(
      Array.isArray(full.permissionRequest?.options) && full.permissionRequest.options.some((option: any) => option.kind === "reject_once"),
      "permission request had no reject_once option",
    );
    check(full.fileExistsAfterReject === false, "reject_once path created /tmp/stage0/stage0-reject.txt");
    check(full.prompt?.stopReason === "end_turn", `reject turn stopReason was ${full.prompt?.stopReason}, expected end_turn`);
    check(full.followUp?.stopReason === "end_turn", `reject follow-up stopReason was ${full.followUp?.stopReason}, expected end_turn`);
    check(full.processAliveAfterTurn === true, "devin acp process exited before the reject turn and follow-up finished");
  }
  return failures;
}

async function main() {
  const mode = process.argv[2] ?? "all";
  const outIndex = process.argv.indexOf("--out");
  const out = outIndex >= 0 ? process.argv[outIndex + 1] : undefined;
  const full: Record<string, any> = { mode, startedAt: new Date().toISOString(), node: process.version, cwd: CWD };
  if (mode === "capture" || mode === "all") await capture(full);
  if (mode === "timings" || mode === "all") await timings(full);
  if (mode === "reject" || mode === "all") await reject(full);
  if (mode === "plan" || mode === "all") await planMode(full);
  full.finishedAt = new Date().toISOString();
  console.log(JSON.stringify(full, null, 2));
  writeJson(out, full);
  const failures = verify(full);
  if (failures.length > 0) {
    console.error(`stage0 assertions failed (${failures.length}):\n- ${failures.join("\n- ")}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
