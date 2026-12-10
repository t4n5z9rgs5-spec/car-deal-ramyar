export type TaxModel = "ingen" | "vmb" | "avdrag";

export type Costs = {
  rekond: number;
  reparationer: number;
  transport: number;
  garanti: number;
  forsaljning: number;
  ovrigt: number;
};

export type DealView = "fynd" | "osakra" | "unvalued" | "all";

export type SortKey = "newest" | "profit" | "margin" | "price" | "risk";

export type DealCard = {
  id: string;
  heading: string;
  make: string;
  model: string;
  spec: string | null;
  year: number | null;
  mileageMil: number | null;
  fuel: string | null;
  transmission: string | null;
  drive: string | null;
  powerHp: number | null;
  price: number | null;
  priceExVat: number | null;
  segment: string | null;
  location: string | null;
  regno: string | null;
  url: string | null;
  image: string | null;
  publishedAt: number | null;
  firstSeenAt: number | null;
  daysListed: number | null;
  netProfit: number | null;
  marginPct: number | null;
  risk: number | null;
  confidence: number | null;
  compCount: number | null;
  p25: number | null;
  p75: number | null;
  blocketValue: number | null;
  carinfoValue: number | null;
  carinfoCompany: number | null;
  spreadPct: number | null;
  expectedSale: number | null;
  unvaluedReason: string | null;
  waiting: boolean;
  taxModel: TaxModel;
  suspicious: boolean;
  marketValue: number | null;
  marketLo: number | null;
  marketHi: number | null;
  marketDealer: number | null;
  marketConfidence: number | null;
  marketLevel: string | null;
  marketFlags: string[];
  /** Första priset vi såg och hur många gånger det har sänkts. */
  firstPrice?: number | null;
  priceDrops?: number;
  /** Sätts av API:t. Saknas på kort som kommer från äldre vägar. */
  isFavorite?: boolean;
  favorite?: FavoriteInfo | null;
};

export type FavoriteInfo = {
  addedAt: number;
  priceAtAdd: number | null;
  /** Nuvarande pris minus priset när bilen sparades. Negativt = billigare. */
  priceDelta: number | null;
  /** Annonsen har försvunnit från Blocket (såld eller borttagen). */
  gone: boolean;
  goneAt: number | null;
};

export type Settings = {
  profitThreshold: number;
  haircutPct: number;
  staleAfterDays: number;
  staleStepPct: number;
  staleMaxExtra: number;
  taxModel: TaxModel;
  costs: Costs;
  carinfoDailyQuota: number;
  carinfoPlateQuota: number;
  notifyEnabled: boolean;
  /** Notiser bara när värderingens säkerhet (0-100) är minst detta. */
  minConfidence: number;
};

export const DEFAULT_COSTS: Costs = {
  rekond: 0,
  reparationer: 0,
  transport: 0,
  garanti: 0,
  forsaljning: 0,
  ovrigt: 0,
};

export const DEFAULT_SETTINGS: Settings = {
  profitThreshold: 10_000,
  haircutPct: 0,
  staleAfterDays: 30,
  staleStepPct: 2,
  staleMaxExtra: 12,
  taxModel: "ingen",
  costs: DEFAULT_COSTS,
  carinfoDailyQuota: 12,
  carinfoPlateQuota: 30,
  notifyEnabled: true,
  minConfidence: 70,
};

/** Minsta vinst i kr. Heltal mellan 0 och 1 000 000, annars behålls det gamla värdet. */
export function cleanThreshold(value: unknown, fallback: number): number {
  const n = typeof value === "string" ? Number(value.replace(/\s/g, "")) : Number(value);
  if (value === null || value === undefined || value === "" || !Number.isFinite(n)) return fallback;
  return Math.min(1_000_000, Math.max(0, Math.round(n)));
}
