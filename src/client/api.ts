import { filterToParams, type DealFilter } from "../shared/filters";
import type { Costs, DealCard, TaxModel } from "../shared/types";

export class AuthError extends Error {}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body) headers.set("content-type", "application/json");
  let response: Response;
  try {
    // Ett svar som aldrig kommer får inte lämna sidan i "Hämtar bilar…" för alltid.
    response = await fetch(path, { ...init, headers, credentials: "same-origin", signal: init?.signal ?? AbortSignal.timeout(25_000) });
  } catch (error) {
    if ((error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError") {
      throw new Error("Det tog för lång tid att hämta bilarna. Försök igen.");
    }
    throw new Error("Kunde inte nå servern. Kontrollera anslutningen och försök igen.");
  }
  if (response.status === 401) throw new AuthError("auth");
  if (!response.ok) {
    const text = await response.text();
    try {
      const json = JSON.parse(text) as { error?: string };
      throw new Error(json.error || "Något gick fel");
    } catch (error) {
      if (error instanceof Error && error.message !== "Unexpected token") throw error;
      throw new Error("Något gick fel");
    }
  }
  return response.json() as Promise<T>;
}

export type DealList = { deals: DealCard[]; page: number; pageSize: number; hasMore: boolean; total: number | null; totalCapped: boolean };

export function fetchDeals(filter: DealFilter, page: number) {
  const params = filterToParams(filter);
  params.set("page", String(page));
  return api<DealList>(`/api/deals?${params}`);
}

export type Facets = {
  at: number;
  makes: Array<{ key: string; name: string; n: number; models: Array<{ key: string; name: string; n: number }> }>;
  fuels: Array<{ value: string; n: number }>;
  gearboxes: Array<{ value: string; n: number }>;
  drives: Array<{ value: string; n: number }>;
  sellers: Array<{ value: string; n: number }>;
  locations: Array<{ value: string; n: number }>;
};

export type SavedFilter = { id: number; name: string; query: string; createdAt: number };

export const setFavorite = (id: string, on: boolean) =>
  api<{ ok: boolean }>(`/api/favorites/${encodeURIComponent(id)}`, { method: on ? "PUT" : "DELETE" });

export type CompRow = {
  id: string;
  heading: string | null;
  year: number | null;
  mileageMil: number | null;
  price: number;
  adjusted: number;
  segment: string | null;
  location: string | null;
  url: string | null;
  spec: string | null;
  fuel: string | null;
  transmission: string | null;
  gone?: boolean;
  weight?: number | null;
};

export type MarketInfo = {
  value: number;
  lo: number;
  hi: number;
  dealerValue: number;
  confidence: number;
  level: string;
  flags: string[];
  compCount: number;
  carinfoCalibrated: number;
  trainedAt: number | null;
  trainedOn: number | null;
  summary: { holdoutMdape: number | null; holdoutCoverage: number | null } | null;
};

export type DealDetail = {
  deal: DealCard;
  /** Prishistorik, äldst först. Saknas från äldre server. */
  history?: Array<{ price: number; at: number }>;
  costs: Costs;
  costsCustom: boolean;
  haircutOverride: number | null;
  taxOverride: TaxModel | null;
  comps: {
    engineNote: string;
    windowMil: number | null;
    regressionUsed: boolean;
    mileageSlope: number | null;
    privateMedian: number | null;
    dealerMedian: number | null;
    classicValue?: number | null;
    market?: MarketInfo | null;
    comps: CompRow[];
  } | null;
};

export const kr = (value: number | null | undefined) =>
  value == null || Number.isNaN(value) ? "–" : `${new Intl.NumberFormat("sv-SE").format(Math.round(value))} kr`;

export const num = (value: number | null | undefined, digits = 0) =>
  value == null || Number.isNaN(value)
    ? "–"
    : new Intl.NumberFormat("sv-SE", { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value);

export function ago(ms: number | null | undefined): string {
  if (!ms) return "aldrig";
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 45) return "just nu";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min sedan`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} tim sedan`;
  return `${Math.round(seconds / 86_400)} d sedan`;
}

export function confidenceLabel(value: number | null): string {
  if (value == null) return "Ej värderad";
  if (value >= 75) return "Säker";
  if (value >= 55) return "Rimlig";
  if (value >= 35) return "Osäker";
  return "Svag";
}
