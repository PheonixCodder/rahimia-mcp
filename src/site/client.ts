import {
  DEFAULT_RAHIMIA_BASE_URL,
  loadRahimiaCredentials,
  type RahimiaPortalCredentials,
} from "../config-vault.js";
import { scrubRahimiaSecrets } from "../logger.js";
import {
  RahimiaAuthExpiredError,
  RahimiaCookieJar,
  loginRahimiaSession,
} from "./auth.js";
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
import {
  RahimiaDiscountCanarySchema,
  RahimiaTicketRowSchema,
  RahimiaUmrahRowSchema,
  type RahimiaDiscountCanary,
  type RahimiaTicketRow,
  type RahimiaUmrahRow,
} from "./schemas.js";

export const UMR_FEED_PATH = "/UMR/GetUmrGroupViewData";
export const UMR_DISCOUNT_PATH = "/UMR/GetTotalDiscount/";
export const TIK_FEED_PATH = "/TIK/GetTicketGroupViewData";

const BLOCKED_UNAUTH_PATHS = /^\/api\/(?:UmrGroupView|TikGroupView)/i;
const ALLOWED_DATA_PATHS = new Set<string>([
  UMR_FEED_PATH,
  UMR_DISCOUNT_PATH,
  TIK_FEED_PATH,
]);

export function assertAllowedRahimiaDataPath(apiPath: string): string {
  const pathOnly = apiPath.split("?")[0] ?? apiPath;
  if (BLOCKED_UNAUTH_PATHS.test(pathOnly)) {
    throw new Error(
      `Blocked by R-02: refusing unauthenticated endpoint "${pathOnly}"; use authenticated ${UMR_FEED_PATH}.`,
    );
  }
  if (!ALLOWED_DATA_PATHS.has(pathOnly)) {
    throw new Error(
      `Blocked Rahimia path "${pathOnly}": not on the strict authenticated GET allowlist.`,
    );
  }
  return pathOnly;
}

export interface RahimiaClientOptions {
  credentials?: RahimiaPortalCredentials | null;
  fetchImpl?: typeof fetch;
  pacing?: RahimiaPacerOptions;
  timeoutMs?: number;
  nowFn?: () => Date;
  session?: RahimiaCookieJar | null;
}

/**
 * Pure Node 22 authenticated HTTP GET client for Rahimia Group CRM (`R-01`, `R-02`, `R-07`, `R-10`).
 * Never uses unauthenticated `/api/UmrGroupView`.
 */
export class RahimiaHttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly pacing?: RahimiaPacerOptions;
  private readonly timeoutMs: number;
  private readonly nowDateFn: () => Date;
  private readonly nowMsFn: () => number;
  private readonly explicitCreds?: RahimiaPortalCredentials | null;
  private session: RahimiaCookieJar | null;

  constructor(options?: RahimiaClientOptions) {
    this.fetchFn = options?.fetchImpl ?? globalThis.fetch;
    this.pacing = options?.pacing;
    this.timeoutMs = options?.timeoutMs ?? 45_000;
    this.nowDateFn = options?.nowFn ?? (() => new Date());
    this.nowMsFn = options?.pacing?.nowFn ?? (() => this.nowDateFn().getTime());
    this.explicitCreds = options?.credentials;
    this.session = options?.session ?? null;
  }

  private resolveCredentials(): RahimiaPortalCredentials | null {
    if (this.explicitCreds !== undefined) return this.explicitCreds;
    return loadRahimiaCredentials();
  }

  private resolveBaseUrl(): string {
    return this.resolveCredentials()?.baseUrl ?? DEFAULT_RAHIMIA_BASE_URL;
  }

  private currentSecrets(): string[] {
    const creds = this.resolveCredentials();
    const out: string[] = [];
    if (creds) {
      out.push(creds.username, creds.password);
    }
    if (this.session) {
      out.push(...this.session.secretValues());
    }
    return out;
  }

  private async ensureSession(forceFresh: boolean): Promise<{
    jar: RahimiaCookieJar;
    freshlyAuthenticated: boolean;
  }> {
    if (!forceFresh && this.session && this.session.hasAuthSession()) {
      return { jar: this.session, freshlyAuthenticated: false };
    }
    const creds = this.resolveCredentials();
    if (!creds) {
      throw new RahimiaAuthExpiredError(
        "Missing RAHIMIA_USERNAME / RAHIMIA_PASSWORD in process.env or ~/.rahimia-mcp/.env.",
      );
    }
    const jar = await loginRahimiaSession(creds, {
      fetchImpl: this.fetchFn,
      pacing: this.pacing,
      timeoutMs: this.timeoutMs,
      nowFn: this.nowDateFn,
    });
    this.session = jar;
    return { jar, freshlyAuthenticated: true };
  }

  private async authenticatedGetJson(
    apiPath: string,
    jar: RahimiaCookieJar,
  ): Promise<unknown> {
    const safePathLabel = assertAllowedRahimiaDataPath(apiPath);
    const fullUrl = `${this.resolveBaseUrl()}${apiPath}`;
    const secrets = (): string[] => this.currentSecrets();

    return runWithRahimiaLock(async () => {
      assertRahimiaCircuitClosed({
        cooldownFilePath: this.pacing?.cooldownFilePath,
        nowFn: this.nowMsFn,
      });
      await waitForRahimiaPacingSlot(this.pacing);

      let res: Response;
      let bodyText: string;
      try {
        res = await this.fetchFn(fullUrl, {
          method: "GET",
          headers: {
            accept: "application/json, text/plain, */*",
            cookie: jar.toCookieHeader(),
          },
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        jar.ingestHeaders(res.headers);
        bodyText = await res.text();
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Rahimia GET ${safePathLabel} failed: ${scrubRahimiaSecrets(rawMsg, secrets())}`,
        );
      } finally {
        markRahimiaRequestCompleted(this.nowMsFn, this.pacing);
      }

      if (isCircuitBreakerStatus(res.status)) {
        const retryMs = parseRetryAfterMs(res.headers, this.nowMsFn());
        throw tripRahimiaCircuitBreaker({
          status: res.status,
          apiPath: safePathLabel,
          reason: `Rahimia GET ${safePathLabel} returned HTTP ${res.status}.`,
          durationMs: retryMs
            ? Math.max(DEFAULT_COOLDOWN_DURATION_MS, retryMs)
            : DEFAULT_COOLDOWN_DURATION_MS,
          cooldownFile: this.pacing?.cooldownFilePath,
          nowFn: this.nowMsFn,
          extraSecrets: secrets(),
        });
      }

      if (isCloudflareChallengeResponse(res.headers, bodyText)) {
        throw tripRahimiaCircuitBreaker({
          status: "challenge",
          apiPath: safePathLabel,
          reason: `Cloudflare/WAF challenge detected on GET ${safePathLabel}.`,
          cooldownFile: this.pacing?.cooldownFilePath,
          nowFn: this.nowMsFn,
          extraSecrets: secrets(),
        });
      }

      // Auth-expiry detection (`R-02`): 302 -> Login.aspx, 401, "{Logout}", HTML content-type / <!DOCTYPE
      if (res.status >= 300 && res.status < 400) {
        this.session = null;
        throw new RahimiaAuthExpiredError(
          `Rahimia session expired on GET ${safePathLabel} (HTTP ${res.status} redirect).`,
          secrets(),
        );
      }
      if (res.status === 401) {
        this.session = null;
        throw new RahimiaAuthExpiredError(
          `Rahimia session unauthorized on GET ${safePathLabel} (HTTP 401).`,
          secrets(),
        );
      }

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const trimmed = bodyText.replace(/^\uFEFF/, "").trim();
      if (
        trimmed === "{Logout}" ||
        contentType.includes("text/html") ||
        /^<!doctype\b|^<html\b|^</i.test(trimmed)
      ) {
        this.session = null;
        throw new RahimiaAuthExpiredError(
          `Rahimia session expired on GET ${safePathLabel} (received HTML or logout sentinel instead of JSON).`,
          secrets(),
        );
      }

      if (!res.ok) {
        throw new Error(
          `Rahimia GET ${safePathLabel} failed with HTTP ${res.status}.`,
        );
      }

      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        throw new RahimiaAuthExpiredError(
          `Rahimia GET ${safePathLabel} returned non-JSON payload.`,
          secrets(),
        );
      }
    });
  }

  private async authenticatedGetJsonWithRetry(apiPath: string): Promise<unknown> {
    const first = await this.ensureSession(false);
    try {
      return await this.authenticatedGetJson(apiPath, first.jar);
    } catch (err: unknown) {
      if (err instanceof RahimiaAuthExpiredError && !first.freshlyAuthenticated) {
        const refreshed = await this.ensureSession(true);
        return await this.authenticatedGetJson(apiPath, refreshed.jar);
      }
      throw err;
    }
  }

  /**
   * Fetches primary authenticated Umrah feed (`GET /UMR/GetUmrGroupViewData`, `R-02`).
   * Re-authenticates at most once when reusing a stale cached session.
   * Throws `RahimiaAuthExpiredError` on `302`, HTML, `"{Logout}"`, or `0` rows (NEVER returns `[]`!).
   */
  async fetchUmrahRows(): Promise<RahimiaUmrahRow[]> {
    const raw = await this.authenticatedGetJsonWithRetry(UMR_FEED_PATH);

    if (!Array.isArray(raw)) {
      throw new RahimiaAuthExpiredError(
        `Rahimia GET ${UMR_FEED_PATH} did not return a JSON array.`,
        this.currentSecrets(),
      );
    }
    if (raw.length === 0) {
      throw new RahimiaAuthExpiredError(
        `Rahimia GET ${UMR_FEED_PATH} returned 0 rows; refusing empty feed for reconciliation.`,
        this.currentSecrets(),
      );
    }

    const parsedRows: RahimiaUmrahRow[] = [];
    for (const entry of raw) {
      const parsed = RahimiaUmrahRowSchema.safeParse(entry);
      if (parsed.success) {
        parsedRows.push(parsed.data);
      }
    }

    if (parsedRows.length === 0) {
      throw new RahimiaAuthExpiredError(
        `Rahimia GET ${UMR_FEED_PATH} returned ${raw.length} rows but 0 matched expected DTO schema.`,
        this.currentSecrets(),
      );
    }

    return parsedRows;
  }

  /**
   * Spot-checks `GET /UMR/GetTotalDiscount/` on 1 live package per sync cycle (`R-07`).
   * Re-authenticates at most once when reusing a stale cached session.
   */
  async fetchDiscountCanary(
    groupOid: string,
    packageCode: string,
  ): Promise<RahimiaDiscountCanary> {
    const qs = `packageOid=${encodeURIComponent(groupOid)}&packageCode=${encodeURIComponent(packageCode)}`;
    const raw = await this.authenticatedGetJsonWithRetry(
      `${UMR_DISCOUNT_PATH}?${qs}`,
    );
    return RahimiaDiscountCanarySchema.parse(raw);
  }

  /**
   * Fetches standalone ticket group legs (`GET /TIK/GetTicketGroupViewData`, `R-10`).
   * Re-authenticates at most once when reusing a stale cached session.
   * Empty array `[]` is valid (0 active ticket groups published today).
   */
  async fetchTicketRows(): Promise<RahimiaTicketRow[]> {
    const raw = await this.authenticatedGetJsonWithRetry(TIK_FEED_PATH);
    if (!Array.isArray(raw)) {
      return [];
    }
    const parsedRows: RahimiaTicketRow[] = [];
    for (const entry of raw) {
      const parsed = RahimiaTicketRowSchema.safeParse(entry);
      if (parsed.success) {
        parsedRows.push(parsed.data);
      }
    }
    return parsedRows;
  }

  /**
   * Performs a minimal authenticated probe by loading the session and hitting `/UMR/GetTotalDiscount/`.
   */
  getSessionState(): { authenticated: boolean } {
    return {
      authenticated: Boolean(this.session && this.session.hasAuthSession()),
    };
  }
}
