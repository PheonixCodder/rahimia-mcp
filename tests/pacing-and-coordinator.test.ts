import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalCore } from "../src/core.js";
import { registerShutdownHandlers } from "../src/index.js";
import { RahimiaHttpClient } from "../src/site/client.js";
import {
  DEFAULT_COOLDOWN_DURATION_MS,
  MAX_REQUESTS_PER_MINUTE,
  RahimiaCooldownError,
  computeRahimiaJitterMs,
  readPersistedLastSlotAtMs,
  readRahimiaCooldownState,
  resetRahimiaPacerState,
  resolvePacingStatePath,
  runWithRahimiaLock,
  waitForRahimiaPacingSlot,
  markRahimiaRequestCompleted,
} from "../src/site/pacing.js";
import {
  assertCoordinatorRole,
  startCoordinatorServer,
  type CoordinatorHandle,
} from "../src/server.js";
import { FIXTURE_UP_101532 } from "./fixtures/rahimia-fixtures.js";

describe("Anti-ban pacing (.slot.json), FIFO lock & 60m cooldown", () => {
  let tmp: string;
  let cooldownFile: string;

  beforeEach(() => {
    resetRahimiaPacerState();
    tmp = mkdtempSync(join(tmpdir(), "rahimia-pacing-test-"));
    cooldownFile = join(tmp, "cooldown.json");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("persists .slot.json and enforces 4-8s jitter range", async () => {
    expect(resolvePacingStatePath({ cooldownFilePath: cooldownFile })).toBe(
      join(tmp, ".slot.json"),
    );
    expect(computeRahimiaJitterMs(() => 0)).toBe(4_000);
    expect(computeRahimiaJitterMs(() => 0.999999999)).toBe(8_000);

    let now = 1_700_000_000_000;
    const sleeps: number[] = [];
    markRahimiaRequestCompleted(() => now, { cooldownFilePath: cooldownFile });
    expect(readPersistedLastSlotAtMs({ cooldownFilePath: cooldownFile })).toBe(now);

    now += 1_500;
    const waited = await waitForRahimiaPacingSlot({
      cooldownFilePath: cooldownFile,
      nowFn: () => now,
      randomFn: () => 0.5, // ~6000ms target
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      enforceDelayInTest: true,
    });
    expect(waited).toBeGreaterThanOrEqual(2_500);
    expect(waited).toBeLessThanOrEqual(6_500);
    expect(sleeps).toEqual([waited]);
  });

  it("serializes concurrent calls FIFO (concurrency = 1)", async () => {
    const order: string[] = [];
    const p1 = runWithRahimiaLock(async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 20));
      order.push("end-1");
    });
    const p2 = runWithRahimiaLock(async () => {
      order.push("start-2");
      order.push("end-2");
    });
    await Promise.all([p1, p2]);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });

  it.each([429, 403, 500, 502, 503, 504, 520, 524, 530])(
    "trips 60m persistent cooldown.json with 0 retries on HTTP %i",
    async (statusCode) => {
      let feedCalls = 0;
      const nowMs = Date.parse("2026-12-21T12:00:00Z");
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/CRM/Login.aspx")) {
          const headers = new Headers({ "content-type": "text/html" });
          headers.append("set-cookie", "ASP.NET_SessionId=sess123; Path=/");
          return new Response("<html></html>", { status: 200, headers });
        }
        if (url.includes("/CRM/LoginVerify.aspx")) {
          const headers = new Headers({ "content-type": "text/plain" });
          headers.append("set-cookie", ".ASPXAUTH=auth123; Path=/");
          return new Response("success", { status: 200, headers });
        }
        feedCalls += 1;
        return new Response("Error", { status: statusCode });
      }) as unknown as typeof fetch;

      const client = new RahimiaHttpClient({
        credentials: {
          username: "u1",
          password: "p1",
          baseUrl: "https://www.rahimiagroup.pk",
        },
        fetchImpl: fetchMock,
        pacing: {
          cooldownFilePath: cooldownFile,
          nowFn: () => nowMs,
          sleepFn: async () => undefined,
        },
      });

      await expect(client.fetchUmrahRows()).rejects.toBeInstanceOf(
        RahimiaCooldownError,
      );
      expect(feedCalls).toBe(1);

      const snapshot = readRahimiaCooldownState({
        cooldownFilePath: cooldownFile,
        nowFn: () => nowMs,
      });
      expect(snapshot?.active).toBe(true);
      expect(snapshot?.status).toBe(statusCode);
      expect(snapshot?.cooldownUntilMs).toBe(nowMs + DEFAULT_COOLDOWN_DURATION_MS);
    },
  );

  it("trips 60m cooldown on Cloudflare/WAF challenge response", async () => {
    const nowMs = Date.parse("2026-12-21T12:00:00Z");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "ASP.NET_SessionId=sess123; Path=/");
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", ".ASPXAUTH=auth123; Path=/");
        return new Response("success", { status: 200, headers });
      }
      return new Response(
        "<html><head><title>Just a moment...</title></head><body>_cf_chl_opt</body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }) as unknown as typeof fetch;

    const client = new RahimiaHttpClient({
      credentials: {
        username: "u1",
        password: "p1",
        baseUrl: "https://www.rahimiagroup.pk",
      },
      fetchImpl: fetchMock,
      pacing: {
        cooldownFilePath: cooldownFile,
        nowFn: () => nowMs,
        sleepFn: async () => undefined,
      },
    });

    await expect(client.fetchUmrahRows()).rejects.toBeInstanceOf(
      RahimiaCooldownError,
    );
    const snapshot = readRahimiaCooldownState({
      cooldownFilePath: cooldownFile,
      nowFn: () => nowMs,
    });
    expect(snapshot?.status).toBe("challenge");
  });
});

describe("Coordinator strict lock, x-rahimia-token auth, exportAlramlah RPC & SIGINT/SIGTERM cleanup", () => {
  let tmp: string;
  let tokenFile: string;
  let activeHandles: CoordinatorHandle[] = [];

  beforeEach(() => {
    resetRahimiaPacerState();
    tmp = mkdtempSync(join(tmpdir(), "rahimia-coord-test-"));
    tokenFile = join(tmp, "token");
    activeHandles = [];
  });

  afterEach(async () => {
    for (const h of activeHandles) {
      await h.close().catch(() => undefined);
    }
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("throws loudly when coord.role === 'none' (foreign process occupies port)", async () => {
    const foreign = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "some-other-service" }));
    });
    await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
    const addr = foreign.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    try {
      const dummyCore = new LocalCore(port);
      const coord = await startCoordinatorServer(dummyCore, {
        port,
        tokenFile,
        probeRetries: 1,
      });
      expect(coord.role).toBe("none");
      expect(() => assertCoordinatorRole(coord)).toThrow(
        /refusing to bypass single-owner rate-limit lock/i,
      );
    } finally {
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

  it("serves /api/health, enforces x-rahimia-token, exposes exportAlramlah RPC, and cleans up token on SIGINT/SIGTERM", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/CRM/Login.aspx")) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "ASP.NET_SessionId=sess123; Path=/");
        return new Response("<html></html>", { status: 200, headers });
      }
      if (url.includes("/CRM/LoginVerify.aspx")) {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", ".ASPXAUTH=auth123; Path=/");
        return new Response("success", { status: 200, headers });
      }
      if (url.includes("/UMR/GetUmrGroupViewData")) {
        return new Response(JSON.stringify([FIXTURE_UP_101532]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/UMR/GetTotalDiscount/")) {
        return new Response(
          JSON.stringify({ success: true, saleMargin: 0, apiMargin: 0, totalDiscount: 0 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/TIK/GetTicketGroupViewData")) {
        return new Response("[]", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const core = new LocalCore(0, {
      credentials: {
        username: "u1",
        password: "p1",
        baseUrl: "https://www.rahimiagroup.pk",
      },
      fetchImpl: fetchMock,
      pacing: { cooldownFilePath: join(tmp, "cooldown.json"), sleepFn: async () => undefined },
    });

    const coord = await startCoordinatorServer(core, { port: 0, tokenFile });
    activeHandles.push(coord);
    expect(coord.role).toBe("owner");
    expect(existsSync(tokenFile)).toBe(true);
    const token = readFileSync(tokenFile, "utf8").trim();

    // Health endpoint
    const healthRes = await fetch(`http://127.0.0.1:${coord.port}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      name: "rahimia-mcp",
      version: "0.1.0",
    });

    // Unauthorized RPC rejected
    const unauthRes = await fetch(
      `http://127.0.0.1:${coord.port}/api/exportAlramlah`,
      { method: "POST", body: "{}" },
    );
    expect(unauthRes.status).toBe(401);

    // Authorized exportAlramlah RPC succeeds
    const rpcRes = await fetch(
      `http://127.0.0.1:${coord.port}/api/exportAlramlah`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rahimia-token": token,
        },
        body: JSON.stringify({ departureDateFrom: "2026-12-21" }),
      },
    );
    expect(rpcRes.status).toBe(200);
    const body = (await rpcRes.json()) as {
      packageCount: number;
      payload: { vendor: string; schemaVersion: string };
    };
    expect(body.packageCount).toBe(1);
    expect(body.payload.vendor).toBe("rahimia");
    expect(body.payload.schemaVersion).toBe("al-ramlah-vendor-sync/v2.1");

    // Second instance attaches as client
    const second = await startCoordinatorServer(core, {
      port: coord.port,
      tokenFile,
      probeRetries: 1,
    });
    expect(second.role).toBe("client");

    // Idempotent shutdown via registerShutdownHandlers removes owned token file
    const exitSpy = vi.fn();
    const handlers = registerShutdownHandlers(coord, { exitFn: exitSpy });
    await Promise.all([handlers.shutdown("SIGINT"), handlers.shutdown("SIGTERM")]);
    handlers.dispose();
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(existsSync(tokenFile)).toBe(false);
  });

  it("enforces hard <= 4 req/60s sliding-window cap across consecutive calls", async () => {
    expect(MAX_REQUESTS_PER_MINUTE).toBe(4);
    const cooldownFile = join(tmp, "cooldown-rpm.json");
    let now = 1_700_000_000_000;
    const pacing = {
      cooldownFilePath: cooldownFile,
      nowFn: () => now,
      randomFn: () => 0,
      sleepFn: async (ms: number) => {
        now += ms;
      },
    };

    for (let i = 0; i < 4; i += 1) {
      await waitForRahimiaPacingSlot(pacing);
      markRahimiaRequestCompleted(() => now, pacing);
    }

    const wait5 = await waitForRahimiaPacingSlot(pacing);
    expect(wait5).toBeGreaterThanOrEqual(45_000);
  });
});
