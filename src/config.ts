import type { DevinSettings } from "./types.js";

/**
 * Fallback model id used when the catalog is empty (spec §13.17). `DEVIN_MODEL`
 * overrides it; the value is not part of `DevinSettings` (locked type), so it
 * is resolved separately and handed to provider registration.
 */
export const DEFAULT_MODEL_ID = "default";

const DEFAULT_BINARY = "devin";
const DEFAULT_PERMISSION_MODE: DevinSettings["permissionMode"] = "normal";
const DEFAULT_SESSION_MODE: DevinSettings["sessionMode"] = "accept-edits";
const DEFAULT_PROCESS_MODEL: DevinSettings["processModel"] = "in-process";
const DEFAULT_MODELS_TTL_MS = 86_400_000;
const DEFAULT_MAX_PROCESSES = 8;
const DEFAULT_IDLE_TTL_MS = 1_800_000;
/** Node clamps timer delays above this to 1 ms (and warns). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

const PERMISSION_MODES: readonly DevinSettings["permissionMode"][] = [
  "normal",
  "accept-edits",
  "smart",
  "dangerous",
  "autonomous",
];
const SESSION_MODES: readonly DevinSettings["sessionMode"][] = ["accept-edits", "smart", "ask", "plan", "bypass"];
const PROCESS_MODELS: readonly DevinSettings["processModel"][] = ["in-process", "daemon"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function enumSetting<T extends string>(
  source: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = source[key];
  if (value === undefined) return fallback;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  console.warn(`[devin] invalid ${key} ${String(value)}; using "${fallback}"`);
  return fallback;
}

function booleanSetting(source: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = source[key];
  return typeof value === "boolean" ? value : fallback;
}

function positiveNumberSetting(source: Record<string, unknown>, key: string, fallback: number): number {
  const value = source[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(value, MAX_TIMER_DELAY_MS);
}

/**
 * Missing or non-numeric values fall back to the default. Finite values at or
 * below zero, and non-finite numbers, clamp to one process; positive values
 * are floored and clamped to at least one.
 */
function maxProcessesSetting(source: Record<string, unknown>): number {
  const value = source["maxProcesses"];
  if (typeof value !== "number") return DEFAULT_MAX_PROCESSES;
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.max(1, Math.floor(value));
}

function stringArraySetting(source: Record<string, unknown>, key: string): string[] {
  const value = source[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Pure settings resolution for the `devin` provider (spec §8).
 *
 * Defaults come from spec §8 plus `sessionMode: "accept-edits"` (spec §15.2).
 * `DEVIN_BIN` wins over `raw.binary`. Unknown keys are ignored. Invalid enum
 * values fall back to the documented default and log a warning. Neither
 * `raw` nor `env` is mutated.
 */
export function resolveSettings(raw: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): DevinSettings {
  const source = isRecord(raw) ? raw : {};

  return {
    binary: nonEmptyString(env.DEVIN_BIN) ?? nonEmptyString(source.binary) ?? DEFAULT_BINARY,
    permissionMode: enumSetting(source, "permissionMode", PERMISSION_MODES, DEFAULT_PERMISSION_MODE),
    sessionMode: enumSetting(source, "sessionMode", SESSION_MODES, DEFAULT_SESSION_MODE),
    sandbox: booleanSetting(source, "sandbox", false),
    processModel: enumSetting(source, "processModel", PROCESS_MODELS, DEFAULT_PROCESS_MODEL),
    modelsTTLms: positiveNumberSetting(source, "modelsTTLms", DEFAULT_MODELS_TTL_MS),
    maxProcesses: maxProcessesSetting(source),
    idleTTLms: positiveNumberSetting(source, "idleTTLms", DEFAULT_IDLE_TTL_MS),
    extraArgs: stringArraySetting(source, "extraArgs"),
    cloud: booleanSetting(source, "cloud", false),
  };
}

/**
 * `DEVIN_MODEL` overrides the id of the last-resort fallback model. Kept
 * separate from `DevinSettings` because the locked type has no model field.
 */
export function resolveDefaultModelID(env: NodeJS.ProcessEnv): string {
  return nonEmptyString(env.DEVIN_MODEL) ?? DEFAULT_MODEL_ID;
}
