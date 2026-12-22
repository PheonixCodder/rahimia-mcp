import type { RahimiaPortalCredentials } from "../config-vault.js";
import { scrubRahimiaSecrets } from "../logger.js";
import {
  DEFAULT_COOLDOWN_DURATION_MS,
  assertRahimiaCircuitClosed,
  isCircuitBreakerStatus,
  isCloudflareChallengeResponse,
  markRahimiaRequestCompleted,
  parseRetryAfterMs,
  runWithRahimiaLock,
  tripRahimiaCircuitBreaker,
  waitForRahimiaPacingSlot,
  type RahimiaPacerOptions,
} from "./pacing.js";

export const LOGIN_PAGE_PATH = "/CRM/Login.aspx";
export const LOGIN_VERIFY_PATH = "/CRM/LoginVerify.aspx";

export class RahimiaAuthExpiredError extends Error {
  constructor(message: string, extraSecrets: readonly string[] = []) {
    super(scrubRahimiaSecrets(message, extraSecrets));
    this.name = "RahimiaAuthExpiredError";
  }
}

/**
 * In-memory cookie jar restricted to ASP.NET session cookies. Never logs raw cookie values.
 */
export class RahimiaCookieJar {
  private readonly cookies = new Map<string, string>();

  ingestHeaders(headers: Headers): void {
    const headerWithGetSetCookie = headers as Headers & {
      getSetCookie?: () => string[];
    };
    let setCookies: string[] = [];
    if (typeof headerWithGetSetCookie.getSetCookie === "function") {
      setCookies = headerWithGetSetCookie.getSetCookie();
    } else {
      const combined = headers.get("set-cookie");
      if (combined) {
        setCookies = splitCombinedSetCookie(combined);
      }
    }

    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      if (!name) continue;
      if (value) {
        this.cookies.set(name, value);
      } else {
        this.cookies.delete(name);
      }
    }
  }

  setCookie(name: string, value: string): void {
    if (name && value) {
      this.cookies.set(name, value);
    }
  }

  has(name: string): boolean {
    const val = this.cookies.get(name);
    return typeof val === "string" && val.length > 0;
  }

  hasAuthSession(): boolean {
    return this.has(".ASPXAUTH");
  }

  toCookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  secretValues(): string[] {
    return [...this.cookies.values()].filter((v) => v.length >= 3);
  }

  clear(): void {
    this.cookies.clear();
  }
}

function splitCombinedSetCookie(headerValue: string): string[] {
  // Split on commas that start a new cookie (`name=val`), preserving commas inside `Expires=Wed, 21 Dec ...`.
  return headerValue.split(/,(?=\s*[^;=,\s]+=)/g);
}

function formatLocalDdMmYyyy(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "01";
  return `${pick("day")}/${pick("month")}/${pick("year")}`;
}

/**
 * Isolated credential URL builder (`R-01`).
 * Properly `encodeURIComponent`-encodes all query params (fixing Rahimia's `#`-only escaping bug).
 * NEVER pass the return value of this function to loggers, errors, or `cooldown.json`.
 */
function buildLoginVerifyUrl(
  creds: RahimiaPortalCredentials,
  now: Date = new Date(),
): string {
  const dtLocalDate = formatLocalDdMmYyyy(now);
  const qs = [
    "Arabic=false",
    `username=${encodeURIComponent(creds.username)}`,
    `password=${encodeURIComponent(creds.password)}`,
    "rememberme=0",
    `dt=${encodeURIComponent(now.toString())}`,
    "TZ=5",
    `dtLocalDate=${encodeURIComponent(dtLocalDate)}`,
  ].join("&");
  return `${creds.baseUrl}${LOGIN_VERIFY_PATH}?${qs}`;
}

export interface RahimiaAuthOptions {
  fetchImpl?: typeof fetch;
  pacing?: RahimiaPacerOptions;
  timeoutMs?: number;
  nowFn?: () => Date;
}

/**
 * Executes Rahimia's 2-step ASP.NET Forms Auth flow (`R-01`):
 * 1. `GET /CRM/Login.aspx` (warm `ASP.NET_SessionId`).
 * 2. After jitter slot (`4–8s`), `GET /CRM/LoginVerify.aspx?...` (strictly masked from all logs/errors/cooldowns).
 */
export async function loginRahimiaSession(
  creds: RahimiaPortalCredentials,
  options?: RahimiaAuthOptions,
): Promise<RahimiaCookieJar> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const nowDateFn = options?.nowFn ?? (() => new Date());
  const nowMsFn = options?.pacing?.nowFn ?? (() => nowDateFn().getTime());
  const jar = new RahimiaCookieJar();
  const baseSecrets = (): string[] => [
    creds.username,
    creds.password,
    ...jar.secretValues(),
  ];

  // Step 1: GET /CRM/Login.aspx to acquire ASP.NET_SessionId
  await runWithRahimiaLock(async () => {
    assertRahimiaCircuitClosed({
      cooldownFilePath: options?.pacing?.cooldownFilePath,
      nowFn: nowMsFn,
    });
    await waitForRahimiaPacingSlot(options?.pacing);

    let res: Response;
    let bodyText: string;
    try {
      res = await fetchFn(`${creds.baseUrl}${LOGIN_PAGE_PATH}`, {
        method: "GET",
        headers: { accept: "text/html" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      jar.ingestHeaders(res.headers);
      bodyText = await res.text();
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Rahimia login page fetch failed: ${scrubRahimiaSecrets(rawMsg, baseSecrets())}`,
      );
    } finally {
      markRahimiaRequestCompleted(nowMsFn, options?.pacing);
    }

    if (isCircuitBreakerStatus(res.status)) {
      const retryMs = parseRetryAfterMs(res.headers, nowMsFn());
      throw tripRahimiaCircuitBreaker({
        status: res.status,
        apiPath: LOGIN_PAGE_PATH,
        reason: `Rahimia GET ${LOGIN_PAGE_PATH} returned HTTP ${res.status}.`,
        durationMs: retryMs ? Math.max(DEFAULT_COOLDOWN_DURATION_MS, retryMs) : DEFAULT_COOLDOWN_DURATION_MS,
        cooldownFile: options?.pacing?.cooldownFilePath,
        nowFn: nowMsFn,
        extraSecrets: baseSecrets(),
      });
    }

    if (isCloudflareChallengeResponse(res.headers, bodyText)) {
      throw tripRahimiaCircuitBreaker({
        status: "challenge",
        apiPath: LOGIN_PAGE_PATH,
        reason: `Cloudflare/WAF challenge detected on GET ${LOGIN_PAGE_PATH}.`,
        cooldownFile: options?.pacing?.cooldownFilePath,
        nowFn: nowMsFn,
        extraSecrets: baseSecrets(),
      });
    }
  });

  // Step 2: GET /CRM/LoginVerify.aspx (strictly masked; URL NEVER logged or echoed in errors)
  await runWithRahimiaLock(async () => {
    assertRahimiaCircuitClosed({
      cooldownFilePath: options?.pacing?.cooldownFilePath,
      nowFn: nowMsFn,
    });
    await waitForRahimiaPacingSlot(options?.pacing);

    const isolatedVerifyUrl = buildLoginVerifyUrl(creds, nowDateFn());
    const cookieHeader = jar.toCookieHeader();

    let res: Response;
    let bodyText: string;
    try {
      res = await fetchFn(isolatedVerifyUrl, {
        method: "GET",
        headers: {
          accept: "text/plain, text/html, */*",
          ...(cookieHeader ? { cookie: cookieHeader } : {}),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      jar.ingestHeaders(res.headers);
      bodyText = await res.text();
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Rahimia LoginVerify request failed: ${scrubRahimiaSecrets(rawMsg, baseSecrets())}`,
      );
    } finally {
      markRahimiaRequestCompleted(nowMsFn, options?.pacing);
    }

    if (isCircuitBreakerStatus(res.status)) {
      const retryMs = parseRetryAfterMs(res.headers, nowMsFn());
      throw tripRahimiaCircuitBreaker({
        status: res.status,
        apiPath: LOGIN_VERIFY_PATH,
        reason: `Rahimia GET ${LOGIN_VERIFY_PATH} returned HTTP ${res.status}.`,
        durationMs: retryMs ? Math.max(DEFAULT_COOLDOWN_DURATION_MS, retryMs) : DEFAULT_COOLDOWN_DURATION_MS,
        cooldownFile: options?.pacing?.cooldownFilePath,
        nowFn: nowMsFn,
        extraSecrets: baseSecrets(),
      });
    }

    if (isCloudflareChallengeResponse(res.headers, bodyText)) {
      throw tripRahimiaCircuitBreaker({
        status: "challenge",
        apiPath: LOGIN_VERIFY_PATH,
        reason: `Cloudflare/WAF challenge detected on GET ${LOGIN_VERIFY_PATH}.`,
        cooldownFile: options?.pacing?.cooldownFilePath,
        nowFn: nowMsFn,
        extraSecrets: baseSecrets(),
      });
    }

    if (!res.ok) {
      throw new RahimiaAuthExpiredError(
        `Rahimia authentication failed with HTTP ${res.status} on ${LOGIN_VERIFY_PATH}.`,
        baseSecrets(),
      );
    }

    const normalizedBody = bodyText.replace(/^\uFEFF/, "").trim();
    if (/passwordchange/i.test(normalizedBody)) {
      throw new RahimiaAuthExpiredError(
        "Rahimia CRM requires a password change before API access.",
        baseSecrets(),
      );
    }
    if (/updateprofile/i.test(normalizedBody)) {
      throw new RahimiaAuthExpiredError(
        "Rahimia CRM requires a profile update before API access.",
        baseSecrets(),
      );
    }
    if (/regionalsettingsissues/i.test(normalizedBody)) {
      throw new RahimiaAuthExpiredError(
        "Rahimia CRM rejected login (RegionalSettingsIssues).",
        baseSecrets(),
      );
    }
    if (normalizedBody.toLowerCase() !== "success") {
      throw new RahimiaAuthExpiredError(
        "Rahimia CRM login rejected credentials or returned an unexpected response.",
        baseSecrets(),
      );
    }
    if (!jar.hasAuthSession()) {
      throw new RahimiaAuthExpiredError(
        "Rahimia CRM login returned success without issuing .ASPXAUTH cookie.",
        baseSecrets(),
      );
    }
  });

  return jar;
}
