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

export const ALRAMLAH_VENDOR_SYNC_SCHEMA_VERSION =
  "al-ramlah-vendor-sync/v2.1" as const;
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

const iata3Schema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, "Must be a 3-letter uppercase IATA airport code");

const hhMmTimeSchema = z
  .string()
  .trim()
  .regex(/^\d{2}:\d{2}$/, "Format: HH:MM");

const nullableNonNegativeNetPkrSchema = z
  .number()
  .finite()
  .min(0)
  .max(500_000_000)
  .nullable();

const nullablePositiveSarSchema = z
  .number()
  .finite()
  .positive()
  .max(50_000_000)
  .nullable();

export const CitySequenceV2_1Schema = z.enum([
  "makkah_madinah",
  "madinah_makkah",
  "makkah_madinah_makkah",
  "madinah_makkah_madinah",
  "makkah_only",
  "madinah_only",
]);

export const AlRamlahVendorSyncAuthHealthV2_1Schema = z.object({
  authenticated: z.boolean(),
  authMode: z.enum([
    "none",
    "session_cookie",
    "bearer_jwt",
    "totp_seed",
    "totp_manual_24h",
    "cdp_session",
  ]),
  sessionExpiresAtIso: z.string().trim().min(1).nullable(),
  requiresOperatorLogin: z.boolean(),
  cooldownActive: z.boolean(),
  cooldownUntilIso: z.string().trim().min(1).nullable(),
  reason: z.string().trim().max(300).nullable(),
});

export const AlRamlahVendorSyncPricingModelV2_1Schema = z.object({
  priceBasis: z.enum(["b2b_net", "commission_gross", "public_retail"]),
  supportsCommissionDeduction: z.boolean(),
  commissionAppliedPkr: z.number().finite().min(0).max(500_000),
  portalMarkupDetectedPkr: z.number().finite().nullable(),
  portalMarkupStrippedPkr: z.number().finite().nullable(),
  preDeductedDiscountPkr: z.number().finite().nullable(),
});

export const AlRamlahVendorSyncFulfillmentPolicyV2_1Schema = z.object({
  supplierTier: z.enum(["direct", "consolidator", "reseller"]),
  seatFulfillmentMode: z.enum(["held_allotment", "prepaid_unheld", "on_request"]),
  holdTtlMinutes: z.number().int().min(0).max(43_200).nullable(),
  bankSettlementReady: z.boolean(),
  warnings: z.array(z.string().trim().min(1).max(300)).max(50),
});

export const AlRamlahVendorSyncDiscountCanaryV2_1Schema = z.object({
  checked: z.boolean(),
  checkedAtIso: z.string().trim().min(1).nullable(),
  discountGroupId: z.string().trim().max(160).nullable(),
  expectedPackageDiscountPkr: z.number().finite().nullable(),
  observedPackageDiscountPkr: z.number().finite().nullable(),
  expectedTicketDiscountPkr: z.number().finite().nullable(),
  observedTicketDiscountPkr: z.number().finite().nullable(),
  observedRoePkrPerSar: z.number().finite().positive().nullable(),
  drifted: z.boolean(),
  note: z.string().trim().max(300).nullable(),
});

export const AlRamlahVendorSyncFlightSegmentV2_1Schema = z.object({
  leg: z.number().int().min(1).max(6),
  carrierIata: nullableAirlineCodeSchema,
  flightNumber: z.string().trim().min(1).max(32),
  originCode: iata3Schema,
  destinationCode: iata3Schema,
  departureDate: isoCalendarDateSchema,
  departureTime: hhMmTimeSchema.nullable(),
  arrivalDate: isoCalendarDateSchema.nullable(),
  arrivalTime: hhMmTimeSchema.nullable(),
  arrivesNextDay: z.boolean(),
  equipment: z.string().trim().max(64).nullable(),
});

export const AlRamlahVendorSyncRoomOccupancyRulesV2_1Schema = z.object({
  doubleMultiple: z.number().int().min(1).max(10).optional(),
  tripleMultiple: z.number().int().min(1).max(10).optional(),
  quadMultiple: z.number().int().min(1).max(10).optional(),
  quintMultiple: z.number().int().min(1).max(10).optional(),
});

export const AlRamlahVendorSyncQuarantinedItemV2_1Schema = z.object({
  itemKind: z.enum(["umrah_package", "group_ticket", "catalog_rate"]),
  vendorExternalRef: z.string().trim().min(1).max(160),
  reason: z.string().trim().min(1).max(300),
});

export const AlRamlahVendorSyncReconciliationV2_1Schema = z.object({
  activePackageRefs: z
    .array(z.string().trim().min(1).max(160))
    .max(10_000)
    .optional(),
  activeTicketRefs: z
    .array(z.string().trim().min(1).max(160))
    .max(20_000)
    .optional(),
  scopeComplete: z.boolean().optional(),
  reconcileWithFlight: z.boolean().optional(),
  reconcileLandOnly: z.boolean().optional(),
  reconcileTickets: z.boolean().optional(),
  pagination: z
    .object({
      page: z.number().int().min(1),
      pageSize: z.number().int().min(1),
      totalPages: z.number().int().min(0).nullable(),
      paginationReliable: z.boolean(),
      total: z.number().int().min(0).nullable(),
    })
    .optional(),
});

export const AlRamlahVendorSyncStayLegV2Schema = z.object({
  leg: z.number().int().min(1).max(10),
  city: z.enum(["makkah", "madinah"]),
  hotelName: z.string().trim().min(1).max(MAX_SYNC_HOTEL_NAME_LENGTH),
  vendorHotelRef: z.string().trim().max(160).nullable().optional(),
  stars: z.number().finite().min(0).max(7).nullable().optional(),
  distanceMeters: z.number().int().min(0).max(50_000).nullable().optional(),
  isShuttle: z.boolean().optional(),
  orSimilar: z.boolean().optional(),
  nights: z.number().int().min(0).max(90),
  checkInDate: isoCalendarDateSchema.nullable().optional(),
  checkOutDate: isoCalendarDateSchema.nullable().optional(),
  mealPlan: z.string().trim().max(64).nullable().optional(),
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
  hotelMealPlan: z.string().trim().max(64).nullable().optional(),
  upstreamRefs: z.record(z.string(), z.string()).optional(),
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
  stops: z.number().int().min(0).max(3).optional(),
  viaAirportCode: iata3Schema.nullable().optional(),
  segments: z.array(AlRamlahVendorSyncFlightSegmentV2_1Schema).max(6).optional(),
});

export const AlRamlahVendorSyncReturnFlightV2Schema = z.object({
  flightNumber: z.string().trim().min(1).max(32),
  departureDate: isoCalendarDateSchema,
  departureTime: z.string().trim().max(32).nullable(),
  arrivalTime: z.string().trim().max(32).nullable(),
  arrivesNextDay: z.boolean().optional(),
  baggage: z.string().trim().max(160).nullable(),
  segments: z.array(AlRamlahVendorSyncFlightSegmentV2_1Schema).max(6).optional(),
});

export const AlRamlahVendorSyncPackageV2Schema = z
  .object({
    vendorExternalRef: z.string().trim().min(1).max(160),
    flightGroupKey: z.string().trim().min(1).max(160),
    upstreamSource: z.string().trim().max(64).nullable().optional().default(null),
    packageMode: z.enum(["with_flight", "land_only"]),
    isLandOnly: z.boolean().optional(),
    citySequence: CitySequenceV2_1Schema.optional(),
    title: z.string().trim().min(1).max(240),
    durationDays: z.number().int().min(1).max(120),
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
    seatsPlus: z.boolean().optional(),
    seatsEstimated: z.boolean().optional(),
    makkahHotel: AlRamlahVendorSyncHotelV2Schema,
    madinahHotel: AlRamlahVendorSyncHotelV2Schema.nullable(),
    stays: z.array(AlRamlahVendorSyncStayLegV2Schema).max(10).optional(),
    roomOccupancyRules: AlRamlahVendorSyncRoomOccupancyRulesV2_1Schema.optional(),
    hotelMealPlan: z.string().trim().max(64).nullable().optional(),
    includesVisa: z.boolean(),
    includesTransport: z.boolean(),
    includesZiyarat: z.boolean(),
    giftedInclusions: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
    upstreamRefs: z.record(z.string(), z.string()).optional(),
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
    outboundArrivesNextDay: z.boolean().optional(),
    returnFlightNumber: z.string().trim().max(32).nullable(),
    returnDate: isoCalendarDateSchema.nullable(),
    returnTime: z.string().trim().max(16).nullable(),
    returnArrivesNextDay: z.boolean().optional(),
    isDirect: z.boolean().optional(),
    stops: z.number().int().min(0).max(3).optional(),
    viaAirportCode: iata3Schema.nullable().optional(),
    outboundSegments: z
      .array(AlRamlahVendorSyncFlightSegmentV2_1Schema)
      .max(6)
      .optional(),
    returnSegments: z
      .array(AlRamlahVendorSyncFlightSegmentV2_1Schema)
      .max(6)
      .optional(),
    baggage: z.string().trim().max(160).nullable(),
    outboundBaggageKg: z.number().int().min(0).max(200).nullable().optional(),
    returnBaggageKg: z.number().int().min(0).max(200).nullable().optional(),
    mealIncluded: z.boolean().nullable(),
    seatsAvailable: z.number().int().min(0).max(2000),
    seatsPlus: z.boolean().optional(),
    seatsEstimated: z.boolean().optional(),
    adultOnly: z.boolean().optional(),
    allowsChildren: z.boolean().optional(),
    allowsInfants: z.boolean().optional(),
    infantPolicy: z.enum(["priced", "on_call", "not_allowed"]).optional(),
    upstreamRefs: z.record(z.string(), z.string()).optional(),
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
        currency: z.enum(["PKR", "SAR"]).optional(),
        roePkrPerSar: z.number().finite().positive().nullable().optional(),
        validFrom: isoCalendarDateSchema.nullable().optional(),
        validUntil: isoCalendarDateSchema.nullable().optional(),
        mealPlan: z.string().trim().max(64).nullable().optional(),
        nightlyRatesSar: z
          .object({
            sharing: nullablePositiveSarSchema.optional(),
            quint: nullablePositiveSarSchema.optional(),
            quad: nullablePositiveSarSchema.optional(),
            triple: nullablePositiveSarSchema.optional(),
            double: nullablePositiveSarSchema.optional(),
            room: nullablePositiveSarSchema.optional(),
            hexa: nullablePositiveSarSchema.optional(),
          })
          .optional(),
      }),
    )
    .max(1000)
    .optional(),
  visas: z
    .array(
      z.object({
        vendorVisaRef: z.string().trim().min(1).max(160),
        title: z.string().trim().min(1).max(200),
        includesTransport: z.boolean(),
        adultNetPkr: z.number().finite().positive().max(500_000_000),
        childNetPkr: nullableNonNegativeNetPkrSchema,
        infantNetPkr: nullableNonNegativeNetPkrSchema,
        currency: z.enum(["PKR", "SAR"]).optional(),
        roePkrPerSar: z.number().finite().positive().nullable().optional(),
        validFrom: isoCalendarDateSchema.nullable().optional(),
        validUntil: isoCalendarDateSchema.nullable().optional(),
        adultNetSar: nullablePositiveSarSchema.optional(),
        childNetSar: nullablePositiveSarSchema.optional(),
        infantNetSar: nullablePositiveSarSchema.optional(),
      }),
    )
    .max(100)
    .optional(),
  transports: z
    .array(
      z.object({
        vendorTransportRef: z.string().trim().min(1).max(160),
        vehicle: z.string().trim().min(1).max(160),
        route: z.string().trim().min(1).max(240),
        netPkr: z.number().finite().positive().max(500_000_000),
        currency: z.enum(["PKR", "SAR"]).optional(),
        roePkrPerSar: z.number().finite().positive().nullable().optional(),
        validFrom: isoCalendarDateSchema.nullable().optional(),
        validUntil: isoCalendarDateSchema.nullable().optional(),
        netSar: nullablePositiveSarSchema.optional(),
      }),
    )
    .max(500)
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

export const AlRamlahVendorSyncPayloadV2_1Schema = z.object({
  schemaVersion: z.literal(ALRAMLAH_VENDOR_SYNC_SCHEMA_VERSION),
  vendor: z.literal("rahimia"),
  exportedAtIso: z.string().trim().min(1),
  authHealth: AlRamlahVendorSyncAuthHealthV2_1Schema.optional(),
  pricingModel: AlRamlahVendorSyncPricingModelV2_1Schema.optional(),
  fulfillmentPolicy: AlRamlahVendorSyncFulfillmentPolicyV2_1Schema.optional(),
  discountCanary: AlRamlahVendorSyncDiscountCanaryV2_1Schema.optional(),
  portalMeta: AlRamlahVendorSyncPortalMetaV2Schema.optional(),
  packages: z.array(AlRamlahVendorSyncPackageV2Schema).max(5000).default([]),
  tickets: z.array(AlRamlahVendorSyncTicketV2Schema).max(5000).default([]),
  calculatorCatalog: AlRamlahVendorSyncCalculatorCatalogV2Schema.optional(),
  reconciliation: AlRamlahVendorSyncReconciliationV2_1Schema.optional(),
  churnedExternalIds: z.array(z.string().trim().min(1).max(160)).max(5000).optional(),
  failedIds: z.array(z.string().trim().min(1).max(160)).max(5000).optional(),
  quarantineWarnings: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
  quarantinedItems: z.array(AlRamlahVendorSyncQuarantinedItemV2_1Schema).max(200).optional(),
});

export const AlRamlahVendorSyncPayloadV2Schema = AlRamlahVendorSyncPayloadV2_1Schema;

export type AlRamlahVendorSyncAuthHealthV2_1 = z.infer<
  typeof AlRamlahVendorSyncAuthHealthV2_1Schema
>;
export type AlRamlahVendorSyncPricingModelV2_1 = z.infer<
  typeof AlRamlahVendorSyncPricingModelV2_1Schema
>;
export type AlRamlahVendorSyncFulfillmentPolicyV2_1 = z.infer<
  typeof AlRamlahVendorSyncFulfillmentPolicyV2_1Schema
>;
export type AlRamlahVendorSyncDiscountCanaryV2_1 = z.infer<
  typeof AlRamlahVendorSyncDiscountCanaryV2_1Schema
>;
export type AlRamlahVendorSyncFlightSegmentV2_1 = z.infer<
  typeof AlRamlahVendorSyncFlightSegmentV2_1Schema
>;
export type AlRamlahVendorSyncReconciliationV2_1 = z.infer<
  typeof AlRamlahVendorSyncReconciliationV2_1Schema
>;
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
export type AlRamlahVendorSyncPayloadV2_1 = z.infer<
  typeof AlRamlahVendorSyncPayloadV2_1Schema
>;
export type AlRamlahVendorSyncPayloadV2 = AlRamlahVendorSyncPayloadV2_1;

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
      vendorHotelRef: makkahHotel.vendorHotelRef ?? null,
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
      vendorHotelRef: madinahHotel.vendorHotelRef ?? null,
      stars: madinahHotel.stars,
      distanceMeters: madinahHotel.distanceMeters,
      isShuttle: madinahHotel.isShuttle,
      orSimilar: madinahHotel.orSimilar,
      nights: Math.max(0, Math.min(90, Math.round(madinahNights))),
    });
  }
  return legs;
}

function buildDirectSegmentIfValid(params: {
  carrierIata: string | null;
  flightNumber: string;
  originCode: string;
  destinationCode: string;
  departureDate: string;
  departureTime: string | null;
  arrivalDate: string | null;
  arrivalTime: string | null;
  arrivesNextDay: boolean;
}): AlRamlahVendorSyncFlightSegmentV2_1[] | undefined {
  if (
    !/^[A-Z]{3}$/.test(params.originCode) ||
    !/^[A-Z]{3}$/.test(params.destinationCode)
  ) {
    return undefined;
  }
  return [
    {
      leg: 1,
      carrierIata: params.carrierIata,
      flightNumber: params.flightNumber,
      originCode: params.originCode,
      destinationCode: params.destinationCode,
      departureDate: params.departureDate,
      departureTime:
        params.departureTime && /^\d{2}:\d{2}$/.test(params.departureTime)
          ? params.departureTime
          : null,
      arrivalDate:
        params.arrivalDate && isValidIsoCalendarDate(params.arrivalDate)
          ? params.arrivalDate
          : null,
      arrivalTime:
        params.arrivalTime && /^\d{2}:\d{2}$/.test(params.arrivalTime)
          ? params.arrivalTime
          : null,
      arrivesNextDay: params.arrivesNextDay,
      equipment: null,
    },
  ];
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

    const outArrSec = parseRahimiaTimeToSeconds(outbound.leg.ArrivalTime);
    const outArrivesNextDay =
      outbound.depSec !== null && outArrSec !== null && outArrSec < outbound.depSec;
    const outTimeStr = formatSecondsToHhMm(outbound.depSec);
    const outArrTimeStr = formatSecondsToHhMm(outArrSec);
    const outArrDateIso = parseAspNetDateToPktIso(outbound.leg.ArrivalDate);

    const retArrSec = ret ? parseRahimiaTimeToSeconds(ret.leg.ArrivalTime) : null;
    const retArrivesNextDay =
      ret !== undefined &&
      ret.depSec !== null &&
      retArrSec !== null &&
      retArrSec < ret.depSec;
    const retTimeStr = ret ? formatSecondsToHhMm(ret.depSec) : null;
    const retArrTimeStr = ret ? formatSecondsToHhMm(retArrSec) : null;
    const retArrDateIso = ret ? parseAspNetDateToPktIso(ret.leg.ArrivalDate) : null;
    const retOrigCode = ret
      ? normalizeAirportCode(ret.leg.SectorFrom, destinationCode)
      : destinationCode;

    const outboundSegments = buildDirectSegmentIfValid({
      carrierIata: airlineIataCode,
      flightNumber: outboundFlightNumber,
      originCode,
      destinationCode,
      departureDate: outbound.depIso,
      departureTime: outTimeStr,
      arrivalDate: outArrDateIso,
      arrivalTime: outArrTimeStr,
      arrivesNextDay: outArrivesNextDay,
    });
    const returnSegments =
      ret && ret.depIso && returnFlightNumber
        ? buildDirectSegmentIfValid({
            carrierIata: airlineIataCode,
            flightNumber: returnFlightNumber,
            originCode: retOrigCode,
            destinationCode: retDestCode,
            departureDate: ret.depIso,
            departureTime: retTimeStr,
            arrivalDate: retArrDateIso,
            arrivalTime: retArrTimeStr,
            arrivesNextDay: retArrivesNextDay,
          })
        : undefined;

    const ticketUpstreamRefs: Record<string, string> = {
      ...(outbound.leg.GroupOid?.trim()
        ? { GroupOid: outbound.leg.GroupOid.trim() }
        : {}),
      ...(outbound.leg.GroupNo?.trim()
        ? { GroupNo: outbound.leg.GroupNo.trim() }
        : {}),
      ...(outbound.leg.PackageCode?.trim()
        ? { PackageCode: outbound.leg.PackageCode.trim() }
        : {}),
      ...(outbound.leg.Oid?.trim() ? { PackageOid: outbound.leg.Oid.trim() } : {}),
    };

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
      outboundTime: outTimeStr,
      outboundArrivesNextDay: outArrivesNextDay,
      returnFlightNumber,
      returnDate: ret?.depIso ?? null,
      returnTime: retTimeStr,
      ...(isRoundTrip ? { returnArrivesNextDay: retArrivesNextDay } : {}),
      isDirect: true,
      stops: 0,
      viaAirportCode: null,
      ...(outboundSegments ? { outboundSegments } : {}),
      ...(returnSegments ? { returnSegments } : {}),
      baggage: normalizeSparseBaggage(outbound.leg.Baggage),
      mealIncluded: null,
      seatsAvailable: Math.min(2000, Math.max(0, minSeats)),
      allowsChildren: true,
      allowsInfants: true,
      infantPolicy: "on_call",
      ...(Object.keys(ticketUpstreamRefs).length > 0
        ? { upstreamRefs: ticketUpstreamRefs }
        : {}),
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
  authHealth?: AlRamlahVendorSyncAuthHealthV2_1;
  pricingModel?: AlRamlahVendorSyncPricingModelV2_1;
  fulfillmentPolicy?: AlRamlahVendorSyncFulfillmentPolicyV2_1;
  discountCanary?: AlRamlahVendorSyncDiscountCanaryV2_1;
  reconciliation?: AlRamlahVendorSyncReconciliationV2_1;
  churnedExternalIds?: string[];
  failedIds?: string[];
}

/**
 * Transforms Rahimia CRM DTO rows into a Zod-validated `al-ramlah-vendor-sync/v2.1` payload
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
    const durationDays = Math.min(
      120,
      Math.max(1, computeInclusiveDurationDays(depIso, retIso, row.Nights)),
    );
    const makkahNights = Math.max(0, Math.min(90, Math.round(row.MakkahNights)));
    const madinahNights = Math.max(0, Math.min(90, Math.round(row.MedinahNights)));
    const stays = buildStayLegs(
      makkahHotel,
      makkahNights,
      madinahHotel,
      madinahNights,
    );
    const citySequence: z.infer<typeof CitySequenceV2_1Schema> = madinahHotel
      ? arrivalAirportCode === "MED"
        ? "madinah_makkah"
        : "makkah_madinah"
      : "makkah_only";
    const rowUpstreamRefs: Record<string, string> = {
      GroupOid: row.GroupOid.trim(),
      ...(row.Oid?.trim() ? { PackageOid: row.Oid.trim() } : {}),
      GroupCode: row.GroupCode.trim(),
      PackageCode: row.PackageCode.trim(),
    };
    const outDepTime = formatSecondsToHhMm(depEtdSec);
    const outArrTime = formatSecondsToHhMm(depEtaSec);
    const retDepTime = formatSecondsToHhMm(retEtdSec);
    const retArrTime = formatSecondsToHhMm(retEtaSec);
    const outboundSegments = buildDirectSegmentIfValid({
      carrierIata: airlineIataCode,
      flightNumber: outFlightNo,
      originCode: gatewayCode,
      destinationCode: arrivalAirportCode,
      departureDate: depIso,
      departureTime: outDepTime,
      arrivalDate: null,
      arrivalTime: outArrTime,
      arrivesNextDay: outArrivesNextDay,
    });
    const returnSegments = buildDirectSegmentIfValid({
      carrierIata: airlineIataCode,
      flightNumber: retFlightNo,
      originCode: returnOriginCode,
      destinationCode: returnDestCode,
      departureDate: retIso,
      departureTime: retDepTime,
      arrivalDate: null,
      arrivalTime: retArrTime,
      arrivesNextDay: retArrivesNextDay,
    });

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
      upstreamRefs: rowUpstreamRefs,
      trueNetPkr,
    };

    const pkg: AlRamlahVendorSyncPackageV2 = {
      vendorExternalRef: `rahimia:${row.GroupCode.trim()}`.slice(0, 160),
      flightGroupKey,
      upstreamSource: "rahimia-crm",
      packageMode: "with_flight",
      isLandOnly: false,
      citySequence,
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
        departureTime: outDepTime,
        arrivalTime: outArrTime,
        arrivesNextDay: outArrivesNextDay,
        baggage: normalizeSparseBaggage(row.DepartureBaggage),
        mealIncluded: null,
        isDirect: true,
        stops: 0,
        viaAirportCode: null,
        ...(outboundSegments ? { segments: outboundSegments } : {}),
      },
      returnFlight: {
        flightNumber: retFlightNo,
        departureDate: retIso,
        departureTime: retDepTime,
        arrivalTime: retArrTime,
        arrivesNextDay: retArrivesNextDay,
        baggage: normalizeSparseBaggage(row.ArrivalBaggage),
        ...(returnSegments ? { segments: returnSegments } : {}),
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
      upstreamRefs: rowUpstreamRefs,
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

  const authHealth: AlRamlahVendorSyncAuthHealthV2_1 = input.authHealth ?? {
    authenticated: false,
    authMode: "session_cookie",
    sessionExpiresAtIso: null,
    requiresOperatorLogin: false,
    cooldownActive: false,
    cooldownUntilIso: null,
    reason: null,
  };
  const discountCanary: AlRamlahVendorSyncDiscountCanaryV2_1 =
    input.discountCanary ?? {
      checked: false,
      checkedAtIso: null,
      discountGroupId: null,
      expectedPackageDiscountPkr: 0,
      observedPackageDiscountPkr: null,
      expectedTicketDiscountPkr: null,
      observedTicketDiscountPkr: null,
      observedRoePkrPerSar: null,
      drifted: false,
      note: null,
    };
  const pricingModel: AlRamlahVendorSyncPricingModelV2_1 =
    input.pricingModel ?? {
      priceBasis: "b2b_net",
      supportsCommissionDeduction: false,
      commissionAppliedPkr: 0,
      portalMarkupDetectedPkr: null,
      portalMarkupStrippedPkr: null,
      preDeductedDiscountPkr: discountCanary.observedPackageDiscountPkr ?? null,
    };
  const fulfillmentPolicy: AlRamlahVendorSyncFulfillmentPolicyV2_1 =
    input.fulfillmentPolicy ?? {
      supplierTier: "direct",
      seatFulfillmentMode: "held_allotment",
      holdTtlMinutes: null,
      bankSettlementReady: true,
      warnings: [],
    };
  const quarantinedItems = quarantinedRows.slice(0, 200).map((r) => ({
    itemKind: "umrah_package" as const,
    vendorExternalRef: `rahimia:${r.packageCode.trim()}`.slice(0, 160),
    reason: boundWarning(r.reason),
  }));

  const payload: AlRamlahVendorSyncPayloadV2 = AlRamlahVendorSyncPayloadV2_1Schema.parse({
    schemaVersion: ALRAMLAH_VENDOR_SYNC_SCHEMA_VERSION,
    vendor: "rahimia",
    exportedAtIso: input.exportedAtIso ?? new Date().toISOString(),
    authHealth,
    pricingModel,
    fulfillmentPolicy,
    discountCanary,
    portalMeta: {
      priceBasis: "b2b_net",
      commissionAppliedPkr: 0,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    packages,
    tickets,
    ...(calculatorCatalog ? { calculatorCatalog } : {}),
    ...(input.reconciliation ? { reconciliation: input.reconciliation } : {}),
    ...(input.churnedExternalIds ? { churnedExternalIds: input.churnedExternalIds } : {}),
    ...(input.failedIds ? { failedIds: input.failedIds } : {}),
    ...(warnings.length > 0 ? { quarantineWarnings: warnings } : {}),
    ...(quarantinedItems.length > 0 ? { quarantinedItems } : {}),
  });

  return {
    payload,
    quarantinedRows,
    filteredInactiveCount,
    filteredExpiredCount,
    warnings,
  };
}

export const buildRahimiaVendorSyncV2_1 = buildRahimiaVendorSyncV2;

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
  schemaVersion: "al-ramlah-vendor-sync/v2.1";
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
