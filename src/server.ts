import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { z } from "zod";
import {
  shapes,
  type Core,
  type ExportAlramlahArgs,
  type FormatQuoteArgs,
  type PackageDetailsArgs,
  type PackagesSearchArgs,
  type PushAlramlahArgs,
  type StatusArgs,
  type TicketsSearchArgs,
} from "./core.js";
import { scrubRahimiaSecrets } from "./logger.js";
import { getHomeDir, writeFileAtomicSync } from "./platform.js";
import { RahimiaCooldownError } from "./site/pacing.js";

export const DEFAULT_PORT = Number(process.env.RAHIMIA_MCP_PORT ?? 8792);
export const MIN_TOKEN_LENGTH = 24;
export const TOKEN_HEADER = "x-rahimia-token";
export const HEALTH_NAME = "rahimia-mcp";

export function getTokenFilePath(): string {
  return join(getHomeDir(), "token");
}

export type CoordinatorRole = "owner" | "client" | "none";

export interface CoordinatorHandle {
  role: CoordinatorRole;
  port: number;
  server?: Server;
  close: () => Promise<void>;
}

const RPC_METHODS: Readonly<
  Record<keyof Core, (core: Core, args: unknown) => Promise<unknown>>
> = {
  status: (core, args) => core.status(args as StatusArgs),
  packagesSearch: (core, args) => core.packagesSearch(args as PackagesSearchArgs),
  packageDetails: (core, args) => core.packageDetails(args as PackageDetailsArgs),
  ticketsSearch: (core, args) => core.ticketsSearch(args as TicketsSearchArgs),
  exportAlramlah: (core, args) => core.exportAlramlah(args as ExportAlramlahArgs),
  pushAlramlah: (core, args) => core.pushAlramlah(args as PushAlramlahArgs),
  formatQuote: (core, args) => core.formatQuote(args as FormatQuoteArgs),
};

const sendJson = (res: ServerResponse, code: number, data: unknown): void => {
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
};

function readBody(req: IncomingMessage, limitBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("Request body exceeds maximum size."));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function tokensMatch(
  expectedHex: string,
  candidate: string | undefined,
): boolean {
  if (!candidate || candidate.length < MIN_TOKEN_LENGTH) return false;
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function startCoordinatorServer(
  core: Core,
  options?: { port?: number; tokenFile?: string; probeRetries?: number },
): Promise<CoordinatorHandle> {
  const port = options?.port ?? DEFAULT_PORT;
  const tokenFile = options?.tokenFile ?? getTokenFilePath();
  const probeRetries = options?.probeRetries ?? 6;
  const token = randomBytes(24).toString("hex");
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);

  const server = createServer(async (req, res) => {
    try {
      const hostHeader = (req.headers.host ?? "").toLowerCase();
      if (!allowedHosts.has(hostHeader)) {
        return sendJson(res, 403, { error: "Forbidden host header." });
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (req.method === "GET" && url.pathname === "/api/health") {
        return sendJson(res, 200, {
          name: HEALTH_NAME,
          version: "0.1.0",
        });
      }

      const rawHeader = req.headers[TOKEN_HEADER];
      const providedToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      if (!tokensMatch(token, providedToken)) {
        return sendJson(res, 401, {
          error: `Missing or invalid ${TOKEN_HEADER}.`,
        });
      }

      const method = url.pathname.match(/^\/api\/(\w+)$/)?.[1];
      if (
        req.method === "POST" &&
        method &&
        Object.hasOwn(RPC_METHODS, method) &&
        Object.hasOwn(shapes, method)
      ) {
        const raw = (await readBody(req, 1024 * 1024)).toString("utf8") || "{}";
        const rawShapes = shapes as Record<string, z.ZodRawShape | undefined>;
        const shape = rawShapes[method];
        const parsedArgs = shape
          ? z.object(shape).parse(JSON.parse(raw))
          : undefined;
        const handler = RPC_METHODS[method as keyof Core];
        return sendJson(res, 200, await handler(core, parsedArgs));
      }

      sendJson(res, 404, { error: "Endpoint not found." });
    } catch (err: unknown) {
      if (err instanceof RahimiaCooldownError) {
        const httpStatus = typeof err.status === "number" ? err.status : 429;
        return sendJson(res, 429, {
          error: scrubRahimiaSecrets(
            err.message.startsWith("HTTP ")
              ? err.message
              : `HTTP ${httpStatus}: ${err.message}`,
          ),
          code: "COOLDOWN_ACTIVE",
          status: err.status,
          httpStatus,
          cooldownUntilIso: err.cooldownUntilIso,
          reason: scrubRahimiaSecrets(err.reason),
          ...(err.apiPath ? { apiPath: scrubRahimiaSecrets(err.apiPath) } : {}),
        });
      }
      const message =
        err instanceof z.ZodError
          ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
          : err instanceof Error
            ? err.message
            : String(err);
      sendJson(res, 400, { error: scrubRahimiaSecrets(message) });
    }
  });

  const bound = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });

  if (bound) {
    const addr = server.address();
    const actualPort =
      typeof addr === "object" && addr !== null ? addr.port : port;
    allowedHosts.add(`127.0.0.1:${actualPort}`);
    allowedHosts.add(`localhost:${actualPort}`);
    allowedHosts.add(`[::1]:${actualPort}`);

    writeFileAtomicSync(tokenFile, token, { mode: 0o600 });

    let closePromise: Promise<void> | null = null;
    return {
      role: "owner",
      port: actualPort,
      server,
      close: () => {
        if (closePromise) return closePromise;
        closePromise = new Promise<void>((resolve) => {
          server.close(() => {
            try {
              if (
                existsSync(tokenFile) &&
                readFileSync(tokenFile, "utf8").trim() === token
              ) {
                unlinkSync(tokenFile);
              }
            } catch {
              // Ignore unlink cleanup errors
            }
            resolve();
          });
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        });
        return closePromise;
      },
    };
  }

  for (let attempt = 0; attempt < probeRetries; attempt++) {
    const health = (await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2_500),
    }).then(
      async (r) => (r.ok ? ((await r.json()) as { name?: string }) : null),
      () => null,
    )) as { name?: string } | null;

    if (health?.name === HEALTH_NAME) {
      return { role: "client", port, close: async () => undefined };
    }
    if (health) {
      return { role: "none", port, close: async () => undefined };
    }
    if (attempt + 1 < probeRetries) {
      await new Promise((r) => setTimeout(r, 800));
    }
  }

  return { role: "none", port, close: async () => undefined };
}

/**
 * Strict Coordinator Lock: ALWAYS throws when `coord.role === "none"`.
 * NEVER falls back to an unlocked LocalCore.
 */
export function assertCoordinatorRole(
  coord: CoordinatorHandle,
): Exclude<CoordinatorRole, "none"> {
  if (coord.role === "none") {
    throw new Error(
      `Coordinator port ${coord.port} is occupied by a foreign process; refusing to bypass single-owner rate-limit lock.`,
    );
  }
  return coord.role;
}
