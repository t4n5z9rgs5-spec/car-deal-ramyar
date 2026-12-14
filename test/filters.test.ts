import assert from "node:assert/strict";
import test from "node:test";
import { activeChips, clearedFilter, DEFAULT_FILTER, filterToParams, parseFilter } from "../src/shared/filters.js";
import type { MappedListing } from "../src/server/blocket.js";
import { upsertListings } from "../src/server/catalog.js";
import { openDatabase } from "../src/server/db.js";
import { buildDealQuery, getFacets, queryDeals, PAGE_SIZE } from "../src/server/deals-query.js";
import type { Db } from "../src/server/kv.js";

const ctx = { threshold: 10_000, minConfidence: 70 };
const parse = (query: string) => parseFilter(new URLSearchParams(query));

test("tom frågesträng ger standardfilter och serialiseras tillbaka till tomt", () => {
  const filter = parse("");
  assert.deepEqual(filter, DEFAULT_FILTER);
  assert.equal(filterToParams(filter).toString(), "");
});

test("filter går runt via URL utan att tappa något, även bränsle med komma i namnet", () => {
  const original = parse(
    "sort=mileage&minProfit=20000&mileMax=20000&mileMin=500&yearMin=2015&priceMax=250000&make=volvo&make=bmw&model=audi~a6&fuel=Etanol%20(FFV%2C%20E85)&fuel=Diesel&gearbox=Automatisk&drive=awd&loc=Malm%C3%B6&seller=Privat&minConf=80&sure=1&noLeasing=1&noDefect=1&view=all",
  );
  assert.equal(original.fuels[0], "Etanol (FFV, E85)");
  const again = parseFilter(filterToParams(original));
  assert.deepEqual(again, original);
  assert.equal(again.sort, "mileage");
  assert.equal(again.mileMax, 20_000);
  assert.equal(again.seller, "Privat");
  assert.equal(again.locations[0], "Malmö");
});

test("trasiga värden tolkas säkert", () => {
  const filter = parse("sort=drop table&view=x&minProfit=abc&mileMax=-5&priceMax=1e99&seller=Alla&minConf=500&model=nodivider&q=%25%25");
  assert.equal(filter.sort, "profit");
  assert.equal(filter.view, "fynd");
  assert.equal(filter.minProfit, null);
  assert.equal(filter.mileMax, 0);
  assert.equal(filter.priceMax, 100_000_000);
  assert.equal(filter.seller, "");
  assert.equal(filter.minConf, 100);
  assert.deepEqual(filter.models, []);
});

test("byggaren: fynd använder inställningens gräns tills du väljer en egen", () => {
  const a = buildDealQuery(DEFAULT_FILTER, ctx);
  assert.match(a.where, /net_profit >= \?/);
  assert.deepEqual(a.args, [10_000, 70], "gräns och säkerhet från inställningarna");
  const b = buildDealQuery({ ...DEFAULT_FILTER, minProfit: 30_000 }, ctx);
  assert.deepEqual(b.args, [30_000, 70]);
});

test("byggaren: alla filter blir bundna argument, aldrig text i SQL", () => {
  const evil = "x'; DROP TABLE listings; --";
  const q = buildDealQuery({
    ...DEFAULT_FILTER, view: "all", q: evil, mileMin: 100, mileMax: 20_000, yearMin: 2015, yearMax: 2022, priceMin: 50_000, priceMax: 300_000,
    makes: ["volvo"], models: ["bmw~320d"], fuels: [evil], gearboxes: ["Automatisk"], drives: ["awd"], locations: ["Malmö"],
    seller: "Privat", minConf: 60, sureOnly: true, hideLeasing: true, hideDefect: true, minProfit: 15_000,
  }, ctx);
  assert.ok(!q.where.includes("DROP"));
  assert.ok(!q.where.includes(evil));
  const marks = (q.where.match(/\?/g) ?? []).length;
  assert.equal(marks, q.args.length);
  assert.ok(q.args.includes(evil));
  assert.match(q.where, /mileage_mil >= \?/);
  assert.match(q.where, /mileage_mil <= \?/);
  assert.match(q.where, /make_key IN \(\?\) OR \(make_key = \? AND model_key = \?\)/);
  assert.match(q.where, /NOT LIKE '%leasing eller övertagande%'/);
  assert.match(q.where, /NOT LIKE '%fel eller skada%'/);
});

test("byggaren: sorteringar", () => {
  const order = (sort: any) => buildDealQuery({ ...DEFAULT_FILTER, sort }, ctx).order;
  assert.match(order("profit"), /^net_profit DESC/);
  assert.match(order("margin"), /^margin_pct DESC/);
  assert.match(order("newest"), /^published_at DESC/);
  assert.match(order("price"), /^price ASC/);
  assert.match(order("mileage"), /^mileage_mil ASC/);
  assert.match(order("year"), /^year DESC/);
  assert.match(order("confidence"), /^confidence DESC/);
  assert.match(buildDealQuery({ ...DEFAULT_FILTER, sort: "mileage" }, ctx).where, /mileage_mil IS NOT NULL/);
});

test("chips visar aktiva filter och kan rensas ett i taget", () => {
  const filter = parse("minProfit=20000&mileMax=20000&make=volvo&noLeasing=1");
  const chips = activeChips(filter);
  assert.deepEqual(chips.map((chip) => chip.label.replace(/\s/g, " ")), ["Vinst ≥ 20 000 kr", "Max 20 000 mil", "volvo", "Utan leasing"]);
  const without = chips[1].clear(filter);
  assert.equal(without.mileMax, null);
  assert.equal(without.minProfit, 20_000);
  const cleared = clearedFilter({ ...filter, sort: "price", view: "all" });
  assert.equal(cleared.sort, "price");
  assert.equal(cleared.view, "all");
  assert.equal(activeChips(cleared).length, 0);
});

// ---------- mot en riktig (minnes)databas ----------

type Spec = Partial<MappedListing> & { id: string };

function car(spec: Spec): MappedListing {
  return {
    regno: null, heading: "Volvo V60", make: "Volvo", model: "V60", makeKey: "volvo", modelKey: "v60", spec: "2.0", year: 2018,
    mileageMil: 10_000, fuel: "Diesel", transmission: "Automatisk", drive: "awd", engineLiters: 2, engineToken: "d4", powerHp: 190,
    price: 150_000, priceExVat: null, segment: "Privat", location: "Göteborg", orgName: null, url: `https://www.blocket.se/item/${spec.id}`,
    image: null, publishedAt: Date.now() - 60_000, salesForm: 1, ...spec,
  } as MappedListing;
}

async function seed(): Promise<Db> {
  const db = await openDatabase(":memory:");
  const specs: Spec[] = [
    { id: "a", mileageMil: 5_000, price: 150_000, year: 2021 },
    { id: "b", mileageMil: 15_000, price: 120_000, year: 2019 },
    { id: "c", mileageMil: 25_000, price: 90_000, year: 2016 },
    { id: "d", make: "BMW", makeKey: "bmw", model: "320d", modelKey: "320d", heading: "BMW 320d", mileageMil: 8_000, price: 200_000, fuel: "Bensin", segment: "Företag", location: "Malmö", year: 2020 },
    { id: "e", make: "Audi", makeKey: "audi", model: "A6", modelKey: "a6", heading: "Audi A6", mileageMil: null, price: 180_000, transmission: "Manuell", drive: "fwd", year: 2017 },
    { id: "f", mileageMil: 9_000, price: 100_000, year: 2018 },
    { id: "g", mileageMil: 7_000, price: 110_000, year: 2018 },
    { id: "h", make: "Fiat", makeKey: "fiat", model: "500", modelKey: "500", heading: "Fiat 500", mileageMil: 4_000, price: 70_000, year: 2019 },
    { id: "i", make: "Fiat", makeKey: "fiat", model: "Panda", modelKey: "panda", heading: "Fiat Panda", mileageMil: 4_500, price: 60_000, year: 2019 },
  ];
  await upsertListings(db, specs.map(car), { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  const set = async (id: string, v: Record<string, unknown>) => {
    const keys = Object.keys(v);
    await db.run(`UPDATE listings SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...(keys.map((k) => v[k]) as any[]), id);
  };
  const valued = { needs_value: 0, unvalued_reason: null };
  await set("a", { ...valued, net_profit: 40_000, margin_pct: 20, confidence: 90, market_lo: 170_000, p25: 160_000, market_flags: "[]" });
  await set("b", { ...valued, net_profit: 25_000, margin_pct: 15, confidence: 75, market_lo: 130_000, market_flags: "[]" });
  await set("c", { ...valued, net_profit: 12_000, margin_pct: 12, confidence: 72, market_lo: 80_000, market_flags: "[]" });
  await set("d", { ...valued, net_profit: 55_000, margin_pct: 22, confidence: 71, market_lo: 190_000, market_flags: "[]" });
  await set("e", { ...valued, net_profit: 18_000, margin_pct: 9, confidence: 80, market_lo: 200_000, market_flags: "[]" });
  await set("f", { needs_value: 0, unvalued_reason: "Misstänkt lågt pris", net_profit: 70_000, confidence: 30 });
  await set("h", { ...valued, net_profit: 11_000, margin_pct: 10, confidence: 75, market_lo: 90_000, market_flags: "[\"leasing eller övertagande\"]" });
  await set("i", { ...valued, net_profit: 13_000, margin_pct: 11, confidence: 75, market_lo: 80_000, market_flags: "[\"annonsen nämner fel eller skada\"]" });
  await set("g", { needs_value: 0, unvalued_reason: null, net_profit: 5_000, confidence: 85, market_lo: 130_000, market_flags: "[]" });
  return db;
}

const ids = async (db: Db, filter: Partial<typeof DEFAULT_FILTER>) => (await queryDeals(db, { ...DEFAULT_FILTER, ...filter }, 1)).deals.map((d) => d.id);

test("standard: fynd över gränsen, högst vinst först, ovärderade och för låg vinst utesluts", async () => {
  const db = await seed();
  assert.deepEqual(await ids(db, {}), ["d", "a", "b", "e", "c"], "leasing (h) och fel/skada (i) är aldrig säkra fynd");
  assert.deepEqual((await ids(db, { view: "osakra" })).sort(), ["h", "i"]);
});

test("minsta vinst och miltal filtreras i databasen", async () => {
  const db = await seed();
  assert.deepEqual(await ids(db, { minProfit: 20_000 }), ["d", "a", "b"]);
  assert.deepEqual(await ids(db, { mileMax: 20_000 }), ["d", "a", "b"]);
  assert.deepEqual(await ids(db, { mileMin: 6_000, mileMax: 20_000 }), ["d", "b"]);
  // okänt miltal (bil e) döljs när man filtrerar på miltal
  assert.ok(!(await ids(db, { mileMax: 99_999 })).includes("e"));
});

test("märke, modell, bränsle, växellåda, drivning, ort och säljare", async () => {
  const db = await seed();
  assert.deepEqual(await ids(db, { makes: ["bmw"] }), ["d"]);
  assert.deepEqual(await ids(db, { makes: ["audi"], models: ["bmw~320d"] }).then((x) => x.sort()), ["d", "e"]);
  assert.deepEqual((await ids(db, { models: ["volvo~v60"] })).sort(), ["a", "b", "c"]);
  assert.deepEqual(await ids(db, { fuels: ["Bensin"] }), ["d"]);
  assert.deepEqual(await ids(db, { gearboxes: ["Manuell"] }), ["e"]);
  assert.deepEqual(await ids(db, { drives: ["fwd"] }), ["e"]);
  assert.deepEqual(await ids(db, { locations: ["Malmö"] }), ["d"]);
  assert.deepEqual(await ids(db, { seller: "Företag" }), ["d"]);
});

test("år, pris, säkerhet, säkra fynd, leasing och skada", async () => {
  const db = await seed();
  assert.deepEqual((await ids(db, { yearMin: 2019 })).sort(), ["a", "b", "d"]);
  assert.deepEqual((await ids(db, { priceMax: 150_000 })).sort(), ["a", "b", "c"]);
  assert.deepEqual((await ids(db, { minConf: 75 })).sort(), ["a", "b", "e"]);
  // säkra: confidence >= 70, pris under marknadens låga, vinst > 0. Bil g har för låg vinst för fynd men syns i "alla".
  assert.deepEqual((await ids(db, { sureOnly: true })).sort(), ["a", "b", "e"]);
  assert.ok((await ids(db, { view: "all", sureOnly: true })).includes("g"));
  assert.ok((await ids(db, { view: "all" })).includes("h"));
  assert.ok(!(await ids(db, { view: "all", hideLeasing: true })).includes("h"));
  assert.ok(!(await ids(db, { view: "all", hideDefect: true })).includes("i"));
  assert.equal((await ids(db, { view: "all", hideLeasing: true, hideDefect: true })).length, 7);
});

test("sorteringar ger rätt ordning", async () => {
  const db = await seed();
  assert.deepEqual(await ids(db, { sort: "price" }), ["c", "b", "a", "e", "d"]);
  assert.deepEqual(await ids(db, { sort: "mileage" }), ["a", "d", "b", "c"]); // e saknar miltal
  assert.deepEqual(await ids(db, { sort: "year" }), ["a", "d", "b", "e", "c"]);
  assert.deepEqual(await ids(db, { sort: "confidence" }), ["a", "e", "b", "c", "d"]);
  assert.deepEqual(await ids(db, { sort: "margin" }), ["d", "a", "b", "c", "e"]);
});

test("osäkra: över gränsen men under säkerhetskravet", async () => {
  const db = await seed();
  await db.run("UPDATE listings SET confidence = 40 WHERE id = 'b'");
  assert.deepEqual((await ids(db, { view: "osakra" })).sort(), ["b", "h", "i"]);
  assert.ok(!(await ids(db, {})).includes("b"));
});

test("vyerna ovärderade och alla", async () => {
  const db = await seed();
  assert.deepEqual(await ids(db, { view: "unvalued" }), ["f"]);
  assert.equal((await ids(db, { view: "all" })).length, 9);
  assert.equal((await queryDeals(db, { ...DEFAULT_FILTER, view: "all" }, 1)).total, 9);
});

test("sidindelning över hela databasen, inte bara första sidan", async () => {
  const db = await openDatabase(":memory:");
  const specs: Spec[] = Array.from({ length: PAGE_SIZE * 2 + 5 }, (_, i) => ({ id: `p${String(i).padStart(3, "0")}`, price: 100_000 + i }));
  await upsertListings(db, specs.map(car), { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  await db.run("UPDATE listings SET needs_value = 0, unvalued_reason = NULL, net_profit = 20000, confidence = 80");
  const first = await queryDeals(db, DEFAULT_FILTER, 1);
  const second = await queryDeals(db, DEFAULT_FILTER, 2);
  const third = await queryDeals(db, DEFAULT_FILTER, 3);
  assert.equal(first.deals.length, PAGE_SIZE);
  assert.equal(first.hasMore, true);
  assert.equal(first.total, PAGE_SIZE * 2 + 5);
  assert.equal(second.total, null);
  assert.equal(third.deals.length, 5);
  assert.equal(third.hasMore, false);
  const all = [...first.deals, ...second.deals, ...third.deals].map((d) => d.id);
  assert.equal(new Set(all).size, all.length);
});

test("facetter räknar märken, modeller och bränslen", async () => {
  const db = await seed();
  const facets = await getFacets(db);
  const volvo = facets.makes.find((make) => make.key === "volvo")!;
  assert.equal(volvo.n, 5);
  assert.equal(volvo.models[0].key, "v60");
  assert.equal(facets.makes.length, 4);
  assert.equal(facets.fuels.find((f) => f.value === "Diesel")?.n, 8);
  assert.equal(facets.gearboxes.find((f) => f.value === "Manuell")?.n, 1);
  assert.equal(facets.drives.find((f) => f.value === "fwd")?.n, 1);
  assert.ok(facets.locations.some((l) => l.value === "Malmö"));
  // andra anropet kommer från cachen
  assert.equal((await getFacets(db)).at, facets.at);
});

test("notiser skickas inte för leasing eller annonser med fel och skada, även när säkerheten är hög", async () => {
  const { notifyReady } = await import("../src/server/catalog.js");
  const { kvSet } = await import("../src/server/kv.js");
  const db = await seed();
  await kvSet(db, "notify_after", String(Date.now() - 3_600_000));
  await db.run("UPDATE listings SET first_seen_at = ?, published_at = ?, notified_at = NULL, confidence = 90, net_profit = 30000, price = 100000, market_lo = 150000", Date.now(), Date.now());
  const all = (await notifyReady(db)).map((row: any) => row.id);
  assert.ok(all.includes("a"));
  assert.ok(!all.includes("h"), "leasing");
  assert.ok(!all.includes("i"), "fel eller skada");
});

test("Nyast och Alla i vinstordning går via index utan cache, så nya annonser syns direkt; smala eller dyra frågor cachas", async () => {
  const { isWideQuery, newestEarlyStop } = await import("../src/server/deals-query.js");
  const ctx = { threshold: 10_000, minConfidence: 70 };
  const f = (query: string) => parseFilter(new URLSearchParams(query));
  assert.equal(newestEarlyStop(f("view=all&sort=newest"), ctx), true);
  assert.equal(isWideQuery(f("view=all&sort=newest"), ctx), false);
  assert.equal(isWideQuery(f("view=all&sort=profit"), ctx), false);
  assert.equal(isWideQuery(f("view=all&sort=price"), ctx), true);
  assert.equal(isWideQuery(f("view=all&sort=newest&fuel=Diesel"), ctx), true);
  assert.equal(isWideQuery(f("sort=newest&minProfit=2000"), ctx), false);
  assert.equal(isWideQuery(f("sort=newest"), ctx), false);
});
