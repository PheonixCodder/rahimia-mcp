import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalCore } from "../src/core.js";
import {
  AlRamlahVendorSyncPayloadV2_1Schema,
  buildRahimiaVendorSyncV2_1,
} from "../src/formatters/alramlah-studio.js";
import { resetRahimiaPacerState } from "../src/site/pacing.js";
import {
  FIXTURE_TICKET_ROWS,
  FIXTURE_UP_101365_ZERO_SHARING,
  FIXTURE_UP_101532,
  FIXTURE_UP_101570_48_DAY_BUG,
} from "./fixtures/rahimia-fixtures.js";

describe("Spec 0068 AC-6: rahimia-mcp v2.1 Canonical Upgrade", () => {
  let tmp: string;
  let cooldownFile: string;

  beforeEach(() => {
    resetRahimiaPacerState();
    tmp = mkdtempSync(join(tmpdir(), "rahimia-68d-test-"));
    cooldownFile = join(tmp, "cooldown.json");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeOfflineCore(totalDiscount: number): LocalCore {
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

  it("emits v2.1 envelope with authHealth, pricingModel, fulfillmentPolicy, discountCanary, upstreamRefs, and ticket flags", async () => {
    const core = makeOfflineCore(0);
    const exported = await core.exportAlramlah({
      departureDateFrom: "2026-12-21",
      includeTickets: true,
      includeCalculatorCatalog: true,
    });

    const { payload } = exported;
    expect(() => AlRamlahVendorSyncPayloadV2_1Schema.parse(payload)).not.toThrow();
    expect(payload.schemaVersion).toBe("al-ramlah-vendor-sync/v2.1");
    expect(payload.vendor).toBe("rahimia");

    expect(payload.authHealth).toEqual({
      authenticated: true,
      authMode: "session_cookie",
      sessionExpiresAtIso: null,
      requiresOperatorLogin: false,
      cooldownActive: false,
      cooldownUntilIso: null,
      reason: null,
    });

    expect(payload.pricingModel).toEqual({
      priceBasis: "b2b_net",
      supportsCommissionDeduction: false,
      commissionAppliedPkr: 0,
      portalMarkupDetectedPkr: null,
      portalMarkupStrippedPkr: null,
      preDeductedDiscountPkr: 0,
    });

    expect(payload.fulfillmentPolicy).toEqual({
      supplierTier: "direct",
      seatFulfillmentMode: "held_allotment",
      holdTtlMinutes: null,
      bankSettlementReady: true,
      warnings: [],
    });

    expect(payload.discountCanary).toMatchObject({
      checked: true,
      discountGroupId: FIXTURE_UP_101532.GroupOid,
      expectedPackageDiscountPkr: 0,
      observedPackageDiscountPkr: 0,
      drifted: false,
    });
    expect(payload.discountCanary?.checkedAtIso).toBeTruthy();

    const pkg = payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-101084",
    );
    expect(pkg?.isLandOnly).toBe(false);
    expect(pkg?.citySequence).toBe("makkah_madinah");
    expect(pkg?.upstreamRefs).toEqual({
      GroupOid: FIXTURE_UP_101532.GroupOid,
      PackageOid: FIXTURE_UP_101532.Oid,
      GroupCode: "UG-101084",
      PackageCode: "UP-101532",
    });
    expect(pkg?.hotelOptions?.[0]?.upstreamRefs).toEqual({
      GroupOid: FIXTURE_UP_101532.GroupOid,
      PackageOid: FIXTURE_UP_101532.Oid,
      GroupCode: "UG-101084",
      PackageCode: "UP-101532",
    });
    expect(pkg?.outboundFlight?.isDirect).toBe(true);
    expect(pkg?.outboundFlight?.stops).toBe(0);
    expect(pkg?.outboundFlight?.segments).toHaveLength(1);
    expect(pkg?.returnFlight?.segments).toHaveLength(1);

    const rtTicket = payload.tickets.find(
      (t) => t.vendorExternalRef === "rahimia-ticket:TG-10012",
    );
    expect(rtTicket?.isDirect).toBe(true);
    expect(rtTicket?.stops).toBe(0);
    expect(rtTicket?.viaAirportCode).toBeNull();
    expect(rtTicket?.mealIncluded).toBeNull();
    expect(rtTicket?.allowsChildren).toBe(true);
    expect(rtTicket?.allowsInfants).toBe(true);
    expect(rtTicket?.infantPolicy).toBe("on_call");
    expect(rtTicket?.outboundSegments).toHaveLength(1);
    expect(rtTicket?.returnSegments).toHaveLength(1);
    expect(rtTicket?.upstreamRefs).toMatchObject({
      GroupOid: "tg-valid-1",
      GroupNo: "TG-10012",
    });

    expect(payload.quarantinedItems).toHaveLength(1);
    expect(payload.quarantinedItems?.[0]).toMatchObject({
      itemKind: "umrah_package",
      vendorExternalRef: "rahimia:UP-101570",
    });
  });

  it("marks discountCanary.drifted=true when GetTotalDiscount > 0 and rejects wrong vendor / durationDays=0", async () => {
    const core = makeOfflineCore(5000);
    const exported = await core.exportAlramlah({
      departureDateFrom: "2026-12-21",
      includeTickets: false,
    });

    expect(exported.payload.discountCanary).toMatchObject({
      checked: true,
      observedPackageDiscountPkr: 5000,
      drifted: true,
    });
    expect(exported.payload.pricingModel?.preDeductedDiscountPkr).toBe(5000);

    const directRes = buildRahimiaVendorSyncV2_1({
      umrahRows: [FIXTURE_UP_101532],
      todayPkt: "2026-12-21",
    });
    expect(
      AlRamlahVendorSyncPayloadV2_1Schema.safeParse({
        ...directRes.payload,
        vendor: "upsky",
      }).success,
    ).toBe(false);
    expect(
      AlRamlahVendorSyncPayloadV2_1Schema.safeParse({
        ...directRes.payload,
        packages: [
          {
            ...directRes.payload.packages[0]!,
            durationDays: 0,
          },
        ],
      }).success,
    ).toBe(false);
  });
});
