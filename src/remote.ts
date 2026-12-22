import { readFileSync } from "node:fs";
import type {
  Core,
  ExportAlramlahResult,
  FormatQuoteResult,
  PackageDetailsResult,
  PackagesSearchResult,
  PushAlRamlahResult,
  StatusResult,
  TicketsSearchResult,
} from "./core.js";
import {
  DEFAULT_PORT,
  MIN_TOKEN_LENGTH,
  TOKEN_HEADER,
  getTokenFilePath,
} from "./server.js";
import {
  RahimiaCooldownError,
  type RahimiaCooldownStatus,
} from "./site/pacing.js";

export const DEFAULT_REMOTE_RPC_TIMEOUT_MS = 120_000;

interface RemoteErrorEnvelope {
  error?: string;
  code?: string;
  status?: RahimiaCooldownStatus;
  httpStatus?: number;
  cooldownUntilIso?: string;
  reason?: string;
  apiPath?: string;
}

function resolveCooldownStatus(
  data: RemoteErrorEnvelope,
): RahimiaCooldownStatus {
  if (data.status === "challenge" || typeof data.status === "number") {
    return data.status;
  }
  if (typeof data.httpStatus === "number") {
    return data.httpStatus;
  }
  return 429;
}

export class RemoteCore implements Core {
  constructor(
    private readonly port: number = DEFAULT_PORT,
    private readonly tokenFile: string = getTokenFilePath(),
    private readonly timeoutMs: number = DEFAULT_REMOTE_RPC_TIMEOUT_MS,
  ) {}

  private async call<T>(method: string, args: unknown): Promise<T> {
    const token = readFileSync(this.tokenFile, "utf8").trim();
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(
        `Invalid coordinator token in ${this.tokenFile} (must be >= ${MIN_TOKEN_LENGTH} chars).`,
      );
    }

    const res = await fetch(`http://127.0.0.1:${this.port}/api/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [TOKEN_HEADER]: token,
      },
      body: JSON.stringify(args ?? {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const data = (await res.json()) as RemoteErrorEnvelope;
    if (!res.ok) {
      if (
        data.code === "COOLDOWN_ACTIVE" &&
        typeof data.cooldownUntilIso === "string" &&
        typeof data.reason === "string"
      ) {
        throw new RahimiaCooldownError({
          status: resolveCooldownStatus(data),
          reason: data.reason,
          cooldownUntilIso: data.cooldownUntilIso,
          ...(typeof data.apiPath === "string"
            ? { apiPath: data.apiPath }
            : {}),
        });
      }
      throw new Error(
        data.error ?? `rahimia-mcp owner process answered HTTP ${res.status}`,
      );
    }
    return data as T;
  }

  status: Core["status"] = async (args) => {
    const res = await this.call<StatusResult>("status", args);
    return { ...res, role: "client" };
  };
  packagesSearch: Core["packagesSearch"] = (args) =>
    this.call<PackagesSearchResult>("packagesSearch", args);
  packageDetails: Core["packageDetails"] = (args) =>
    this.call<PackageDetailsResult>("packageDetails", args);
  ticketsSearch: Core["ticketsSearch"] = (args) =>
    this.call<TicketsSearchResult>("ticketsSearch", args);
  exportAlramlah: Core["exportAlramlah"] = (args) =>
    this.call<ExportAlramlahResult>("exportAlramlah", args);
  pushAlramlah: Core["pushAlramlah"] = (args) =>
    this.call<PushAlRamlahResult>("pushAlramlah", args);
  formatQuote: Core["formatQuote"] = (args) =>
    this.call<FormatQuoteResult>("formatQuote", args);
}
