export const MAX_SYNC_HOTEL_NAME_LENGTH = 160;
const MAX_DISTANCE_METERS = 50_000;

const DISTANCE_RANGE_RE =
  /\(?\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\s*[-–—]\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\s*m(?:trs?|e?r?t(?:er|re)s?)?\b\s*\)?/i;
const DISTANCE_SINGLE_RE =
  /(?<![A-Za-z\d])(\d{1,3}(?:,\d{3})+|\d{1,5})\s*m(?:trs?|e?r?t(?:er|re)s?)?\b/i;
const SHUTTLE_RE = /\bshuttle\b/i;
const OR_SIMILAR_RE = /\/|\bsimil(?:e|a)r\b/i;

function clampDistance(raw: number): number | null {
  if (!Number.isFinite(raw) || raw < 0 || raw > MAX_DISTANCE_METERS) {
    return null;
  }
  return Math.round(raw);
}

/**
 * Parses embedded distance from Rahimia hotel strings (or explicit distance field if ever populated).
 * Handles ranges (`"(500-550 METER)"` -> `550`), single values (`"(800 METER)"` -> `800`,
 * `"(1200 METER)"` -> `1200`), and upstream typos (`"850 MERTER"` -> `850`).
 */
export function parseRahimiaDistanceMeters(
  ...candidates: Array<string | null | undefined>
): number | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const rangeMatch = DISTANCE_RANGE_RE.exec(candidate);
    if (rangeMatch?.[1] && rangeMatch?.[2]) {
      const low = Number(rangeMatch[1].replace(/,/g, ""));
      const high = Number(rangeMatch[2].replace(/,/g, ""));
      const upper = Math.max(low, high);
      const clamped = clampDistance(upper);
      if (clamped !== null) return clamped;
    }

    const singleMatch = DISTANCE_SINGLE_RE.exec(candidate);
    if (singleMatch?.[1]) {
      const value = Number(singleMatch[1].replace(/,/g, ""));
      const clamped = clampDistance(value);
      if (clamped !== null) return clamped;
    }
  }
  return null;
}

/**
 * Detects shuttle access ONLY on explicit `/shuttle/i` keyword — NEVER by distance threshold (`R-09`).
 */
export function detectRahimiaShuttle(rawName: string): boolean {
  return SHUTTLE_RE.test(rawName);
}

/**
 * Detects `orSimilar` when hotel name contains `/` or `SIMILER`/`SIMILAR` (`R-09`).
 */
export function detectRahimiaOrSimilar(rawName: string): boolean {
  return OR_SIMILAR_RE.test(rawName);
}

/**
 * Normalizes coordinate values, converting Null Island `(0, 0)` and out-of-range values to `null`.
 */
export function normalizeRahimiaCoordinates(
  latitude: number | null | undefined,
  longitude: number | null | undefined,
): { latitude: number | null; longitude: number | null } {
  if (
    latitude === null ||
    latitude === undefined ||
    longitude === null ||
    longitude === undefined ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude)
  ) {
    return { latitude: null, longitude: null };
  }
  if (latitude === 0 && longitude === 0) {
    return { latitude: null, longitude: null };
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return { latitude: null, longitude: null };
  }
  return { latitude, longitude };
}

export interface ParsedRahimiaHotel {
  name: string;
  stars: null;
  distanceMeters: number | null;
  isShuttle: boolean;
  road: null;
  orSimilar: boolean;
  vendorHotelRef: string | null;
}

/**
 * Parses a Rahimia hotel row preserving the trimmed verbatim name (truncated safely to `<= 160` chars)
 * for Tier-1 `hotel_aliases` + `HotelOid` resolution (`R-09`).
 */
export function parseRahimiaHotel(params: {
  rawName: string;
  hotelOid?: string | null;
  rawDistance?: string | null;
}): ParsedRahimiaHotel {
  const collapsed = params.rawName.trim().replace(/\s+/g, " ");
  const boundedName =
    (collapsed || "Hotel TBC").slice(0, MAX_SYNC_HOTEL_NAME_LENGTH).trim() ||
    "Hotel TBC";
  const oidTrim = params.hotelOid?.trim();
  const vendorHotelRef =
    oidTrim && oidTrim.length > 0 ? oidTrim.slice(0, 160) : null;

  return {
    name: boundedName,
    stars: null,
    distanceMeters: parseRahimiaDistanceMeters(
      params.rawDistance,
      params.rawName,
    ),
    isShuttle: detectRahimiaShuttle(params.rawName),
    road: null,
    orSimilar: detectRahimiaOrSimilar(params.rawName),
    vendorHotelRef,
  };
}
