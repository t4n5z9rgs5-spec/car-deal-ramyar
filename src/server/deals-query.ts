import type { DealFilter } from "../shared/filters.js";
import type { DealCard, FavoriteInfo } from "../shared/types.js";
import { toCard } from "./catalog.js";
import { getSettings, kvGet, kvSet, type Db } from "./kv.js";
import { cached } from "./ui-cache.js";

export const PAGE_SIZE = 30;
/** Räknar högst så här många träffar. Dyrare räkning läser fler rader i Turso. */
export const COUNT_CAP = 2000;
const MAX_OFFSET = 3000;

export type QueryContext = { threshold: number; minConfidence: number };
export type BuiltQuery = {
  where: string;
  /** Samma villkor, men utan att vinstindexet används. Bara satt när listan går snabbare i sorteringens eget index. */
  listWhere: string;
  args: Array<string | number>;
  order: string;
};

const GEARBOX = "COALESCE(facts_gearbox, transmission)";
const DRIVE = "COALESCE(facts_drive, drive)";

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/**
 * Bygger WHERE och ORDER BY för fyndlistan. Allt som användaren kan skriva går som
 * bundna argument, aldrig in i SQL-texten. Funktionen rör ingen databas.
 */
export function buildDealQuery(filter: DealFilter, ctx: QueryContext): BuiltQuery {
  const where: string[] = ["status = 'active'"];
  const args: Array<string | number> = [];
  const add = (sql: string, ...values: Array<string | number>) => {
    where.push(sql);
    args.push(...values);
  };

  // Samma definition som listDeals i catalog.ts: fynd är värderade med den nya modellen och säkra nog,
  // osäkra är resten som ändå ligger över vinstgränsen.
  const MODEL = "(market_version IS NOT NULL OR NOT EXISTS (SELECT 1 FROM kv WHERE key = 'market_meta'))";
  // Leasing, övertag, fel eller skada, "köpes" och pris utan moms är aldrig säkra fynd, hur hög säkerheten än är.
  const CLEAN = "COALESCE(market_flags, '') NOT LIKE '%leasing eller övertagande%' AND COALESCE(market_flags, '') NOT LIKE '%fel eller skada%' AND COALESCE(market_flags, '') NOT LIKE '%köpes eller byte%' AND COALESCE(market_flags, '') NOT LIKE '%utan moms%'";
  if (filter.view === "fynd") {
    add(`unvalued_reason IS NULL AND needs_value = 0 AND net_profit >= ? AND ${MODEL} AND COALESCE(confidence, 0) >= ? AND ${CLEAN}`, filter.minProfit ?? ctx.threshold, ctx.minConfidence);
  } else if (filter.view === "osakra") {
    add(`unvalued_reason IS NULL AND needs_value = 0 AND net_profit >= ? AND (NOT ${MODEL} OR COALESCE(confidence, 0) < ? OR NOT (${CLEAN}))`, filter.minProfit ?? ctx.threshold, ctx.minConfidence);
  } else {
    if (filter.view === "unvalued") add("(needs_value = 1 OR unvalued_reason IS NOT NULL)");
    if (filter.minProfit != null) add("net_profit >= ?", filter.minProfit);
  }

  if (filter.q) {
    const like = `%${filter.q.replace(/[%_\\]/g, "")}%`;
    add("(heading LIKE ? OR regno LIKE ? OR make LIKE ? OR model LIKE ? OR id = ?)", like, like, like, like, filter.q.trim());
  }

  // Märke eller specifik modell. Ett helt märke och enskilda modeller kan väljas samtidigt.
  const makeOr: string[] = [];
  const makeArgs: string[] = [];
  if (filter.makes.length) {
    makeOr.push(`make_key IN (${placeholders(filter.makes.length)})`);
    makeArgs.push(...filter.makes);
  }
  for (const model of filter.models) {
    const [make, name] = model.split("~");
    if (!make || !name) continue;
    makeOr.push("(make_key = ? AND model_key = ?)");
    makeArgs.push(make, name);
  }
  if (makeOr.length) add(`(${makeOr.join(" OR ")})`, ...makeArgs);

  if (filter.fuels.length) add(`fuel IN (${placeholders(filter.fuels.length)})`, ...filter.fuels);
  if (filter.gearboxes.length) add(`${GEARBOX} IN (${placeholders(filter.gearboxes.length)})`, ...filter.gearboxes);
  if (filter.drives.length) add(`${DRIVE} IN (${placeholders(filter.drives.length)})`, ...filter.drives);
  if (filter.locations.length) add(`location IN (${placeholders(filter.locations.length)})`, ...filter.locations);
  if (filter.seller) add("segment = ?", filter.seller);

  if (filter.mileMin != null) add("mileage_mil >= ?", filter.mileMin);
  if (filter.mileMax != null) add("mileage_mil <= ?", filter.mileMax);
  if (filter.yearMin != null) add("year >= ?", filter.yearMin);
  if (filter.yearMax != null) add("year <= ?", filter.yearMax);
  if (filter.priceMin != null) add("price >= ?", filter.priceMin);
  if (filter.priceMax != null) add("price <= ?", filter.priceMax);

  if (filter.minConf != null) add("confidence >= ?", filter.minConf);
  if (filter.sureOnly) {
    // Samma regel som notiserna: värderad, tillräckligt säker och under det troliga spannet.
    add(
      `unvalued_reason IS NULL AND needs_value = 0 AND net_profit > 0 AND COALESCE(confidence, 0) >= ? AND price <= COALESCE(market_lo, p25, price) AND ${CLEAN}`,
      ctx.minConfidence,
    );
  }
  if (filter.hideLeasing) add("COALESCE(market_flags, '') NOT LIKE '%leasing eller övertagande%'");
  if (filter.hideDefect) add("COALESCE(market_flags, '') NOT LIKE '%fel eller skada%'");
  if (filter.since != null) add("first_seen_at > ?", filter.since);
  if (filter.dropped) add("price_drops > 0");

  // Sorteringar på pris, miltal och årsmodell hoppar över rader utan värde. Annars skulle
  // annonser utan miltal hamna överst bland "lägst miltal".
  let order: string;
  switch (filter.sort) {
    case "margin":
      order = "margin_pct DESC, published_at DESC, id DESC";
      break;
    case "newest":
      order = "published_at DESC, id DESC";
      break;
    case "price":
      where.push("price IS NOT NULL");
      order = "price ASC, published_at DESC, id DESC";
      break;
    case "mileage":
      where.push("mileage_mil IS NOT NULL");
      order = "mileage_mil ASC, published_at DESC, id DESC";
      break;
    case "year":
      where.push("year IS NOT NULL");
      order = "year DESC, published_at DESC, id DESC";
      break;
    case "confidence":
      order = "confidence DESC, net_profit DESC, id DESC";
      break;
    default:
      order = "net_profit DESC, published_at DESC, id DESC";
  }
  const whereSql = where.join(" AND ");
  // Listan läser alltid vinstintervallet i ix_f_cover (net_profit >= gränsen, några tusen index-rader) och sorterar dem.
  // Tidigare hoppades vinstindexet över för vanlig bläddring (+net_profit), och då lästes alla ~137 000 aktiva rader
  // i indexet för varje sidladdning. Det var den största källan till Turso-läsningar från appen.
  return { where: whereSql, listWhere: whereSql, args, order };
}

/**
 * Frågor som ändå måste läsa hela indexet (alla bilar eller orimligt låg vinstgräns) sparas två timmar i kv,
 * så att samma vy inte läser ~137 000 rader varje gång den öppnas.
 */
export function isWideQuery(filter: DealFilter, ctx: QueryContext): boolean {
  if (newestEarlyStop(filter, ctx)) return false;
  // Alla bilar i vinstordning läser indexet i sorteringens egen ordning och stannar efter en sida: billigt, ingen cache.
  if (filter.view === "all" && filter.sort === "profit" && !hasNarrowFilter(filter) && (filter.minProfit == null || filter.minProfit < 5000)) return false;
  if (filter.view === "fynd" || filter.view === "osakra") return (filter.minProfit ?? ctx.threshold) < 5000;
  if (filter.minProfit != null && filter.minProfit >= 5000) return false;
  return true;
}

/** De kolumner kortet behöver. market_comps_json och annat tungt hämtas inte till listan. */
export const CARD_COLUMNS = [
  "id", "heading", "make", "model", "spec", "year", "mileage_mil", "fuel", "facts_gearbox", "transmission",
  "facts_drive", "drive", "facts_hp", "power_hp", "price", "price_ex_vat", "segment", "location", "regno",
  "url", "image", "published_at", "first_seen_at", "net_profit", "margin_pct", "risk", "confidence",
  "comp_count", "p25", "p75", "blocket_value", "carinfo_private", "carinfo_company", "spread_pct",
  "expected_sale", "needs_value", "unvalued_reason", "tax_override", "suspicious", "market_value",
  "market_lo", "market_hi", "market_dealer", "market_conf", "market_level", "market_flags",
  "first_price", "price_drops",
].join(", ");

export type DealPage = {
  deals: DealCard[];
  page: number;
  pageSize: number;
  hasMore: boolean;
  /** Antal träffar (högst COUNT_CAP). Bara med på första sidan. */
  total: number | null;
  totalCapped: boolean;
};

/**
 * "Nyast" utan smala filter (alla bilar, eller fynd med vinstgräns under 5 000) går att läsa i publiceringsindexet ix_ui_newest
 * och stanna efter en sida (några hundra rader). Då behövs ingen cache, och nya annonser syns direkt i listan.
 */
function hasNarrowFilter(filter: DealFilter): boolean {
  return Boolean(
    filter.q || filter.makes.length || filter.models.length || filter.fuels.length || filter.gearboxes.length ||
    filter.drives.length || filter.locations.length || filter.seller || filter.minConf != null || filter.sureOnly ||
    filter.mileMin != null || filter.mileMax != null || filter.yearMin != null || filter.yearMax != null ||
    filter.priceMin != null || filter.priceMax != null || filter.hideLeasing || filter.hideDefect || filter.since != null || filter.dropped,
  );
}

export function newestEarlyStop(filter: DealFilter, ctx: QueryContext): boolean {
  if (filter.sort !== "newest" || hasNarrowFilter(filter)) return false;
  if (filter.view === "all") return filter.minProfit == null || filter.minProfit < 5000;
  if (filter.view === "fynd" || filter.view === "osakra") return (filter.minProfit ?? ctx.threshold) < 5000;
  return false;
}

const WIDE_TTL_MS = 2 * 60 * 60_000;

export async function queryDeals(db: Db, filter: DealFilter, page: number): Promise<DealPage> {
  const settings = await getSettings(db);
  const ctx = { threshold: settings.profitThreshold, minConfidence: settings.minConfidence };
  if (isWideQuery(filter, ctx)) {
    const key = `deals_${hashKey(JSON.stringify([filter, Math.max(1, Math.floor(page) || 1), ctx]))}`;
    return cached(db, key, WIDE_TTL_MS, () => queryDealsNow(db, filter, page, settings));
  }
  return queryDealsNow(db, filter, page, settings);
}

function hashKey(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

async function queryDealsNow(db: Db, filter: DealFilter, page: number, settings: Awaited<ReturnType<typeof getSettings>>): Promise<DealPage> {
  const built = buildDealQuery(filter, { threshold: settings.profitThreshold, minConfidence: settings.minConfidence });
  const safePage = Math.max(1, Math.floor(page) || 1);
  const offset = Math.min(MAX_OFFSET, (safePage - 1) * PAGE_SIZE);
  const listIndex = newestEarlyStop(filter, { threshold: settings.profitThreshold, minConfidence: settings.minConfidence }) ? "ix_ui_newest" : "ix_f_cover";
  // LIMIT och OFFSET skrivs som heltal i frågan, inte som parametrar. Med parametrar vet SQLite inte att
  // gränsen är liten och sorterar alla träffar, och läser då hela tabellrader (t.ex. 20 s för sida 2 med miltal).
  // Först väljs raderna ur det täckande indexet ix_f_cover, sedan hämtas bara de raderna ur tabellen.
  const rows = await db.all<Record<string, any>>(
    `SELECT ${CARD_COLUMNS}, EXISTS(SELECT 1 FROM favorites f WHERE f.listing_id = listings.id) AS is_fav
     FROM listings WHERE rowid IN (
       SELECT rid FROM (SELECT rowid AS rid FROM listings INDEXED BY ${listIndex} WHERE ${built.listWhere} ORDER BY ${built.order} LIMIT ${PAGE_SIZE + 1} OFFSET ${offset})
     ) ORDER BY ${built.order}`,
    ...built.args,
  );
  const hasMore = rows.length > PAGE_SIZE && offset < MAX_OFFSET;
  let total: number | null = null;
  let totalCapped = false;
  if (safePage === 1) {
    // Räkna aldrig hela tabellen: stoppa vid taket.
    const count = await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM listings INDEXED BY ix_f_cover WHERE ${built.where} LIMIT ${COUNT_CAP + 1})`,
      ...built.args,
    );
    const n = Number(count?.n ?? 0);
    totalCapped = n > COUNT_CAP;
    total = Math.min(n, COUNT_CAP);
  }
  return {
    deals: rows.slice(0, PAGE_SIZE).map((row) => ({ ...toCard(row, settings.taxModel), isFavorite: Boolean(row.is_fav) })),
    page: safePage,
    pageSize: PAGE_SIZE,
    hasMore,
    total,
    totalCapped,
  };
}

// ---------- Facetter (märken, modeller, bränsle, ...) ----------

export type Facets = {
  at: number;
  makes: Array<{ key: string; name: string; n: number; models: Array<{ key: string; name: string; n: number }> }>;
  fuels: Array<{ value: string; n: number }>;
  gearboxes: Array<{ value: string; n: number }>;
  drives: Array<{ value: string; n: number }>;
  sellers: Array<{ value: string; n: number }>;
  locations: Array<{ value: string; n: number }>;
};

const FACET_TTL_MS = 24 * 60 * 60 * 1000;
const facetMemory = new WeakMap<object, Facets>();

/**
 * Räknar facetterna med tre genomläsningar och sparar resultatet i ett dygn,
 * både i minnet och i kv. Då kostar filtersidan nästan inga radläsningar i Turso.
 */
export async function getFacets(db: Db, now = Date.now(), force = false): Promise<Facets> {
  const cached = facetMemory.get(db);
  if (!force && cached && now - cached.at < FACET_TTL_MS) return cached;
  if (!force) {
    const raw = await kvGet(db, "ui_facets");
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Facets;
        if (now - parsed.at < FACET_TTL_MS) {
          facetMemory.set(db, parsed);
          return parsed;
        }
      } catch {
        // räkna om nedan
      }
    }
  }
  const fresh = await computeFacets(db, now);
  facetMemory.set(db, fresh);
  await kvSet(db, "ui_facets", JSON.stringify(fresh));
  return fresh;
}

async function computeFacets(db: Db, now: number): Promise<Facets> {
  const modelRows = await db.all<{ make_key: string; model_key: string; make: string; model: string; n: number }>(
    `SELECT make_key, model_key, MAX(make) AS make, MAX(model) AS model, COUNT(*) AS n
     FROM listings WHERE status = 'active' AND make_key IS NOT NULL AND make_key != ''
     GROUP BY make_key, model_key`,
  );
  const byMake = new Map<string, Facets["makes"][number]>();
  for (const row of modelRows) {
    const n = Number(row.n);
    const entry = byMake.get(row.make_key) ?? { key: row.make_key, name: row.make, n: 0, models: [] };
    entry.n += n;
    if (row.model_key) entry.models.push({ key: row.model_key, name: row.model, n });
    byMake.set(row.make_key, entry);
  }
  const makes = [...byMake.values()].sort((a, b) => b.n - a.n).slice(0, 120);
  for (const make of makes) make.models.sort((a, b) => b.n - a.n);

  const mixed = await db.all<{ fuel: string | null; gearbox: string | null; drive: string | null; segment: string | null; n: number }>(
    `SELECT fuel, ${GEARBOX} AS gearbox, ${DRIVE} AS drive, segment, COUNT(*) AS n
     FROM listings WHERE status = 'active' GROUP BY 1, 2, 3, 4`,
  );
  const fold = (pick: (row: (typeof mixed)[number]) => string | null) => {
    const map = new Map<string, number>();
    for (const row of mixed) {
      const value = pick(row);
      if (value) map.set(value, (map.get(value) ?? 0) + Number(row.n));
    }
    return [...map.entries()].map(([value, n]) => ({ value, n })).sort((a, b) => b.n - a.n);
  };

  const places = await db.all<{ location: string; n: number }>(
    `SELECT location, COUNT(*) AS n FROM listings WHERE status = 'active' AND location IS NOT NULL AND location != ''
     GROUP BY location ORDER BY n DESC LIMIT 80`,
  );
  return {
    at: now,
    makes,
    fuels: fold((row) => row.fuel),
    gearboxes: fold((row) => row.gearbox),
    drives: fold((row) => row.drive),
    sellers: fold((row) => row.segment),
    locations: places.map((row) => ({ value: row.location, n: Number(row.n) })),
  };
}

/** /api/filters: märken och bränslen ur de dygnscachade facetterna i stället för två genomläsningar av alla annonser. */
export async function filterOptions(db: Db) {
  const facets = await getFacets(db);
  return {
    makes: facets.makes.slice(0, 80).map((make) => ({ make: make.name, n: make.n })),
    fuels: facets.fuels.map((fuel) => ({ fuel: fuel.value, n: fuel.n })),
  };
}

export function favoriteInfo(row: Record<string, any>): FavoriteInfo {
  const price = row.price == null ? null : Number(row.price);
  const atAdd = row.price_at_add == null ? null : Number(row.price_at_add);
  return {
    addedAt: Number(row.added_at),
    priceAtAdd: atAdd,
    priceDelta: price != null && atAdd != null ? price - atAdd : null,
    gone: row.status != null && row.status !== "active",
    goneAt: row.gone_at == null ? null : Number(row.gone_at),
  };
}
