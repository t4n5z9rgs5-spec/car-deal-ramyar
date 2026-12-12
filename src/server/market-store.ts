import type { Db } from "./kv.js";
import { kvGet, kvSet } from "./kv.js";
import {
  calibrateZ,
  deserializeModel,
  prepareTraining,
  serializeModel,
  trainMarket,
  usable,
  segKey,
  valueCar,
  type MarketInput,
  type MarketModel,
} from "./market.js";

export const MARKET_COLUMNS = `id, regno, make_key, model_key, year, mileage_mil, fuel, transmission, facts_gearbox, drive, facts_drive,
  power_hp, facts_hp, engine_liters, facts_liters, engine_token, heading, spec, segment, location, price, published_at,
  first_seen_at, status, gone_at, price_drops`;

export function rowToMarket(row: Record<string, any>): MarketInput {
  return {
    id: String(row.id),
    regno: row.regno ?? null,
    makeKey: row.make_key ?? null,
    modelKey: row.model_key ?? null,
    year: row.year == null ? null : Number(row.year),
    mileageMil: row.mileage_mil == null ? null : Number(row.mileage_mil),
    fuel: row.fuel ?? null,
    transmission: row.facts_gearbox ?? row.transmission ?? null,
    drive: row.facts_drive ?? row.drive ?? null,
    powerHp: row.facts_hp ?? row.power_hp ?? null,
    engineLiters: row.facts_liters ?? row.engine_liters ?? null,
    engineToken: row.engine_token ?? null,
    heading: row.heading ?? null,
    spec: row.spec ?? null,
    segment: row.segment ?? null,
    location: row.location ?? null,
    price: row.price == null ? null : Number(row.price),
    publishedAt: row.published_at == null ? null : Number(row.published_at),
    firstSeenAt: row.first_seen_at == null ? null : Number(row.first_seen_at),
    status: row.status ?? null,
    goneAt: row.gone_at == null ? null : Number(row.gone_at),
    priceDrops: row.price_drops == null ? 0 : Number(row.price_drops),
  };
}

/** Faktor som flyttar vår nivå mot Car.info:s privatpris. Krympt mot 1 när det finns få jämförelser. */
export function calibrateSaleFactor(pairs: Array<{ ours: number; carinfo: number }>): { factor: number; n: number; rawMedianPct: number | null } {
  const logs = pairs.filter((p) => p.ours > 0 && p.carinfo > 0).map((p) => Math.log(p.carinfo / p.ours)).sort((a, b) => a - b);
  if (!logs.length) return { factor: 1, n: 0, rawMedianPct: null };
  const m = logs.length % 2 ? logs[(logs.length - 1) / 2] : (logs[logs.length / 2 - 1] + logs[logs.length / 2]) / 2;
  const shrunk = (m * logs.length) / (logs.length + 8);
  return { factor: Math.min(1.1, Math.max(0.8, Math.exp(shrunk))), n: logs.length, rawMedianPct: (Math.exp(m) - 1) * 100 };
}

/** z så att ungefär `target` av utfallen hamnar inom intervallet. */
export function calibrateInterval(rows: Array<{ price: number; value: number; lo: number; hi: number }>, target = 0.8): number {
  const ratios = rows
    .filter((r) => r.hi > r.value && r.value > 0)
    .map((r) => {
      const sigma = Math.log(r.hi / r.value) / 1.28;
      return Math.abs(Math.log(r.price / r.value)) / sigma;
    })
    .sort((a, b) => a - b);
  if (ratios.length < 50) return 1.28;
  return Math.min(2.6, Math.max(0.9, ratios[Math.floor(ratios.length * target)]));
}

// ---------- modellcache ----------


type CacheState = { cached: MarketModel | null; version: string | null; checkedAt: number };
const caches = new WeakMap<object, CacheState>();
const CHUNK = 400_000;

function stateFor(db: Db): CacheState {
  let state = caches.get(db);
  if (!state) {
    state = { cached: null, version: null, checkedAt: 0 };
    caches.set(db, state);
  }
  return state;
}

/** Bara för tester. */
export function resetMarketCache(db: Db) {
  caches.delete(db);
}

/**
 * Hämtar hela modellen (används av avläsningen, inte av webben). Parametrarna ligger som några få
 * stora JSON-bitar i kv, så en omträning kostar ett tiotal skrivningar i stället för en per grupp.
 * Versionen kontrolleras högst var 60:e sekund.
 */
export async function marketModel(db: Db): Promise<MarketModel | null> {
  const st = stateFor(db);
  if (st.cached && Date.now() - st.checkedAt < 60_000) return st.cached;
  st.checkedAt = Date.now();
  const meta = await kvGet(db, "market_meta");
  if (!meta) {
    st.cached = null;
    st.version = null;
    return null;
  }
  const parsed = JSON.parse(meta) as { version: string; chunks?: number };
  if (parsed.version === st.version && st.cached) return st.cached;
  const parts: string[] = [];
  const slot = (parsed as { slot?: number }).slot ?? 0;
  for (let i = 0; i < (parsed.chunks ?? 0); i++) parts.push((await kvGet(db, `market_g${slot}_${i}`)) ?? "");
  st.cached = deserializeModel(meta, parts.join(""));
  st.version = parsed.version;
  return st.cached;
}

// ---------- träning i avläsningen ----------

const TRAIN_PAGE = 4000;

export async function loadTrainingRows(db: Db, now = Date.now()): Promise<MarketInput[]> {
  const out: MarketInput[] = [];
  let after = 0;
  for (;;) {
    // Små sidor (Turso stänger långa svar) och några nya försök vid nätfel.
    let rows: Array<Record<string, any>> = [];
    for (let attempt = 0; ; attempt++) {
      try {
        rows = await db.all<Record<string, any>>(
          // NOT INDEXED: bara en sekventiell läsning av tabellen i rowid-ordning (en gång, ~138 000 rader). Med OR i WHERE valde
          // SQLite MULTI-INDEX OR över status och läste om alla aktiva rader för varje sida om 4 000 (34 sidor, flera miljoner läsningar).
          `SELECT rowid AS rid, ${MARKET_COLUMNS} FROM listings NOT INDEXED
           WHERE rowid > ? AND (status = 'active' OR (status = 'gone' AND gone_at > ?))
           ORDER BY rowid LIMIT ${TRAIN_PAGE}`,
          after,
          now - 120 * 86_400_000,
        );
        break;
      } catch (error) {
        if (attempt >= 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      }
    }
    if (!rows.length) break;
    for (const row of rows) out.push(rowToMarket(row));
    after = Number(rows[rows.length - 1].rid);
    if (rows.length < TRAIN_PAGE) break;
  }
  return out;
}

function hashFold(id: string): number {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 10;
}

function byModel(list: MarketInput[]): Map<string, MarketInput[]> {
  const map = new Map<string, MarketInput[]>();
  for (const row of list) {
    const key = `${row.makeKey}|${row.modelKey}`;
    const bucket = map.get(key);
    if (bucket) bucket.push(row);
    else map.set(key, [row]);
  }
  return map;
}

export type TrainSummary = {
  version: string;
  n: number;
  groups: number;
  holdoutN: number;
  holdoutMdape: number | null;
  holdoutCoverage: number | null;
  zInterval: number;
  saleFactor: number;
  carinfoN: number;
  carinfoMedianPct: number | null;
  ms: number;
};

/** Tränar på allt i databasen, kalibrerar intervall och Car.info-nivå, och sparar. */
export async function trainAndStore(db: Db, now = Date.now()): Promise<TrainSummary | null> {
  const started = Date.now();
  const rows = await loadTrainingRows(db, now);
  const data = prepareTraining(rows.filter(usable));
  if (data.length < 500) return null;

  // 1) Kontroll på 10 % som modellen inte ser: felmått och intervallbredd.
  const train = data.filter((row) => hashFold(row.regno || row.id) !== 0);
  const hold = data.filter((row) => hashFold(row.regno || row.id) === 0 && row.status === "active").slice(0, 4000);
  const probe = trainMarket(train, { refTime: now, passes: 2 });
  const pools = byModel(train);
  const checks: Array<{ row: MarketInput; price: number; value: number; lo: number; hi: number }> = [];
  for (const row of hold) {
    // Utan annonsens eget pris i värderingen, annars mäter kontrollen sig själv.
    const v = valueCar(probe, row, pools.get(`${row.makeKey}|${row.modelKey}`) ?? [], { useAsk: false });
    // Jämför med annonsens egen säljartyp: räkna om värdet till handlarnivå för handlarannonser.
    const scale = row.segment === "Företag" && v.value > 0 ? v.dealerValue / v.value : 1;
    checks.push({ row, price: row.price!, value: v.value * scale, lo: v.lo * scale, hi: v.hi * scale });
  }
  const zInterval = calibrateInterval(checks, 0.8);
  const apes = checks.map((c) => Math.abs(c.value - c.price) / c.price).sort((a, b) => a - b);
  // Täckningen mäts ärligt: intervallen per segment kalibreras på ena halvan och mäts på den andra.
  const calHalf = checks.filter((_, i) => i % 2 === 0);
  const testHalf = checks.filter((_, i) => i % 2 === 1);
  const zProbe = calibrateZ(calHalf, now);
  const covered = testHalf.filter((c) => insideSeg(c, zProbe[segKey(c.row, now)] ?? zProbe.all)).length;

  // 2) Slutlig modell på allt.
  const model = trainMarket(data, { refTime: now });
  model.zInterval = zInterval;
  model.zSeg = calibrateZ(checks, now);

  // 3) Car.info-kalibrering med de värderingar som redan finns. Inga nya uppslag.
  const ci = await db.all<{ regno: string; private: number | null; company: number | null }>(
    "SELECT regno, private, company FROM carinfo_cache WHERE private IS NOT NULL OR company IS NOT NULL",
  );
  const all = byModel(data);
  const byRegno = new Map<string, MarketInput>();
  for (const row of data) if (row.regno) byRegno.set(row.regno, row);
  const pairs: Array<{ ours: number; carinfo: number }> = [];
  for (const c of ci) {
    const row = byRegno.get(c.regno);
    if (!row) continue;
    const v = valueCar(model, row, all.get(`${row.makeKey}|${row.modelKey}`) ?? []);
    pairs.push({ ours: v.value, carinfo: Number(c.private ?? c.company) });
  }
  const cal = calibrateSaleFactor(pairs);
  model.saleFactor = cal.factor;
  model.saleFactorN = cal.n;

  await storeModel(db, model);
  const summary: TrainSummary = {
    version: model.version,
    n: data.length,
    groups: model.groups.size,
    holdoutN: checks.length,
    holdoutMdape: apes.length ? apes[Math.floor(apes.length / 2)] * 100 : null,
    holdoutCoverage: testHalf.length ? (covered / testHalf.length) * 100 : null,
    zInterval,
    saleFactor: cal.factor,
    carinfoN: cal.n,
    carinfoMedianPct: cal.rawMedianPct,
    ms: Date.now() - started,
  };
  await kvSet(db, "market_summary", JSON.stringify(summary));
  return summary;
}

export async function storeModel(db: Db, model: MarketModel) {
  const { meta, groups } = serializeModel(model);
  const chunks = Math.ceil(groups.length / CHUNK);
  const oldMeta = await kvGet(db, "market_meta");
  // Ny version skrivs under nya nycklar först, sedan pekas meta om. Webben läser aldrig en halv modell.
  const slot = oldMeta && (JSON.parse(oldMeta) as { slot?: number }).slot === 1 ? 0 : 1;
  for (let i = 0; i < chunks; i++) {
    await kvSet(db, `market_g${slot}_${i}`, groups.slice(i * CHUNK, (i + 1) * CHUNK));
  }
  const metaObj = { ...JSON.parse(meta), chunks, slot };
  await kvSet(db, "market_meta", JSON.stringify(metaObj));
  const oldSlot = slot === 1 ? 0 : 1;
  await db.run("DELETE FROM kv WHERE key LIKE ?", `market_g${oldSlot}_%`);
  const st = stateFor(db);
  st.cached = model;
  st.version = model.version;
  st.checkedAt = Date.now();
}

function insideSeg(c: { price: number; value: number; lo: number; hi: number }, z: number): boolean {
  const sigma = Math.log(c.hi / c.value) / 1.28;
  return Math.abs(Math.log(c.price / c.value)) <= z * sigma;
}
