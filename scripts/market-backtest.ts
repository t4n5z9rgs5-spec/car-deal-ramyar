/**
 * Backtest av marknadsmodellen mot den gamla Blocket-jämförelsen.
 * Kör: npx tsx scripts/market-backtest.ts <sqlite-fil eller libsql-url>
 * Läser bara. Skriver inget till databasen.
 */
import { createClient } from "@libsql/client";
import { trainMarket, valueCar, predictLog, usable, type MarketInput, type MarketModel } from "../src/server/market.js";
import { valueAgainst, type CompCar } from "../src/server/valuation.js";
import { calibrateSaleFactor, calibrateInterval, rowToMarket, MARKET_COLUMNS } from "../src/server/market-store.js";

const target = process.argv[2] ?? "file:snap.db";
const client = createClient(target.startsWith("libsql:") ? { url: target, authToken: process.env.TURSO_AUTH_TOKEN } : { url: target.startsWith("file:") ? target : `file:${target}` });
const raw = (await client.execute(`SELECT ${MARKET_COLUMNS} FROM listings`)).rows as unknown as Array<Record<string, any>>;
const ci = (await client.execute("SELECT c.regno, c.private, c.company FROM carinfo_cache c WHERE c.private IS NOT NULL OR c.company IS NOT NULL")).rows as unknown as Array<Record<string, any>>;
const rows = raw.map(rowToMarket);
const refTime = Math.max(...rows.map((r) => r.firstSeenAt ?? 0));
const ciRegnos = new Set(ci.map((c) => String(c.regno)));
const all = rows.filter(usable);
console.log(`bilar ${rows.length}, användbara ${all.length}, försvunna ${all.filter((r) => r.status === "gone").length}, Car.info-rader ${ci.length}`);

const byModel = (list: MarketInput[]) => {
  const m = new Map<string, MarketInput[]>();
  for (const r of list) {
    const k = `${r.makeKey}|${r.modelKey}`;
    (m.get(k) ?? m.set(k, []).get(k)!).push(r);
  }
  return m;
};
const toOld = (r: MarketInput): CompCar => ({
  id: r.id, regno: r.regno ?? null, price: r.price ?? 0, year: r.year, mileageMil: r.mileageMil, fuel: r.fuel,
  transmission: r.transmission, drive: r.drive, engineLiters: r.engineLiters ?? null, engineToken: r.engineToken ?? null,
  powerHp: r.powerHp, segment: r.segment,
});

// 5-delad korsvalidering, grupperad på regnr så att samma bil aldrig hamnar både i träning och test.
const K = Number(process.env.MK_FOLDS ?? 5);
const fold = (r: MarketInput) => {
  const s = r.regno || r.id;
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % K;
};
type Res = { bad: boolean; r: MarketInput; newV: number; lo: number; hi: number; conf: number; oldV: number | null; oldConf: number; private: boolean };
const results: Res[] = [];
const t0 = Date.now();
for (let k = 0; k < K; k++) {
  const train = all.filter((r) => fold(r) !== k && !(r.regno && ciRegnos.has(r.regno)));
  const test = all.filter((r) => fold(r) === k);
  const model = trainMarket(train, { refTime });
  const pools = byModel(train);
  for (const r of test) {
    const pool = pools.get(`${r.makeKey}|${r.modelKey}`) ?? [];
    const isPrivate = r.segment !== "Företag";
    // Testa mot annonsens egen säljartyp och annonsålder: hur väl förutsägs det faktiska priset?
    const v = valueCar(model, r, pool);
    const asIs = predictLog(model, r).logPrice - predictLog(model, r, { dealer: false, adAgeDays: model.adAgeRefDays, dropped: false }).logPrice;
    const scale = Math.exp(asIs);
    const old = valueAgainst(toOld(r), pool.filter((c) => c.year != null && Math.abs(c.year - r.year!) <= 1).map(toOld));
    results.push({ bad: v.flags.some((f) => /orimligt|leasing|köpes/.test(f)), r, newV: v.value * scale, lo: v.lo * scale, hi: v.hi * scale, conf: v.confidence, oldV: (old.reason && old.reason !== "Misstänkt lågt pris") || !Number.isFinite(old.blocketValue) || !(old.blocketValue! > 0) ? null : old.blocketValue, oldConf: old.confidence, private: isPrivate });
  }
  console.log(`del ${k + 1}/${K} klar (${Math.round((Date.now() - t0) / 1000)} s)`);
}

const med = (v: number[]) => { if (!v.length) return NaN; const s = [...v].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (x: number) => `${x.toFixed(1)} %`;
function report(label: string, list: Res[]) {
  const both = list.filter((x) => x.oldV != null);
  const ape = (v: number, p: number) => (Math.abs(v - p) / p) * 100;
  console.log(`\n== ${label}: ${list.length} bilar (gamla metoden gav värde för ${both.length})`);
  console.log(`  ny modell     MdAPE ${pct(med(list.map((x) => ape(x.newV, x.r.price!))))}  inom 10 %: ${pct((100 * list.filter((x) => ape(x.newV, x.r.price!) <= 10).length) / list.length)}  intervalltäckning ${pct((100 * list.filter((x) => x.r.price! >= x.lo && x.r.price! <= x.hi).length) / list.length)}`);
  console.log(`  samma bilar   ny ${pct(med(both.map((x) => ape(x.newV, x.r.price!))))} vs gammal ${pct(med(both.map((x) => ape(x.oldV!, x.r.price!))))}`);
  console.log(`  blandning 50/50 ny+gammal ${pct(med(both.map((x) => ape(Math.sqrt(x.newV * x.oldV!), x.r.price!))))}`);
  console.log(`  gammal, inom 10 %: ${pct((100 * both.filter((x) => ape(x.oldV!, x.r.price!) <= 10).length) / Math.max(1, both.length))}  (gammal täcker ${pct((100 * both.length) / Math.max(1, list.length))} av bilarna)`);
  for (const [lo, hi] of [[0, 40], [40, 55], [55, 65], [65, 70], [70, 75], [75, 80], [80, 101]]) {
    const b = list.filter((x) => x.conf >= lo && x.conf < hi);
    if (!b.length) continue;
    console.log(`   säkerhet ${lo}-${hi - 1}: n=${b.length} MdAPE ${pct(med(b.map((x) => ape(x.newV, x.r.price!))))} täckning ${pct((100 * b.filter((x) => x.r.price! >= x.lo && x.r.price! <= x.hi).length) / b.length)}`);
  }
}
const clean = results.filter((x) => !x.bad);
console.log(`bortfiltrerade som inte är riktiga säljpriser (leasing, månadspris, köpes): ${results.length - clean.length}`);
report("alla testbilar", clean);
report("privatannonser", clean.filter((x) => x.private));
report("handlarannonser", clean.filter((x) => !x.private));
report("försvunna (troligen sålda)", clean.filter((x) => x.r.status === "gone"));

// Car.info: träna utan just de bilarna och jämför privatvärdet.
const model: MarketModel = trainMarket(all.filter((r) => !(r.regno && ciRegnos.has(r.regno))), { refTime });
const pools = byModel(all);
const ciMap = new Map(ci.map((c) => [String(c.regno), c]));
const lines: Array<{ regno: string; ci: number; nu: number; gammal: number | null; conf: number }> = [];
for (const r of all) {
  if (!r.regno || !ciMap.has(r.regno)) continue;
  const c = ciMap.get(r.regno)!;
  const civ = Number(c.private ?? c.company);
  const pool = pools.get(`${r.makeKey}|${r.modelKey}`) ?? [];
  const v = valueCar(model, r, pool);
  const old = valueAgainst(toOld(r), pool.filter((x) => x.id !== r.id && x.year != null && Math.abs(x.year - r.year!) <= 1).map(toOld));
  lines.push({ regno: r.regno, ci: civ, nu: v.value, gammal: old.blocketValue, conf: v.confidence });
}
console.log(`\n== Car.info privatpris (${lines.length} bilar)`);
for (const l of lines) console.log(`  ${l.regno}: Car.info ${l.ci}  ny ${l.nu} (${pct(((l.nu - l.ci) / l.ci) * 100)}, säkerhet ${l.conf})  gammal ${l.gammal ?? "-"} (${l.gammal ? pct(((l.gammal - l.ci) / l.ci) * 100) : "-"})`);
console.log(`  median |diff| ny ${pct(med(lines.map((l) => (Math.abs(l.nu - l.ci) / l.ci) * 100)))}, gammal ${pct(med(lines.filter((l) => l.gammal).map((l) => (Math.abs(l.gammal! - l.ci) / l.ci) * 100)))}`);
console.log(`  median signerad diff ny ${pct(med(lines.map((l) => ((l.nu - l.ci) / l.ci) * 100)))}`);
const cal = calibrateSaleFactor(lines.map((l) => ({ ours: l.nu, carinfo: l.ci })));
// Lämna-en-ute: kalibrera på de andra bilarna och mät på den utelämnade, så att siffran inte är fusk.
const loo = lines.map((l, i) => {
  const f = calibrateSaleFactor(lines.filter((_, j) => j !== i).map((x) => ({ ours: x.nu, carinfo: x.ci }))).factor;
  return (Math.abs(l.nu * f - l.ci) / l.ci) * 100;
});
console.log(`  efter Car.info-kalibrering (lämna-en-ute): median |diff| ny ${pct(med(loo))}`);
console.log(`  kalibrering mot Car.info: faktor ${cal.factor.toFixed(3)} (n=${cal.n})`);
const iz = calibrateInterval(clean.map((x) => ({ price: x.r.price!, value: x.newV, lo: x.lo, hi: x.hi })), 0.8);
console.log(`  intervall: z för 80 % täckning ≈ ${iz.toFixed(2)} (nu 1.28)`);
