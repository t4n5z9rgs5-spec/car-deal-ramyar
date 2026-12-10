/**
 * Filter, sortering och URL-format för fyndlistan. Delas av webbläsaren och
 * servern så att samma värden betyder samma sak på båda sidor.
 * Miltal är svenska mil (1 mil = 10 km), precis som i annonserna.
 */

export type FilterView = "fynd" | "osakra" | "unvalued" | "all";
export type DealSort = "profit" | "margin" | "newest" | "price" | "mileage" | "year" | "confidence";
export type Seller = "" | "Privat" | "Företag";

export const DEAL_SORTS: Array<{ id: DealSort; label: string }> = [
  { id: "profit", label: "Högst vinst" },
  { id: "margin", label: "Vinst %" },
  { id: "newest", label: "Nyast" },
  { id: "price", label: "Lägst pris" },
  { id: "mileage", label: "Lägst miltal" },
  { id: "year", label: "Nyast årsmodell" },
  { id: "confidence", label: "Högst säkerhet" },
];

export const PROFIT_QUICK = [10_000, 20_000, 30_000, 50_000];
export const MILEAGE_QUICK = [5_000, 10_000, 15_000, 20_000];
export const CONFIDENCE_QUICK = [50, 60, 70, 80, 90];

export type DealFilter = {
  view: FilterView;
  sort: DealSort;
  q: string;
  /** null = använd gränsen från Inställningar */
  minProfit: number | null;
  mileMin: number | null;
  mileMax: number | null;
  yearMin: number | null;
  yearMax: number | null;
  priceMin: number | null;
  priceMax: number | null;
  /** make_key, till exempel "volvo" */
  makes: string[];
  /** "make_key~model_key", till exempel "volvo~v60" */
  models: string[];
  fuels: string[];
  gearboxes: string[];
  drives: string[];
  locations: string[];
  seller: Seller;
  minConf: number | null;
  sureOnly: boolean;
  hideLeasing: boolean;
  hideDefect: boolean;
  /** Bara bilar som kommit in efter den här tiden (ms), "Nytt sedan sist". */
  since: number | null;
  /** Bara bilar vars pris har sänkts. */
  dropped: boolean;
};

export const DEFAULT_FILTER: DealFilter = {
  view: "fynd",
  sort: "profit",
  q: "",
  minProfit: null,
  mileMin: null,
  mileMax: null,
  yearMin: null,
  yearMax: null,
  priceMin: null,
  priceMax: null,
  makes: [],
  models: [],
  fuels: [],
  gearboxes: [],
  drives: [],
  locations: [],
  seller: "",
  minConf: null,
  sureOnly: false,
  hideLeasing: false,
  hideDefect: false,
  since: null,
  dropped: false,
};

export const MAX_LIST_ITEMS = 40;

const SORT_IDS = new Set<string>(DEAL_SORTS.map((item) => item.id));
const VIEWS = new Set<string>(["fynd", "osakra", "unvalued", "all"]);

function cleanNumber(raw: string | null, min: number, max: number): number | null {
  if (raw == null || raw.trim() === "") return null;
  const value = Number(raw.replace(/\s/g, ""));
  if (!Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function cleanList(values: string[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    const text = value.trim().slice(0, 80);
    if (text) seen.add(text);
    if (seen.size >= MAX_LIST_ITEMS) break;
  }
  return [...seen];
}

/** Tolkar frågesträngen försiktigt. Okända eller trasiga värden hoppas över. */
export function parseFilter(params: URLSearchParams): DealFilter {
  const view = params.get("view") ?? "";
  const sort = params.get("sort") ?? "";
  const seller = params.get("seller");
  const yearMax = new Date().getFullYear() + 2;
  const flag = (name: string) => params.get(name) === "1";
  const filter: DealFilter = {
    view: VIEWS.has(view) ? (view as FilterView) : "fynd",
    sort: SORT_IDS.has(sort) ? (sort as DealSort) : "profit",
    q: (params.get("q") ?? "").trim().slice(0, 60),
    minProfit: cleanNumber(params.get("minProfit"), 0, 1_000_000),
    mileMin: cleanNumber(params.get("mileMin"), 0, 100_000),
    mileMax: cleanNumber(params.get("mileMax"), 0, 100_000),
    yearMin: cleanNumber(params.get("yearMin"), 1900, yearMax),
    yearMax: cleanNumber(params.get("yearMax"), 1900, yearMax),
    priceMin: cleanNumber(params.get("priceMin"), 0, 100_000_000),
    priceMax: cleanNumber(params.get("priceMax"), 0, 100_000_000),
    makes: cleanList(params.getAll("make")).map((item) => item.toLowerCase()),
    models: cleanList(params.getAll("model")).map((item) => item.toLowerCase()).filter((item) => item.includes("~")),
    fuels: cleanList(params.getAll("fuel")),
    gearboxes: cleanList(params.getAll("gearbox")),
    drives: cleanList(params.getAll("drive")),
    locations: cleanList(params.getAll("loc")),
    seller: seller === "Privat" || seller === "Företag" ? seller : "",
    minConf: cleanNumber(params.get("minConf"), 0, 100),
    sureOnly: flag("sure"),
    hideLeasing: flag("noLeasing"),
    hideDefect: flag("noDefect"),
    since: cleanNumber(params.get("since"), 0, 10_000_000_000_000),
    dropped: flag("dropped"),
  };
  return filter;
}

/** Skriver bara det som avviker från standard, så att adressen blir kort. */
export function filterToParams(filter: DealFilter): URLSearchParams {
  const params = new URLSearchParams();
  const d = DEFAULT_FILTER;
  if (filter.view !== d.view) params.set("view", filter.view);
  if (filter.sort !== d.sort) params.set("sort", filter.sort);
  if (filter.q) params.set("q", filter.q);
  const numbers: Array<[string, number | null]> = [
    ["minProfit", filter.minProfit], ["mileMin", filter.mileMin], ["mileMax", filter.mileMax],
    ["yearMin", filter.yearMin], ["yearMax", filter.yearMax], ["priceMin", filter.priceMin],
    ["priceMax", filter.priceMax], ["minConf", filter.minConf],
  ];
  for (const [name, value] of numbers) if (value != null) params.set(name, String(value));
  const lists: Array<[string, string[]]> = [
    ["make", filter.makes], ["model", filter.models], ["fuel", filter.fuels],
    ["gearbox", filter.gearboxes], ["drive", filter.drives], ["loc", filter.locations],
  ];
  for (const [name, values] of lists) for (const value of values) params.append(name, value);
  if (filter.seller) params.set("seller", filter.seller);
  if (filter.sureOnly) params.set("sure", "1");
  if (filter.hideLeasing) params.set("noLeasing", "1");
  if (filter.hideDefect) params.set("noDefect", "1");
  if (filter.since != null) params.set("since", String(filter.since));
  if (filter.dropped) params.set("dropped", "1");
  return params;
}

/** Namnen på de filterparametrar som finns, så att adressen kan kännas igen. */
export const FILTER_PARAM_NAMES = [
  "view", "sort", "q", "minProfit", "mileMin", "mileMax", "yearMin", "yearMax", "priceMin", "priceMax",
  "make", "model", "fuel", "gearbox", "drive", "loc", "seller", "minConf", "sure", "noLeasing", "noDefect", "since", "dropped",
];

export function hasFilterParams(params: URLSearchParams): boolean {
  return FILTER_PARAM_NAMES.some((name) => params.has(name));
}

/** Antal aktiva filter utöver vy och sortering. */
export function activeFilterCount(filter: DealFilter): number {
  return activeChips(filter).length;
}

export type FilterChip = { key: string; label: string; clear: (filter: DealFilter) => DealFilter };

const sv = (value: number) => new Intl.NumberFormat("sv-SE").format(value);

export function driveLabel(value: string): string {
  const v = value.toLowerCase();
  if (v === "awd") return "Fyrhjulsdrift";
  if (v === "fwd") return "Framhjulsdrift";
  if (v === "rwd") return "Bakhjulsdrift";
  return value;
}

/** Chips som visar vad som är aktivt, var och en med sin egen rensning. */
export function activeChips(filter: DealFilter, names: { makes?: Record<string, string>; models?: Record<string, string> } = {}): FilterChip[] {
  const chips: FilterChip[] = [];
  const add = (key: string, label: string, clear: (f: DealFilter) => DealFilter) => chips.push({ key, label, clear });
  if (filter.q) add("q", `“${filter.q}”`, (f) => ({ ...f, q: "" }));
  if (filter.minProfit != null) add("minProfit", `Vinst ≥ ${sv(filter.minProfit)} kr`, (f) => ({ ...f, minProfit: null }));
  if (filter.mileMin != null || filter.mileMax != null) {
    const label = filter.mileMin != null && filter.mileMax != null
      ? `${sv(filter.mileMin)}–${sv(filter.mileMax)} mil`
      : filter.mileMax != null ? `Max ${sv(filter.mileMax)} mil` : `Från ${sv(filter.mileMin!)} mil`;
    add("mile", label, (f) => ({ ...f, mileMin: null, mileMax: null }));
  }
  if (filter.yearMin != null || filter.yearMax != null) {
    add("year", `År ${filter.yearMin ?? "…"}–${filter.yearMax ?? "…"}`, (f) => ({ ...f, yearMin: null, yearMax: null }));
  }
  if (filter.priceMin != null || filter.priceMax != null) {
    add("price", `Pris ${filter.priceMin != null ? sv(filter.priceMin) : "…"}–${filter.priceMax != null ? sv(filter.priceMax) : "…"} kr`, (f) => ({ ...f, priceMin: null, priceMax: null }));
  }
  for (const make of filter.makes) add(`make:${make}`, names.makes?.[make] ?? make, (f) => ({ ...f, makes: f.makes.filter((item) => item !== make) }));
  for (const model of filter.models) add(`model:${model}`, names.models?.[model] ?? model.replace("~", " "), (f) => ({ ...f, models: f.models.filter((item) => item !== model) }));
  for (const fuel of filter.fuels) add(`fuel:${fuel}`, fuel, (f) => ({ ...f, fuels: f.fuels.filter((item) => item !== fuel) }));
  for (const gear of filter.gearboxes) add(`gear:${gear}`, gear, (f) => ({ ...f, gearboxes: f.gearboxes.filter((item) => item !== gear) }));
  for (const drive of filter.drives) add(`drive:${drive}`, driveLabel(drive), (f) => ({ ...f, drives: f.drives.filter((item) => item !== drive) }));
  for (const place of filter.locations) add(`loc:${place}`, place, (f) => ({ ...f, locations: f.locations.filter((item) => item !== place) }));
  if (filter.seller) add("seller", filter.seller === "Privat" ? "Privatsäljare" : "Handlare", (f) => ({ ...f, seller: "" }));
  if (filter.minConf != null) add("minConf", `Säkerhet ≥ ${filter.minConf}`, (f) => ({ ...f, minConf: null }));
  if (filter.sureOnly) add("sure", "Bara säkra fynd", (f) => ({ ...f, sureOnly: false }));
  if (filter.hideLeasing) add("noLeasing", "Utan leasing", (f) => ({ ...f, hideLeasing: false }));
  if (filter.hideDefect) add("noDefect", "Utan fel/skada", (f) => ({ ...f, hideDefect: false }));
  if (filter.since != null) add("since", "Nya sedan sist", (f) => ({ ...f, since: null }));
  if (filter.dropped) add("dropped", "Sänkt pris", (f) => ({ ...f, dropped: false }));
  return chips;
}

/** Rensar alla filter men behåller vy och sortering. */
export function clearedFilter(filter: DealFilter): DealFilter {
  return { ...DEFAULT_FILTER, view: filter.view, sort: filter.sort };
}
