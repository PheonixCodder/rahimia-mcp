import { z } from "zod";
import { loadAlRamlahSyncConfig } from "../config-vault.js";
import {
  MAX_SYNC_HOTEL_NAME_LENGTH,
  normalizeRahimiaCoordinates,
  parseRahimiaHotel,
} from "../domain/hotels.js";
import { lowestPositiveTierPrice, positiveNetOrNull } from "../domain/pricing.js";
import { logger, scrubRahimiaSecrets } from "../logger.js";
import {
  computeInclusiveDurationDays,
  diffCalendarDays,
  isValidIsoCalendarDate,
  parseAspNetDateToPktIso,
  todayPktIsoDate,
} from "../platform.js";
import type { RahimiaTicketRow, RahimiaUmrahRow } from "../site/schemas.js";

export const MIN_TOKEN_LENGTH = 24;
export const MAX_WARNINGS = 50;
export const MAX_WARNING_LENGTH = 300;
const MAX_QUARANTINE_DIFF_DAYS = 2;

const isoCalendarDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Format: YYYY-MM-DD")
  .refine(
    isValidIsoCalendarDate,
    "Must be a real Gregorian calendar date (YYYY-MM-DD)",
  );

const nullableAirlineCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .refine(
    (v) => v === null || /^[A-Z0-9]{2,3}$/.test(v),
    "Airline code must be 2–3 alphanumeric IATA/ICAO characters",
  );

const nullableNonNegativeNetPkrSchema = z
  .number()
  .finite()
  .min(0)
  .max(500_000_000)
  .nullable();

export const AlRamlahVendorSyncStayLegV2Schema = z.object({
  leg: z.number().int().min(1).max(10),
  city: z.enum(["makkah", "madinah"]),
  hotelName: z.string().trim().min(1).max(MAX_SYNC_HOTEL_NAME_LENGTH),
  stars: z.number().finite().min(0).max(7).nullable().optional(),
  distanceMeters: z.number().int().min(0).max(50_000).nullable().optional(),
  isShuttle: z.boolean().optional(),
  orSimilar: z.boolean().optional(),
  nights: z.number().int().min(0).max(90),
});

export const AlRamlahVendorSyncHotelV2Schema = z.object({
  name: z.string().trim().min(1).max(MAX_SYNC_HOTEL_NAME_LENGTH),
  stars: z.number().finite().min(0).max(7).nullable(),
  distanceMeters: z.number().int().min(0).max(50_000).nullable(),
  isShuttle: z.boolean(),
  road: z.string().trim().max(160).nullable().optional().default(null),
  orSimilar: z.boolean().optional(),
  googleMapsUrl: z.string().trim().max(2048).nullable().optional(),
  latitude: z.number().finite().min(-90).max(90).nullable().optional(),
  longitude: z.number().finite().min(-180).max(180).nullable().optional(),
  vendorHotelRef: z.string().trim().max(160).nullable().optional(),
});

export const AlRamlahVendorSyncHotelOptionV2Schema = z.object({
  optionRef: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(240),
  makkahNights: z.number().int().min(0).max(90),
  madinahNights: z.number().int().min(0).max(90),
  makkahHotel: AlRamlahVendorSyncHotelV2Schema,
  madinahHotel: AlRamlahVendorSyncHotelV2Schema.nullable(),
  stays: z.array(AlRamlahVendorSyncStayLegV2Schema).max(10).optional(),
  trueNetPkr: z.object({
    sharing: nullableNonNegativeNetPkrSchema,
    quint: nullableNonNegativeNetPkrSchema,
    quad: nullableNonNegativeNetPkrSchema,
    triple: nullableNonNegativeNetPkrSchema,
    double: nullableNonNegativeNetPkrSchema,
    childWithoutBed: nullableNonNegativeNetPkrSchema,
    infant: nullableNonNegativeNetPkrSchema,
  }),
});

export const AlRamlahVendorSyncOutboundFlightV2Schema = z.object({
  flightNumber: z.string().trim().min(1).max(32),
  departureDate: isoCalendarDateSchema,
  departureTime: z.string().trim().max(32).nullable(),
  arrivalTime: z.string().trim().max(32).nullable(),
  arrivesNextDay: z.boolean().optional(),
  baggage: z.string().trim().max(160).nullable(),
  mealIncluded: z.boolean().nullable(),
  isDirect: z.boolean(),
});

export const AlRamlahVendorSyncReturnFlightV2Schema = z.object({
  flightNumber: z.string().trim().min(1).max(32),
  departureDate: isoCalendarDateSchema,
  departureTime: z.string().trim().max(32).nullable(),
  arrivalTime: z.string().trim().max(32).nullable(),
  arrivesNextDay: z.boolean().optional(),
  baggage: z.string().trim().max(160).nullable(),
});

export const AlRamlahVendorSyncPackageV2Schema = z
  .object({
    vendorExternalRef: z.string().trim().min(1).max(160),
    flightGroupKey: z.string().trim().min(1).max(160),
    upstreamSource: z.string().trim().max(64).nullable().optional().default(null),
    packageMode: z.enum(["with_flight", "land_only"]),
    title: z.string().trim().min(1).max(240),
    durationDays: z.number().int().min(0).max(120),
    makkahNights: z.number().int().min(0).max(90),
    madinahNights: z.number().int().min(0).max(90),
    gatewayCode: z.string().trim().min(2).max(8).toUpperCase(),
    arrivalAirportCode: z.string().trim().min(2).max(8).toUpperCase(),
    returnAirportCode: z.string().trim().max(8).toUpperCase().nullable(),
    sectorSummary: z.string().trim().max(120),
    airlineName: z.string().trim().min(1).max(120),
    airlineIataCode: nullableAirlineCodeSchema,
    outboundFlight: AlRamlahVendorSyncOutboundFlightV2Schema.nullable(),
    returnFlight: AlRamlahVendorSyncReturnFlightV2Schema.nullable(),
    seatsAvailable: z.number().int().min(0).max(2000),
    makkahHotel: AlRamlahVendorSyncHotelV2Schema,
    madinahHotel: AlRamlahVendorSyncHotelV2Schema.nullable(),
    stays: z.array(AlRamlahVendorSyncStayLegV2Schema).max(10).optional(),
    includesVisa: z.boolean(),
    includesTransport: z.boolean(),
    includesZiyarat: z.boolean(),
    giftedInclusions: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
    trueNetPkr: z.object({
      sharing: nullableNonNegativeNetPkrSchema,
      quint: nullableNonNegativeNetPkrSchema,
      quad: nullableNonNegativeNetPkrSchema,
      triple: nullableNonNegativeNetPkrSchema,
      double: nullableNonNegativeNetPkrSchema,
      childWithoutBed: nullableNonNegativeNetPkrSchema,
      infant: nullableNonNegativeNetPkrSchema,
    }),
    hotelOptions: z
      .array(AlRamlahVendorSyncHotelOptionV2Schema)
      .max(2000)
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.outboundFlight &&
      data.returnFlight &&
      data.returnFlight.departureDate < data.outboundFlight.departureDate
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["returnFlight", "departureDate"],
        message: `returnFlight departureDate (${data.returnFlight.departureDate}) must be on or after outboundFlight departureDate (${data.outboundFlight.departureDate})`,
      });
    }
  });

export const AlRamlahVendorSyncTicketV2Schema = z
  .object({
    vendorExternalRef: z.string().trim().min(1).max(160),
    upstreamSource: z.string().trim().max(64).nullable().optional().default(null),
    category: z.enum([
      "umrah",
      "ksa_one_way",
      "uae_one_way",
      "gulf_other",
      "uk_other",
    ]),
    isRoundTrip: z.boolean(),
    originCode: z.string().trim().min(2).max(8).toUpperCase(),
    destinationCode: z.string().trim().min(2).max(8).toUpperCase(),
    sector: z.string().trim().min(3).max(64),
    airlineName: z.string().trim().min(1).max(120),
    airlineIataCode: nullableAirlineCodeSchema,
    outboundFlightNumber: z.string().trim().min(1).max(32),
    outboundDate: isoCalendarDateSchema,
    outboundTime: z.string().trim().max(16).nullable(),
    returnFlightNumber: z.string().trim().max(32).nullable(),
    returnDate: isoCalendarDateSchema.nullable(),
    returnTime: z.string().trim().max(16).nullable(),
    baggage: z.string().trim().max(160).nullable(),
    mealIncluded: z.boolean(),
    seatsAvailable: z.number().int().min(0).max(2000),
    trueNetPkr: z.object({
      adult: z.number().finite().positive().max(500_000_000),
      child: nullableNonNegativeNetPkrSchema,
      infant: nullableNonNegativeNetPkrSchema,
    }),
  })
  .superRefine((data, ctx) => {
    if (data.isRoundTrip && (!data.returnDate || data.returnDate.trim() === "")) {
      ctx.addIssue({
        code: "custom",
        path: ["returnDate"],
        message: "returnDate is required for round-trip tickets",
      });
    }
    if (data.returnDate && data.returnDate < data.outboundDate) {
      ctx.addIssue({
        code: "custom",
        path: ["returnDate"],
        message: `returnDate (${data.returnDate}) must be on or after outboundDate (${data.outboundDate})`,
      });
    }
  });

export const AlRamlahVendorSyncCalculatorCatalogV2Schema = z.object({
  hotels: z
    .array(
      z.object({
        vendorHotelRef: z.string().trim().min(1).max(160),
        name: z.string().trim().min(1).max(MAX_SYNC_HOTEL_NAME_LENGTH),
        city: z.enum(["makkah", "madinah"]),
        stars: z.number().finite().min(0).max(7).nullable(),
        distanceMeters: z.number().int().min(0).max(50_000).nullable(),
        isShuttle: z.boolean(),
        road: z.string().trim().max(160).nullable().optional().default(null),
        orSimilar: z.boolean().optional(),
        googleMapsUrl: z.string().trim().max(2048).nullable().optional(),
        latitude: z.number().finite().min(-90).max(90).nullable().optional(),
        longitude: z.number().finite().min(-180).max(180).nullable().optional(),
        images: z.array(z.string().trim().min(1).max(2048)).max(20).optional(),
        sharingNetNightlyPkr: nullableNonNegativeNetPkrSchema.optional(),
        privateRoomNetNightlyPkr: nullableNonNegativeNetPkrSchema.optional(),
      }),
    )
    .max(1000)
    .optional(),
});

export const AlRamlahVendorSyncPortalMetaV2Schema = z.object({
  portalMarkupStrippedPkr: z.number().finite().optional(),
  portalMarkupDetectedPkr: z.number().finite().optional(),
  commissionAppliedPkr: z.number().finite().min(0).max(500_000).optional(),
  upskyCommissionAppliedPkr: z.number().finite().optional(),
  priceBasis: z
    .enum(["b2b_net", "commission_gross", "public_retail"])
    .optional(),
  warnings: z.array(z.string().max(MAX_WARNING_LENGTH)).max(MAX_WARNINGS).optional(),
});

export const AlRamlahVendorSyncPayloadV2Schema = z.object({
  schemaVersion: z.literal("al-ramlah-vendor-sync/v2"),
  vendor: z.literal("rahimia"),
  exportedAtIso: z.string().trim().min(1),
  portalMeta: AlRamlahVendorSyncPortalMetaV2Schema.optional(),
  packages: z.array(AlRamlahVendorSyncPackageV2Schema).max(5000).default([]),
  tickets: z.array(AlRamlahVendorSyncTicketV2Schema).max(5000).default([]),
  calculatorCatalog: AlRamlahVendorSyncCalculatorCatalogV2Schema.optional(),
});

export type AlRamlahVendorSyncStayLegV2 = z.infer<
  typeof AlRamlahVendorSyncStayLegV2Schema
>;
export type AlRamlahVendorSyncHotelV2 = z.infer<
  typeof AlRamlahVendorSyncHotelV2Schema
>;
export type AlRamlahVendorSyncHotelOptionV2 = z.infer<
  typeof AlRamlahVendorSyncHotelOptionV2Schema
>;
export type AlRamlahVendorSyncPackageV2 = z.infer<
  typeof AlRamlahVendorSyncPackageV2Schema
>;
export type AlRamlahVendorSyncTicketV2 = z.infer<
  typeof AlRamlahVendorSyncTicketV2Schema
>;
export type AlRamlahVendorSyncPayloadV2 = z.infer<
  typeof AlRamlahVendorSyncPayloadV2Schema
>;

export interface QuarantinedRahimiaRow {
  packageCode: string;
  groupCode: string;
  reason: string;
}

const KNOWN_AIRLINE_NAMES: Readonly<Record<string, string>> = {
  "9P": "Fly Jinnah",
  SV: "Saudi Arabian Airlines",
  PA: "Airblue",
  PK: "Pakistan International Airlines",
  PF: "AirSial",
  ER: "SereneAir",
  XY: "flynas",
  F3: "flyadeal",
};

const TIME_STRING_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Parses numeric seconds-from-midnight OR `"HH:MM"` / `"HH:MM:SS"` strings (`R-04`).
 */
export function parseRahimiaTimeToSeconds(
  raw: number | string | null | undefined,
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0 || raw >= 172_800) return null;
    return Math.round(raw);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = TIME_STRING_RE.exec(trimmed);
  if (!match?.[1] || !match?.[2]) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  const ss = match[3] ? Number(match[3]) : 0;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  return hh * 3600 + mm * 60 + ss;
}

export function formatSecondsToHhMm(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  const wrapped = Math.floor(seconds) % 86_400;
  const hh = Math.floor(wrapped / 3600);
  const mm = Math.floor((wrapped % 3600) / 60);
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

export function normalizeAirlineIata(
  rawCode: string | null | undefined,
  rawAirline: string | null | undefined,
): string | null {
  const cleaned = (rawCode ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (/^[A-Z0-9]{2,3}$/.test(cleaned)) {
    return cleaned;
  }
  const prefixMatch = /^([A-Z0-9]{2,3})\s*[-–]/i.exec((rawAirline ?? "").trim());
  if (prefixMatch?.[1]) {
    const candidate = prefixMatch[1].toUpperCase();
    if (/^[A-Z0-9]{2,3}$/.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function normalizeRahimiaAirlineName(
  iataCode: string | null,
  rawAirline: string | null | undefined,
): string {
  if (iataCode && KNOWN_AIRLINE_NAMES[iataCode]) {
    return KNOWN_AIRLINE_NAMES[iataCode];
  }
  const stripped = (rawAirline ?? "")
    .trim()
    .replace(/^[A-Z0-9]{2,3}\s*[-–]\s*/i, "")
    .trim();
  if (stripped) return stripped.slice(0, 120);
  return iataCode ?? "Airline TBC";
}

/**
 * Normalizes Rahimia flight numbers (handles `DepartureFligntNo` / `ArrivalFligntNo` typos
 * and prefixes numeric-only strings with `AirlineID`, e.g., `"586"` + `"9P"` -> `"9P586"` — `R-04`).
 */
export function normalizeRahimiaFlightNumber(
  rawFlightNo: string | null | undefined,
  airlineIata: string | null,
): string {
  const trimmed = (rawFlightNo ?? "").trim().toUpperCase();
  if (!trimmed) return (airlineIata ?? "TBC").slice(0, 32);
  if (/^\d+$/.test(trimmed)) {
    return `${airlineIata ?? ""}${trimmed}`.slice(0, 32);
  }
  return trimmed.replace(/[\s-]+/g, "").slice(0, 32);
}

/**
 * Preserves trimmed non-empty baggage verbatim (e.g. `"20 KG"`, `"30KG"`);
 * returns `null` when empty (`R-08`: NEVER fabricates `23/46 KG`).
 */
export function normalizeSparseBaggage(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 160) : null;
}

function normalizeAirportCode(
  raw: string | null | undefined,
  fallback: string,
): string {
  const cleaned = (raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
  return cleaned.length >= 2 ? cleaned : fallback;
}

function boundWarning(raw: string): string {
  const scrubbed = scrubRahimiaSecrets(raw).replace(/\s+/g, " ").trim();
  return scrubbed.length > MAX_WARNING_LENGTH
    ? `${scrubbed.slice(0, MAX_WARNING_LENGTH - 3)}...`
    : scrubbed;
}

function buildStayLegs(
  makkahHotel: AlRamlahVendorSyncHotelV2,
  makkahNights: number,
  madinahHotel: AlRamlahVendorSyncHotelV2 | null,
  madinahNights: number,
): AlRamlahVendorSyncStayLegV2[] {
  const legs: AlRamlahVendorSyncStayLegV2[] = [
    {
      leg: 1,
      city: "makkah",
      hotelName: makkahHotel.name,
      stars: makkahHotel.stars,
      distanceMeters: makkahHotel.distanceMeters,
      isShuttle: makkahHotel.isShuttle,
      orSimilar: makkahHotel.orSimilar,
      nights: Math.max(0, Math.min(90, Math.round(makkahNights))),
    },
  ];
  if (madinahHotel) {
    legs.push({
      leg: 2,
      city: "madinah",
      hotelName: madinahHotel.name,
      stars: madinahHotel.stars,
      distanceMeters: madinahHotel.distanceMeters,
      isShuttle: madinahHotel.isShuttle,
      orSimilar: madinahHotel.orSimilar,
      nights: Math.max(0, Math.min(90, Math.round(madinahNights))),
    });
  }
  return legs;
}

function compareHotelOptions(
  a: { optionRef: string; trueNetPkr: AlRamlahVendorSyncPackageV2["trueNetPkr"] },
  b: { optionRef: string; trueNetPkr: AlRamlahVendorSyncPackageV2["trueNetPkr"] },
): number {
  const diff =
    lowestPositiveTierPrice(a.trueNetPkr) - lowestPositiveTierPrice(b.trueNetPkr);
  if (diff !== 0) return diff;
  const tierOrder: ReadonlyArray<keyof AlRamlahVendorSyncPackageV2["trueNetPkr"]> = [
    "sharing",
    "quad",
    "triple",
    "double",
  ];
  for (const key of tierOrder) {
    const av = a.trueNetPkr[key] ?? Number.MAX_SAFE_INTEGER;
    const bv = b.trueNetPkr[key] ?? Number.MAX_SAFE_INTEGER;
    if (av !== bv) return av - bv;
  }
  return a.optionRef.localeCompare(b.optionRef);
}

interface MappedUmrahRow {
  groupKey: string;
  groupCode: string;
  packageCode: string;
  pkg: AlRamlahVendorSyncPackageV2;
  option: AlRamlahVendorSyncHotelOptionV2;
}

export interface TransformRahimiaInventoryResult {
  payload: AlRamlahVendorSyncPayloadV2;
  quarantinedRows: QuarantinedRahimiaRow[];
  filteredInactiveCount: number;
  filteredExpiredCount: number;
  warnings: string[];
}

function classifyTicketCategory(
  originCode: string,
  destinationCode: string,
  isRoundTrip: boolean,
): AlRamlahVendorSyncTicketV2["category"] {
  const pair = [originCode.toUpperCase(), destinationCode.toUpperCase()];
  if (pair.some((c) => ["JED", "MED", "TIF", "YNB"].includes(c))) {
    return isRoundTrip ? "umrah" : "ksa_one_way";
  }
  if (pair.some((c) => ["DXB", "SHJ", "AUH", "RKT", "FJR", "DWC"].includes(c))) {
    return "uae_one_way";
  }
  if (pair.some((c) => ["LHR", "MAN", "BHX", "LGW", "STN"].includes(c))) {
    return "uk_other";
  }
  return "gulf_other";
}

function mapRahimiaTickets(
  rows: readonly RahimiaTicketRow[],
  todayPkt: string,
): AlRamlahVendorSyncTicketV2[] {
  const clusters = new Map<string, RahimiaTicketRow[]>();
  for (const row of rows) {
    const clusterKey = (row.GroupOid || row.GroupNo || row.PackageCode || row.Oid || "").trim();
    if (!clusterKey) continue;
    const list = clusters.get(clusterKey);
    if (list) {
      list.push(row);
    } else {
      clusters.set(clusterKey, [row]);
    }
  }

  const out: AlRamlahVendorSyncTicketV2[] = [];

  for (const [clusterKey, legs] of clusters) {
    // Skip any cluster with FareOnCall === true (`R-10`)
    if (legs.some((leg) => leg.FareOnCall === true)) {
      continue;
    }

    const withDates = legs.map((leg) => {
      const depIso = parseAspNetDateToPktIso(leg.DepartureDate ?? leg.GroupDepartureDate);
      const depSec = parseRahimiaTimeToSeconds(leg.DepartureTime);
      return { leg, depIso, depSec };
    });

    if (withDates.some((entry) => entry.depIso === null)) {
      continue;
    }

    const sorted = [...withDates].sort((a, b) => {
      const dateCmp = (a.depIso ?? "").localeCompare(b.depIso ?? "");
      if (dateCmp !== 0) return dateCmp;
      return (a.depSec ?? 0) - (b.depSec ?? 0);
    });

    const outbound = sorted[0];
    if (!outbound || !outbound.depIso) continue;
    const ret = sorted.length >= 2 ? sorted[1] : undefined;

    if (outbound.depIso < todayPkt) {
      continue;
    }
    if (ret?.depIso && ret.depIso < outbound.depIso) {
      continue;
    }

    const fareValues = sorted
      .map((entry) => entry.leg.AdultFare)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (fareValues.length === 0) continue;
    const avgFare = fareValues.reduce((sum, v) => sum + v, 0) / fareValues.length;
    if (!Number.isFinite(avgFare) || avgFare <= 0) {
      continue;
    }

    const isRoundTrip = Boolean(ret?.depIso);
    const originCode = normalizeAirportCode(outbound.leg.SectorFrom, "LHE");
    const destinationCode = normalizeAirportCode(outbound.leg.SectorTo, "JED");
    const retDestCode = ret
      ? normalizeAirportCode(ret.leg.SectorTo, originCode)
      : originCode;
    const sector = isRoundTrip
      ? `${originCode}-${destinationCode}-${retDestCode}`
      : `${originCode}-${destinationCode}`;

    const airlineIataCode = normalizeAirlineIata(
      outbound.leg.AirlineID,
      outbound.leg.Airline ?? outbound.leg.AirlineName,
    );
    const airlineName = normalizeRahimiaAirlineName(
      airlineIataCode,
      outbound.leg.AirlineName ?? outbound.leg.Airline,
    );
    const outboundFlightNumber = normalizeRahimiaFlightNumber(
      outbound.leg.FlightNo,
      airlineIataCode,
    );
    const returnFlightNumber = ret
      ? normalizeRahimiaFlightNumber(ret.leg.FlightNo, airlineIataCode)
      : null;

    const refId = (outbound.leg.GroupNo || clusterKey).trim();
    const minSeats = Math.min(
      ...sorted.map((entry) => Math.max(0, Math.round(entry.leg.AvailableSeats ?? 0))),
    );

    const candidate: AlRamlahVendorSyncTicketV2 = {
      vendorExternalRef: `rahimia-ticket:${refId}`.slice(0, 160),
      upstreamSource: "rahimia-crm",
      category: classifyTicketCategory(originCode, destinationCode, isRoundTrip),
      isRoundTrip,
      originCode,
      destinationCode,
      sector: sector.slice(0, 64),
      airlineName,
      airlineIataCode,
      outboundFlightNumber,
      outboundDate: outbound.depIso,
      outboundTime: formatSecondsToHhMm(outbound.depSec),
      returnFlightNumber,
      returnDate: ret?.depIso ?? null,
      returnTime: ret ? formatSecondsToHhMm(ret.depSec) : null,
      baggage: normalizeSparseBaggage(outbound.leg.Baggage),
      mealIncluded: false,
      seatsAvailable: Math.min(2000, Math.max(0, minSeats)),
      trueNetPkr: {
        adult: Math.round(avgFare),
        child: null,
        infant: null,
      },
    };

    const parsed = AlRamlahVendorSyncTicketV2Schema.safeParse(candidate);
    if (parsed.success) {
      out.push(parsed.data);
    }
  }

  return out;
}

export interface BuildRahimiaVendorSyncV2Input {
  umrahRows: readonly RahimiaUmrahRow[];
  ticketRows?: readonly RahimiaTicketRow[];
  todayPkt?: string;
  exportedAtIso?: string;
  extraWarnings?: readonly string[];
  includeCalculatorCatalog?: boolean;
}

/**
 * Transforms Rahimia CRM DTO rows into a Zod-validated `al-ramlah-vendor-sync/v2` payload
 * enforcing all mandatory rules `R-03`..`R-10`.
 */
export function buildRahimiaVendorSyncV2(
  input: BuildRahimiaVendorSyncV2Input,
): TransformRahimiaInventoryResult {
  const todayPkt = input.todayPkt ?? todayPktIsoDate();
  const warnings: string[] = [];
  const quarantinedRows: QuarantinedRahimiaRow[] = [];
  let filteredInactiveCount = 0;
  let filteredExpiredCount = 0;

  for (const extra of input.extraWarnings ?? []) {
    if (warnings.length < MAX_WARNINGS && extra.trim()) {
      warnings.push(boundWarning(extra));
    }
  }

  const mappedRows: MappedUmrahRow[] = [];
  const catalogHotelsByRef = new Map<
    string,
    NonNullable<
      NonNullable<AlRamlahVendorSyncPayloadV2["calculatorCatalog"]>["hotels"]
    >[number]
  >();

  for (const row of input.umrahRows) {
    // R-09: Filter inactive or customer-disabled rows
    if (!row.Active || row.DisableForCustomer) {
      filteredInactiveCount += 1;
      continue;
    }

    const depIso = parseAspNetDateToPktIso(row.DepartureDate);
    const retIso = parseAspNetDateToPktIso(row.ArrivalDate);

    if (!depIso || !retIso) {
      const reason = `Invalid ASP.NET date fields on ${row.PackageCode} (${row.GroupCode}).`;
      quarantinedRows.push({
        packageCode: row.PackageCode,
        groupCode: row.GroupCode,
        reason,
      });
      if (warnings.length < MAX_WARNINGS) {
        warnings.push(boundWarning(`Quarantined ${row.PackageCode}: ${reason}`));
      }
      continue;
    }

    // R-09: Filter expired departures in PKT
    if (depIso < todayPkt) {
      filteredExpiredCount += 1;
      continue;
    }

    // R-05: Quarantine return-date vs Nights mismatch (e.g. UP-101570 48d vs 20N)
    const daySpan = diffCalendarDays(depIso, retIso);
    if (
      daySpan === null ||
      daySpan < 0 ||
      Math.abs(daySpan - Math.round(row.Nights)) > MAX_QUARANTINE_DIFF_DAYS
    ) {
      const reason = `Return date span ${daySpan === null ? "invalid" : `${daySpan}d`} (${depIso} to ${retIso}) disagrees with Nights=${Math.round(row.Nights)}.`;
      quarantinedRows.push({
        packageCode: row.PackageCode,
        groupCode: row.GroupCode,
        reason,
      });
      if (warnings.length < MAX_WARNINGS) {
        warnings.push(
          boundWarning(
            `Quarantined ${row.PackageCode} (${row.GroupCode}): ${reason}`,
          ),
        );
      }
      continue;
    }

    // R-06: Zero/negative room prices -> null; preserve *998 verbatim
    const trueNetPkr = {
      sharing: positiveNetOrNull(row.Sharing),
      quint: null,
      quad: positiveNetOrNull(row.QuadRoom),
      triple: positiveNetOrNull(row.TripleRoom),
      double: positiveNetOrNull(row.DoubleRoom),
      childWithoutBed: positiveNetOrNull(row.ChildWithoutBed),
      infant: positiveNetOrNull(row.InfantPrice),
    };

    const hasPositiveAdultTier =
      trueNetPkr.sharing !== null ||
      trueNetPkr.quad !== null ||
      trueNetPkr.triple !== null ||
      trueNetPkr.double !== null;
    if (!hasPositiveAdultTier) {
      const reason = "No positive adult room price (> 0 PKR).";
      quarantinedRows.push({
        packageCode: row.PackageCode,
        groupCode: row.GroupCode,
        reason,
      });
      if (warnings.length < MAX_WARNINGS) {
        warnings.push(
          boundWarning(
            `Quarantined ${row.PackageCode} (${row.GroupCode}): ${reason}`,
          ),
        );
      }
      continue;
    }

    // R-09: Hotel parsing, distances, isShuttle (/shuttle/i ONLY), orSimilar, HotelOid ref
    const coords = normalizeRahimiaCoordinates(row.Latitude, row.Longitude);
    const parsedMakkah = parseRahimiaHotel({
      rawName: row.MakkahHotel,
      hotelOid: row.MakkahHotelOid,
      rawDistance: row.MakkahHotelDistance,
    });
    const makkahHotel: AlRamlahVendorSyncHotelV2 = {
      ...parsedMakkah,
      ...(coords.latitude !== null ? { latitude: coords.latitude } : {}),
      ...(coords.longitude !== null ? { longitude: coords.longitude } : {}),
    };

    const rawMedinahName = row.MedinahHotel?.trim() ?? "";
    const madinahHotel: AlRamlahVendorSyncHotelV2 | null = rawMedinahName
      ? {
          ...parseRahimiaHotel({
            rawName: rawMedinahName,
            hotelOid: row.MedinahHotelOid,
            rawDistance: row.MedinahHotelDistance,
          }),
        }
      : null;

    if (input.includeCalculatorCatalog) {
      if (makkahHotel.vendorHotelRef && !catalogHotelsByRef.has(makkahHotel.vendorHotelRef)) {
        catalogHotelsByRef.set(makkahHotel.vendorHotelRef, {
          vendorHotelRef: makkahHotel.vendorHotelRef,
          name: makkahHotel.name,
          city: "makkah",
          stars: null,
          distanceMeters: makkahHotel.distanceMeters,
          isShuttle: makkahHotel.isShuttle,
          road: null,
          orSimilar: makkahHotel.orSimilar,
        });
      }
      if (madinahHotel?.vendorHotelRef && !catalogHotelsByRef.has(madinahHotel.vendorHotelRef)) {
        catalogHotelsByRef.set(madinahHotel.vendorHotelRef, {
          vendorHotelRef: madinahHotel.vendorHotelRef,
          name: madinahHotel.name,
          city: "madinah",
          stars: null,
          distanceMeters: madinahHotel.distanceMeters,
          isShuttle: madinahHotel.isShuttle,
          road: null,
          orSimilar: madinahHotel.orSimilar,
        });
      }
    }

    // R-04: Typo guard + airline prefix + arrivesNextDay
    const gatewayCode = normalizeAirportCode(
      row.DepartureSectorFrom ?? row.SectorFrom,
      normalizeAirportCode(row.SectorFrom, "LHE"),
    );
    const arrivalAirportCode = normalizeAirportCode(
      row.DepartureSectorTo ?? row.SectorTo,
      normalizeAirportCode(row.SectorTo, "JED"),
    );
    const returnOriginCode = normalizeAirportCode(
      row.ArrivalSectorFrom,
      arrivalAirportCode,
    );
    const returnDestCode = normalizeAirportCode(
      row.ArrivalSectorTo,
      gatewayCode,
    );
    const sectorSummary =
      returnOriginCode === arrivalAirportCode
        ? `${gatewayCode}-${arrivalAirportCode}-${returnDestCode}`
        : `${gatewayCode}-${arrivalAirportCode}-${returnOriginCode}-${returnDestCode}`;

    const airlineIataCode = normalizeAirlineIata(row.AirlineID, row.Airline);
    const airlineName = normalizeRahimiaAirlineName(airlineIataCode, row.Airline);

    const outFlightNo = normalizeRahimiaFlightNumber(
      row.DepartureFligntNo ?? row.DepartureFlightNo,
      airlineIataCode,
    );
    const retFlightNo = normalizeRahimiaFlightNumber(
      row.ArrivalFligntNo ?? row.ArrivalFlightNo,
      airlineIataCode,
    );

    const depEtdSec = parseRahimiaTimeToSeconds(row.DepartureETD);
    const depEtaSec = parseRahimiaTimeToSeconds(row.DepartureETA);
    const retEtdSec = parseRahimiaTimeToSeconds(row.ArrivalETD);
    const retEtaSec = parseRahimiaTimeToSeconds(row.ArrivalETA);

    const outArrivesNextDay =
      depEtdSec !== null && depEtaSec !== null && depEtaSec < depEtdSec;
    const retArrivesNextDay =
      retEtdSec !== null && retEtaSec !== null && retEtaSec < retEtdSec;

    const flightGroupKey =
      `${gatewayCode}-${arrivalAirportCode}:${airlineIataCode ?? "XX"}:${depIso}:${retIso}`.slice(
        0,
        160,
      );
    const durationDays = computeInclusiveDurationDays(depIso, retIso, row.Nights);
    const makkahNights = Math.max(0, Math.min(90, Math.round(row.MakkahNights)));
    const madinahNights = Math.max(0, Math.min(90, Math.round(row.MedinahNights)));
    const stays = buildStayLegs(
      makkahHotel,
      makkahNights,
      madinahHotel,
      madinahNights,
    );
    const optionRef = `rahimia:${row.PackageCode.trim()}`.slice(0, 160);
    const optionTitle = (
      madinahHotel
        ? `${makkahHotel.name} & ${madinahHotel.name}`
        : makkahHotel.name
    )
      .slice(0, 240)
      .trim();

    const option: AlRamlahVendorSyncHotelOptionV2 = {
      optionRef,
      title: optionTitle,
      makkahNights,
      madinahNights,
      makkahHotel,
      madinahHotel,
      stays,
      trueNetPkr,
    };

    const pkg: AlRamlahVendorSyncPackageV2 = {
      vendorExternalRef: `rahimia:${row.GroupCode.trim()}`.slice(0, 160),
      flightGroupKey,
      upstreamSource: "rahimia-crm",
      packageMode: "with_flight",
      title: `${durationDays} Days Umrah Package (${sectorSummary})`.slice(0, 240),
      durationDays,
      makkahNights,
      madinahNights,
      gatewayCode,
      arrivalAirportCode,
      returnAirportCode: returnOriginCode,
      sectorSummary: sectorSummary.slice(0, 120),
      airlineName,
      airlineIataCode,
      outboundFlight: {
        flightNumber: outFlightNo,
        departureDate: depIso,
        departureTime: formatSecondsToHhMm(depEtdSec),
        arrivalTime: formatSecondsToHhMm(depEtaSec),
        arrivesNextDay: outArrivesNextDay,
        baggage: normalizeSparseBaggage(row.DepartureBaggage),
        mealIncluded: null,
        isDirect: true,
      },
      returnFlight: {
        flightNumber: retFlightNo,
        departureDate: retIso,
        departureTime: formatSecondsToHhMm(retEtdSec),
        arrivalTime: formatSecondsToHhMm(retEtaSec),
        arrivesNextDay: retArrivesNextDay,
        baggage: normalizeSparseBaggage(row.ArrivalBaggage),
      },
      seatsAvailable: Math.min(2000, Math.max(0, Math.round(row.AvailableSeats))),
      makkahHotel,
      madinahHotel,
      stays,
      // R-08: Explicit inclusions, never claim Ziyarat or gifted items
      includesVisa: true,
      includesTransport: true,
      includesZiyarat: false,
      giftedInclusions: [],
      trueNetPkr,
    };

    mappedRows.push({
      groupKey: row.GroupOid.trim() || row.GroupCode.trim(),
      groupCode: row.GroupCode.trim(),
      packageCode: row.PackageCode.trim(),
      pkg,
      option,
    });
  }

  // R-09: Group by GroupOid, promote lowest positive price row as lead (`R-06`)
  const groups = new Map<string, MappedUmrahRow[]>();
  for (const mapped of mappedRows) {
    const existing = groups.get(mapped.groupKey);
    if (existing) {
      existing.push(mapped);
    } else {
      groups.set(mapped.groupKey, [mapped]);
    }
  }

  const packages: AlRamlahVendorSyncPackageV2[] = [];
  for (const entries of groups.values()) {
    const dedupedByOption = new Map<string, MappedUmrahRow>();
    for (const entry of entries) {
      dedupedByOption.set(entry.option.optionRef, entry);
    }
    const sorted = [...dedupedByOption.values()].sort((a, b) =>
      compareHotelOptions(a.option, b.option),
    );
    const lead = sorted[0];
    if (!lead) continue;

    packages.push({
      ...lead.pkg,
      seatsAvailable: Math.max(...sorted.map((s) => s.pkg.seatsAvailable)),
      hotelOptions: sorted.map((s) => s.option),
    });
  }

  packages.sort((a, b) => {
    const depCmp = (a.outboundFlight?.departureDate ?? "").localeCompare(
      b.outboundFlight?.departureDate ?? "",
    );
    if (depCmp !== 0) return depCmp;
    return a.vendorExternalRef.localeCompare(b.vendorExternalRef);
  });

  const tickets = mapRahimiaTickets(input.ticketRows ?? [], todayPkt);

  const calculatorCatalog =
    input.includeCalculatorCatalog && catalogHotelsByRef.size > 0
      ? { hotels: [...catalogHotelsByRef.values()] }
      : undefined;

  const payload: AlRamlahVendorSyncPayloadV2 = AlRamlahVendorSyncPayloadV2Schema.parse({
    schemaVersion: "al-ramlah-vendor-sync/v2",
    vendor: "rahimia",
    exportedAtIso: input.exportedAtIso ?? new Date().toISOString(),
    portalMeta: {
      priceBasis: "b2b_net",
      commissionAppliedPkr: 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    packages,
    tickets,
    ...(calculatorCatalog ? { calculatorCatalog } : {}),
  });

  return {
    payload,
    quarantinedRows,
    filteredInactiveCount,
    filteredExpiredCount,
    warnings,
  };
}

/**
 * Strict sync URL allowlist: ONLY `https://alramlahtravels.com`, `https://*.alramlahtravels.com`,
 * and loopback (`localhost`, `127.0.0.1`, `::1`, `[::1]`). Hard-blocks `rahimiagroup.pk`/`.com`.
 */
export function assertAllowedAlRamlahSyncUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ALRAMLAH_SYNC_URL: "${scrubRahimiaSecrets(rawUrl)}".`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      "Blocked by Al Ramlah sync URL allowlist: embedded credentials are not permitted in ALRAMLAH_SYNC_URL.",
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === "rahimiagroup.pk" ||
    host.endsWith(".rahimiagroup.pk") ||
    host === "rahimiagroup.com" ||
    host.endsWith(".rahimiagroup.com")
  ) {
    throw new Error(
      `Blocked by CONST-SEC-01: pushAlRamlahVendorSync cannot target "${parsed.hostname}".`,
    );
  }

  const isLocalHost =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]";
  const isLocalHttp =
    (parsed.protocol === "http:" || parsed.protocol === "https:") && isLocalHost;
  const isAlRamlahHttps =
    parsed.protocol === "https:" &&
    (host === "alramlahtravels.com" || host.endsWith(".alramlahtravels.com"));

  if (!isLocalHttp && !isAlRamlahHttps) {
    throw new Error(
      `Blocked by Al Ramlah sync URL allowlist: "${parsed.origin}" must target https://alramlahtravels.com, https://*.alramlahtravels.com, or loopback.`,
    );
  }

  return parsed;
}

export interface PushAlRamlahVendorSyncConfigOverride {
  syncUrl?: string;
  token?: string;
  credentialsFile?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface PushAlRamlahVendorSyncResult {
  ok: boolean;
  status: number;
  syncUrl: string;
  schemaVersion: "al-ramlah-vendor-sync/v2";
  vendor: "rahimia";
  packagesSent: number;
  totalHotelOptionsCount: number;
  ticketsSent: number;
  exportedAtIso: string;
  response: unknown;
}

export async function pushAlRamlahVendorSync(
  payload: AlRamlahVendorSyncPayloadV2,
  configOverride?: PushAlRamlahVendorSyncConfigOverride,
): Promise<PushAlRamlahVendorSyncResult> {
  const validatedPayload = AlRamlahVendorSyncPayloadV2Schema.parse(payload);
  const envConfig = loadAlRamlahSyncConfig(configOverride?.credentialsFile);
  const rawSyncUrl = configOverride?.syncUrl?.trim() || envConfig.syncUrl;
  const rawToken =
    configOverride?.token !== undefined
      ? configOverride.token
      : envConfig.syncToken;
  const token = rawToken?.trim() ?? "";

  const targetUrl = assertAllowedAlRamlahSyncUrl(rawSyncUrl);
  if (!token || token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      !token
        ? "Missing ALRAMLAH_SYNC_TOKEN (or VENDOR_SYNC_TOKEN) in process.env or ~/.rahimia-mcp/.env."
        : `Invalid ALRAMLAH_SYNC_TOKEN: must be at least ${MIN_TOKEN_LENGTH} characters.`,
    );
  }

  const fetchFn = configOverride?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = configOverride?.timeoutMs ?? 30_000;

  const res = await fetchFn(targetUrl.toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(validatedPayload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let responseBody: unknown = null;
  if (text.trim()) {
    try {
      responseBody = JSON.parse(text) as unknown;
    } catch {
      responseBody = { rawText: text };
    }
  }

  const totalHotelOptionsCount = validatedPayload.packages.reduce(
    (sum, p) => sum + (p.hotelOptions?.length ?? 1),
    0,
  );

  if (!res.ok) {
    logger.warn("Al Ramlah vendor-sync push returned non-OK status", {
      syncUrl: targetUrl.origin + targetUrl.pathname,
      status: res.status,
    });
  } else {
    logger.info("Al Ramlah vendor-sync v2 push succeeded", {
      syncUrl: targetUrl.origin + targetUrl.pathname,
      packagesSent: validatedPayload.packages.length,
      totalHotelOptionsCount,
    });
  }

  return {
    ok: res.ok,
    status: res.status,
    syncUrl: targetUrl.toString(),
    schemaVersion: validatedPayload.schemaVersion,
    vendor: "rahimia",
    packagesSent: validatedPayload.packages.length,
    totalHotelOptionsCount,
    ticketsSent: validatedPayload.tickets.length,
    exportedAtIso: validatedPayload.exportedAtIso,
    response: responseBody,
  };
}
