import type { Costs, DealCard, DealView, Settings, SortKey, TaxModel } from "../shared/types.js";
import type { MappedListing } from "./blocket.js";
import type { PlateFacts } from "./carinfo.js";
import { getSettings, kvGet, kvSet, type Db } from "./kv.js";
import { computeProfit, haircutPct, riskScore } from "./profit.js";
import { blendMarket, valueAgainst, type CompCar } from "./valuation.js";
import { SUSPICIOUS_FLAG, valueCar, type MarketValue } from "./market.js";
import { MARKET_COLUMNS, marketModel, rowToMarket } from "./market-store.js";

export type UpsertMeta = {
  origin: "incremental" | "sweep" | "lookup";
  sweepId: number | null;
  sliceKey: string | null;
  now: number;
};

const INSERT_LISTING = `INSERT INTO listings (
    id, regno, heading, make, model, make_key, model_key, spec, year, mileage_mil, fuel, transmission,
    drive, engine_liters, engine_token, power_hp, price, price_ex_vat, segment, location, org_name, url,
    image, published_at, first_seen_at, last_seen_at, origin, slice_key, last_sweep_id, needs_value, status, miss_count,
    first_price, price_drops
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 0, ?, 0)`;

const UPDATE_LISTING = `UPDATE listings SET
    regno=?, heading=?, make=?, model=?, make_key=?, model_key=?, spec=?, year=?, mileage_mil=?, fuel=?,
    transmission=?, drive=?, engine_liters=?, engine_token=?, power_hp=COALESCE(facts_hp, ?), price=?, price_ex_vat=?,
    segment=?, location=?, org_name=?, url=?, image=?, published_at=?, last_seen_at=?,
    slice_key=COALESCE(?, slice_key), last_sweep_id=COALESCE(?, last_sweep_id),
    needs_value=CASE WHEN ? = 1 THEN 1 ELSE needs_value END,
    status='active', gone_at=NULL, miss_count=0, price_drops=COALESCE(price_drops, 0) + ?
    WHERE id=?`;

/** Skriver bara nya bilar och sådant som faktiskt ändrats, för att hålla Turso-kvoten. */
export type Statement = { sql: string; args: Array<string | number | null> };

export async function upsertListings(db: Db, docs: MappedListing[], meta: UpsertMeta, extra: Statement[] = []): Promise<string[]> {
  const plan = await planUpsert(db, docs, meta);
  await db.batch([...plan.statements, ...extra]);
  return plan.touched;
}

/** Läser vad som redan finns (en fråga) och bygger skrivningarna, utan att skriva. */
export async function planUpsert(
  db: Db,
  docs: MappedListing[],
  meta: UpsertMeta,
): Promise<{ touched: string[]; statements: Statement[] }> {
  const incoming = docs.filter((doc) => doc.id);
  if (!incoming.length) return { touched: [], statements: [] };
  const placeholders = incoming.map(() => "?").join(",");
  const existingRows = await db.all<{
    id: string;
    price: number | null;
    mileage_mil: number | null;
    last_sweep_id: number | null;
    slice_key: string | null;
  }>(
    `SELECT id, price, mileage_mil, last_sweep_id, slice_key FROM listings WHERE id IN (${placeholders})`,
    ...incoming.map((doc) => doc.id),
  );
  const existing = new Map(existingRows.map((row) => [row.id, row]));
  const touched: string[] = [];
  const statements: Statement[] = [];
  for (const doc of incoming) {
    const prior = existing.get(doc.id);
    if (!prior) {
      statements.push({
        sql: INSERT_LISTING,
        args: [
          doc.id, doc.regno, doc.heading, doc.make, doc.model, doc.makeKey, doc.modelKey, doc.spec, doc.year,
          doc.mileageMil, doc.fuel, doc.transmission, doc.drive, doc.engineLiters, doc.engineToken, doc.powerHp,
          doc.price, doc.priceExVat, doc.segment, doc.location, doc.orgName, doc.url, doc.image, doc.publishedAt,
          meta.now, meta.now, meta.origin, meta.sliceKey, meta.sweepId, doc.price,
        ],
      });
      if (doc.price != null) {
        statements.push({ sql: "INSERT INTO price_history(listing_id, price, seen_at) VALUES(?, ?, ?)", args: [doc.id, doc.price, meta.now] });
      }
      touched.push(doc.id);
      continue;
    }
    const changed = prior.price !== doc.price || prior.mileage_mil !== doc.mileageMil;
    // Avläsningen (utan svep) skriver inget för en oförändrad annons. Svepet märker den en gång per svep.
    const sameSweep = meta.sweepId == null || ((prior.last_sweep_id ?? null) === meta.sweepId && (meta.sliceKey == null || prior.slice_key === meta.sliceKey));
    if (!changed && sameSweep) continue;
    statements.push({
      sql: UPDATE_LISTING,
      args: [
        doc.regno, doc.heading, doc.make, doc.model, doc.makeKey, doc.modelKey, doc.spec, doc.year, doc.mileageMil,
        doc.fuel, doc.transmission, doc.drive, doc.engineLiters, doc.engineToken, doc.powerHp, doc.price,
        doc.priceExVat, doc.segment, doc.location, doc.orgName, doc.url, doc.image, doc.publishedAt, meta.now,
        meta.sliceKey, meta.sweepId, changed ? 1 : 0,
        prior.price != null && doc.price != null && doc.price < prior.price ? 1 : 0, doc.id,
      ],
    });
    if (changed && doc.price != null) {
      statements.push({ sql: "INSERT INTO price_history(listing_id, price, seen_at) VALUES(?, ?, ?)", args: [doc.id, doc.price, meta.now] });
    }
    if (changed) touched.push(doc.id);
  }
  return { touched, statements };
}

export async function valueListings(db: Db, ids: string[], now = Date.now()): Promise<void> {
  await valueMany(db, ids, now);
}

/**
 * När en skiva är färdigläst är dess modeller kompletta i databasen. Då värderas alla
 * väntande bilar i de modellerna, och modeller som tidigare var "för få jämförbara" prövas igen.
 * Allt sker modellvis med få anrop, inte bil för bil.
 */
export async function valueSlice(
  db: Db,
  sweepId: number,
  sliceKey: string,
  knownModels?: Array<{ make_key: string; model_key: string }>,
  now = Date.now(),
): Promise<number> {
  const models =
    knownModels ??
    (await db.all<{ make_key: string; model_key: string }>(
      "SELECT DISTINCT make_key, model_key FROM listings WHERE last_sweep_id = ? AND slice_key = ? AND make_key IS NOT NULL AND model_key IS NOT NULL",
      sweepId,
      sliceKey,
    ));
  if (!models.length) return 0;
  const clause = models.map(() => "(make_key = ? AND model_key = ?)").join(" OR ");
  const args = models.flatMap((model) => [model.make_key, model.model_key]);
  await db.run(
    `UPDATE listings SET needs_value = 1
     WHERE status = 'active' AND needs_value = 0 AND unvalued_reason LIKE 'För få%' AND (${clause})`,
    ...args,
  );
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM listings WHERE status = 'active' AND needs_value = 1 AND (${clause})`,
    ...args,
  );
  await valueMany(db, rows.map((row) => row.id), now);
  return rows.length;
}

/** Bakgrundsvärdering av det som väntar, nyast först. Grupperar per modell. */
export async function valuePending(db: Db, limit: number, now = Date.now()): Promise<number> {
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM listings WHERE status = 'active' AND needs_value = 1
     ORDER BY published_at DESC LIMIT ?`,
    limit,
  );
  await valueMany(db, rows.map((row) => row.id), now);
  return rows.length;
}

/** Bilar med tillräcklig vinst läggs i Car.info-kön, de nyaste först. Ett anrop, oavsett om bilen kom från svep eller avläsning. */
export async function queueCarinfoCandidates(db: Db, limit = 40, now = Date.now(), lookbackMs = 2 * 86_400_000): Promise<number> {
  const settings = await getSettings(db);
  const result = await db.run(
    `INSERT OR IGNORE INTO carinfo_queue(regno, listing_id, reason, created_at, published_at)
     SELECT regno, id, 'candidate', ?, COALESCE(published_at, 0) FROM listings
     WHERE status = 'active' AND regno IS NOT NULL AND regno != '' AND unvalued_reason IS NULL
       AND net_profit >= ? AND published_at > ?
       AND regno NOT IN (SELECT regno FROM carinfo_cache WHERE valued_at > ?)
     ORDER BY published_at DESC LIMIT ?`,
    now,
    settings.profitThreshold,
    now - lookbackMs,
    now - 21 * 86_400_000,
    limit,
  );
  return result.changes;
}

export async function recomputeStoredProfits(db: Db, now = Date.now()) {
  const settings = await getSettings(db);
  const rows = await db.all<Record<string, any>>(
    `SELECT id, price, price_ex_vat, blended_value, published_at, p25, p75, comp_count,
    mileage_mil, confidence, spread_pct, suspicious, unvalued_reason, costs_custom, haircut_override, tax_override,
    cost_rekond, cost_reparationer, cost_transport, cost_garanti, cost_forsaljning, cost_ovrigt
    FROM listings WHERE status = 'active' AND valued_at IS NOT NULL`,
  );
  const statements = rows.map((row) => {
    const profit = priceRow(row, settings, now);
    return {
      sql: `UPDATE listings SET expected_sale=?, net_profit=?, margin_pct=?, moms=?, risk=?, haircut_used=? WHERE id=?`,
      args: [profit.expectedSale, profit.netProfit, profit.marginPct, profit.moms, profit.risk, profit.haircut, row.id] as Array<string | number | null>,
    };
  });
  await db.batch(statements);
}

const POOL_COLUMNS = `id, regno, price, year, mileage_mil, fuel, transmission, facts_gearbox, drive, facts_drive,
  engine_liters, facts_liters, engine_token, power_hp, facts_hp, segment, heading, location, url, spec, published_at,
  make_key, model_key`;

/**
 * Värderar många bilar med få anrop: en fråga för bilarna, en per modell för jämförelsepoolen
 * och en gemensam skrivning. Med en tränad marknadsmodell används den (hedonisk modell + liknande bilar);
 * annars den klassiska jämförelsen.
 */
export async function valueMany(db: Db, ids: string[], now = Date.now(), onlyChanged = false): Promise<number> {
  const unique = [...new Set(ids)];
  if (!unique.length) return 0;
  const rows: Array<Record<string, any>> = [];
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    rows.push(
      ...(await db.all<Record<string, any>>(
        `SELECT * FROM listings WHERE id IN (${chunk.map(() => "?").join(",")})`,
        ...chunk,
      )),
    );
  }
  return valueRows(db, rows, now, onlyChanged);
}

/** Värderar alla aktiva bilar i en modell. Skriver bara de som ändrats märkbart. Används efter omträning. */
export async function revalueModel(db: Db, makeKey: string, modelKey: string, now = Date.now()): Promise<number> {
  const rows = await db.all<Record<string, any>>(
    "SELECT * FROM listings WHERE status = 'active' AND make_key = ? AND model_key = ?",
    makeKey,
    modelKey,
  );
  return valueRows(db, rows, now, true);
}

const EMPTY_CLASSIC = {
  reason: null as string | null,
  blocketValue: null,
  privateMedian: null,
  dealerMedian: null,
  p25: null,
  p75: null,
  compCount: 0,
  compPrivate: 0,
  compDealer: 0,
  mileageSlope: null,
  regressionUsed: false,
  confidence: 0,
  engineNote: "",
};

async function valueRows(db: Db, rows: Array<Record<string, any>>, now: number, onlyChanged: boolean): Promise<number> {
  const settings = await getSettings(db);
  const statements: Statement[] = [];
  const groups = new Map<string, Array<Record<string, any>>>();
  for (const row of rows) {
    if (row.status !== "active") continue;
    const target = toComp(row);
    if (!target.makeKey || !target.modelKey) {
      statements.push(valueStatement(row, settings, now, { ...EMPTY_CLASSIC, reason: "Saknar märke eller modell" }, null));
      continue;
    }
    const key = `${target.makeKey}\u0000${target.modelKey}`;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  const model = await marketModel(db);
  for (const members of groups.values()) {
    const first = toComp(members[0]);
    const years = members.map((row) => row.year).filter((year): year is number => typeof year === "number");
    let pool: Array<Record<string, any>> = [];
    if (years.length) {
      // Två frågor med status = , så att ix_pool (status, make_key, model_key, year) används.
      // Med "(status = 'active' OR (status = 'gone' ...))" valde SQLite MULTI-INDEX OR över
      // ix_ui_price och läste alla ~135 000 aktiva bilar per modell (40–50 s i stället för < 1 s).
      const lo = Math.min(...years) - 2;
      const hi = Math.max(...years) + 2;
      const active = await db.all<Record<string, any>>(
        `SELECT ${MARKET_COLUMNS}, url FROM listings WHERE status = 'active' AND make_key = ? AND model_key = ?
         AND price >= 2500 AND year BETWEEN ? AND ?`,
        first.makeKey,
        first.modelKey,
        lo,
        hi,
      );
      const gone = await db.all<Record<string, any>>(
        `SELECT ${MARKET_COLUMNS}, url FROM listings WHERE status = 'gone' AND make_key = ? AND model_key = ?
         AND price >= 2500 AND year BETWEEN ? AND ? AND gone_at > ?`,
        first.makeKey,
        first.modelKey,
        lo,
        hi,
        now - 120 * 86_400_000,
      );
      pool = active.concat(gone);
    }
    const classicPool = pool.filter((row) => row.status === "active").map(toComp);
    const marketPool = pool.map(rowToMarket);
    for (const row of members) {
      const target = toComp(row);
      const year = target.year ?? 0;
      const comps = classicPool.filter(
        (comp) => comp.id !== target.id && comp.year != null && comp.year >= year - 1 && comp.year <= year + 1,
      );
      const classic = valueAgainst(target, comps);
      const market = model && row.year ? valueCar(model, rowToMarket(row), marketPool) : null;
      const statement = valueStatement(row, settings, now, classic, market, model?.version ?? null);
      if (onlyChanged && !materialChange(row, statement)) continue;
      statements.push(statement);
    }
  }
  await db.batch(statements);
  return statements.length;
}

/** Hoppar över skrivningar som inte ändrar något användaren ser. Håller Turso-kvoten. */
function materialChange(row: Record<string, any>, statement: Statement): boolean {
  const next = statementValues(statement);
  if (row.needs_value) return true;
  if ((row.unvalued_reason ?? null) !== (next.reason ?? null)) return true;
  const oldValue = Number(row.blended_value ?? 0);
  const newValue = Number(next.blended ?? 0);
  if (!oldValue !== !newValue) return true;
  if (oldValue && Math.abs(newValue - oldValue) / oldValue > 0.03) return true;
  if (Math.abs(Number(row.confidence ?? 0) - Number(next.confidence ?? 0)) >= 5) return true;
  // Bara första gången en bil får en modellversion. Att skriva om alla 135 000 bilar vid varje omträning
  // skulle äta Turso-kvoten (10 M skrivningar i månaden); ändras värdet eller säkerheten märkbart skrivs det ändå.
  if ((row.market_version ?? null) == null && next.version != null) return true;
  return false;
}

const VALUE_SQL = `UPDATE listings SET needs_value=0, valued_at=?, comp_count=?, comp_private=?, comp_dealer=?,
     blocket_value=?, private_median=?, dealer_median=?, p25=?, p75=?, mileage_slope=?, regression_used=?,
     blended_value=?, spread_pct=?, confidence=?, unvalued_reason=?, suspicious=?, expected_sale=?,
     net_profit=?, margin_pct=?, risk=?, moms=?, haircut_used=?, engine_note=?,
     market_value=?, market_lo=?, market_hi=?, market_dealer=?, market_conf=?, market_level=?, market_comps=?,
     market_flags=?, market_version=?, market_comps_json=? WHERE id=?`;

function statementValues(statement: Statement) {
  const a = statement.args;
  return { blended: a[11], confidence: a[13], reason: a[14] as string | null, version: a[32] };
}

function valueStatement(
  row: Record<string, any>,
  settings: Settings,
  now: number,
  valued: {
    reason: string | null;
    blocketValue: number | null;
    privateMedian: number | null;
    dealerMedian: number | null;
    p25: number | null;
    p75: number | null;
    compCount: number;
    compPrivate: number;
    compDealer: number;
    mileageSlope: number | null;
    regressionUsed: boolean;
    confidence: number;
    engineNote: string;
  },
  market: MarketValue | null,
  version: string | null = null,
): Statement {
  const classicValue = valued.blocketValue != null && Number.isFinite(valued.blocketValue) ? valued.blocketValue : null;
  const useMarket = market != null && market.value > 0;
  const base = useMarket ? market!.value : classicValue;
  const blend = blendMarket({
    blocket: base,
    carinfoPrivate: row.carinfo_private,
    carinfoCompany: row.carinfo_company,
    compCount: useMarket ? Math.max(market!.compCount, 12) : valued.compCount,
    blocketConfidence: useMarket ? market!.confidence : valued.confidence,
    accuracy: row.carinfo_accuracy,
  });
  const suspicious = useMarket
    ? market!.flags.some((flag) => flag === SUSPICIOUS_FLAG || flag === "köpes eller byte")
    : valued.reason === "Misstänkt lågt pris";
  const baseReason = useMarket ? null : valued.reason;
  const reason = blend.blended == null ? baseReason ?? "Kunde inte värderas" : suspicious ? "Misstänkt lågt pris" : null;
  const confidence = useMarket ? Math.min(blend.confidence, market!.confidence + 12) : blend.confidence;
  const p25 = useMarket ? market!.lo : valued.p25;
  const p75 = useMarket ? market!.hi : valued.p75;
  const compCount = useMarket ? market!.compCount : valued.compCount;
  const profit = priceRow(
    {
      ...row,
      blended_value: reason && reason !== "Misstänkt lågt pris" ? null : blend.blended,
      suspicious: suspicious ? 1 : 0,
      p25,
      p75,
      comp_count: compCount,
      mileage_mil: row.mileage_mil,
      confidence,
      spread_pct: blend.spreadPct,
    },
    settings,
    now,
  );
  return {
    sql: VALUE_SQL,
    args: [
      now,
      compCount,
      valued.compPrivate,
      valued.compDealer,
      classicValue,
      valued.privateMedian,
      valued.dealerMedian,
      p25,
      p75,
      valued.mileageSlope,
      valued.regressionUsed ? 1 : 0,
      reason && reason !== "Misstänkt lågt pris" ? null : blend.blended,
      blend.spreadPct,
      confidence,
      reason,
      suspicious ? 1 : 0,
      profit.expectedSale,
      profit.netProfit,
      profit.marginPct,
      profit.risk,
      profit.moms,
      profit.haircut,
      useMarket ? market!.level : valued.engineNote,
      useMarket ? market!.value : null,
      useMarket ? market!.lo : null,
      useMarket ? market!.hi : null,
      useMarket ? market!.dealerValue : null,
      useMarket ? market!.confidence : null,
      useMarket ? market!.level : null,
      useMarket ? market!.compCount : null,
      useMarket ? JSON.stringify(market!.flags) : null,
      useMarket ? version : null,
      useMarket
        ? JSON.stringify(
            market!.comps.slice(0, 12).map((c) => [c.id, c.price, c.adjusted, c.year, c.mileageMil, c.segment === "Företag" ? 1 : 0, c.gone ? 1 : 0, c.weight]),
          )
        : null,
      row.id,
    ],
  };
}

function priceRow(row: Record<string, any>, settings: Settings, now: number) {
  const costs = row.costs_custom
    ? {
        rekond: row.cost_rekond ?? 0,
        reparationer: row.cost_reparationer ?? 0,
        transport: row.cost_transport ?? 0,
        garanti: row.cost_garanti ?? 0,
        forsaljning: row.cost_forsaljning ?? 0,
        ovrigt: row.cost_ovrigt ?? 0,
      }
    : settings.costs;
  const tax = (row.tax_override as TaxModel | null) ?? settings.taxModel;
  const haircut = haircutPct({
    settings,
    publishedAt: row.published_at,
    now,
    override: row.haircut_override,
  });
  const profit = computeProfit({
    asking: row.price,
    askingExVat: row.price_ex_vat,
    market: row.suspicious ? null : row.blended_value,
    costs,
    tax,
    haircut,
    suspicious: Boolean(row.suspicious),
  });
  return {
    ...profit,
    risk:
      profit.netProfit == null
        ? null
        : riskScore({
            p25: row.p25,
            p75: row.p75,
            compCount: row.comp_count ?? 0,
            mileageMil: row.mileage_mil,
            spreadPct: row.spread_pct,
            confidence: row.confidence,
          }),
  };
}

function toComp(row: Record<string, any>): CompCar & { makeKey: string; modelKey: string } {
  return {
    id: row.id,
    regno: row.regno,
    price: row.price ?? 0,
    year: row.year,
    mileageMil: row.mileage_mil,
    fuel: row.fuel,
    transmission: row.facts_gearbox ?? row.transmission,
    drive: row.facts_drive ?? row.drive,
    engineLiters: row.facts_liters ?? row.engine_liters,
    engineToken: row.engine_token,
    powerHp: row.facts_hp ?? row.power_hp,
    segment: row.segment,
    heading: row.heading,
    location: row.location,
    url: row.url,
    spec: row.spec,
    publishedAt: row.published_at,
    makeKey: row.make_key,
    modelKey: row.model_key,
  };
}

export async function applyFacts(db: Db, listingId: string, facts: PlateFacts) {
  await db.run(
    `UPDATE listings SET facts_hp=?, facts_liters=?, facts_drive=?, facts_gearbox=?, facts_model=?, needs_value=1
     WHERE id=?`,
    facts.hp, facts.liters, facts.drive, facts.gearbox, facts.model, listingId,
  );
}

export async function applyCarinfoValue(
  db: Db,
  listingId: string,
  value: { company: number | null; privateBuy: number | null; accuracy: string | null },
) {
  await db.run(
    `UPDATE listings SET carinfo_company=?, carinfo_private=?, carinfo_accuracy=?, carinfo_at=?, needs_value=1 WHERE id=?`,
    value.company, value.privateBuy, value.accuracy, Date.now(), listingId,
  );
}

export async function enqueueCarinfo(db: Db, listingId: string, regno: string, reason: "ondemand" | "candidate") {
  const row = await db.get<{ published_at: number | null; net_profit: number | null; origin: string }>(
    "SELECT published_at, net_profit, origin FROM listings WHERE id = ?",
    listingId,
  );
  if (!row) return;
  const settings = await getSettings(db);
  if (reason === "candidate" && ((row.net_profit ?? -1) < settings.profitThreshold || row.origin !== "incremental")) {
    return;
  }
  const cache = await db.get<{ valued_at: number | null; facts_at: number | null }>(
    "SELECT valued_at, facts_at FROM carinfo_cache WHERE regno = ?",
    regno,
  );
  const freshValue = cache?.valued_at && Date.now() - cache.valued_at < 21 * 86_400_000;
  if (freshValue && reason === "candidate") return;
  await db.run(
    `INSERT INTO carinfo_queue(regno, listing_id, reason, created_at, published_at)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(regno) DO UPDATE SET
       reason=CASE WHEN excluded.reason='ondemand' THEN 'ondemand' ELSE carinfo_queue.reason END,
       listing_id=excluded.listing_id`,
    regno, listingId, reason, Date.now(), row.published_at ?? 0,
  );
}

export async function nextCarinfo(db: Db): Promise<{ regno: string; listingId: string; reason: string } | null> {
  const row = await db.get<{ regno: string; listing_id: string; reason: string }>(
    `SELECT regno, listing_id, reason FROM carinfo_queue
     ORDER BY CASE reason WHEN 'ondemand' THEN 0 ELSE 1 END, published_at DESC LIMIT 1`,
  );
  return row ? { regno: row.regno, listingId: row.listing_id, reason: row.reason } : null;
}

export async function dropCarinfo(db: Db, regno: string) {
  await db.run("DELETE FROM carinfo_queue WHERE regno = ?", regno);
}

/** Hur gammal en annons får vara (från publicering) för att ge notis. Äldre fynd visas i appen men ger ingen ny notis. */
export const NOTIFY_WINDOW_MS = 6 * 3600_000;

export async function notifyReady(db: Db, now = Date.now(), onlyIds?: string[]): Promise<Array<Record<string, any>>> {
  if (onlyIds && !onlyIds.length) return [];
  const settings = await getSettings(db);
  if (!settings.notifyEnabled) return [];
  const since = Number((await kvGet(db, "notify_after")) ?? 0);
  if (!since) return [];
  // Med onlyIds prövas bara de bilar som just lästs in: några tiotal rader i stället för alla annonser från de senaste timmarna.
  const idClause = onlyIds ? ` AND id IN (${onlyIds.map(() => "?").join(",")})` : "";
  return db.all(
    `SELECT id, heading, net_profit, price, location FROM listings
     WHERE status='active' AND notified_at IS NULL
       AND unvalued_reason IS NULL AND net_profit >= ? AND COALESCE(confidence, 0) >= ?
       AND (market_version IS NOT NULL OR NOT EXISTS (SELECT 1 FROM kv WHERE key = 'market_meta'))
       AND price <= COALESCE(market_lo, p25, price)
       AND COALESCE(market_flags, '') NOT LIKE '%leasing eller övertagande%' AND COALESCE(market_flags, '') NOT LIKE '%fel eller skada%'
       AND COALESCE(market_flags, '') NOT LIKE '%köpes eller byte%' AND COALESCE(market_flags, '') NOT LIKE '%utan moms%'
       AND first_seen_at >= ?
       AND published_at >= ?${idClause}
     ORDER BY published_at DESC LIMIT 20`,
    // Sökningen följer index på publiceringstid och läser bara de senaste timmarnas annonser (hundratals rader)
    // i stället för alla ~10 000 med vinst över gränsen; det här körs flera gånger i minuten.
    settings.profitThreshold, settings.minConfidence, since, Math.max(since - 15 * 60 * 1000, now - NOTIFY_WINDOW_MS),
    ...(onlyIds ?? []),
  );
}

export async function markNotified(db: Db, id: string, now = Date.now()) {
  await db.run("UPDATE listings SET notified_at = ? WHERE id = ?", now, id);
}

export async function finishSweepRemovals(db: Db, sweepId: number, sweepStarted: number, now = Date.now()) {
  // Ett nytt försök efter ett tidsgränsfel får aldrig räkna upp två gånger: markeringen i kv skrivs i samma
  // batch (en transaktion) som uppräkningen, och uppräkningen hoppar över om markeringen redan finns.
  await db.batch([
    {
      sql: `UPDATE listings SET miss_count = miss_count + 1
     WHERE status = 'active' AND first_seen_at < ? AND (last_sweep_id IS NULL OR last_sweep_id != ?)
       AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'miss_applied' AND value = ?)`,
      args: [sweepStarted, sweepId, String(sweepId)],
    },
    {
      sql: "INSERT INTO kv(key, value) VALUES('miss_applied', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      args: [String(sweepId)],
    },
  ]);
  const gone = await db.all<Record<string, any>>(
    `SELECT id, price, expected_sale, first_seen_at, segment, comp_count, confidence, published_at
     FROM listings WHERE status = 'active' AND miss_count >= 3`,
  );
  for (const row of gone) {
    await db.run("UPDATE listings SET status='gone', gone_at=? WHERE id=?", now, row.id);
    if (row.expected_sale && row.price) {
      const signed = ((row.expected_sale - row.price) / row.price) * 100;
      const days = row.published_at ? Math.max(0, Math.round((now - row.published_at) / 86_400_000)) : null;
      await db.run(
        `INSERT INTO backtests(listing_id, gone_at, last_price, estimate, abs_pct, signed_pct, days_listed, segment, comp_count, confidence)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id, now, row.price, row.expected_sale, Math.abs(signed), signed, days, row.segment, row.comp_count, row.confidence,
      );
    }
  }
  return gone.length;
}

export async function backtestSummary(db: Db) {
  const rows = await db.all<{ abs_pct: number; signed_pct: number }>("SELECT abs_pct, signed_pct FROM backtests");
  if (!rows.length) return { n: 0, medianAbsPct: null, medianSignedPct: null };
  const abs = rows.map((row) => row.abs_pct).sort((a, b) => a - b);
  const signed = rows.map((row) => row.signed_pct).sort((a, b) => a - b);
  const mid = (values: number[]) =>
    values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
  return { n: rows.length, medianAbsPct: mid(abs), medianSignedPct: mid(signed) };
}

/** Fördröjningsmåttet räknas på de senaste dygnen. Utan tidsgräns läste båda frågorna hela annonstabellen varje gång. */
const DELAY_WINDOW_MS = 3 * 86_400_000;

export async function delayStats(db: Db, now = Date.now()) {
  const since = Number((await kvGet(db, "notify_after")) ?? 0);
  const from = now - DELAY_WINDOW_MS;
  const seen = await db.all<{ d: number }>(
    `SELECT first_seen_at - published_at AS d FROM listings
     WHERE status IN ('active', 'gone') AND published_at >= ?
       AND origin = 'incremental' AND published_at IS NOT NULL
       AND first_seen_at >= ? AND first_seen_at >= published_at
       AND first_seen_at - published_at < 15 * 60 * 1000`,
    from,
    Math.max(since || now, from),
  );
  const noted = await db.all<{ d: number }>(
    `SELECT notified_at - published_at AS d FROM listings
     WHERE status IN ('active', 'gone') AND published_at >= ?
       AND notified_at IS NOT NULL AND published_at IS NOT NULL AND notified_at >= published_at`,
    from,
  );
  return {
    seenSamples: seen.length,
    medianSeenMs: medianOf(seen.map((row) => row.d)),
    notifiedSamples: noted.length,
    medianNotifiedMs: medianOf(noted.map((row) => row.d)),
  };
}

function medianOf(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export async function listDeals(
  db: Db,
  query: {
    view: DealView;
    sort: SortKey;
    page: number;
    pageSize: number;
    q?: string;
    make?: string;
    fuel?: string;
    segment?: string;
    yearMin?: number;
    yearMax?: number;
    priceMin?: number;
    priceMax?: number;
  },
) {
  const settings = await getSettings(db);
  const where: string[] = ["status = 'active'"];
  const args: Array<string | number> = [];
  if (query.view === "fynd") {
    // Bara säkra fynd: ny marknadsmodell, hög säkerhet och vinst över tröskeln.
    where.push("unvalued_reason IS NULL AND needs_value = 0 AND net_profit >= ? AND (market_version IS NOT NULL OR NOT EXISTS (SELECT 1 FROM kv WHERE key = 'market_meta')) AND COALESCE(confidence, 0) >= ?");
    args.push(settings.profitThreshold, settings.minConfidence);
  } else if (query.view === "osakra") {
    where.push("unvalued_reason IS NULL AND needs_value = 0 AND net_profit >= ? AND ((market_version IS NULL AND EXISTS (SELECT 1 FROM kv WHERE key = 'market_meta')) OR COALESCE(confidence, 0) < ?)");
    args.push(settings.profitThreshold, settings.minConfidence);
  } else if (query.view === "unvalued") {
    where.push("(needs_value = 1 OR unvalued_reason IS NOT NULL)");
  }
  if (query.q) {
    where.push("(heading LIKE ? OR regno LIKE ? OR make LIKE ? OR model LIKE ? OR id = ?)");
    const like = `%${query.q.replace(/[%_]/g, "")}%`;
    args.push(like, like, like, like, query.q.trim());
  }
  if (query.make) {
    where.push("make = ?");
    args.push(query.make);
  }
  if (query.fuel) {
    where.push("fuel = ?");
    args.push(query.fuel);
  }
  if (query.segment) {
    where.push("segment = ?");
    args.push(query.segment);
  }
  if (query.yearMin) {
    where.push("year >= ?");
    args.push(query.yearMin);
  }
  if (query.yearMax) {
    where.push("year <= ?");
    args.push(query.yearMax);
  }
  if (query.priceMin) {
    where.push("price >= ?");
    args.push(query.priceMin);
  }
  if (query.priceMax) {
    where.push("price <= ?");
    args.push(query.priceMax);
  }
  const order =
    query.sort === "profit"
      ? "CASE WHEN net_profit IS NULL THEN 1 ELSE 0 END, net_profit DESC"
      : query.sort === "margin"
        ? "CASE WHEN margin_pct IS NULL THEN 1 ELSE 0 END, margin_pct DESC"
        : query.sort === "price"
          ? "CASE WHEN price IS NULL THEN 1 ELSE 0 END, price ASC"
          : query.sort === "risk"
            ? "CASE WHEN risk IS NULL THEN 1 ELSE 0 END, risk ASC"
            : "CASE WHEN published_at IS NULL THEN 1 ELSE 0 END, published_at DESC";
  const sqlWhere = where.join(" AND ");
  const totalRow = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM listings WHERE ${sqlWhere}`, ...args);
  const rows = await db.all<Record<string, any>>(
    `SELECT * FROM listings WHERE ${sqlWhere} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`,
    ...args,
    query.pageSize,
    (query.page - 1) * query.pageSize,
  );
  return {
    total: totalRow?.n ?? 0,
    page: query.page,
    pageSize: query.pageSize,
    deals: rows.map((row) => toCard(row, settings.taxModel)),
  };
}

export async function getDeal(db: Db, id: string): Promise<DealCard | null> {
  const row = await db.get<Record<string, any>>("SELECT * FROM listings WHERE id = ?", id);
  return row ? toCard(row, (await getSettings(db)).taxModel) : null;
}

export async function compsFor(db: Db, id: string, poolLimit = 400) {
  const row = await db.get<Record<string, any>>("SELECT * FROM listings WHERE id = ?", id);
  if (!row) return null;
  const target = toComp(row);
  const pool = (
    await db.all<Record<string, any>>(
      `SELECT ${POOL_COLUMNS} FROM listings WHERE status = 'active' AND make_key = ? AND model_key = ?
       AND price >= 2500 AND year BETWEEN ? AND ? AND id != ?
       ORDER BY ABS(COALESCE(mileage_mil, 0) - ?) LIMIT ?`,
      target.makeKey,
      target.modelKey,
      (target.year ?? 0) - 1,
      (target.year ?? 0) + 1,
      target.id,
      target.mileageMil ?? 0,
      poolLimit,
    )
  ).map(toComp);
  const valued = valueAgainst(target, pool);
  // Marknadsmodellens resultat och dess liknande bilar räknas i avläsningen och sparas på bilen.
  // Webben läser dem bara, så en sida kostar nästan ingen CPU.
  const stored = parseComps(row.market_comps_json);
  let marketComps: Array<Record<string, any>> = [];
  if (stored.length) {
    const info = await db.all<Record<string, any>>(
      `SELECT id, heading, location, url, spec, fuel, transmission, facts_gearbox FROM listings WHERE id IN (${stored.map(() => "?").join(",")})`,
      ...stored.map((c) => c.id),
    );
    const byId = new Map(info.map((r) => [String(r.id), r]));
    marketComps = stored.map((c) => {
      const r = byId.get(c.id) ?? {};
      return {
        id: c.id,
        heading: r.heading ?? null,
        year: c.year,
        mileageMil: c.mileageMil,
        price: c.price,
        adjusted: c.adjusted,
        segment: c.dealer ? "Företag" : "Privat",
        location: r.location ?? null,
        url: r.url ?? null,
        spec: r.spec ?? null,
        fuel: r.fuel ?? null,
        transmission: r.facts_gearbox ?? r.transmission ?? null,
        gone: c.gone,
        weight: c.weight,
      };
    });
  }
  let market = null;
  if (row.market_value != null) {
    const metaRaw = await kvGet(db, "market_meta");
    const meta = metaRaw ? (JSON.parse(metaRaw) as { saleFactorN?: number; trainedAt?: number; n?: number }) : {};
    const summaryRaw = await kvGet(db, "market_summary");
    market = {
      value: row.market_value,
      lo: row.market_lo,
      hi: row.market_hi,
      dealerValue: row.market_dealer,
      confidence: row.market_conf,
      level: row.market_level,
      flags: parseFlags(row.market_flags),
      compCount: row.market_comps ?? 0,
      carinfoCalibrated: meta.saleFactorN ?? 0,
      trainedAt: meta.trainedAt ?? null,
      trainedOn: meta.n ?? null,
      summary: summaryRaw ? JSON.parse(summaryRaw) : null,
    };
  }
  return {
    engineNote: valued.engineNote,
    windowMil: valued.windowMil,
    regressionUsed: valued.regressionUsed,
    mileageSlope: valued.mileageSlope,
    privateMedian: valued.privateMedian,
    dealerMedian: valued.dealerMedian,
    classicValue: valued.blocketValue,
    market,
    comps: market
      ? marketComps
      : valued.comps.slice(0, 30).map((comp) => ({
          id: comp.id,
          heading: comp.heading,
          year: comp.year,
          mileageMil: comp.mileageMil,
          price: comp.price,
          adjusted: comp.adjusted,
          segment: comp.segment,
          location: comp.location,
          url: comp.url,
          spec: comp.spec,
          fuel: comp.fuel,
          transmission: comp.transmission,
          gone: false,
          weight: null,
        })),
  };
}

function parseComps(raw: unknown): Array<{ id: string; price: number; adjusted: number; year: number | null; mileageMil: number | null; dealer: boolean; gone: boolean; weight: number }> {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const list = JSON.parse(raw) as Array<[string, number, number, number | null, number | null, number, number, number]>;
    return list.map(([id, price, adjusted, year, mileageMil, dealer, gone, weight]) => ({
      id: String(id), price, adjusted, year, mileageMil, dealer: Boolean(dealer), gone: Boolean(gone), weight,
    }));
  } catch {
    return [];
  }
}

export async function updateDeal(
  db: Db,
  id: string,
  patch: { costs?: Costs; taxModel?: TaxModel | null; haircutPct?: number | null },
) {
  if (patch.costs) {
    await db.run(
      `UPDATE listings SET costs_custom=1, cost_rekond=?, cost_reparationer=?, cost_transport=?,
       cost_garanti=?, cost_forsaljning=?, cost_ovrigt=? WHERE id=?`,
      patch.costs.rekond,
      patch.costs.reparationer,
      patch.costs.transport,
      patch.costs.garanti,
      patch.costs.forsaljning,
      patch.costs.ovrigt,
      id,
    );
  }
  if (patch.taxModel !== undefined) {
    await db.run("UPDATE listings SET tax_override=? WHERE id=?", patch.taxModel, id);
  }
  if (patch.haircutPct !== undefined) {
    await db.run("UPDATE listings SET haircut_override=? WHERE id=?", patch.haircutPct, id);
  }
  // Kostnader och moms ändrar inte marknadsvärdet. Bara vinsten räknas om, utan ny värdering.
  const row = await db.get<Record<string, any>>("SELECT * FROM listings WHERE id = ?", id);
  if (!row) return;
  if (row.valued_at == null) {
    await valueMany(db, [id], Date.now());
    return;
  }
  const profit = priceRow(row, await getSettings(db), Date.now());
  await db.run(
    "UPDATE listings SET expected_sale=?, net_profit=?, margin_pct=?, moms=?, risk=?, haircut_used=? WHERE id=?",
    profit.expectedSale, profit.netProfit, profit.marginPct, profit.moms, profit.risk, profit.haircut, id,
  );
}

export function toCard(row: Record<string, any>, taxDefault: TaxModel): DealCard {
  const tax = (row.tax_override as TaxModel | null) ?? taxDefault;
  return {
    id: row.id,
    heading: row.heading,
    make: row.make,
    model: row.model,
    spec: row.spec,
    year: row.year,
    mileageMil: row.mileage_mil,
    fuel: row.fuel,
    transmission: row.facts_gearbox ?? row.transmission,
    drive: row.facts_drive ?? row.drive,
    powerHp: row.facts_hp ?? row.power_hp,
    price: row.price,
    priceExVat: row.price_ex_vat,
    segment: row.segment,
    location: row.location,
    regno: row.regno,
    url: row.url,
    image: row.image,
    publishedAt: row.published_at,
    firstSeenAt: row.first_seen_at,
    daysListed: row.published_at ? Math.max(0, Math.round((Date.now() - row.published_at) / 86_400_000)) : null,
    netProfit: row.net_profit,
    marginPct: row.margin_pct,
    risk: row.risk,
    confidence: row.confidence,
    compCount: row.comp_count,
    p25: row.p25,
    p75: row.p75,
    blocketValue: row.blocket_value,
    carinfoValue: row.carinfo_private ?? row.carinfo_company,
    carinfoCompany: row.carinfo_company,
    spreadPct: row.spread_pct,
    expectedSale: row.expected_sale,
    unvaluedReason: row.needs_value ? "Väntar på värdering" : row.unvalued_reason,
    waiting: Boolean(row.needs_value),
    taxModel: (row.tax_override as TaxModel | null) ?? tax,
    suspicious: Boolean(row.suspicious),
    marketValue: row.market_value ?? null,
    marketLo: row.market_lo ?? null,
    marketHi: row.market_hi ?? null,
    marketDealer: row.market_dealer ?? null,
    marketConfidence: row.market_conf ?? null,
    marketLevel: row.market_level ?? null,
    marketFlags: parseFlags(row.market_flags),
    firstPrice: row.first_price ?? null,
    priceDrops: Number(row.price_drops ?? 0),
  };
}

/** Prishistorik för en annons, äldst först. Billig: index på (listing_id, seen_at). */
export async function priceHistory(db: Db, id: string): Promise<Array<{ price: number; at: number }>> {
  const rows = await db.all<{ price: number; seen_at: number }>(
    "SELECT price, seen_at FROM price_history WHERE listing_id = ? ORDER BY seen_at LIMIT 60",
    id,
  );
  return rows.filter((row) => row.price != null).map((row) => ({ price: Number(row.price), at: Number(row.seen_at) }));
}

function parseFlags(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

/** Räkningen går igenom hela tabellen. Sex timmar räcker: den visas bara på täckningssidan och i hälsokontrollen. */
const STATS_TTL_MS = Number(process.env.STATS_TTL_MS ?? 6 * 60 * 60 * 1000);

export async function coverageSnapshot(db: Db, force = false) {
  const cachedAt = Number((await kvGet(db, "stats_at")) ?? 0);
  const cached = await kvGet(db, "stats_json");
  if (!force && cached && Date.now() - cachedAt < STATS_TTL_MS) {
    return JSON.parse(cached) as {
      active: number;
      valued: number;
      waiting: number;
      unvalued: number;
      reasons: Array<{ reason: string; n: number }>;
      blocketTotal: number | null;
    };
  }
  // Tre smala räkningar i stället för fyra breda: aktiva (täckande index), de med orsak (täckande index, bara icke-tomma)
  // och de som väntar (ix_needs, få rader). Värderade = aktiva minus de två sista.
  const active = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE status='active'"))?.n ?? 0;
  const withReason = await db.all<{ reason: string; n: number }>(
    `SELECT unvalued_reason AS reason, COUNT(*) AS n FROM listings
     WHERE status='active' AND unvalued_reason IS NOT NULL GROUP BY unvalued_reason`,
  );
  const waitingRows = await db.all<{ reason: string | null; n: number }>(
    `SELECT unvalued_reason AS reason, COUNT(*) AS n FROM listings INDEXED BY ix_needs
     WHERE needs_value=1 AND status='active' GROUP BY unvalued_reason`,
  );
  const waiting = waitingRows.reduce((sum, row) => sum + Number(row.n), 0);
  const counts = new Map<string, number>();
  for (const row of withReason) counts.set(row.reason, Number(row.n));
  for (const row of waitingRows) if (row.reason == null) counts.set("Väntar på värdering", (counts.get("Väntar på värdering") ?? 0) + Number(row.n));
  const reasons = [...counts.entries()].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n);
  const unvaluedTotal = reasons.reduce((sum, row) => sum + row.n, 0);
  const valued = Math.max(0, Number(active) - unvaluedTotal);
  const blocketTotal = Number((await kvGet(db, "blocket_total")) ?? 0) || null;
  const snapshot = { active, valued, waiting, unvalued: Number(active) - valued, reasons, blocketTotal };
  await kvSet(db, "stats_json", JSON.stringify(snapshot));
  await kvSet(db, "stats_at", String(Date.now()));
  return snapshot;
}

export async function idsPresent(db: Db, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM listings WHERE id IN (${ids.map(() => "?").join(",")})`,
    ...ids,
  );
  return new Set(rows.map((row) => row.id));
}

export function stockholmDate(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm" }).format(now);
}

export async function quotaUsed(db: Db, kind: "val" | "plate", now = Date.now()): Promise<number> {
  return Number((await kvGet(db, `ci_${kind}:${stockholmDate(now)}`)) ?? 0);
}

export async function addQuota(db: Db, kind: "val" | "plate", now = Date.now()) {
  const key = `ci_${kind}:${stockholmDate(now)}`;
  await kvSet(db, key, String((await quotaUsed(db, kind, now)) + 1));
}

export async function carinfoCache(db: Db, regno: string) {
  return db.get<Record<string, any>>("SELECT * FROM carinfo_cache WHERE regno = ?", regno);
}

export async function saveCarinfoCache(
  db: Db,
  regno: string,
  patch: {
    facts?: PlateFacts | null;
    company?: number | null;
    privateBuy?: number | null;
    accuracy?: string | null;
    similar?: number | null;
    error?: string | null;
    valued?: boolean;
  },
) {
  const existing = await carinfoCache(db, regno);
  const factsJson = patch.facts ? JSON.stringify(patch.facts) : (existing?.facts_json ?? null);
  const factsAt = patch.facts ? Date.now() : (existing?.facts_at ?? null);
  await db.run(
    `INSERT INTO carinfo_cache(regno, facts_json, facts_at, company, private, accuracy, similar_count, valued_at, error)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(regno) DO UPDATE SET
       facts_json=excluded.facts_json,
       facts_at=excluded.facts_at,
       company=excluded.company,
       private=excluded.private,
       accuracy=excluded.accuracy,
       similar_count=excluded.similar_count,
       valued_at=excluded.valued_at,
       error=excluded.error`,
    regno,
    factsJson,
    factsAt,
    patch.company !== undefined ? patch.company : (existing?.company ?? null),
    patch.privateBuy !== undefined ? patch.privateBuy : (existing?.private ?? null),
    patch.accuracy !== undefined ? patch.accuracy : (existing?.accuracy ?? null),
    patch.similar !== undefined ? patch.similar : (existing?.similar_count ?? null),
    patch.valued ? Date.now() : (existing?.valued_at ?? null),
    patch.error !== undefined ? patch.error : (existing?.error ?? null),
  );
}

export async function syncAlerts(db: Db, alerts: Array<{ code: string; text: string }>, now = Date.now()) {
  const open = await db.all<{ id: number; code: string }>("SELECT id, code FROM alerts WHERE resolved_at IS NULL");
  const next = new Set(alerts.map((alert) => alert.code));
  for (const row of open) {
    if (!next.has(row.code)) await db.run("UPDATE alerts SET resolved_at=? WHERE id=?", now, row.id);
  }
  const have = new Set(open.map((row) => row.code));
  const fresh: Array<{ id: number; code: string; text: string }> = [];
  for (const alert of alerts) {
    if (have.has(alert.code)) continue;
    const result = await db.run("INSERT INTO alerts(code, text, created_at, pushed) VALUES(?, ?, ?, 0)", alert.code, alert.text, now);
    fresh.push({ id: result.lastInsertRowid, code: alert.code, text: alert.text });
  }
  return fresh;
}

export async function markAlertPushed(db: Db, id: number) {
  await db.run("UPDATE alerts SET pushed=1 WHERE id=?", id);
}

export async function openAlerts(db: Db) {
  return db.all("SELECT id, code, text, created_at FROM alerts WHERE resolved_at IS NULL ORDER BY created_at DESC");
}

export async function filterOptions(db: Db) {
  const makes = await db.all<{ make: string; n: number }>(
    `SELECT make, COUNT(*) AS n FROM listings WHERE status='active' AND make != ''
     GROUP BY make ORDER BY n DESC LIMIT 80`,
  );
  const fuels = await db.all<{ fuel: string; n: number }>(
    `SELECT fuel, COUNT(*) AS n FROM listings WHERE status='active' AND fuel IS NOT NULL
     GROUP BY fuel ORDER BY n DESC`,
  );
  return { makes, fuels };
}

export async function dealCosts(
  db: Db,
  id: string,
): Promise<{ costs: Costs; tax: TaxModel | null; haircut: number | null; custom: boolean } | null> {
  const row = await db.get<Record<string, any>>("SELECT * FROM listings WHERE id=?", id);
  if (!row) return null;
  const settings = await getSettings(db);
  return {
    costs: row.costs_custom
      ? {
          rekond: row.cost_rekond ?? 0,
          reparationer: row.cost_reparationer ?? 0,
          transport: row.cost_transport ?? 0,
          garanti: row.cost_garanti ?? 0,
          forsaljning: row.cost_forsaljning ?? 0,
          ovrigt: row.cost_ovrigt ?? 0,
        }
      : settings.costs,
    tax: row.tax_override,
    haircut: row.haircut_override,
    custom: Boolean(row.costs_custom),
  };
}
