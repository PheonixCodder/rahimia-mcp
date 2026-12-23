import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pathToFileURL } from "node:url";
import { LocalCore, shapes, type Core } from "./core.js";
import { logger, scrubRahimiaSecrets } from "./logger.js";
import { RAHIMIA_PLAYBOOK } from "./playbook.js";
import { RemoteCore } from "./remote.js";
import {
  DEFAULT_PORT,
  assertCoordinatorRole,
  startCoordinatorServer,
  type CoordinatorHandle,
} from "./server.js";

function toJsonContent(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

/**
 * Registers idempotent `SIGINT` and `SIGTERM` shutdown handlers that close the
 * coordinator server and clean up the owned `~/.rahimia-mcp/token` file.
 */
export function registerShutdownHandlers(
  coord: CoordinatorHandle,
  options?: {
    target?: NodeJS.Process;
    exitFn?: (code: number) => void;
    onShutdown?: (signal: NodeJS.Signals) => void;
  },
): { shutdown: (signal: NodeJS.Signals) => Promise<void>; dispose: () => void } {
  const target = options?.target ?? process;
  const exitFn = options?.exitFn ?? ((code: number) => process.exit(code));
  let shuttingDown = false;
  let activeShutdown: Promise<void> | null = null;

  const shutdown = (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown && activeShutdown) return activeShutdown;
    shuttingDown = true;
    options?.onShutdown?.(signal);
    logger.info("rahimia-mcp shutting down", {
      signal,
      role: coord.role,
    });
    activeShutdown = Promise.resolve(coord.close())
      .catch((err: unknown) => {
        logger.warn("Error closing coordinator during shutdown", {
          error: scrubRahimiaSecrets(
            err instanceof Error ? err.message : String(err),
          ),
        });
      })
      .finally(() => {
        exitFn(0);
      });
    return activeShutdown;
  };

  const onSigint = (): void => {
    void shutdown("SIGINT");
  };
  const onSigterm = (): void => {
    void shutdown("SIGTERM");
  };

  target.once("SIGINT", onSigint);
  target.once("SIGTERM", onSigterm);

  return {
    shutdown,
    dispose: () => {
      target.removeListener("SIGINT", onSigint);
      target.removeListener("SIGTERM", onSigterm);
    },
  };
}

export async function main(): Promise<void> {
  const localCore = new LocalCore(DEFAULT_PORT);
  const coord = await startCoordinatorServer(localCore, { port: DEFAULT_PORT });
  // Strict coordinator lock: throws loudly if coord.role === "none" (NEVER falls back!)
  const role = assertCoordinatorRole(coord);
  const core: Core =
    role === "client" ? new RemoteCore(coord.port) : localCore;

  registerShutdownHandlers(coord);

  logger.info("rahimia-mcp coordinator initialized", {
    role,
    port: coord.port,
  });

  const server = new McpServer({
    name: "rahimia-mcp",
    version: "0.1.0",
  });

  server.registerResource(
    "rahimia-playbook",
    "rahimia://playbook",
    {
      title: "Rahimia Group CRM Operational Playbook",
      description:
        "Masked auth hygiene, anti-ban pacing & 60m cooldown rules, PKT date conversion, and R-01..R-10 data-integrity invariants.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: "rahimia://playbook",
          mimeType: "text/markdown",
          text: RAHIMIA_PLAYBOOK,
        },
      ],
    }),
  );

  server.registerTool(
    "rahimia_status",
    {
      title: "Rahimia CRM & Coordinator Status",
      description:
        "Checks coordinator role (:8792), ~/.rahimia-mcp/.env credential/sync readiness, and persistent cooldown.json status without exposing secrets.",
      inputSchema: shapes.status,
    },
    async (args) => toJsonContent(await core.status(args)),
  );

  server.registerTool(
    "rahimia_packages_search",
    {
      title: "Search Rahimia Group Umrah Flight Groups (UG-*)",
      description:
        "Queries authenticated GET /UMR/GetUmrGroupViewData with R-01..R-09 guards and filters by gateway, airline, dates, nights, budget, and seats.",
      inputSchema: shapes.packagesSearch,
    },
    async (args) => toJsonContent(await core.packagesSearch(args)),
  );

  server.registerTool(
    "rahimia_package_details",
    {
      title: "Get Rahimia Umrah Group or Hotel Option Details",
      description:
        "Returns full hotel options, room pricing, HotelOid refs, distances, and flight schedules for a groupCode (UG-*) or packageCode (UP-*).",
      inputSchema: shapes.packageDetails,
    },
    async (args) => toJsonContent(await core.packageDetails(args)),
  );

  server.registerTool(
    "rahimia_tickets_search",
    {
      title: "Search Rahimia Standalone Ticket Groups",
      description:
        "Queries GET /TIK/GetTicketGroupViewData, clustering legs by GroupOid and skipping FareOnCall / zero-fare / expired / inverted rows.",
      inputSchema: shapes.ticketsSearch,
    },
    async (args) => toJsonContent(await core.ticketsSearch(args)),
  );

  server.registerTool(
    "rahimia_export_alramlah",
    {
      title: "Export Rahimia Inventory to Al Ramlah Vendor Sync v2.1 JSON",
      description:
        "Exports normalized Rahimia Umrah packages & ticket groups into al-ramlah-vendor-sync/v2.1 JSON (vendor: rahimia) with GetTotalDiscount canary and R-03..R-10 guards.",
      inputSchema: shapes.exportAlramlah,
    },
    async (args) => toJsonContent(await core.exportAlramlah(args)),
  );

  server.registerTool(
    "rahimia_push_alramlah",
    {
      title: "Push Rahimia Inventory to Al Ramlah Travels Admin Sync API",
      description:
        "Exports and POSTs al-ramlah-vendor-sync/v2.1 JSON (vendor: rahimia) to the strictly allowlisted /api/admin/vendor-sync endpoint.",
      inputSchema: shapes.pushAlramlah,
    },
    async (args) => toJsonContent(await core.pushAlramlah(args)),
  );

  server.registerTool(
    "rahimia_format_quote",
    {
      title: "Format Client-Safe Al Ramlah WhatsApp Quote",
      description:
        "Generates a supplier-redacted Al Ramlah Travels WhatsApp quote for a Rahimia UG-* group or UP-* option.",
      inputSchema: shapes.formatQuote,
    },
    async (args) => toJsonContent(await core.formatQuote(args)),
  );

  const transport = new StdioServerTransport();
  try {
    await server.connect(transport);
  } catch (err: unknown) {
    await coord.close().catch(() => undefined);
    throw err;
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err: unknown) => {
    logger.error("rahimia-mcp fatal startup error", {
      error: scrubRahimiaSecrets(
        err instanceof Error ? err.message : String(err),
      ),
    });
    process.exit(1);
  });
}
