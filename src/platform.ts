import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_HOME_DIR = join(homedir(), ".rahimia-mcp");
export const HOME_DIR = process.env.RAHIMIA_MCP_HOME?.trim() || DEFAULT_HOME_DIR;

export function getHomeDir(): string {
  return process.env.RAHIMIA_MCP_HOME?.trim() || join(homedir(), ".rahimia-mcp");
}

export function getOutputRoot(): string {
  return process.env.RAHIMIA_MCP_OUTPUT?.trim() || join(getHomeDir(), "exports");
}

const PKT_DATETIME_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Karachi",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const PKT_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Karachi",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function formatPktTimestamp(date: Date = new Date()): string {
  const parts = PKT_DATETIME_FORMATTER.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "00";
  const rawHour = Number(pick("hour"));
  const hour = String((Number.isFinite(rawHour) ? rawHour : 0) % 24).padStart(
    2,
    "0",
  );
  return `${pick("year")}-${pick("month")}-${pick("day")} ${hour}:${pick("minute")}:${pick("second")} PKT`;
}

export function formatPktIsoDate(date: Date = new Date()): string {
  const parts = PKT_DATE_FORMATTER.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

export function todayPktIsoDate(date: Date = new Date()): string {
  return formatPktIsoDate(date);
}

const STRICT_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ASP_NET_DATE_RE = /^\/Date\((-?\d+)\)\/$/;
const ISO_PREFIX_DATE_RE = /^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/;
const MS_PER_UTC_DAY = 86_400_000;

/**
 * Validates that a string is a real Gregorian calendar date (`YYYY-MM-DD`).
 */
export function isValidIsoCalendarDate(
  dateStr: string | null | undefined,
): dateStr is string {
  if (!dateStr || typeof dateStr !== "string") return false;
  const match = STRICT_ISO_DATE_RE.exec(dateStr.trim());
  if (!match?.[1] || !match[2] || !match[3]) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }

  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Converts Rahimia ASP.NET AJAX `/Date(ms)/` timestamps exclusively in `Asia/Karachi` (`UTC+5`)
 * so midnight PKT (`2027-02-24T19:00:00Z`) always becomes `"2027-02-25"` across all host OS timezones (`R-03`).
 */
export function parseAspNetDateToPktIso(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const match = ASP_NET_DATE_RE.exec(trimmed);
  if (match?.[1]) {
    const ms = Number(match[1]);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    const iso = formatPktIsoDate(d);
    return isValidIsoCalendarDate(iso) ? iso : null;
  }

  const isoPrefix = ISO_PREFIX_DATE_RE.exec(trimmed);
  if (isoPrefix?.[1] && isValidIsoCalendarDate(isoPrefix[1])) {
    return isoPrefix[1];
  }

  return null;
}

export function diffCalendarDays(startIso: string, endIso: string): number | null {
  if (!isValidIsoCalendarDate(startIso) || !isValidIsoCalendarDate(endIso)) {
    return null;
  }
  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  const endMs = Date.parse(`${endIso}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.round((endMs - startMs) / MS_PER_UTC_DAY);
}

export function computeInclusiveDurationDays(
  departureDate: string,
  returnDate: string,
  fallbackNights: number,
): number {
  const span = diffCalendarDays(departureDate, returnDate);
  if (span !== null && span >= 0) {
    return Math.max(1, Math.min(120, span + 1));
  }
  return Math.max(1, Math.min(120, Math.round(fallbackNights) + 1));
}

function getErrnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Atomically writes a UTF-8 file using `tmp` -> `renameSync`, with Windows `EPERM`/`EACCES`/`EBUSY` fallback.
 */
export function writeFileAtomicSync(
  targetPath: string,
  data: string,
  options?: { mode?: number },
): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpFile = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpFile, data, {
    encoding: "utf8",
    ...(options?.mode !== undefined ? { mode: options.mode } : {}),
  });

  try {
    try {
      renameSync(tmpFile, targetPath);
    } catch (err: unknown) {
      const code = getErrnoCode(err);
      if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
        copyFileSync(tmpFile, targetPath);
        if (options?.mode !== undefined) {
          try {
            chmodSync(targetPath, options.mode);
          } catch {
            // Ignore chmod errors on Windows filesystems
          }
        }
        if (existsSync(tmpFile)) {
          unlinkSync(tmpFile);
        }
      } else {
        throw err;
      }
    }
  } finally {
    if (existsSync(tmpFile)) {
      try {
        unlinkSync(tmpFile);
      } catch {
        // Best-effort temp cleanup
      }
    }
  }
}
