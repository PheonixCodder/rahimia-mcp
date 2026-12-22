import {
  applyInfantRetailMarkup,
  applyRetailMarkup,
  type MarkupOptions,
  type RoomType,
} from "../domain/pricing.js";
import type { AlRamlahVendorSyncHotelOptionV2, AlRamlahVendorSyncPackageV2 } from "./alramlah-studio.js";

const AGENCY_NAME = "Al Ramlah Travels (سفريات الرملة)";
const AGENCY_CONTACTS = "+92 327 4029701 · +92 319 0462638";
const AGENCY_WEB = "https://alramlahtravels.com";

const RAHIMIA_VENDOR_SCRUB_RE =
  /\b(?:rahimia\s+group|rahimiagroup(?:\.(?:pk|com))?)\b/gi;
const RAHIMIA_CODE_SCRUB_RE =
  /\brahimia:(?=\S)|\bRHM-(?=\S)|\bUP-\d+\b|\bUG-\d+\b/gi;

export function stripRahimiaVendorBranding(text: string): string {
  // Preserves legitimate hotel name "Rahimia Al Palace" and airline "Fly Jinnah".
  return text
    .replace(/https?:\/\/(?:www\.)?rahimiagroup\.(?:pk|com)\S*/gi, "")
    .replace(RAHIMIA_VENDOR_SCRUB_RE, "Al Ramlah Travels")
    .replace(RAHIMIA_CODE_SCRUB_RE, "")
    .replace(/[^\S\n]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function fmtPkr(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) {
    return "On Request";
  }
  return `PKR ${Math.round(amount).toLocaleString("en-US")}`;
}

export interface FormatRahimiaQuoteOptions {
  pkg: AlRamlahVendorSyncPackageV2;
  option?: AlRamlahVendorSyncHotelOptionV2;
  markup?: MarkupOptions;
  roomTypes?: RoomType[];
  pilgrimName?: string;
  customNote?: string;
}

/**
 * Formats a client-safe Al Ramlah WhatsApp quote with Rahimia vendor branding & net costs redacted.
 */
export function formatRahimiaWhatsAppQuote(
  options: FormatRahimiaQuoteOptions,
): string {
  const { pkg } = options;
  const opt = options.option;
  const markup: MarkupOptions = options.markup ?? {
    markupPkr: 0,
    markupPercent: 0,
  };
  const roomTypes: RoomType[] =
    options.roomTypes && options.roomTypes.length > 0
      ? options.roomTypes
      : ["sharing", "quad", "triple", "double"];

  const makkahHotel = opt ? opt.makkahHotel : pkg.makkahHotel;
  const madinahHotel = opt ? opt.madinahHotel : pkg.madinahHotel;
  const makkahNights = opt ? opt.makkahNights : pkg.makkahNights;
  const madinahNights = opt ? opt.madinahNights : pkg.madinahNights;
  const net = opt ? opt.trueNetPkr : pkg.trueNetPkr;

  const lines: string[] = [
    `*${AGENCY_NAME}*`,
    options.pilgrimName
      ? `Assalamu Alaikum ${stripRahimiaVendorBranding(options.pilgrimName)}, here is your Umrah package quote:`
      : "Assalamu Alaikum, here is your Umrah package quote:",
    "",
    `*Umrah Package* — ${pkg.durationDays} Days (${pkg.sectorSummary})`,
  ];

  if (pkg.outboundFlight) {
    const outArr = pkg.outboundFlight.arrivalTime
      ? `${pkg.outboundFlight.arrivalTime}${pkg.outboundFlight.arrivesNextDay ? " (+1)" : ""}`
      : "";
    const retArr = pkg.returnFlight?.arrivalTime
      ? `${pkg.returnFlight.arrivalTime}${pkg.returnFlight.arrivesNextDay ? " (+1)" : ""}`
      : "";
    const flightNums = [
      pkg.outboundFlight.flightNumber,
      pkg.returnFlight?.flightNumber,
    ]
      .filter(Boolean)
      .join(" / ");
    lines.push(
      `Flight: ${stripRahimiaVendorBranding(pkg.airlineName)} (${flightNums})`,
    );
    lines.push(
      `Dep: ${pkg.outboundFlight.departureDate}${pkg.outboundFlight.departureTime ? ` ${pkg.outboundFlight.departureTime}` : ""}${outArr ? `→${outArr}` : ""}`,
    );
    if (pkg.returnFlight) {
      lines.push(
        `Ret: ${pkg.returnFlight.departureDate}${pkg.returnFlight.departureTime ? ` ${pkg.returnFlight.departureTime}` : ""}${retArr ? `→${retArr}` : ""}`,
      );
    }
    const bagParts: string[] = [];
    if (pkg.outboundFlight.baggage) {
      bagParts.push(`Outbound ${pkg.outboundFlight.baggage}`);
    }
    if (pkg.returnFlight?.baggage) {
      bagParts.push(`Return ${pkg.returnFlight.baggage}`);
    }
    if (bagParts.length > 0) {
      lines.push(`Baggage: ${bagParts.join(" · ")}`);
    }
  }

  const makkahTag = makkahHotel.distanceMeters
    ? ` (${makkahHotel.distanceMeters}m${makkahHotel.isShuttle ? " · Shuttle" : " walk"})`
    : makkahHotel.isShuttle
      ? " (Shuttle)"
      : "";
  lines.push(
    `Makkah (${makkahNights}N): ${stripRahimiaVendorBranding(makkahHotel.name)}${makkahHotel.orSimilar ? " (or similar)" : ""}${makkahTag}`,
  );
  if (madinahHotel) {
    const madinahTag = madinahHotel.distanceMeters
      ? ` (${madinahHotel.distanceMeters}m${madinahHotel.isShuttle ? " · Shuttle" : " walk"})`
      : madinahHotel.isShuttle
        ? " (Shuttle)"
        : "";
    lines.push(
      `Madinah (${madinahNights}N): ${stripRahimiaVendorBranding(madinahHotel.name)}${madinahHotel.orSimilar ? " (or similar)" : ""}${madinahTag}`,
    );
  }

  const inclusions = [
    "Return Air Ticket",
    pkg.includesVisa ? "Umrah Visa" : null,
    "Makkah & Madinah Hotels",
    pkg.includesTransport ? "Ground Transport" : null,
    pkg.includesZiyarat ? "Ziyarat" : null,
  ].filter((x): x is string => Boolean(x));
  lines.push(`Includes: ${inclusions.join(" · ")}`);

  const rateParts = roomTypes.map((rt) => {
    const retail = applyRetailMarkup(net[rt], markup);
    const label = rt.charAt(0).toUpperCase() + rt.slice(1);
    return `${label}: ${fmtPkr(retail)}`;
  });
  lines.push(`Per Person: ${rateParts.join(" | ")}`);

  const infRetail = applyInfantRetailMarkup(net.infant, markup);
  if (infRetail !== null) {
    lines.push(`Infant: ${fmtPkr(infRetail)}`);
  }

  if (options.customNote?.trim()) {
    lines.push("", stripRahimiaVendorBranding(options.customNote));
  }

  lines.push("", `Book / Inquire: ${AGENCY_CONTACTS}`, `Web: ${AGENCY_WEB}`);

  return stripRahimiaVendorBranding(lines.join("\n"));
}
