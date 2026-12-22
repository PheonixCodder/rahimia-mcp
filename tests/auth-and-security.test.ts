import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertAllowedAlRamlahSyncUrl } from "../src/formatters/alramlah-studio.js";
import { formatLogLine, scrubRahimiaSecrets } from "../src/logger.js";
import {
  RahimiaAuthExpiredError,
  RahimiaCookieJar,
  loginRahimiaSession,
} from "../src/site/auth.js";
import {
  RahimiaHttpClient,
  assertAllowedRahimiaDataPath,
} from "../src/site/client.js";
import {
  RahimiaCooldownError,
  resetRahimiaPacerState,
} from "../src/site/pacing.js";
import { FIXTURE_TICKET_ROWS, FIXTURE_UP_101532 } from "./fixtures/rahimia-fixtures.js";

const SECRET_USER = "agent_super_user&1";
const SECRET_PASS = "P@ss#word&+99";
const SESSION_ID = "abc123sessionid456789xyz";
const ASPX_AUTH = "ASPXAUTH_TOP_SECRET_TICKET_VALUE_987654321";

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), "rahimia-auth-test-"));
}

describe("R-01 masked LoginVerify.aspx GET-credential hygiene", () => {
  let tmp: string;
  let cooldownFile: string;

  beforeEach(() => {
    resetRahimiaPacerState();
    tmp = createTempDir();
    cooldownFile = join(tmp, "cooldown.json");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("scrubRahimiaSecrets strips username, password, URL query string, cookies, and encoded variants", () => {
    const raw = [
      `GET https://www.rahimiagroup.pk/CRM/LoginVerify.aspx?Arabic=false&username=${encodeURIComponent(SECRET_USER)}&password=${encodeURIComponent(SECRET_PASS)}&TZ=5`,
      `Cookie: ASP.NET_SessionId=${SESSION_ID}; .ASPXAUTH=${ASPX_AUTH}`,
      `Set-Cookie: .ASPXAUTH=${ASPX_AUTH}; HttpOnly`,
      `x-rahimia-token: deadbeef1234567890deadbeef1234567890`,
      `raw creds ${SECRET_USER} / ${SECRET_PASS}`,
    ].join(" | ");

    const scrubbed = scrubRahimiaSecrets(raw, [
      SECRET_USER,
      SECRET_PASS,
      SESSION_ID,
      ASPX_AUTH,
    ]);

    expect(scrubbed).not.toContain(SECRET_USER);
    expect(scrubbed).not.toContain(encodeURIComponent(SECRET_USER));
    expect(scrubbed).not.toContain(SECRET_PASS);
    expect(scrubbed).not.toContain(encodeURIComponent(SECRET_PASS));
    expect(scrubbed).not.toContain(SESSION_ID);
    expect(scrubbed).not.toContain(ASPX_AUTH);
    expect(scrubbed).not.toContain("deadbeef1234567890deadbeef1234567890");
    expect(scrubbed).toContain("LoginVerify.aspx?[REDACTED]");
    expect(scrubbed).toContain("Cookie: [REDACTED]");
    expect(scrubbed).toContain("Set-Cookie: [REDACTED]");
    expect(scrubbed).toContain("x-rahimia-token: [REDACTED]");

    const bareCookies = scrubRahimiaSecrets(
      `ASP.NET_SessionId=${SESSION_ID}; .ASPXAUTH=${ASPX_AUTH}`,
    );
    expect(bareCookies).toBe("ASP.NET_SessionId=[REDACTED]; .ASPXAUTH=[REDACTED]");

    const logLine = formatLogLine(
      "error",
      "Auth failed",
      { detail: raw },
      [SECRET_USER, SECRET_PASS, SESSION_ID, ASPX_AUTH],
    );
    expect(logLine).not.toContain(SECRET_USER);
    expect(logLine).not.toContain(SECRET_PASS);
    expect(logLine).not.toContain(SESSION_ID);
    expect(logLine).not.toContain(ASPX_AUTH);
  });

  it("performs 2-step Login.aspx -> encodeURIComponent(LoginVerify.aspx) flow and captures session cookies", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/; HttpOnly`);
        return new Response("<html>login</html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const cookie = new Headers(init?.headers).get("cookie") ?? "";
        expect(cookie).toContain(`ASP.NET_SessionId=${SESSION_ID}`);
        expect(url).toContain(`username=${encodeURIComponent(SECRET_USER)}`);
        expect(url).toContain(`password=${encodeURIComponent(SECRET_PASS)}`);
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", `.ASPXAUTH=${ASPX_AUTH}; Path=/; HttpOnly`);
        return new Response("success", { status: 200, headers });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const jar = await loginRahimiaSession(
      {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      {
        fetchImpl: fetchMock,
        pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
      },
    );

    expect(requestedUrls).toHaveLength(2);
    expect(jar.has("ASP.NET_SessionId")).toBe(true);
    expect(jar.hasAuthSession()).toBe(true);
  });

  it("never leaks URL, username, password, or cookies in thrown network errors or cooldown.json", async () => {
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    const fetchNetworkErr = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      throw new Error(
        `socket hang up on ${url} Cookie: ASP.NET_SessionId=${SESSION_ID}`,
      );
    }) as unknown as typeof fetch;

    await expect(
      loginRahimiaSession(
        {
          username: SECRET_USER,
          password: SECRET_PASS,
          baseUrl: "https://www.rahimiagroup.pk",
        },
        {
          fetchImpl: fetchNetworkErr,
          pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
        },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(SECRET_USER);
      expect(msg).not.toContain(encodeURIComponent(SECRET_USER));
      expect(msg).not.toContain(SECRET_PASS);
      expect(msg).not.toContain(encodeURIComponent(SECRET_PASS));
      expect(msg).not.toContain(SESSION_ID);
      expect(msg).toContain("[REDACTED]");
      return true;
    });

    // Now test 403 on LoginVerify -> cooldown.json contains zero secrets
    const fetch403 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      return new Response("Forbidden", { status: 403 });
    }) as unknown as typeof fetch;

    await expect(
      loginRahimiaSession(
        {
          username: SECRET_USER,
          password: SECRET_PASS,
          baseUrl: "https://www.rahimiagroup.pk",
        },
        {
          fetchImpl: fetch403,
          pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
        },
      ),
    ).rejects.toBeInstanceOf(RahimiaCooldownError);

    expect(existsSync(cooldownFile)).toBe(true);
    const cooldownRaw = readFileSync(cooldownFile, "utf8");
    expect(cooldownRaw).not.toContain(SECRET_USER);
    expect(cooldownRaw).not.toContain(encodeURIComponent(SECRET_USER));
    expect(cooldownRaw).not.toContain(SECRET_PASS);
    expect(cooldownRaw).not.toContain(encodeURIComponent(SECRET_PASS));
    expect(cooldownRaw).not.toContain(SESSION_ID);
    expect(cooldownRaw).not.toContain("?");

    const allStderr = stderrSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(allStderr).not.toContain(SECRET_USER);
    expect(allStderr).not.toContain(SECRET_PASS);
    expect(allStderr).not.toContain(SESSION_ID);
  });
});

describe("R-02 authenticated primary feed & auth-expiry errors", () => {
  let tmp: string;
  let cooldownFile: string;

  beforeEach(() => {
    resetRahimiaPacerState();
    tmp = createTempDir();
    cooldownFile = join(tmp, "cooldown.json");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("blocks unauthenticated /api/UmrGroupView and /api/TikGroupView endpoints", () => {
    expect(() => assertAllowedRahimiaDataPath("/api/UmrGroupView")).toThrow(/R-02/);
    expect(() => assertAllowedRahimiaDataPath("/api/TikGroupView")).toThrow(/R-02/);
    expect(assertAllowedRahimiaDataPath("/UMR/GetUmrGroupViewData")).toBe(
      "/UMR/GetUmrGroupViewData",
    );
  });

  function makeAuthenticatedClient(
    feedResponder: () => Response,
  ): { client: RahimiaHttpClient; calls: string[] } {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", `.ASPXAUTH=${ASPX_AUTH}; Path=/`);
        return new Response("success", { status: 200, headers });
      }
      if (url.includes("/UMR/GetUmrGroupViewData")) {
        return feedResponder();
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const client = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      fetchImpl: fetchMock,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });
    return { client, calls };
  }

  it("throws RahimiaAuthExpiredError on HTTP 302 redirect to Login.aspx", async () => {
    const { client, calls } = makeAuthenticatedClient(
      () =>
        new Response("", {
          status: 302,
          headers: { location: "/CRM/Login.aspx" },
        }),
    );
    await expect(client.fetchUmrahRows()).rejects.toBeInstanceOf(
      RahimiaAuthExpiredError,
    );
    expect(calls.some((u) => u.includes("/UMR/GetUmrGroupViewData"))).toBe(true);
    expect(calls.some((u) => u.includes("/api/UmrGroupView"))).toBe(false);
  });

  it("throws RahimiaAuthExpiredError on HTML <!DOCTYPE login page response", async () => {
    const { client } = makeAuthenticatedClient(
      () =>
        new Response("<!DOCTYPE html><html><body>Login</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    await expect(client.fetchUmrahRows()).rejects.toBeInstanceOf(
      RahimiaAuthExpiredError,
    );
  });

  it("throws RahimiaAuthExpiredError on 0 rows (never returns [] to reconciliation)", async () => {
    const { client } = makeAuthenticatedClient(
      () =>
        new Response("[]", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(client.fetchUmrahRows()).rejects.toBeInstanceOf(
      RahimiaAuthExpiredError,
    );
  });

  it("re-authenticates once when a cached session expires, then returns parsed rows", async () => {
    const staleJar = new RahimiaCookieJar();
    staleJar.setCookie("ASP.NET_SessionId", "old_session_id");
    staleJar.setCookie(".ASPXAUTH", "old_expired_auth_cookie");

    let feedAttempts = 0;
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/UMR/GetUmrGroupViewData")) {
        feedAttempts += 1;
        if (feedAttempts === 1) {
          return new Response("{Logout}", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        return new Response(JSON.stringify([FIXTURE_UP_101532]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", `.ASPXAUTH=${ASPX_AUTH}; Path=/`);
        return new Response("success", { status: 200, headers });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const client = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      session: staleJar,
      fetchImpl: fetchMock,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });

    const rows = await client.fetchUmrahRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.PackageCode).toBe("UP-101532");
    expect(feedAttempts).toBe(2);
    expect(calls.filter((u) => u.includes("/CRM/LoginVerify.aspx"))).toHaveLength(1);
  });

  it("re-authenticates once on stale session in fetchDiscountCanary and does not retry after fresh login or on 429", async () => {
    const staleJar = new RahimiaCookieJar();
    staleJar.setCookie("ASP.NET_SessionId", "old_session_id");
    staleJar.setCookie(".ASPXAUTH", "old_expired_auth_cookie");

    let canaryAttempts = 0;
    const staleCalls: string[] = [];
    const staleFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      staleCalls.push(url);
      if (url.includes("/UMR/GetTotalDiscount/")) {
        canaryAttempts += 1;
        if (canaryAttempts === 1) {
          return new Response("{Logout}", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        return new Response(
          JSON.stringify({
            success: true,
            saleMargin: 0,
            apiMargin: 0,
            totalDiscount: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", `.ASPXAUTH=${ASPX_AUTH}; Path=/`);
        return new Response("success", { status: 200, headers });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const staleClient = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      session: staleJar,
      fetchImpl: staleFetch,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });

    const canary = await staleClient.fetchDiscountCanary("grp-1", "UP-101532");
    expect(canary.totalDiscount).toBe(0);
    expect(canaryAttempts).toBe(2);
    expect(staleCalls.filter((u) => u.includes("/CRM/LoginVerify.aspx"))).toHaveLength(1);

    // Fresh auth must NOT retry on auth expiry
    let freshCanaryAttempts = 0;
    const freshCalls: string[] = [];
    const freshFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      freshCalls.push(url);
      if (url.includes("/UMR/GetTotalDiscount/")) {
        freshCanaryAttempts += 1;
        return new Response("{Logout}", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", `.ASPXAUTH=${ASPX_AUTH}; Path=/`);
        return new Response("success", { status: 200, headers });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const freshClient = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      fetchImpl: freshFetch,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });

    await expect(
      freshClient.fetchDiscountCanary("grp-1", "UP-101532"),
    ).rejects.toBeInstanceOf(RahimiaAuthExpiredError);
    expect(freshCanaryAttempts).toBe(1);
    expect(freshCalls.filter((u) => u.includes("/CRM/LoginVerify.aspx"))).toHaveLength(1);

    // Stale session receiving HTTP 429 must trip cooldown immediately without re-auth retry
    const stale429Jar = new RahimiaCookieJar();
    stale429Jar.setCookie("ASP.NET_SessionId", "old_session_id");
    stale429Jar.setCookie(".ASPXAUTH", "old_expired_auth_cookie");
    let attempts429 = 0;
    const calls429: string[] = [];
    const fetch429 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls429.push(url);
      if (url.includes("/UMR/GetTotalDiscount/")) {
        attempts429 += 1;
        return new Response("Too Many Requests", { status: 429 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const client429 = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      session: stale429Jar,
      fetchImpl: fetch429,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });

    await expect(
      client429.fetchDiscountCanary("grp-1", "UP-101532"),
    ).rejects.toBeInstanceOf(RahimiaCooldownError);
    expect(attempts429).toBe(1);
    expect(calls429.filter((u) => u.includes("/CRM/LoginVerify.aspx"))).toHaveLength(0);
  });

  it("re-authenticates once on stale session in fetchTicketRows and does not retry after fresh login or on 403", async () => {
    const staleJar = new RahimiaCookieJar();
    staleJar.setCookie("ASP.NET_SessionId", "old_session_id");
    staleJar.setCookie(".ASPXAUTH", "old_expired_auth_cookie");

    let ticketAttempts = 0;
    const staleCalls: string[] = [];
    const staleFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      staleCalls.push(url);
      if (url.includes("/TIK/GetTicketGroupViewData")) {
        ticketAttempts += 1;
        if (ticketAttempts === 1) {
          return new Response("{Logout}", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        return new Response(JSON.stringify(FIXTURE_TICKET_ROWS), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", `.ASPXAUTH=${ASPX_AUTH}; Path=/`);
        return new Response("success", { status: 200, headers });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const staleClient = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      session: staleJar,
      fetchImpl: staleFetch,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });

    const rows = await staleClient.fetchTicketRows();
    expect(rows).toHaveLength(FIXTURE_TICKET_ROWS.length);
    expect(ticketAttempts).toBe(2);
    expect(staleCalls.filter((u) => u.includes("/CRM/LoginVerify.aspx"))).toHaveLength(1);

    // Fresh auth must NOT retry on auth expiry
    let freshTicketAttempts = 0;
    const freshCalls: string[] = [];
    const freshFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      freshCalls.push(url);
      if (url.includes("/TIK/GetTicketGroupViewData")) {
        freshTicketAttempts += 1;
        return new Response("{Logout}", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", `ASP.NET_SessionId=${SESSION_ID}; Path=/`);
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", `.ASPXAUTH=${ASPX_AUTH}; Path=/`);
        return new Response("success", { status: 200, headers });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const freshClient = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      fetchImpl: freshFetch,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });

    await expect(freshClient.fetchTicketRows()).rejects.toBeInstanceOf(
      RahimiaAuthExpiredError,
    );
    expect(freshTicketAttempts).toBe(1);
    expect(freshCalls.filter((u) => u.includes("/CRM/LoginVerify.aspx"))).toHaveLength(1);

    // Stale session receiving HTTP 403 must trip cooldown immediately without re-auth retry
    const stale403Jar = new RahimiaCookieJar();
    stale403Jar.setCookie("ASP.NET_SessionId", "old_session_id");
    stale403Jar.setCookie(".ASPXAUTH", "old_expired_auth_cookie");
    let attempts403 = 0;
    const calls403: string[] = [];
    const fetch403 = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls403.push(url);
      if (url.includes("/TIK/GetTicketGroupViewData")) {
        attempts403 += 1;
        return new Response("Forbidden", { status: 403 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const client403 = new RahimiaHttpClient({
      credentials: {
        username: SECRET_USER,
        password: SECRET_PASS,
        baseUrl: "https://www.rahimiagroup.pk",
      },
      session: stale403Jar,
      fetchImpl: fetch403,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });

    await expect(client403.fetchTicketRows()).rejects.toBeInstanceOf(
      RahimiaCooldownError,
    );
    expect(attempts403).toBe(1);
    expect(calls403.filter((u) => u.includes("/CRM/LoginVerify.aspx"))).toHaveLength(0);
  });

  it("rejects embedded userinfo credentials in assertAllowedAlRamlahSyncUrl", () => {
    expect(() =>
      assertAllowedAlRamlahSyncUrl(
        "https://user:pass@alramlahtravels.com/api/admin/vendor-sync",
      ),
    ).toThrow(/embedded credentials/i);
    expect(() =>
      assertAllowedAlRamlahSyncUrl(
        "https://user@alramlahtravels.com/api/admin/vendor-sync",
      ),
    ).toThrow(/embedded credentials/i);
    expect(() =>
      assertAllowedAlRamlahSyncUrl(
        "http://user:pass@127.0.0.1:3000/api/admin/vendor-sync",
      ),
    ).toThrow(/embedded credentials/i);
  });
});
