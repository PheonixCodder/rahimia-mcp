import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalCore } from "../src/core.js";
import { stripRahimiaVendorBranding } from "../src/formatters/whatsapp-quote.js";
import { resetRahimiaPacerState } from "../src/site/pacing.js";
import {
  FIXTURE_TICKET_ROWS,
  FIXTURE_UP_101365_ZERO_SHARING,
  FIXTURE_UP_101532,
  FIXTURE_UP_101570_48_DAY_BUG,
} from "./fixtures/rahimia-fixtures.js";

describe("LocalCore 7 tools & R-07 GetTotalDiscount canary", () => {
  let tmp: string;
  let cooldownFile: string;

  beforeEach(() => {
    resetRahimiaPacerState();
    tmp = mkdtempSync(join(tmpdir(), "rahimia-core-test-"));
    cooldownFile = join(tmp, "cooldown.json");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function buildOfflineCore(totalDiscount: number): LocalCore {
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
        return new Response(
          JSON.stringify([
            FIXTURE_UP_101532,
            FIXTURE_UP_101365_ZERO_SHARING,
            FIXTURE_UP_101570_48_DAY_BUG,
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/UMR/GetTotalDiscount/")) {
        return new Response(
          JSON.stringify({
            success: true,
            saleMargin: 0,
            apiMargin: 0,
            totalDiscount,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/TIK/GetTicketGroupViewData")) {
        return new Response(JSON.stringify(FIXTURE_TICKET_ROWS), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    return new LocalCore(8792, {
      credentials: {
        username: "agent",
        password: "secret",
        baseUrl: "https://www.rahimiagroup.pk",
      },
      fetchImpl: fetchMock,
      pacing: { cooldownFilePath: cooldownFile, sleepFn: async () => undefined },
    });
  }

  it("emits high-visibility warning in portalMeta.warnings when GetTotalDiscount > 0 (R-07)", async () => {
    const core = buildOfflineCore(5000);
    const exported = await core.exportAlramlah({
      departureDateFrom: "2026-12-21",
      includeTickets: true,
    });

    expect(exported.packageCount).toBe(2);
    expect(exported.quarantinedCount).toBe(1);
    expect(exported.ticketCount).toBe(2);
    expect(exported.payload.portalMeta?.commissionAppliedPkr).toBe(0);
    expect(exported.payload.portalMeta?.priceBasis).toBe("b2b_net");
    expect(
      exported.payload.portalMeta?.warnings?.some((w) =>
        w.includes("totalDiscount=5000"),
      ),
    ).toBe(true);
    expect(
      exported.payload.portalMeta?.warnings?.some((w) => w.includes("UP-101570")),
    ).toBe(true);
  });

  it("supports status, packagesSearch, packageDetails, ticketsSearch, and formatQuote", async () => {
    const core = buildOfflineCore(0);

    const status = await core.status({ includePlaybook: true });
    expect(status.name).toBe("rahimia-mcp");
    expect(status.commissionDeductionPkr).toBe(0);
    expect(status.playbook).toContain("R-01");

    const search = await core.packagesSearch({
      departureDateFrom: "2026-12-21",
      airline: "9P",
      minSeats: 30,
    });
    expect(search.matchedCount).toBe(1);
    expect(search.packages[0]?.vendorExternalRef).toBe("rahimia:UG-101084");

    const details = await core.packageDetails({ packageCode: "UP-101365" });
    expect(details.found).toBe(true);
    expect(details.matchedOptionRef).toBe("rahimia:UP-101365");

    const tickets = await core.ticketsSearch({ category: "umrah" });
    expect(tickets.totalTickets).toBe(1);

    const quote = await core.formatQuote({
      packageCode: "UP-101532",
      markupPkr: 20000,
      pilgrimName: "Ahmad",
      customNote: "Via Rahimia Group rahimiagroup.pk",
    });
    expect(quote.message).toContain("Al Ramlah Travels");
    expect(quote.message).toContain("PKR 321,999"); // 301999 + 20000
    expect(quote.message).not.toContain("301,999");
    expect(quote.message).not.toContain("UP-101532");
    expect(quote.message).not.toContain("UG-101084");
    expect(quote.message).not.toContain("rahimiagroup.pk");
    expect(quote.message).not.toMatch(/Rahimia Group/i);

    // Preserves legitimate hotel "Rahimia Al Palace" and airline "Fly Jinnah"
    expect(
      stripRahimiaVendorBranding("Stay at Rahimia Al Palace flying Fly Jinnah"),
    ).toBe("Stay at Rahimia Al Palace flying Fly Jinnah");
  });
});
