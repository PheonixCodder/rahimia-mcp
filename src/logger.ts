/**
 * Strictly Masked Rahimia Secret Scrubber & Stderr Logger (`R-01`, `CONST-SEC-02`, `CONST-SEC-04`).
 * Never writes to process.stdout because stdout belongs exclusively to MCP JSON-RPC.
 */

const LOGIN_VERIFY_QUERY_RE = /(LoginVerify\.aspx)\?[^\s"']*/gi;
const SENSITIVE_QUERY_URL_RE =
  /(https?:\/\/[^\s"'?]+)\?([^\s"']*(?:username|password|passwd|pwd|domaintoken|token|secret)=[^\s"']*)/gi;
const COOKIE_VALUE_RE =
  /((?:ASP\.NET_SessionId|\.ASPXAUTH)\s*=\s*)([^;\s"',}&]+)/gi;
const COOKIE_HEADER_RE =
  /((?:set-cookie|cookie)["']?\s*[:=]\s*["']?)([^"'\r\n|]+)/gi;
const BEARER_RE = /\bBearer\s+[^\s"',}&]+/gi;
const BASIC_RE = /\bBasic\s+[^\s"',}&]+/gi;
const INLINE_SECRET_KV_RE =
  /(\b(?:username|user|password|passwd|pwd|secret|alramlah_sync_token|vendor_sync_token|synctoken|domaintoken|token|x-rahimia-token|authorization|api[_-]?key)["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\s+\[REDACTED\])([^\s"',}&;]+)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

function replaceLiteralSecret(text: string, secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length < 3) return text;
  let out = text.split(trimmed).join("[REDACTED]");
  const encoded = encodeURIComponent(trimmed);
  if (encoded !== trimmed && encoded.length >= 3) {
    out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

/**
 * Redacts Rahimia credentials (`username`, `password`), `LoginVerify.aspx` query strings,
 * `ASP.NET_SessionId`, `.ASPXAUTH`, `Cookie`/`Set-Cookie` headers, `x-rahimia-token`,
 * and sync tokens from any freeform error, log line, or cooldown reason (`R-01`).
 */
export function scrubRahimiaSecrets(
  input: string,
  extraSecrets: readonly string[] = [],
): string {
  let out = input;

  const envSecrets = [
    process.env.RAHIMIA_USERNAME ?? "",
    process.env.RAHIMIA_PASSWORD ?? "",
    process.env.ALRAMLAH_SYNC_TOKEN ?? "",
    process.env.VENDOR_SYNC_TOKEN ?? "",
  ];

  for (const secret of [...extraSecrets, ...envSecrets]) {
    if (secret) {
      out = replaceLiteralSecret(out, secret);
    }
  }

  out = out
    .replace(LOGIN_VERIFY_QUERY_RE, "$1?[REDACTED]")
    .replace(SENSITIVE_QUERY_URL_RE, "$1?[REDACTED]")
    .replace(COOKIE_VALUE_RE, "$1[REDACTED]")
    .replace(COOKIE_HEADER_RE, "$1[REDACTED]")
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(BASIC_RE, "Basic [REDACTED]")
    .replace(INLINE_SECRET_KV_RE, "$1[REDACTED]")
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(JWT_RE, "[REDACTED_JWT]");

  return out;
}

export const redactSecrets = scrubRahimiaSecrets;

export type LogLevel = "debug" | "info" | "warn" | "error";

export function formatLogLine(
  level: LogLevel,
  message: string,
  meta?: Record<string, unknown>,
  extraSecrets: readonly string[] = [],
): string {
  const payload = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...(meta ? { meta } : {}),
  };
  return scrubRahimiaSecrets(JSON.stringify(payload), extraSecrets);
}

export const logger = {
  debug(message: string, meta?: Record<string, unknown>): void {
    if (process.env.RAHIMIA_MCP_DEBUG === "1") {
      process.stderr.write(`${formatLogLine("debug", message, meta)}\n`);
    }
  },
  info(message: string, meta?: Record<string, unknown>): void {
    process.stderr.write(`${formatLogLine("info", message, meta)}\n`);
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    process.stderr.write(`${formatLogLine("warn", message, meta)}\n`);
  },
  error(message: string, meta?: Record<string, unknown>): void {
    process.stderr.write(`${formatLogLine("error", message, meta)}\n`);
  },
};
