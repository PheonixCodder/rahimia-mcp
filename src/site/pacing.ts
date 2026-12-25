import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { logger, scrubRahimiaSecrets } from "../logger.js";
import { getHomeDir, writeFileAtomicSync } from "../platform.js";

export type RahimiaCooldownStatus = number | "challenge";

export const DEFAULT_COOLDOWN_DURATION_MS = 60 * 60 * 1000;
export const STANDARD_PACING_MIN_MS = 4_000;
export const STANDARD_PACING_MAX_MS = 8_000;
export const MAX_REQUESTS_PER_MINUTE = 4;
export const SLIDING_WINDOW_MS = 60_000;

export const CIRCUIT_BREAKER_HTTP_STATUSES = new Set<number>([
  429, 403, 500, 502, 503, 504,
  520, 521, 522, 523, 524, 525, 526, 527, 528, 529, 530,
]);

export function isCircuitBreakerStatus(status: number): boolean {
  return (
    CIRCUIT_BREAKER_HTTP_STATUSES.has(status) ||
    (status >= 520 && status <= 530)
  );
}

export const RahimiaCooldownStateSchema = z.object({
  trippedAtIso: z.string(),
  cooldownUntilIso: z.string(),
  cooldownUntilMs: z.number().finite(),
  status: z.union([z.number().int(), z.literal("challenge")]),
  apiPath: z.string(),
  reason: z.string(),
});

export type RahimiaCooldownState = z.infer<typeof RahimiaCooldownStateSchema>;

export interface RahimiaCooldownSnapshot {
  active: boolean;
  trippedAtIso: string;
  cooldownUntilIso: string;
  cooldownUntilMs: number;
  status: RahimiaCooldownStatus;
  apiPath: string;
  reason: string;
}

export class RahimiaCooldownError extends Error {
  readonly status: RahimiaCooldownStatus;
  readonly reason: string;
  readonly cooldownUntilIso: string;
  readonly apiPath?: string;

  constructor(params: {
    status: RahimiaCooldownStatus;
    reason: string;
    cooldownUntilIso: string;
    apiPath?: string;
    extraSecrets?: readonly string[];
  }) {
    const safeReason = scrubRahimiaSecrets(params.reason, params.extraSecrets);
    const safeApiPath = params.apiPath
      ? scrubRahimiaSecrets(params.apiPath, params.extraSecrets)
      : undefined;
    super(
      `Rahimia anti-ban circuit breaker open (status=${String(params.status)}) until ${params.cooldownUntilIso}: ${safeReason}`,
    );
    this.name = "RahimiaCooldownError";
    this.status = params.status;
    this.reason = safeReason;
    this.cooldownUntilIso = params.cooldownUntilIso;
    if (safeApiPath !== undefined) {
      this.apiPath = safeApiPath;
    }
  }
}

export interface RahimiaPacerOptions {
  cooldownFilePath?: string;
  pacingStateFilePath?: string;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  nowFn?: () => number;
  maxRequestsPerMinute?: number;
  enforceDelayInTest?: boolean;
}

export interface TripRahimiaCircuitBreakerParams {
  status: RahimiaCooldownStatus;
  apiPath: string;
  reason: string;
  durationMs?: number;
  cooldownFile?: string;
  nowFn?: () => number;
  extraSecrets?: readonly string[];
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const PACING_PERSIST_DEBOUNCE_MS = 50;

let activeOptions: RahimiaPacerOptions = {};
let lastCompletedAtMs: number | null = null;
let recentRequestTimestampsMs: number[] = [];
let globalFifoQueue: Promise<void> = Promise.resolve();
const lastPersistedSlotByPath = new Map<string, number>();

export function defaultCooldownFilePath(): string {
  const envFile = process.env.RAHIMIA_MCP_COOLDOWN_FILE?.trim();
  if (envFile) return envFile;
  return join(getHomeDir(), "cooldown.json");
}

const PersistedPacingStateSchema = z.object({
  lastSlotAtMs: z.number().finite(),
  recentTimestampsMs: z.array(z.number().finite()).max(30).optional(),
  updatedAtIso: z.string().optional(),
});

function isFastTestEnvironment(): boolean {
  return Boolean(process.env.VITEST);
}

function shouldEnforcePacingDelay(options: RahimiaPacerOptions): boolean {
  if (!isFastTestEnvironment()) return true;
  if (options.enforceDelayInTest !== undefined) {
    return options.enforceDelayInTest;
  }
  return options.sleepFn !== undefined;
}

function mergePacerOptions(
  overrideOptions?: RahimiaPacerOptions,
): RahimiaPacerOptions {
  if (!overrideOptions) return activeOptions;
  return { ...activeOptions, ...overrideOptions };
}

function resolveCooldownPath(
  explicitFile?: string,
  options?: RahimiaPacerOptions,
): string {
  return explicitFile ?? options?.cooldownFilePath ?? defaultCooldownFilePath();
}

/**
 * Resolves persistent jitter slot state file (`~/.rahimia-mcp/.slot.json`).
 */
export function resolvePacingStatePath(
  options?: Pick<RahimiaPacerOptions, "cooldownFilePath" | "pacingStateFilePath">,
): string {
  if (options?.pacingStateFilePath?.trim()) {
    return options.pacingStateFilePath.trim();
  }
  const cooldownPath = resolveCooldownPath(undefined, options);
  if (basename(cooldownPath) === "cooldown.json") {
    return join(dirname(cooldownPath), ".slot.json");
  }
  return `${cooldownPath}.slot.json`;
}

function readPersistedPacingState(
  options?: Pick<RahimiaPacerOptions, "cooldownFilePath" | "pacingStateFilePath">,
): { lastSlotAtMs: number | null; recentTimestampsMs: number[] } {
  const target = resolvePacingStatePath(options);
  if (!existsSync(target)) {
    return { lastSlotAtMs: null, recentTimestampsMs: [] };
  }
  try {
    const raw = JSON.parse(readFileSync(target, "utf8")) as unknown;
    const parsed = PersistedPacingStateSchema.safeParse(raw);
    if (!parsed.success) {
      return { lastSlotAtMs: null, recentTimestampsMs: [] };
    }
    return {
      lastSlotAtMs: parsed.data.lastSlotAtMs,
      recentTimestampsMs: parsed.data.recentTimestampsMs ?? [],
    };
  } catch {
    return { lastSlotAtMs: null, recentTimestampsMs: [] };
  }
}

export function readPersistedLastSlotAtMs(
  options?: Pick<RahimiaPacerOptions, "cooldownFilePath" | "pacingStateFilePath">,
): number | null {
  return readPersistedPacingState(options).lastSlotAtMs;
}

function persistLastSlotAtMs(
  lastSlotAtMs: number,
  options?: Pick<RahimiaPacerOptions, "cooldownFilePath" | "pacingStateFilePath">,
  recentMs: readonly number[] = recentRequestTimestampsMs,
): void {
  const target = resolvePacingStatePath(options);
  const lastPersistedSlotAtMs = lastPersistedSlotByPath.get(target) ?? 0;
  if (
    lastPersistedSlotAtMs > 0 &&
    lastSlotAtMs >= lastPersistedSlotAtMs &&
    lastSlotAtMs - lastPersistedSlotAtMs < PACING_PERSIST_DEBOUNCE_MS
  ) {
    return;
  }
  try {
    writeFileAtomicSync(
      target,
      `${JSON.stringify(
        {
          lastSlotAtMs,
          recentTimestampsMs: recentMs.slice(-15),
          updatedAtIso: new Date(lastSlotAtMs).toISOString(),
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    if (
      lastPersistedSlotByPath.size >= 64 &&
      !lastPersistedSlotByPath.has(target)
    ) {
      lastPersistedSlotByPath.clear();
    }
    lastPersistedSlotByPath.set(target, lastSlotAtMs);
  } catch (err: unknown) {
    logger.warn("Failed to persist Rahimia pacing .slot.json", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function computeRahimiaJitterMs(randomFn: () => number): number {
  const clamped = Math.min(0.999999999, Math.max(0, randomFn()));
  return (
    STANDARD_PACING_MIN_MS +
    Math.floor(clamped * (STANDARD_PACING_MAX_MS - STANDARD_PACING_MIN_MS + 1))
  );
}

export function readRahimiaCooldownState(
  options?: Pick<RahimiaPacerOptions, "cooldownFilePath" | "nowFn">,
): RahimiaCooldownSnapshot | null {
  const effective = mergePacerOptions(options);
  const target = resolveCooldownPath(options?.cooldownFilePath, effective);
  if (!existsSync(target)) return null;

  try {
    const raw = JSON.parse(readFileSync(target, "utf8")) as unknown;
    const parsed = RahimiaCooldownStateSchema.safeParse(raw);
    if (!parsed.success) return null;

    const now = (effective.nowFn ?? Date.now)();
    if (parsed.data.cooldownUntilMs <= now) {
      return null;
    }
    return { active: true, ...parsed.data };
  } catch {
    return null;
  }
}

export function assertRahimiaCircuitClosed(
  options?: Pick<RahimiaPacerOptions, "cooldownFilePath" | "nowFn">,
): void {
  const effective = mergePacerOptions(options);
  const nowFn = effective.nowFn ?? Date.now;
  const state = readRahimiaCooldownState(effective);
  if (state && state.cooldownUntilMs > nowFn()) {
    throw new RahimiaCooldownError({
      status: state.status,
      reason: state.reason,
      cooldownUntilIso: state.cooldownUntilIso,
      apiPath: state.apiPath,
    });
  }
}

export function tripRahimiaCircuitBreaker(
  params: TripRahimiaCircuitBreakerParams,
): RahimiaCooldownError {
  const now = params.nowFn ?? activeOptions.nowFn ?? Date.now;
  const nowMs = now();
  const durationMs = Math.max(
    1,
    params.durationMs ?? DEFAULT_COOLDOWN_DURATION_MS,
  );
  const cooldownUntilMs = nowMs + durationMs;
  const trippedAtIso = new Date(nowMs).toISOString();
  const cooldownUntilIso = new Date(cooldownUntilMs).toISOString();
  const target = resolveCooldownPath(params.cooldownFile, activeOptions);

  const safeApiPath = scrubRahimiaSecrets(
    params.apiPath.split("?")[0] ?? params.apiPath,
    params.extraSecrets,
  );
  const safeReason = scrubRahimiaSecrets(params.reason, params.extraSecrets);

  const state: RahimiaCooldownState = RahimiaCooldownStateSchema.parse({
    trippedAtIso,
    cooldownUntilIso,
    cooldownUntilMs,
    status: params.status,
    apiPath: safeApiPath,
    reason: safeReason,
  });

  writeFileAtomicSync(target, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
  });

  logger.warn("Rahimia anti-ban circuit breaker tripped", {
    status: params.status,
    apiPath: safeApiPath,
    cooldownUntilIso,
    reason: safeReason,
  });

  return new RahimiaCooldownError({
    status: params.status,
    reason: safeReason,
    cooldownUntilIso,
    apiPath: safeApiPath,
    extraSecrets: params.extraSecrets,
  });
}

export function clearRahimiaCooldownState(cooldownFile?: string): void {
  const target = resolveCooldownPath(cooldownFile, activeOptions);
  if (existsSync(target)) {
    rmSync(target, { force: true });
  }
}

export function parseRetryAfterMs(
  headers: Pick<Headers, "get">,
  nowMs: number = Date.now(),
): number | null {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1_000) : null;
  }
  const dateMs = Date.parse(raw);
  if (!Number.isFinite(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

const CHALLENGE_BODY_REGEX =
  /challenges\.cloudflare\.com|turnstile|verify\s+you\s+are\s+human|just\s+a\s+moment|_cf_chl_opt|challenge-platform|attention\s+required!\s*\|\s*cloudflare|enable\s+javascript\s+and\s+cookies\s+to\s+continue|web\s+application\s+firewall|access\s+denied\s+by\s+waf/i;
const STRICT_CF_MARKER_REGEX =
  /_cf_chl_opt|challenge-platform|challenges\.cloudflare\.com/i;

export function isCloudflareChallengeResponse(
  headers: Pick<Headers, "get">,
  bodyText: string,
): boolean {
  const cfMitigated = headers.get("cf-mitigated")?.trim();
  if (cfMitigated) return true;

  if (STRICT_CF_MARKER_REGEX.test(bodyText)) {
    return true;
  }

  const contentType = (headers.get("content-type") ?? "").toLowerCase();
  const trimmed = bodyText.trimStart();
  const isJson = contentType.includes("application/json");
  const looksLikeHtml = contentType.includes("text/html") || trimmed.startsWith("<");
  if ((looksLikeHtml || !isJson) && CHALLENGE_BODY_REGEX.test(bodyText)) {
    return true;
  }
  return false;
}

export async function runWithRahimiaLock<T>(
  work: () => Promise<T>,
): Promise<T> {
  const run = async (): Promise<T> => work();
  const next = globalFifoQueue.then(run, run);
  globalFifoQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function waitForRahimiaPacingSlot(
  overrideOptions?: RahimiaPacerOptions,
): Promise<number> {
  const effective = mergePacerOptions(overrideOptions);
  if (!shouldEnforcePacingDelay(effective)) {
    return 0;
  }
  const persisted = readPersistedPacingState(effective);
  const effectiveLast =
    lastCompletedAtMs !== null && persisted.lastSlotAtMs !== null
      ? Math.max(lastCompletedAtMs, persisted.lastSlotAtMs)
      : (lastCompletedAtMs ?? persisted.lastSlotAtMs);
  const nowFn = effective.nowFn ?? Date.now;
  const randomFn = effective.randomFn ?? Math.random;
  const sleepFn = effective.sleepFn ?? defaultSleep;
  const maxReqPerMin = effective.maxRequestsPerMinute ?? MAX_REQUESTS_PER_MINUTE;
  const nowMs = nowFn();

  const combinedRecent = Array.from(
    new Set([...recentRequestTimestampsMs, ...persisted.recentTimestampsMs]),
  )
    .filter((ts) => Number.isFinite(ts) && nowMs - ts < SLIDING_WINDOW_MS && ts <= nowMs + 1_000)
    .sort((a, b) => a - b);

  let waitMs = 0;
  if (effectiveLast !== null) {
    const targetSpacingMs = computeRahimiaJitterMs(randomFn);
    const elapsedMs = Math.max(0, nowMs - effectiveLast);
    waitMs = Math.max(waitMs, targetSpacingMs - elapsedMs);
  }
  if (maxReqPerMin > 0 && combinedRecent.length >= maxReqPerMin) {
    const oldestRelevant = combinedRecent[combinedRecent.length - maxReqPerMin];
    if (oldestRelevant !== undefined) {
      waitMs = Math.max(waitMs, oldestRelevant + SLIDING_WINDOW_MS - nowMs + 250);
    }
  }
  if (waitMs > 0) {
    await sleepFn(waitMs);
  }
  return waitMs;
}

export function markRahimiaRequestCompleted(
  overrideNowFn?: () => number,
  overrideOptions?: Pick<
    RahimiaPacerOptions,
    "cooldownFilePath" | "pacingStateFilePath"
  >,
): void {
  const effective = mergePacerOptions(overrideOptions);
  const nowFn = overrideNowFn ?? effective.nowFn ?? Date.now;
  const completedAt = nowFn();
  lastCompletedAtMs = completedAt;
  recentRequestTimestampsMs = [
    ...recentRequestTimestampsMs.filter((ts) => completedAt - ts < SLIDING_WINDOW_MS),
    completedAt,
  ].slice(-20);
  persistLastSlotAtMs(completedAt, effective, recentRequestTimestampsMs);
}

export function resetRahimiaPacerState(): void {
  activeOptions = {};
  lastCompletedAtMs = null;
  recentRequestTimestampsMs = [];
  globalFifoQueue = Promise.resolve();
  lastPersistedSlotByPath.clear();
}
