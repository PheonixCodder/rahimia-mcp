import { z } from "zod";

/**
 * Verbatim Pass-2 schema for `GET /UMR/GetUmrGroupViewData` (61 props; also tolerates Web API 2 typos/extras).
 */
export const RahimiaUmrahRowSchema = z
  .object({
    Oid: z.string().optional(),
    GroupOid: z.string().min(1),
    GroupCode: z.string().min(1),
    GroupTitle: z.string().optional().default(""),
    ShortDescription: z.string().optional().default(""),
    TermsAndConditions: z.string().optional().default(""),
    Active: z.boolean(),
    DisableForCustomer: z.boolean().optional().default(false),
    MakkahHotel: z.string().min(1),
    MakkahHotelOid: z.string().nullable().optional(),
    MakkahHotelDistance: z.string().nullable().optional(),
    MedinahHotel: z.string().nullable().optional(),
    MedinahHotelOid: z.string().nullable().optional(),
    MedinahHotelDistance: z.string().nullable().optional(),
    Airline: z.string().optional().default(""),
    AirlineID: z.string().optional().default(""),
    MakkahNights: z.number().finite().min(0),
    MedinahNights: z.number().finite().min(0),
    Nights: z.number().finite().min(0),
    TotalSeats: z.number().finite().optional().default(0),
    ReservedSeats: z.number().finite().optional().default(0),
    AvailableSeats: z.number().finite().min(0),
    DoubleRoom: z.number().finite().nullable().optional(),
    TripleRoom: z.number().finite().nullable().optional(),
    QuadRoom: z.number().finite().nullable().optional(),
    Sharing: z.number().finite().nullable().optional(),
    ChildWithoutBed: z.number().finite().nullable().optional(),
    InfantPrice: z.number().finite().nullable().optional(),
    SectorFrom: z.string().min(2),
    SectorTo: z.string().min(2),
    PackageCode: z.string().min(1),
    CurrencyId: z.string().optional().default("PKR"),
    Latitude: z.number().finite().nullable().optional(),
    Longitude: z.number().finite().nullable().optional(),
    TravelDate: z.string().nullable().optional(),
    DepartureDate: z.string().min(1),
    // Rahimia DTO typo: `DepartureFligntNo` / `ArrivalFligntNo` (`R-04`)
    DepartureFligntNo: z.string().nullable().optional(),
    DepartureFlightNo: z.string().nullable().optional(),
    DepartureSectorFrom: z.string().nullable().optional(),
    DepartureSectorTo: z.string().nullable().optional(),
    DepartureETD: z.union([z.number().finite(), z.string()]).nullable().optional(),
    DepartureETA: z.union([z.number().finite(), z.string()]).nullable().optional(),
    ArrivalDate: z.string().min(1),
    ArrivalFligntNo: z.string().nullable().optional(),
    ArrivalFlightNo: z.string().nullable().optional(),
    ArrivalSectorFrom: z.string().nullable().optional(),
    ArrivalSectorTo: z.string().nullable().optional(),
    ArrivalETD: z.union([z.number().finite(), z.string()]).nullable().optional(),
    ArrivalETA: z.union([z.number().finite(), z.string()]).nullable().optional(),
    DepartureBaggage: z.string().nullable().optional(),
    ArrivalBaggage: z.string().nullable().optional(),
  })
  .passthrough();

export type RahimiaUmrahRow = z.infer<typeof RahimiaUmrahRowSchema>;

/**
 * Verbatim schema for `GET /UMR/GetTotalDiscount/` canary (`R-07`).
 */
export const RahimiaDiscountCanarySchema = z
  .object({
    success: z.boolean().optional(),
    saleMargin: z.number().finite().optional().default(0),
    apiMargin: z.number().finite().optional().default(0),
    totalDiscount: z.number().finite().optional().default(0),
  })
  .passthrough();

export type RahimiaDiscountCanary = z.infer<typeof RahimiaDiscountCanarySchema>;

/**
 * Verbatim schema for `GET /TIK/GetTicketGroupViewData` (`R-10`).
 */
export const RahimiaTicketRowSchema = z
  .object({
    Oid: z.string().optional(),
    GroupOid: z.string().nullable().optional(),
    GroupNo: z.string().nullable().optional(),
    GroupTitle: z.string().optional().default(""),
    PackageCode: z.string().nullable().optional(),
    Airline: z.string().optional().default(""),
    AirlineName: z.string().nullable().optional(),
    AirlineID: z.string().nullable().optional(),
    FlightNo: z.string().nullable().optional(),
    SectorTitle: z.string().nullable().optional(),
    SectorRoute: z.string().nullable().optional(),
    SectorFrom: z.string().nullable().optional(),
    SectorTo: z.string().nullable().optional(),
    GroupDepartureDate: z.string().nullable().optional(),
    DepartureDate: z.string().nullable().optional(),
    DepartureTime: z.string().nullable().optional(),
    ArrivalDate: z.string().nullable().optional(),
    ArrivalTime: z.string().nullable().optional(),
    Baggage: z.string().nullable().optional(),
    Days: z.number().finite().nullable().optional(),
    AdultFare: z.number().finite().nullable().optional(),
    FareOnCall: z.boolean().optional().default(false),
    CurrencyId: z.string().optional().default("PKR"),
    AvailableSeats: z.number().finite().optional().default(0),
  })
  .passthrough();

export type RahimiaTicketRow = z.infer<typeof RahimiaTicketRowSchema>;
