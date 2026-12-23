import { describe, expect, it } from "vitest";
import { parseRahimiaDistanceMeters, parseRahimiaHotel } from "../src/domain/hotels.js";
import { computeRahimiaInfantMarkupPkr } from "../src/domain/pricing.js";
import {
  assertAllowedAlRamlahSyncUrl,
  buildRahimiaVendorSyncV2,
  formatSecondsToHhMm,
  normalizeRahimiaFlightNumber,
  parseRahimiaTimeToSeconds,
} from "../src/formatters/alramlah-studio.js";
import { parseAspNetDateToPktIso } from "../src/platform.js";
import {
  ALL_12_HOTEL_FIXTURES,
  FIXTURE_TICKET_ROWS,
  FIXTURE_UP_101105_BAGGAGE,
  FIXTURE_UP_101365_ZERO_SHARING,
  FIXTURE_UP_101532,
  FIXTURE_UP_101570_48_DAY_BUG,
  FIXTURE_UP_101583_TRIPLE_998,
  pktMidnightToAspNetDate,
} from "./fixtures/rahimia-fixtures.js";

describe("R-03 PKT UTC+5 /Date(ms)/ conversion", () => {
  it("converts /Date(1803495600000)/ to 2027-02-25 (PKT UTC+5, not UTC 2027-02-24)", () => {
    const utcIso = new Date(1803495600000).toISOString().slice(0, 10);
    expect(utcIso).toBe("2027-02-24");
    expect(parseAspNetDateToPktIso("/Date(1803495600000)/")).toBe("2027-02-25");
    expect(parseAspNetDateToPktIso("/Date(1803495600000)/")).not.toBe("2027-02-24");
    expect(parseAspNetDateToPktIso("/Date(1805137200000)/")).toBe("2027-03-16");
    expect(parseAspNetDateToPktIso("/Date(1796670000000)/")).toBe("2026-12-08");
    expect(parseAspNetDateToPktIso("2027-02-25T00:00:00")).toBe("2027-02-25");
    expect(parseAspNetDateToPktIso("not-a-date")).toBeNull();
  });
});

describe("R-04 DepartureFligntNo / ArrivalFligntNo typo guard & next-day logic", () => {
  it("prefixes numeric flight numbers with AirlineID and detects arrivesNextDay", () => {
    expect(normalizeRahimiaFlightNumber("586", "9P")).toBe("9P586");
    expect(normalizeRahimiaFlightNumber("735", "SV")).toBe("SV735");
    expect(normalizeRahimiaFlightNumber("SV-738", "SV")).toBe("SV738");
    expect(formatSecondsToHhMm(parseRahimiaTimeToSeconds(81900))).toBe("22:45");
    expect(formatSecondsToHhMm(parseRahimiaTimeToSeconds(20100))).toBe("05:35");
    expect(parseRahimiaTimeToSeconds("22:45:00")).toBe(81900);
    expect(parseRahimiaTimeToSeconds("05:35")).toBe(20100);

    const correctedRow = {
      ...FIXTURE_UP_101532,
      PackageCode: "UP-CORRECTED",
      GroupCode: "UG-CORRECTED",
      GroupOid: "grp-corrected",
      DepartureFligntNo: undefined,
      ArrivalFligntNo: undefined,
      DepartureFlightNo: "723",
      ArrivalFlightNo: "726",
      Airline: "SV-Saudi Arabian Airlines",
      AirlineID: "SV",
      DepartureETD: "10:30",
      DepartureETA: "14:20:00",
      ArrivalETD: "18:10",
      ArrivalETA: "00:50",
    };

    const result = buildRahimiaVendorSyncV2({
      umrahRows: [FIXTURE_UP_101532, correctedRow],
      todayPkt: "2026-12-21",
    });

    const p9 = result.payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-101084",
    );
    expect(p9?.outboundFlight?.flightNumber).toBe("9P586");
    expect(p9?.outboundFlight?.arrivesNextDay).toBe(false);
    expect(p9?.returnFlight?.flightNumber).toBe("9P587");
    expect(p9?.returnFlight?.departureTime).toBe("22:45");
    expect(p9?.returnFlight?.arrivalTime).toBe("05:35");
    expect(p9?.returnFlight?.arrivesNextDay).toBe(true);

    const sv = result.payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-CORRECTED",
    );
    expect(sv?.outboundFlight?.flightNumber).toBe("SV723");
    expect(sv?.returnFlight?.flightNumber).toBe("SV726");
    expect(sv?.returnFlight?.arrivesNextDay).toBe(true);
  });
});

describe("R-05 UP-101570 48-day return-date quarantine", () => {
  it("quarantines UP-101570 (48d vs 20N) and records warning in portalMeta.warnings", () => {
    const res = buildRahimiaVendorSyncV2({
      umrahRows: [FIXTURE_UP_101532, FIXTURE_UP_101570_48_DAY_BUG],
      todayPkt: "2026-12-21",
    });

    expect(res.payload.packages).toHaveLength(1);
    expect(res.payload.packages[0]?.vendorExternalRef).toBe("rahimia:UG-101084");
    expect(res.quarantinedRows).toHaveLength(1);
    expect(res.quarantinedRows[0]?.packageCode).toBe("UP-101570");
    expect(res.payload.portalMeta?.warnings?.some((w) => w.includes("UP-101570"))).toBe(
      true,
    );
    expect(res.payload.portalMeta?.warnings?.some((w) => w.includes("48d"))).toBe(
      true,
    );
  });
});

describe("R-06 UP-101365 Sharing=0 guard & *998 preservation", () => {
  it("maps Sharing=0 to null, selects lead option by lowest POSITIVE price, and preserves *998", () => {
    const expensiveTwin = {
      ...FIXTURE_UP_101365_ZERO_SHARING,
      PackageCode: "UP-101366",
      Sharing: 380000,
      QuadRoom: 390000,
      TripleRoom: 410000,
      DoubleRoom: 480000,
    };

    const res = buildRahimiaVendorSyncV2({
      umrahRows: [
        expensiveTwin,
        FIXTURE_UP_101365_ZERO_SHARING,
        FIXTURE_UP_101583_TRIPLE_998,
      ],
      todayPkt: "2026-12-21",
    });

    const vocoPkg = res.payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-101035",
    );
    expect(vocoPkg?.trueNetPkr.sharing).toBeNull();
    expect(vocoPkg?.trueNetPkr.quint).toBeNull();
    expect(vocoPkg?.trueNetPkr.quad).toBe(349999);
    expect(vocoPkg?.trueNetPkr.childWithoutBed).toBeNull();
    expect(vocoPkg?.trueNetPkr.infant).toBeNull();
    expect(vocoPkg?.hotelOptions?.[0]?.optionRef).toBe("rahimia:UP-101365");
    expect(vocoPkg?.hotelOptions?.[1]?.optionRef).toBe("rahimia:UP-101366");
    expect(vocoPkg?.makkahHotel.latitude).toBeUndefined();
    expect(vocoPkg?.makkahHotel.longitude).toBeUndefined();

    const pkg998 = res.payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-101119",
    );
    expect(pkg998?.trueNetPkr.triple).toBe(363998);
  });
});

describe("R-07, R-08, R-09 inclusions, sparse baggage, grouping & all 12 HotelOids", () => {
  it("parses all 12 verbatim HotelOid GUIDs from Report 07 §4 accurately", () => {
    for (const fixture of ALL_12_HOTEL_FIXTURES) {
      const parsed = parseRahimiaHotel({
        rawName: fixture.name,
        hotelOid: fixture.oid,
      });
      expect(parsed.vendorHotelRef).toBe(fixture.oid);
      expect(parsed.distanceMeters).toBe(fixture.distanceMeters);
      expect(parsed.isShuttle).toBe(fixture.isShuttle);
      expect(parsed.orSimilar).toBe(fixture.orSimilar);
      expect(parsed.name.length).toBeLessThanOrEqual(160);
    }
  });

  it("parses mtr and mtrs distance units including ranges", () => {
    expect(parseRahimiaDistanceMeters("HOTEL AL NOOR 850 mtr")).toBe(850);
    expect(parseRahimiaDistanceMeters("HOTEL AL NOOR (500-550 mtrs)")).toBe(550);
    expect(
      parseRahimiaHotel({ rawName: "HOTEL AL NOOR (500-550 MTRS)" }).distanceMeters,
    ).toBe(550);
    expect(
      parseRahimiaHotel({ rawName: "HOTEL AL NOOR 850 mtr" }).distanceMeters,
    ).toBe(850);
  });

  it("sets R-07 priceBasis/commission, R-08 inclusions/sparse baggage, R-09 filters/refs/stays", () => {
    const inactiveRow = {
      ...FIXTURE_UP_101532,
      PackageCode: "UP-INACTIVE",
      GroupCode: "UG-INACTIVE",
      GroupOid: "grp-inactive",
      Active: false,
    };
    const disabledRow = {
      ...FIXTURE_UP_101532,
      PackageCode: "UP-DISABLED",
      GroupCode: "UG-DISABLED",
      GroupOid: "grp-disabled",
      DisableForCustomer: true,
    };
    const expiredRow = {
      ...FIXTURE_UP_101532,
      PackageCode: "UP-EXPIRED",
      GroupCode: "UG-EXPIRED",
      GroupOid: "grp-expired",
      DepartureDate: pktMidnightToAspNetDate("2026-12-10"),
      ArrivalDate: pktMidnightToAspNetDate("2026-12-29"),
    };
    const longHotelNameRow = {
      ...FIXTURE_UP_101532,
      PackageCode: "UP-LONG-NAME",
      GroupCode: "UG-LONG-NAME",
      GroupOid: "grp-long",
      MakkahHotel: `${"VERY LONG HOTEL NAME ".repeat(12)}(800 METER)`,
    };

    const res = buildRahimiaVendorSyncV2({
      umrahRows: [
        FIXTURE_UP_101532,
        FIXTURE_UP_101105_BAGGAGE,
        inactiveRow,
        disabledRow,
        expiredRow,
        longHotelNameRow,
      ],
      todayPkt: "2026-12-21",
      includeCalculatorCatalog: true,
    });

    expect(res.payload.vendor).toBe("rahimia");
    expect(res.payload.schemaVersion).toBe("al-ramlah-vendor-sync/v2.1");
    expect(res.payload.portalMeta?.priceBasis).toBe("b2b_net");
    expect(res.payload.portalMeta?.commissionAppliedPkr).toBe(0);
    expect(res.filteredInactiveCount).toBe(2);
    expect(res.filteredExpiredCount).toBe(1);

    const blankBag = res.payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-101084",
    );
    expect(blankBag?.includesVisa).toBe(true);
    expect(blankBag?.includesTransport).toBe(true);
    expect(blankBag?.includesZiyarat).toBe(false);
    expect(blankBag?.giftedInclusions).toEqual([]);
    expect(blankBag?.outboundFlight?.mealIncluded).toBeNull();
    expect(blankBag?.outboundFlight?.baggage).toBeNull();
    expect(blankBag?.returnFlight?.baggage).toBeNull();
    expect(blankBag?.flightGroupKey).toBe("LHE-JED:9P:2027-02-25:2027-03-16");
    expect(blankBag?.stays).toHaveLength(2);
    expect(blankBag?.stays?.[0]?.leg).toBe(1);
    expect(blankBag?.stays?.[1]?.leg).toBe(2);

    const withBag = res.payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-100969",
    );
    expect(withBag?.outboundFlight?.baggage).toBe("20 KG");
    expect(withBag?.returnFlight?.baggage).toBe("30 KG");

    const longPkg = res.payload.packages.find(
      (p) => p.vendorExternalRef === "rahimia:UG-LONG-NAME",
    );
    expect(longPkg?.makkahHotel.name.length).toBeLessThanOrEqual(160);
    expect(longPkg?.makkahHotel.distanceMeters).toBe(800);
    expect(res.payload.calculatorCatalog?.hotels?.length).toBeGreaterThanOrEqual(2);
  });
});

describe("R-10 ticket group clustering, infant markup & URL allowlist", () => {
  it("clusters legs chronologically and skips FareOnCall / zero-fare / expired tickets", () => {
    const res = buildRahimiaVendorSyncV2({
      umrahRows: [],
      ticketRows: FIXTURE_TICKET_ROWS,
      todayPkt: "2026-12-21",
    });

    expect(res.payload.tickets).toHaveLength(2);

    const rt = res.payload.tickets.find(
      (t) => t.vendorExternalRef === "rahimia-ticket:TG-10012",
    );
    expect(rt?.isRoundTrip).toBe(true);
    expect(rt?.category).toBe("umrah");
    expect(rt?.outboundDate).toBe("2027-02-25");
    expect(rt?.returnDate).toBe("2027-03-10");
    expect(rt?.outboundFlightNumber).toBe("SV735");
    expect(rt?.returnFlightNumber).toBe("SV738");
    expect(rt?.seatsAvailable).toBe(14);
    expect(rt?.trueNetPkr).toEqual({
      adult: 165000,
      child: null,
      infant: null,
    });

    const uae = res.payload.tickets.find(
      (t) => t.vendorExternalRef === "rahimia-ticket:TG-10016",
    );
    expect(uae?.isRoundTrip).toBe(false);
    expect(uae?.category).toBe("uae_one_way");
    expect(uae?.baggage).toBeNull();
  });

  it("matches unified infant markup formula (+0 on zero markup, >=2500 on positive markup)", () => {
    expect(
      computeRahimiaInfantMarkupPkr(30000, { markupPkr: 0, markupPercent: 0 }),
    ).toBe(0);
    expect(
      computeRahimiaInfantMarkupPkr(30000, { markupPkr: 4000, markupPercent: 0 }),
    ).toBe(2500);
    expect(
      computeRahimiaInfantMarkupPkr(30000, { markupPkr: 20000, markupPercent: 0 }),
    ).toBe(5000);
    expect(
      computeRahimiaInfantMarkupPkr(30000, {
        markupPkr: 0,
        markupPercent: 10,
      }),
    ).toBe(3000);
    expect(
      computeRahimiaInfantMarkupPkr(30000, {
        markupPkr: 20000,
        markupPercent: 0,
        infantMarkupPkr: 1500,
      }),
    ).toBe(1500);
    expect(
      computeRahimiaInfantMarkupPkr(0, { markupPkr: 20000, markupPercent: 0 }),
    ).toBe(0);
  });

  it("enforces strict Al Ramlah sync URL allowlist", () => {
    expect(
      assertAllowedAlRamlahSyncUrl("https://alramlahtravels.com/api/admin/vendor-sync")
        .hostname,
    ).toBe("alramlahtravels.com");
    expect(
      assertAllowedAlRamlahSyncUrl(
        "https://staging.alramlahtravels.com/api/admin/vendor-sync",
      ).hostname,
    ).toBe("staging.alramlahtravels.com");
    expect(
      assertAllowedAlRamlahSyncUrl("http://127.0.0.1:3000/api/admin/vendor-sync")
        .hostname,
    ).toBe("127.0.0.1");
    expect(
      assertAllowedAlRamlahSyncUrl("http://localhost:3000/api/admin/vendor-sync")
        .hostname,
    ).toBe("localhost");
    expect(
      assertAllowedAlRamlahSyncUrl("http://[::1]:3000/api/admin/vendor-sync")
        .hostname,
    ).toBe("[::1]");

    expect(() =>
      assertAllowedAlRamlahSyncUrl("http://alramlahtravels.com/api/admin/vendor-sync"),
    ).toThrow(/allowlist/i);
    expect(() =>
      assertAllowedAlRamlahSyncUrl("https://www.rahimiagroup.pk/UMR/GetUmrGroupViewData"),
    ).toThrow(/CONST-SEC-01/);
    expect(() =>
      assertAllowedAlRamlahSyncUrl("https://rahimiagroup.com/"),
    ).toThrow(/CONST-SEC-01/);
    expect(() =>
      assertAllowedAlRamlahSyncUrl("https://evil.example.com/hook"),
    ).toThrow(/allowlist/i);
  });
});
