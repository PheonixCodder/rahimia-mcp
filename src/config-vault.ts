import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getHomeDir } from "./platform.js";

export const DEFAULT_ALRAMLAH_SYNC_URL =
  "http://localhost:3000/api/admin/vendor-sync";
export const DEFAULT_RAHIMIA_BASE_URL = "https://www.rahimiagroup.pk";

export interface RahimiaPortalCredentials {
  username: string;
  password: string;
  baseUrl: string;
}

export interface AlRamlahSyncConfig {
  syncUrl: string;
  syncToken: string | null;
  commissionDeductionPkr: number;
}

export function credentialsFilePath(): string {
  return process.env.RAHIMIA_MCP_ENV_FILE?.trim() || join(getHomeDir(), ".env");
}

export function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function readEnvFileVars(customFile?: string): Record<string, string> {
  const target = customFile ?? credentialsFilePath();
  if (!existsSync(target)) return {};
  return parseDotEnv(readFileSync(target, "utf8"));
}

function normalizeRahimiaBaseUrl(raw: string | undefined): string {
  const candidate = raw?.trim() || DEFAULT_RAHIMIA_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid RAHIMIA_BASE_URL configured.");
  }
  const host = parsed.hostname.toLowerCase();
  const allowedOrigin =
    parsed.protocol === "https:" &&
    (host === "rahimiagroup.pk" || host === "www.rahimiagroup.pk");
  if (!allowedOrigin) {
    throw new Error(
      "RAHIMIA_BASE_URL must target https://www.rahimiagroup.pk or https://rahimiagroup.pk.",
    );
  }
  return parsed.origin;
}

/**
 * Loads Rahimia CRM credentials strictly from `process.env` or `~/.rahimia-mcp/.env`.
 * Never logs or echoes credentials (`R-01`).
 */
export function loadRahimiaCredentials(
  customFile?: string,
): RahimiaPortalCredentials | null {
  const fileVars = readEnvFileVars(customFile);
  const username = (
    customFile
      ? fileVars.RAHIMIA_USERNAME?.trim() || process.env.RAHIMIA_USERNAME?.trim()
      : process.env.RAHIMIA_USERNAME?.trim() || fileVars.RAHIMIA_USERNAME?.trim()
  ) ?? "";
  const password = (
    customFile
      ? fileVars.RAHIMIA_PASSWORD || process.env.RAHIMIA_PASSWORD
      : process.env.RAHIMIA_PASSWORD || fileVars.RAHIMIA_PASSWORD
  ) ?? "";

  if (!username || !password) return null;

  const baseUrl = normalizeRahimiaBaseUrl(
    customFile
      ? fileVars.RAHIMIA_BASE_URL?.trim() || process.env.RAHIMIA_BASE_URL?.trim()
      : process.env.RAHIMIA_BASE_URL?.trim() || fileVars.RAHIMIA_BASE_URL?.trim(),
  );

  return { username, password, baseUrl };
}

export function hasRahimiaCredentials(customFile?: string): boolean {
  return loadRahimiaCredentials(customFile) !== null;
}

/**
 * Loads Al Ramlah vendor-sync settings strictly from `process.env` or `~/.rahimia-mcp/.env`.
 * `commissionDeductionPkr` is locked to `0` per `R-07` (`GetTotalDiscount = 0`).
 */
export function loadAlRamlahSyncConfig(customFile?: string): AlRamlahSyncConfig {
  const fileVars = readEnvFileVars(customFile);

  const envUrl = process.env.ALRAMLAH_SYNC_URL?.trim();
  const fileUrl = fileVars.ALRAMLAH_SYNC_URL?.trim();
  const syncUrl =
    (customFile ? fileUrl || envUrl : envUrl || fileUrl) ||
    DEFAULT_ALRAMLAH_SYNC_URL;

  const envToken =
    process.env.ALRAMLAH_SYNC_TOKEN?.trim() ||
    process.env.VENDOR_SYNC_TOKEN?.trim();
  const fileToken =
    fileVars.ALRAMLAH_SYNC_TOKEN?.trim() || fileVars.VENDOR_SYNC_TOKEN?.trim();
  const rawToken = customFile ? fileToken || envToken : envToken || fileToken;

  return {
    syncUrl,
    syncToken: rawToken && rawToken.length > 0 ? rawToken : null,
    commissionDeductionPkr: 0,
  };
}

export function hasAlRamlahSyncToken(customFile?: string): boolean {
  return loadAlRamlahSyncConfig(customFile).syncToken !== null;
}
