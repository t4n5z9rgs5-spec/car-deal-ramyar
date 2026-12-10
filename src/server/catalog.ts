import type { Costs, DealCard, DealView, Settings, SortKey, TaxModel } from "../shared/types.js";
import type { MappedListing } from "./blocket.js";
import type { PlateFacts } from "./carinfo.js";
import { getSettings, kvGet, kvSet, type Db } from "./db.js";
import { computeProfit, haircutPct, riskScore } from "./profit.js";
import { blendMarket, valueAgainst, type CompCar } from "./valuation.js";

export type UpsertMeta = {
  origin: "incremental" | "sweep" | "lookup";
  sweepId: number | null;
  sliceKey: string | null;
  now: number;
};

export function upsertListings(db: Db, docs: MappedListing[], meta: UpsertMeta): string[] {
  const touched: string[] = [];
  const find = db.prepare(
    "SELECT price, mileage_mil, power_hp FROM listings WHERE id = ?",
  );
  const insert = db.prepare(`INSERT INTO listings (
    id, regno, heading, make, model, make_key, model_key, spec, year, mileage_mil, fuel, transmission,
    drive, engine_liters, engine_token, power_hp, price, price_ex_vat, segment, location, org_name, url,
    image, published_at, first_seen_at, last_seen_at, origin, slice_key, last_sweep_id, needs_value, status, miss_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 0)`);
  const update = db.prepare(`UPDATE listings SET
    regno=?, heading=?, make=?, model=?, make_key=?, model_key=?, spec=?, year=?, mileage_mil=?, fuel=?,
    transmission=?, drive=?, engine_liters=?, engine_token=?, power_hp=COALESCE(facts_hp, ?), price=?, price_ex_vat=?,
    segment=?, location=?, org_name=?, url=?, image=?, published_at=?, last_seen_at=?,
    slice_key=COALESCE(?, slice_key), last_sweep_id=COALESCE(?, last_sweep_id),
    needs_value=CASE WHEN ? = 1 THEN 1 ELSE needs_value END,
    status='active', gone_at=NULL, miss_count=0
    WHERE id=?`);
  const priceLog = db.prepare("INSERT INTO price_history(listing_id, price, seen_at) VALUES(?, ?, ?)");
  db.exec("BEGIN");
  try {
    for (const doc of docs) {
      if (!doc.id) continue;
      const existing = find.get(doc.id) as { price: number | null; mileage_mil: number | null } | undefined;
      if (!existing) {
        insert.run(
          doc.id, doc.regno, doc.heading, doc.make, doc.model, doc.makeKey, doc.modelKey, doc.spec, doc.year,
          doc.mileageMil, doc.fuel, doc.transmission, doc.drive, doc.engineLiters, doc.engineToken, doc.powerHp,
          doc.price, doc.priceExVat, doc.segment, doc.location, doc.orgName, doc.url, doc.image, doc.publishedAt,
          meta.now, meta.now, meta.origin, meta.sliceKey, meta.sweepId,
        );
        if (doc.price != null) priceLog.run(doc.id, doc.price, meta.now);
        touched.push(doc.id);
        continue;
      }
      const changed = existing.price !== doc.price || existing.mileage_mil !== doc.mileageMil;
      update.run(
        doc.regno, doc.heading, doc.make, doc.model, doc.makeKey, doc.modelKey, doc.spec, doc.year, doc.mileageMil,
        doc.fuel, doc.transmission, doc.drive, doc.engineLiters, doc.engineToken, doc.powerHp, doc.price,
        doc.priceExVat, doc.segment, doc.location, doc.orgName, doc.url, doc.image, doc.publishedAt, meta.now,
        meta.sliceKey, meta.sweepId, changed ? 1 : 0, doc.id,
      );
      if (changed && doc.price != null) priceLog.run(doc.id, doc.price, meta.now);
      if (changed) touched.push(doc.id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return touched;
}

export function valueListings(db: Db, ids: string[], now = Date.now()): void {
  for (const id of ids) valueOne(db, id, now);
}

/** Värdera om när modellen fått nya annonser sedan förra försöket. */
export function markStaleValuations(db: Db) {
  db.prepare(
    `UPDATE listings SET needs_value = 1
     WHERE id IN (
       SELECT l.id FROM listings l
       JOIN (
         SELECT make_key, model_key, COUNT(*) AS c, MAX(last_seen_at) AS touched
         FROM listings WHERE status = 'active' GROUP BY make_key, model_key
       ) g ON g.make_key = l.make_key AND g.model_key = l.model_key
       WHERE l.status = 'active' AND l.needs_value = 0
         AND l.unvalued_reason LIKE 'För få%'
         AND g.c >= 3 AND g.touched > IFNULL(l.valued_at, 0)
     )`,
  ).run();
}

export function valuePending(db: Db, limit: number, now = Date.now()): number {
  const rows = db
    .prepare(
      `SELECT id FROM listings WHERE status = 'active' AND needs_value = 1
       ORDER BY published_at DESC LIMIT ?`,
    )
    .all(limit) as Array<{ id: string }>;
  for (const row of rows) valueOne(db, row.id, now);
  return rows.length;
}

export function recomputeStoredProfits(db: Db, now = Date.now()) {
  const settings = getSettings(db);
  const rows = db.prepare(`SELECT id, price, price_ex_vat, blended_value, published_at, p25, p75, comp_count,
    mileage_mil, confidence, spread_pct, suspicious, unvalued_reason, costs_custom, haircut_override, tax_override,
    cost_rekond, cost_reparationer, cost_transport, cost_garanti, cost_forsaljning, cost_ovrigt
    FROM listings WHERE status = 'active' AND valued_at IS NOT NULL`).all() as Array<Record<string, any>>;
  const update = db.prepare(`UPDATE listings SET expected_sale=?, net_profit=?, margin_pct=?, moms=?, risk=?,
    haircut_used=?, tax_override=COALESCE(tax_override, NULL) WHERE id=?`);
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      const profit = priceRow(row, settings, now);
      update.run(profit.expectedSale, profit.netProfit, profit.marginPct, profit.moms, profit.risk, profit.haircut, row.id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function valueOne(db: Db, id: string, now: number) {
  const row = db.prepare("SELECT * FROM listings WHERE id = ?").get(id) as Record<string, any> | undefined;
  if (!row || row.status !== "active") return;
  const settings = getSettings(db);
  const target = toComp(row);
  if (!target.makeKey || !target.modelKey) {
    writeValue(db, row, settings, now, {
      reason: "Saknar märke eller modell",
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
    });
    return;
  }
  const pool = (
    db
      .prepare(
        `SELECT * FROM listings WHERE status = 'active' AND make_key = ? AND model_key = ?
         AND price >= 2500 AND year BETWEEN ? AND ? AND id != ?`,
      )
      .all(target.makeKey, target.modelKey, (target.year ?? 0) - 1, (target.year ?? 0) + 1, target.id) as Array<
      Record<string, any>
    >
  ).map(toComp);
  const valued = valueAgainst(target, pool);
  writeValue(db, row, settings, now, valued);
}

function writeValue(
  db: Db,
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
) {
  const blend = blendMarket({
    blocket: valued.blocketValue,
    carinfoPrivate: row.carinfo_private,
    carinfoCompany: row.carinfo_company,
    compCount: valued.compCount,
    blocketConfidence: valued.confidence,
    accuracy: row.carinfo_accuracy,
  });
  const suspicious = valued.reason === "Misstänkt lågt pris";
  const reason = blend.blended == null ? valued.reason ?? "Kunde inte värderas" : suspicious ? valued.reason : null;
  const profit = priceRow(
    {
      ...row,
      blended_value: reason && reason !== "Misstänkt lågt pris" ? null : blend.blended,
      suspicious: suspicious ? 1 : 0,
      p25: valued.p25,
      p75: valued.p75,
      comp_count: valued.compCount,
      mileage_mil: row.mileage_mil,
      confidence: blend.confidence,
      spread_pct: blend.spreadPct,
    },
    settings,
    now,
  );
  db.prepare(
    `UPDATE listings SET needs_value=0, valued_at=?, comp_count=?, comp_private=?, comp_dealer=?,
     blocket_value=?, private_median=?, dealer_median=?, p25=?, p75=?, mileage_slope=?, regression_used=?,
     blended_value=?, spread_pct=?, confidence=?, unvalued_reason=?, suspicious=?, expected_sale=?,
     net_profit=?, margin_pct=?, risk=?, moms=?, haircut_used=?, engine_note=? WHERE id=?`,
  ).run(
    now,
    valued.compCount,
    valued.compPrivate,
    valued.compDealer,
    valued.blocketValue,
    valued.privateMedian,
    valued.dealerMedian,
    valued.p25,
    valued.p75,
    valued.mileageSlope,
    valued.regressionUsed ? 1 : 0,
    reason && reason !== "Misstänkt lågt pris" ? null : blend.blended,
    blend.spreadPct,
    blend.confidence,
    reason,
    suspicious ? 1 : 0,
    profit.expectedSale,
    profit.netProfit,
    profit.marginPct,
    profit.risk,
    profit.moms,
    profit.haircut,
    valued.engineNote,
    row.id,
  );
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

export function applyFacts(db: Db, listingId: string, facts: PlateFacts) {
  db.prepare(
    `UPDATE listings SET facts_hp=?, facts_liters=?, facts_drive=?, facts_gearbox=?, facts_model=?, needs_value=1
     WHERE id=?`,
  ).run(facts.hp, facts.liters, facts.drive, facts.gearbox, facts.model, listingId);
}

export function applyCarinfoValue(
  db: Db,
  listingId: string,
  value: { company: number | null; privateBuy: number | null; accuracy: string | null },
) {
  db.prepare(
    `UPDATE listings SET carinfo_company=?, carinfo_private=?, carinfo_accuracy=?, carinfo_at=?, needs_value=1 WHERE id=?`,
  ).run(value.company, value.privateBuy, value.accuracy, Date.now(), listingId);
}

export function enqueueCarinfo(db: Db, listingId: string, regno: string, reason: "ondemand" | "candidate") {
  const row = db.prepare("SELECT published_at, net_profit, origin FROM listings WHERE id = ?").get(listingId) as
    | { published_at: number | null; net_profit: number | null; origin: string }
    | undefined;
  if (!row) return;
  const settings = getSettings(db);
  if (reason === "candidate" && ((row.net_profit ?? -1) < settings.profitThreshold || row.origin !== "incremental")) {
    return;
  }
  const cache = db.prepare("SELECT valued_at, facts_at FROM carinfo_cache WHERE regno = ?").get(regno) as
    | { valued_at: number | null; facts_at: number | null }
    | undefined;
  const freshValue = cache?.valued_at && Date.now() - cache.valued_at < 21 * 86_400_000;
  if (freshValue && reason === "candidate") return;
  db.prepare(
    `INSERT INTO carinfo_queue(regno, listing_id, reason, created_at, published_at)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(regno) DO UPDATE SET
       reason=CASE WHEN excluded.reason='ondemand' THEN 'ondemand' ELSE carinfo_queue.reason END,
       listing_id=excluded.listing_id`,
  ).run(regno, listingId, reason, Date.now(), row.published_at ?? 0);
}

export function nextCarinfo(db: Db): { regno: string; listingId: string; reason: string } | null {
  const row = db
    .prepare(
      `SELECT regno, listing_id, reason FROM carinfo_queue
       ORDER BY CASE reason WHEN 'ondemand' THEN 0 ELSE 1 END, published_at DESC LIMIT 1`,
    )
    .get() as { regno: string; listing_id: string; reason: string } | undefined;
  return row ? { regno: row.regno, listingId: row.listing_id, reason: row.reason } : null;
}

export function dropCarinfo(db: Db, regno: string) {
  db.prepare("DELETE FROM carinfo_queue WHERE regno = ?").run(regno);
}

export function notifyReady(db: Db, now = Date.now()): Array<Record<string, any>> {
  const settings = getSettings(db);
  if (!settings.notifyEnabled) return [];
  const since = Number(kvGet(db, "notify_after") ?? 0);
  if (!since) return [];
  return db
    .prepare(
      `SELECT id, heading, net_profit, price, location FROM listings
       WHERE status='active' AND notified_at IS NULL
         AND unvalued_reason IS NULL AND net_profit >= ?
         AND first_seen_at >= ?
         AND (published_at IS NULL OR published_at >= ?)
       ORDER BY published_at DESC LIMIT 20`,
    )
    .all(settings.profitThreshold, since, since - 15 * 60 * 1000) as Array<Record<string, any>>;
}

export function markNotified(db: Db, id: string, now = Date.now()) {
  db.prepare("UPDATE listings SET notified_at = ? WHERE id = ?").run(now, id);
}

export function finishSweepRemovals(db: Db, sweepId: number, sweepStarted: number, now = Date.now()) {
  db.prepare(
    `UPDATE listings SET miss_count = miss_count + 1
     WHERE status = 'active' AND first_seen_at < ? AND (last_sweep_id IS NULL OR last_sweep_id != ?)`,
  ).run(sweepStarted, sweepId);
  const gone = db
    .prepare(
      `SELECT id, price, expected_sale, first_seen_at, segment, comp_count, confidence, published_at
       FROM listings WHERE status = 'active' AND miss_count >= 3`,
    )
    .all() as Array<Record<string, any>>;
  const mark = db.prepare("UPDATE listings SET status='gone', gone_at=? WHERE id=?");
  const back = db.prepare(
    `INSERT INTO backtests(listing_id, gone_at, last_price, estimate, abs_pct, signed_pct, days_listed, segment, comp_count, confidence)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of gone) {
    mark.run(now, row.id);
    if (row.expected_sale && row.price) {
      const signed = ((row.expected_sale - row.price) / row.price) * 100;
      const days = row.published_at ? Math.max(0, Math.round((now - row.published_at) / 86_400_000)) : null;
      back.run(row.id, now, row.price, row.expected_sale, Math.abs(signed), signed, days, row.segment, row.comp_count, row.confidence);
    }
  }
  return gone.length;
}

export function backtestSummary(db: Db) {
  const rows = db.prepare("SELECT abs_pct, signed_pct FROM backtests").all() as Array<{
    abs_pct: number;
    signed_pct: number;
  }>;
  if (!rows.length) return { n: 0, medianAbsPct: null, medianSignedPct: null };
  const abs = rows.map((row) => row.abs_pct).sort((a, b) => a - b);
  const signed = rows.map((row) => row.signed_pct).sort((a, b) => a - b);
  const mid = (values: number[]) =>
    values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
  return { n: rows.length, medianAbsPct: mid(abs), medianSignedPct: mid(signed) };
}

export function delayStats(db: Db, now = Date.now()) {
  const since = Number(kvGet(db, "notify_after") ?? 0);
  const seen = db
    .prepare(
      `SELECT first_seen_at - published_at AS d FROM listings
       WHERE origin = 'incremental' AND published_at IS NOT NULL
         AND first_seen_at >= ? AND first_seen_at >= published_at
         AND first_seen_at - published_at < 15 * 60 * 1000`,
    )
    .all(since || now) as Array<{ d: number }>;
  const noted = db
    .prepare(
      `SELECT notified_at - published_at AS d FROM listings
       WHERE notified_at IS NOT NULL AND published_at IS NOT NULL AND notified_at >= published_at`,
    )
    .all() as Array<{ d: number }>;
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

export function listDeals(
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
  const settings = getSettings(db);
  const where: string[] = ["status = 'active'"];
  const args: Array<string | number> = [];
  if (query.view === "fynd") {
    where.push("unvalued_reason IS NULL AND needs_value = 0 AND net_profit >= ?");
    args.push(settings.profitThreshold);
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
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM listings WHERE ${sqlWhere}`).get(...args) as { n: number }
  ).n;
  const rows = db
    .prepare(`SELECT * FROM listings WHERE ${sqlWhere} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`)
    .all(...args, query.pageSize, (query.page - 1) * query.pageSize) as Array<Record<string, any>>;
  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    deals: rows.map((row) => toCard(row, settings.taxModel)),
  };
}

export function getDeal(db: Db, id: string): DealCard | null {
  const row = db.prepare("SELECT * FROM listings WHERE id = ?").get(id) as Record<string, any> | undefined;
  return row ? toCard(row, getSettings(db).taxModel) : null;
}

export function compsFor(db: Db, id: string) {
  const row = db.prepare("SELECT * FROM listings WHERE id = ?").get(id) as Record<string, any> | undefined;
  if (!row) return null;
  const target = toComp(row);
  const pool = (
    db
      .prepare(
        `SELECT * FROM listings WHERE status = 'active' AND make_key = ? AND model_key = ?
         AND price >= 2500 AND year BETWEEN ? AND ? AND id != ?`,
      )
      .all(target.makeKey, target.modelKey, (target.year ?? 0) - 1, (target.year ?? 0) + 1, target.id) as Array<
      Record<string, any>
    >
  ).map(toComp);
  const valued = valueAgainst(target, pool);
  return {
    engineNote: valued.engineNote,
    windowMil: valued.windowMil,
    regressionUsed: valued.regressionUsed,
    mileageSlope: valued.mileageSlope,
    privateMedian: valued.privateMedian,
    dealerMedian: valued.dealerMedian,
    comps: valued.comps.slice(0, 30).map((comp) => ({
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
    })),
  };
}

export function updateDeal(
  db: Db,
  id: string,
  patch: { costs?: Costs; taxModel?: TaxModel | null; haircutPct?: number | null },
) {
  if (patch.costs) {
    db.prepare(
      `UPDATE listings SET costs_custom=1, cost_rekond=?, cost_reparationer=?, cost_transport=?,
       cost_garanti=?, cost_forsaljning=?, cost_ovrigt=? WHERE id=?`,
    ).run(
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
    db.prepare("UPDATE listings SET tax_override=? WHERE id=?").run(patch.taxModel, id);
  }
  if (patch.haircutPct !== undefined) {
    db.prepare("UPDATE listings SET haircut_override=? WHERE id=?").run(patch.haircutPct, id);
  }
  valueOne(db, id, Date.now());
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
  };
}

export function coverageSnapshot(db: Db) {
  const active = (db.prepare("SELECT COUNT(*) AS n FROM listings WHERE status='active'").get() as { n: number }).n;
  const valued = (
    db
      .prepare("SELECT COUNT(*) AS n FROM listings WHERE status='active' AND needs_value=0 AND unvalued_reason IS NULL")
      .get() as { n: number }
  ).n;
  const waiting = (
    db.prepare("SELECT COUNT(*) AS n FROM listings WHERE status='active' AND needs_value=1").get() as { n: number }
  ).n;
  const reasons = db
    .prepare(
      `SELECT COALESCE(unvalued_reason, 'Väntar på värdering') AS reason, COUNT(*) AS n
       FROM listings WHERE status='active' AND (needs_value=1 OR unvalued_reason IS NOT NULL)
       GROUP BY 1 ORDER BY n DESC`,
    )
    .all() as Array<{ reason: string; n: number }>;
  const blocketTotal = Number(kvGet(db, "blocket_total") ?? 0) || null;
  return { active, valued, waiting, unvalued: active - valued, reasons, blocketTotal };
}

export function knownIds(db: Db): Set<string> {
  const rows = db.prepare("SELECT id FROM listings").all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

export function stockholmDate(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm" }).format(now);
}

export function quotaUsed(db: Db, kind: "val" | "plate", now = Date.now()): number {
  return Number(kvGet(db, `ci_${kind}:${stockholmDate(now)}`) ?? 0);
}

export function addQuota(db: Db, kind: "val" | "plate", now = Date.now()) {
  const key = `ci_${kind}:${stockholmDate(now)}`;
  kvSet(db, key, String(quotaUsed(db, kind, now) + 1));
}

export function carinfoCache(db: Db, regno: string) {
  return db.prepare("SELECT * FROM carinfo_cache WHERE regno = ?").get(regno) as Record<string, any> | undefined;
}

export function saveCarinfoCache(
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
  const existing = carinfoCache(db, regno);
  const factsJson = patch.facts ? JSON.stringify(patch.facts) : (existing?.facts_json ?? null);
  const factsAt = patch.facts ? Date.now() : (existing?.facts_at ?? null);
  db.prepare(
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
  ).run(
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

export function syncAlerts(db: Db, alerts: Array<{ code: string; text: string }>, now = Date.now()) {
  const open = db.prepare("SELECT id, code FROM alerts WHERE resolved_at IS NULL").all() as Array<{
    id: number;
    code: string;
  }>;
  const next = new Set(alerts.map((alert) => alert.code));
  for (const row of open) {
    if (!next.has(row.code)) db.prepare("UPDATE alerts SET resolved_at=? WHERE id=?").run(now, row.id);
  }
  const have = new Set(open.map((row) => row.code));
  const fresh: Array<{ id: number; code: string; text: string }> = [];
  for (const alert of alerts) {
    if (have.has(alert.code)) continue;
    const result = db
      .prepare("INSERT INTO alerts(code, text, created_at, pushed) VALUES(?, ?, ?, 0)")
      .run(alert.code, alert.text, now);
    fresh.push({ id: Number(result.lastInsertRowid), code: alert.code, text: alert.text });
  }
  return fresh;
}

export function markAlertPushed(db: Db, id: number) {
  db.prepare("UPDATE alerts SET pushed=1 WHERE id=?").run(id);
}

export function openAlerts(db: Db) {
  return db
    .prepare("SELECT id, code, text, created_at FROM alerts WHERE resolved_at IS NULL ORDER BY created_at DESC")
    .all();
}

export function filterOptions(db: Db) {
  const makes = db
    .prepare(
      `SELECT make, COUNT(*) AS n FROM listings WHERE status='active' AND make != ''
       GROUP BY make ORDER BY n DESC LIMIT 80`,
    )
    .all() as Array<{ make: string; n: number }>;
  const fuels = db
    .prepare(
      `SELECT fuel, COUNT(*) AS n FROM listings WHERE status='active' AND fuel IS NOT NULL
       GROUP BY fuel ORDER BY n DESC`,
    )
    .all() as Array<{ fuel: string; n: number }>;
  return { makes, fuels };
}

export function dealCosts(
  db: Db,
  id: string,
): { costs: Costs; tax: TaxModel | null; haircut: number | null; custom: boolean } | null {
  const row = db.prepare("SELECT * FROM listings WHERE id=?").get(id) as Record<string, any> | undefined;
  if (!row) return null;
  const settings = getSettings(db);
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
