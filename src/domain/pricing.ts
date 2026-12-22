import { z } from "zod";

export const RoomTypeSchema = z.enum([
  "sharing",
  "quint",
  "quad",
  "triple",
  "double",
]);
export type RoomType = z.infer<typeof RoomTypeSchema>;

export const DEFAULT_INFANT_MARKUP_PKR = 2_500;

export const MarkupOptionsSchema = z.object({
  markupPkr: z.number().min(0).default(0),
  markupPercent: z.number().min(0).max(100).default(0),
  infantMarkupPkr: z.number().min(0).optional(),
});
export type MarkupOptions = z.infer<typeof MarkupOptionsSchema>;

export interface TrueNetPkr {
  sharing: number | null;
  quint: number | null;
  quad: number | null;
  triple: number | null;
  double: number | null;
  childWithoutBed: number | null;
  infant: number | null;
}

/**
 * Converts any room/guest price `<= 0` (such as `UP-101365` `Sharing: 0`) to `null` (`R-06`).
 * Preserves positive prices verbatim (e.g., `*998` `TripleRoom` values) via `Math.round`.
 */
export function positiveNetOrNull(val: number | null | undefined): number | null {
  if (val === null || val === undefined || !Number.isFinite(val) || val <= 0) {
    return null;
  }
  return Math.round(val);
}

/**
 * Returns the lowest POSITIVE price across `[sharing, quad, triple, double]` (and optional `quint`).
 * Never treats `0` or `null` as cheapest (`R-06`).
 */
export function lowestPositiveTierPrice(trueNetPkr: TrueNetPkr): number {
  const candidates = [
    trueNetPkr.sharing,
    trueNetPkr.quint,
    trueNetPkr.quad,
    trueNetPkr.triple,
    trueNetPkr.double,
  ].filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  return candidates.length > 0 ? Math.min(...candidates) : Number.MAX_SAFE_INTEGER;
}

/**
 * Unified Al Ramlah infant markup formula aligned across `web/` and sibling MCPs (`Spec 0064` AC-4):
 * - Null/zero/negative infant net returns `0`.
 * - Explicit `infantMarkupPkr` wins verbatim (clamped `>= 0`).
 * - When `markupPkr === 0` and `markupPercent === 0`, returns `0` (never adds `+2,500`).
 * - When positive `markupPkr` or `markupPercent` is set, returns
 *   `Math.max(2500, Math.round(markupPkr * 0.25) + Math.round(Math.round(infantNetPkr) * markupPercent / 100))`.
 */
export function computeRahimiaInfantMarkupPkr(
  infantNetPkr: number | null | undefined,
  markup: MarkupOptions,
): number {
  if (
    infantNetPkr === null ||
    infantNetPkr === undefined ||
    !Number.isFinite(infantNetPkr) ||
    infantNetPkr <= 0
  ) {
    return 0;
  }
  if (markup.infantMarkupPkr !== undefined) {
    return Math.max(0, Math.round(markup.infantMarkupPkr));
  }
  const hasFlatMarkup =
    Number.isFinite(markup.markupPkr) && markup.markupPkr > 0;
  const hasPctMarkup =
    Number.isFinite(markup.markupPercent) && markup.markupPercent > 0;
  if (!hasFlatMarkup && !hasPctMarkup) {
    return 0;
  }
  const flatPortion = hasFlatMarkup ? Math.round(markup.markupPkr * 0.25) : 0;
  const pctPortion = hasPctMarkup
    ? Math.round((Math.round(infantNetPkr) * markup.markupPercent) / 100)
    : 0;
  return Math.max(DEFAULT_INFANT_MARKUP_PKR, flatPortion + pctPortion);
}

export function applyRetailMarkup(
  netPkr: number | null,
  markup: MarkupOptions,
): number | null {
  const cleanNet = positiveNetOrNull(netPkr);
  if (cleanNet === null) return null;
  const flat = Math.max(0, Math.round(markup.markupPkr));
  const pct =
    markup.markupPercent > 0
      ? Math.round((cleanNet * markup.markupPercent) / 100)
      : 0;
  return cleanNet + flat + pct;
}

export function applyInfantRetailMarkup(
  infantNetPkr: number | null,
  markup: MarkupOptions,
): number | null {
  const cleanNet = positiveNetOrNull(infantNetPkr);
  if (cleanNet === null) return null;
  return cleanNet + computeRahimiaInfantMarkupPkr(cleanNet, markup);
}
