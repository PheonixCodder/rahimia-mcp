import { z } from "zod";
import {
  hasAlRamlahSyncToken,
  hasRahimiaCredentials,
  loadAlRamlahSyncConfig,
} from "./config-vault.js";
import { RoomTypeSchema, lowestPositiveTierPrice } from "./domain/pricing.js";
import {
  buildRahimiaVendorSyncV2,
  pushAlRamlahVendorSync,
  type AlRamlahVendorSyncAuthHealthV2_1,
  type AlRamlahVendorSyncDiscountCanaryV2_1,
  type AlRamlahVendorSyncPackageV2,
  type AlRamlahVendorSyncPayloadV2,
  type AlRamlahVendorSyncTicketV2,
  type PushAlRamlahVendorSyncResult,
  type QuarantinedRahimiaRow,
} from "./formatters/alramlah-studio.js";
import { formatRahimiaWhatsAppQuote } from "./formatters/whatsapp-quote.js";
import { scrubRahimiaSecrets } from "./logger.js";
import { formatPktTimestamp, todayPktIsoDate } from "./platform.js";
import { RAHIMIA_PLAYBOOK } from "./playbook.js";
import {
  RahimiaHttpClient,
  type RahimiaClientOptions,
} from "./site/client.js";
import {
  RahimiaCooldownError,
  readRahimiaCooldownState,
  type RahimiaCooldownSnapshot,
} from "./site/pacing.js";

export const DEFAULT_COORDINATOR_PORT = Number(
  process.env.RAHIMIA_MCP_PORT ?? 8792,
);

export const shapes = {
  status: {
    includePlaybook: z.boolean().optional(),
  },
  packagesSearch: {
    gateway: z.string().optional(),
    airline: z.string().optional(),
    departureDateFrom: z.string().optional(),
    departureDateTo: z.string().optional(),
    minNights: z.number().int().min(1).optional(),
    maxNights: z.number().int().min(1).optional(),
    maxBudgetPkr: z.number().positive().optional(),
    minSeats: z.number().int().min(1).optional(),
    limit: z.number().int().min(0).max(500).optional(),
  },
  packageDetails: {
    groupCode: z.string().optional(),
    packageCode: z.string().optional(),
  },
  ticketsSearch: {
    originCode: z.string().optional(),
    destinationCode: z.string().optional(),
    category: z
      .enum(["umrah", "ksa_one_way", "uae_one_way", "gulf_other", "uk_other"])
      .optional(),
    limit: z.number().int().min(0).max(500).optional(),
  },
  exportAlramlah: {
    departureDateFrom: z.string().optional(),
    includeTickets: z.boolean().optional(),
    includeCalculatorCatalog: z.boolean().optional(),
    skipDiscountCanary: z.boolean().optional(),
    limit: z.number().int().min(0).max(5000).optional(),
  },
  pushAlramlah: {
    departureDateFrom: z.string().optional(),
    includeTickets: z.boolean().optional(),
    includeCalculatorCatalog: z.boolean().optional(),
    skipDiscountCanary: z.boolean().optional(),
    syncUrl: z.string().optional(),
  },
  formatQuote: {
    groupCode: z.string().optional(),
    packageCode: z.string().optional(),
    roomTypes: z.array(RoomTypeSchema).optional(),
    markupPkr: z.number().min(0).optional(),
    markupPercent: z.number().min(0).max(100).optional(),
    infantMarkupPkr: z.number().min(0).optional(),
    pilgrimName: z.string().optional(),
    customNote: z.string().optional(),
  },
} as const;

export type StatusArgs = z.infer<z.ZodObject<typeof shapes.status>>;
export type PackagesSearchArgs = z.infer<
  z.ZodObject<typeof shapes.packagesSearch>
>;
export type PackageDetailsArgs = z.infer<
  z.ZodObject<typeof shapes.packageDetails>
>;
export type TicketsSearchArgs = z.infer<
  z.ZodObject<typeof shapes.ticketsSearch>
>;
export type ExportAlramlahArgs = z.infer<
  z.ZodObject<typeof shapes.exportAlramlah>
>;
export type PushAlramlahArgs = z.infer<z.ZodObject<typeof shapes.pushAlramlah>>;
export type FormatQuoteArgs = z.infer<z.ZodObject<typeof shapes.formatQuote>>;

export interface StatusResult {
  name: "rahimia-mcp";
  version: "0.1.0";
  role: "owner" | "client";
  coordinatorPort: number;
  credentialsConfigured: boolean;
  syncConfigured: boolean;
  syncUrl: string;
  authenticated: boolean;
  commissionDeductionPkr: 0;
  checkedAtPkt: string;
  cooldown: RahimiaCooldownSnapshot | null;
  playbook?: string;
}

export interface PackagesSearchResult {
  fetchedAtPkt: string;
  totalGroups: number;
  matchedCount: number;
  quarantinedCount: number;
  warnings: string[];
  packages: AlRamlahVendorSyncPackageV2[];
}

export interface PackageDetailsResult {
  fetchedAtPkt: string;
  found: boolean;
  package: AlRamlahVendorSyncPackageV2 | null;
  matchedOptionRef: string | null;
}

export interface TicketsSearchResult {
  fetchedAtPkt: string;
  totalTickets: number;
  tickets: AlRamlahVendorSyncTicketV2[];
}

export interface ExportAlramlahResult {
  exportedAtPkt: string;
  packageCount: number;
  totalHotelOptionsCount: number;
  ticketCount: number;
  quarantinedCount: number;
  quarantinedRows: QuarantinedRahimiaRow[];
  filteredInactiveCount: number;
  filteredExpiredCount: number;
  warnings: string[];
  payload: AlRamlahVendorSyncPayloadV2;
}

export interface PushAlRamlahResult extends PushAlRamlahVendorSyncResult {
  exportedAtPkt: string;
  quarantinedCount: number;
  warnings: string[];
}

export interface FormatQuoteResult {
  vendorExternalRef: string;
  matchedOptionRef: string | null;
  message: string;
}

export interface Core {
  status(args?: StatusArgs): Promise<StatusResult>;
  packagesSearch(args?: PackagesSearchArgs): Promise<PackagesSearchResult>;
  packageDetails(args?: PackageDetailsArgs): Promise<PackageDetailsResult>;
  ticketsSearch(args?: TicketsSearchArgs): Promise<TicketsSearchResult>;
  exportAlramlah(args?: ExportAlramlahArgs): Promise<ExportAlramlahResult>;
  pushAlramlah(args?: PushAlramlahArgs): Promise<PushAlRamlahResult>;
  formatQuote(args?: FormatQuoteArgs): Promise<FormatQuoteResult>;
}

export class LocalCore implements Core {
  private readonly client: RahimiaHttpClient;
  private readonly pacing?: RahimiaClientOptions["pacing"];

  constructor(
    private readonly coordinatorPort: number = DEFAULT_COORDINATOR_PORT,
    clientOptions?: RahimiaClientOptions,
  ) {
    this.pacing = clientOptions?.pacing;
    this.client = new RahimiaHttpClient(clientOptions);
  }

  private async buildSnapshot(options?: {
    departureDateFrom?: string;
    includeTickets?: boolean;
    includeCalculatorCatalog?: boolean;
    skipDiscountCanary?: boolean;
  }) {
    const todayPkt = options?.departureDateFrom?.trim() || todayPktIsoDate();
    const umrahRows = await this.client.fetchUmrahRows();
    const extraWarnings: string[] = [];
    let discountCanary: AlRamlahVendorSyncDiscountCanaryV2_1 = {
      checked: false,
      checkedAtIso: null,
      discountGroupId: null,
      expectedPackageDiscountPkr: 0,
      observedPackageDiscountPkr: null,
      expectedTicketDiscountPkr: null,
      observedTicketDiscountPkr: null,
      observedRoePkrPerSar: null,
      drifted: false,
      note: options?.skipDiscountCanary
        ? "Discount canary skipped by caller."
        : null,
    };

    // R-07: Spot-check GET /UMR/GetTotalDiscount/ on 1 live package per sync cycle
    if (!options?.skipDiscountCanary && umrahRows[0]) {
      const sample = umrahRows.find((r) => r.Active && !r.DisableForCustomer) ?? umrahRows[0];
      const checkedAtIso = new Date().toISOString();
      try {
        const discount = await this.client.fetchDiscountCanary(
          sample.GroupOid,
          sample.PackageCode,
        );
        const drifted = discount.totalDiscount > 0;
        discountCanary = {
          checked: true,
          checkedAtIso,
          discountGroupId: sample.GroupOid.trim().slice(0, 160),
          expectedPackageDiscountPkr: 0,
          observedPackageDiscountPkr: discount.totalDiscount,
          expectedTicketDiscountPkr: null,
          observedTicketDiscountPkr: null,
          observedRoePkrPerSar: null,
          drifted,
          note: drifted
            ? `GetTotalDiscount returned totalDiscount=${discount.totalDiscount} PKR on ${sample.PackageCode}.`.slice(
                0,
                300,
              )
            : `GetTotalDiscount verified 0 PKR discount on ${sample.PackageCode}.`.slice(
                0,
                300,
              ),
        };
        if (drifted) {
          extraWarnings.push(
            `Discount canary alert on ${sample.PackageCode}: GetTotalDiscount returned totalDiscount=${discount.totalDiscount} PKR (commissionDeductionPkr is locked at 0; Super Admin review required).`,
          );
        }
      } catch (err: unknown) {
        if (err instanceof RahimiaCooldownError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const scrubbed = scrubRahimiaSecrets(msg);
        discountCanary = {
          checked: false,
          checkedAtIso,
          discountGroupId: sample.GroupOid.trim().slice(0, 160),
          expectedPackageDiscountPkr: 0,
          observedPackageDiscountPkr: null,
          expectedTicketDiscountPkr: null,
          observedTicketDiscountPkr: null,
          observedRoePkrPerSar: null,
          drifted: false,
          note: `Discount canary probe failed on ${sample.PackageCode}: ${scrubbed}`.slice(
            0,
            300,
          ),
        };
        extraWarnings.push(
          `Discount canary probe failed on ${sample.PackageCode}: ${scrubbed}`,
        );
      }
    }

    const ticketRows =
      options?.includeTickets !== false
        ? await this.client.fetchTicketRows()
        : [];

    const cooldown = readRahimiaCooldownState(this.pacing);
    const authHealth: AlRamlahVendorSyncAuthHealthV2_1 = {
      authenticated: this.client.getSessionState().authenticated,
      authMode: "session_cookie",
      sessionExpiresAtIso: null,
      requiresOperatorLogin: false,
      cooldownActive: cooldown !== null,
      cooldownUntilIso: cooldown?.cooldownUntilIso ?? null,
      reason: cooldown?.reason ?? null,
    };

    return buildRahimiaVendorSyncV2({
      umrahRows,
      ticketRows,
      todayPkt,
      extraWarnings,
      includeCalculatorCatalog: options?.includeCalculatorCatalog === true,
      authHealth,
      discountCanary,
    });
  }

  async status(args?: StatusArgs): Promise<StatusResult> {
    const syncCfg = loadAlRamlahSyncConfig();
    const cooldown = readRahimiaCooldownState(this.pacing);
    return {
      name: "rahimia-mcp",
      version: "0.1.0",
      role: "owner",
      coordinatorPort: this.coordinatorPort,
      credentialsConfigured: hasRahimiaCredentials(),
      syncConfigured: hasAlRamlahSyncToken(),
      syncUrl: syncCfg.syncUrl,
      authenticated: this.client.getSessionState().authenticated,
      commissionDeductionPkr: 0,
      checkedAtPkt: formatPktTimestamp(),
      cooldown,
      ...(args?.includePlaybook ? { playbook: RAHIMIA_PLAYBOOK } : {}),
    };
  }

  async packagesSearch(args?: PackagesSearchArgs): Promise<PackagesSearchResult> {
    const snapshot = await this.buildSnapshot({
      departureDateFrom: args?.departureDateFrom,
      includeTickets: false,
      skipDiscountCanary: true,
    });

    const gatewayFilter = args?.gateway?.trim().toUpperCase();
    const airlineFilter = args?.airline?.trim().toUpperCase();
    const filtered = snapshot.payload.packages.filter((pkg) => {
      if (gatewayFilter && pkg.gatewayCode.toUpperCase() !== gatewayFilter) {
        return false;
      }
      if (
        airlineFilter &&
        pkg.airlineIataCode?.toUpperCase() !== airlineFilter &&
        !pkg.airlineName.toUpperCase().includes(airlineFilter)
      ) {
        return false;
      }
      const depDate = pkg.outboundFlight?.departureDate ?? "";
      if (args?.departureDateTo && depDate > args.departureDateTo) {
        return false;
      }
      const nights = pkg.makkahNights + pkg.madinahNights;
      if (args?.minNights !== undefined && nights < args.minNights) {
        return false;
      }
      if (args?.maxNights !== undefined && nights > args.maxNights) {
        return false;
      }
      if (args?.minSeats !== undefined && pkg.seatsAvailable < args.minSeats) {
        return false;
      }
      if (
        args?.maxBudgetPkr !== undefined &&
        lowestPositiveTierPrice(pkg.trueNetPkr) > args.maxBudgetPkr
      ) {
        return false;
      }
      return true;
    });

    const limit = args?.limit ?? 50;
    return {
      fetchedAtPkt: formatPktTimestamp(),
      totalGroups: snapshot.payload.packages.length,
      matchedCount: filtered.length,
      quarantinedCount: snapshot.quarantinedRows.length,
      warnings: snapshot.warnings,
      packages: limit === 0 ? filtered : filtered.slice(0, limit),
    };
  }

  async packageDetails(args?: PackageDetailsArgs): Promise<PackageDetailsResult> {
    const wantedGroup = args?.groupCode?.trim().replace(/^rahimia:/i, "").toUpperCase();
    const wantedPkg = args?.packageCode?.trim().replace(/^rahimia:/i, "").toUpperCase();
    if (!wantedGroup && !wantedPkg) {
      throw new Error("Provide groupCode (UG-*) or packageCode (UP-*).");
    }

    const snapshot = await this.buildSnapshot({
      includeTickets: false,
      skipDiscountCanary: true,
    });

    for (const pkg of snapshot.payload.packages) {
      const groupRef = pkg.vendorExternalRef.replace(/^rahimia:/i, "").toUpperCase();
      if (wantedGroup && groupRef === wantedGroup) {
        return {
          fetchedAtPkt: formatPktTimestamp(),
          found: true,
          package: pkg,
          matchedOptionRef: null,
        };
      }
      if (wantedPkg) {
        const hit = pkg.hotelOptions?.find(
          (opt) => opt.optionRef.replace(/^rahimia:/i, "").toUpperCase() === wantedPkg,
        );
        if (hit) {
          return {
            fetchedAtPkt: formatPktTimestamp(),
            found: true,
            package: pkg,
            matchedOptionRef: hit.optionRef,
          };
        }
      }
    }

    return {
      fetchedAtPkt: formatPktTimestamp(),
      found: false,
      package: null,
      matchedOptionRef: null,
    };
  }

  async ticketsSearch(args?: TicketsSearchArgs): Promise<TicketsSearchResult> {
    const ticketRows = await this.client.fetchTicketRows();
    const snapshot = buildRahimiaVendorSyncV2({
      umrahRows: [],
      ticketRows,
      todayPkt: todayPktIsoDate(),
    });
    const origFilter = args?.originCode?.trim().toUpperCase();
    const destFilter = args?.destinationCode?.trim().toUpperCase();
    const filtered = snapshot.payload.tickets.filter((t) => {
      if (origFilter && t.originCode.toUpperCase() !== origFilter) return false;
      if (destFilter && t.destinationCode.toUpperCase() !== destFilter) return false;
      if (args?.category && t.category !== args.category) return false;
      return true;
    });
    const limit = args?.limit ?? 100;
    return {
      fetchedAtPkt: formatPktTimestamp(),
      totalTickets: filtered.length,
      tickets: limit === 0 ? filtered : filtered.slice(0, limit),
    };
  }

  async exportAlramlah(args?: ExportAlramlahArgs): Promise<ExportAlramlahResult> {
    const snapshot = await this.buildSnapshot({
      departureDateFrom: args?.departureDateFrom,
      includeTickets: args?.includeTickets,
      includeCalculatorCatalog: args?.includeCalculatorCatalog,
      skipDiscountCanary: args?.skipDiscountCanary,
    });

    const limitedPackages =
      args?.limit && args.limit > 0
        ? snapshot.payload.packages.slice(0, args.limit)
        : snapshot.payload.packages;

    const payload: AlRamlahVendorSyncPayloadV2 = {
      ...snapshot.payload,
      packages: limitedPackages,
    };
    const totalHotelOptionsCount = payload.packages.reduce(
      (sum, p) => sum + (p.hotelOptions?.length ?? 1),
      0,
    );

    return {
      exportedAtPkt: formatPktTimestamp(),
      packageCount: payload.packages.length,
      totalHotelOptionsCount,
      ticketCount: payload.tickets.length,
      quarantinedCount: snapshot.quarantinedRows.length,
      quarantinedRows: snapshot.quarantinedRows,
      filteredInactiveCount: snapshot.filteredInactiveCount,
      filteredExpiredCount: snapshot.filteredExpiredCount,
      warnings: snapshot.warnings,
      payload,
    };
  }

  async pushAlramlah(args?: PushAlramlahArgs): Promise<PushAlRamlahResult> {
    const exported = await this.exportAlramlah({
      departureDateFrom: args?.departureDateFrom,
      includeTickets: args?.includeTickets,
      includeCalculatorCatalog: args?.includeCalculatorCatalog,
      skipDiscountCanary: args?.skipDiscountCanary,
    });

    const pushed = await pushAlRamlahVendorSync(exported.payload, {
      syncUrl: args?.syncUrl,
    });

    return {
      ...pushed,
      exportedAtPkt: exported.exportedAtPkt,
      quarantinedCount: exported.quarantinedCount,
      warnings: exported.warnings,
    };
  }

  async formatQuote(args?: FormatQuoteArgs): Promise<FormatQuoteResult> {
    const details = await this.packageDetails({
      groupCode: args?.groupCode,
      packageCode: args?.packageCode,
    });
    if (!details.found || !details.package) {
      throw new Error(
        `Rahimia package not found for groupCode="${args?.groupCode ?? ""}" packageCode="${args?.packageCode ?? ""}".`,
      );
    }
    const matchedOpt = details.matchedOptionRef
      ? details.package.hotelOptions?.find(
          (opt) => opt.optionRef === details.matchedOptionRef,
        )
      : undefined;
    const message = formatRahimiaWhatsAppQuote({
      pkg: details.package,
      option: matchedOpt,
      roomTypes: args?.roomTypes,
      markup: {
        markupPkr: args?.markupPkr ?? 0,
        markupPercent: args?.markupPercent ?? 0,
        infantMarkupPkr: args?.infantMarkupPkr,
      },
      pilgrimName: args?.pilgrimName,
      customNote: args?.customNote,
    });

    return {
      vendorExternalRef: details.package.vendorExternalRef,
      matchedOptionRef: details.matchedOptionRef,
      message,
    };
  }
}
