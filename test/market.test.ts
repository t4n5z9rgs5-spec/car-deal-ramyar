import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { compsFor, notifyReady, upsertListings, valueMany } from "../src/server/catalog.js";
import { kvSet, openDatabase } from "../src/server/db.js";
import { SUSPICIOUS_FLAG, deserializeModel, serializeModel, trainMarket, valueCar, type MarketInput } from "../src/server/market.js";
import { calibrateSaleFactor, marketModel, resetMarketCache, storeModel } from "../src/server/market-store.js";

const NOW = Date.UTC(2026, 11, 10);

/** Syntetisk marknad: pris = bas * 0.88^ålder * miltalsfaktor, handlare 6 % dyrare, brus 5 %. */
function synth(n: number, seed = 1): MarketInput[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const models: Array<[string, string, number, string]> = [
    ["volvo", "v60", 420_000, "Diesel"],
    ["volvo", "xc60", 560_000, "Plug-in Bensin"],
    ["vw", "golf", 300_000, "Bensin"],
  ];
  const out: MarketInput[] = [];
  for (let i = 0; i < n; i++) {
    const [make, model, base, fuel] = models[i % models.length];
    const year = 2012 + Math.floor(rnd() * 14);
    const age = 2026 - year;
    const mil = Math.round(age * 1400 * (0.5 + rnd()));
    const dealer = rnd() < 0.6;
    const price = Math.round(base * 0.88 ** age * Math.exp(-0.18 * Math.log(1 + mil / 1000)) * (dealer ? 1.06 : 1) * Math.exp((rnd() - 0.5) * 0.1));
    out.push({
      id: `s${seed}-${i}`, regno: `ABC${seed}${i}`, makeKey: make, modelKey: model, year, mileageMil: mil, fuel,
      transmission: "Automatisk", drive: null, powerHp: null, heading: `${make} ${model}`, spec: "Kombi", segment: dealer ? "Företag" : "Privat",
      location: "Örebro", price, publishedAt: NOW - 5 * 86_400_000, firstSeenAt: NOW - 5 * 86_400_000, status: "active",
    });
  }
  return out;
}

test("marknadsmodellen träffar den syntetiska marknaden och intervallet täcker sanningen", () => {
  const data = synth(1500);
  const model = trainMarket(data, { refTime: NOW });
  const target: MarketInput = { ...data[0], id: "t", regno: "TGT1", year: 2019, mileageMil: 9000, segment: "Privat", price: 150_000 };
  const truth = 420_000 * 0.88 ** 7 * Math.exp(-0.18 * Math.log(1 + 9000 / 1000));
  const v = valueCar(model, target, data.filter((row) => row.modelKey === "v60"));
  const err = Math.abs(v.value - truth) / truth;
  assert.ok(err < 0.06, `fel ${(err * 100).toFixed(1)} %`);
  assert.ok(v.lo < truth && v.hi > truth, "intervallet ska täcka sanningen");
  assert.ok(v.confidence >= 60, `säkerhet ${v.confidence}`);
  assert.ok(v.dealerValue > v.value, "handlarpriset ska vara högre än privat");
  assert.ok(v.comps.length >= 5);
});

test("ett månadspris eller en leasingannons blir misstänkt och får låg säkerhet", () => {
  const data = synth(900, 3);
  const model = trainMarket(data, { refTime: NOW });
  const v = valueCar(model, { ...data[1], id: "lease", regno: "LEA1", year: 2025, mileageMil: 900, price: 5_900, spec: "Leasingövertag 5 900 kr/mån" }, data);
  assert.ok(v.flags.includes(SUSPICIOUS_FLAG));
  assert.ok(v.confidence <= 20);
});

test("modellen sparas och läses tillbaka med samma värden", async () => {
  const data = synth(600, 5);
  const model = trainMarket(data, { refTime: NOW });
  const { meta, groups } = serializeModel(model);
  const back = deserializeModel(meta, groups);
  const a = valueCar(model, data[2], data).value;
  const b = valueCar(back, data[2], data).value;
  assert.ok(Math.abs(a - b) / a < 0.001);
  const db = await openDatabase(":memory:");
  await storeModel(db, model);
  resetMarketCache(db);
  const loaded = await marketModel(db);
  assert.ok(loaded);
  assert.equal(loaded!.groups.size, model.groups.size);
});

test("Car.info-kalibreringen krymps mot 1 när underlaget är litet", () => {
  assert.equal(calibrateSaleFactor([]).factor, 1);
  const few = calibrateSaleFactor([{ ours: 100, carinfo: 80 }]);
  assert.ok(few.factor > 0.95 && few.factor < 1);
  const many = calibrateSaleFactor(Array.from({ length: 60 }, () => ({ ours: 100, carinfo: 90 })));
  assert.ok(many.factor < 0.93 && many.factor > 0.89);
});

function car(id: string, price: number, mileage: number, year = 2018): MappedListing {
  return {
    id, regno: `R${id}`, heading: "Volvo V60", make: "Volvo", model: "V60", makeKey: "volvo", modelKey: "v60", spec: "D4 Kombi",
    year, mileageMil: mileage, fuel: "Diesel", transmission: "Automatisk", drive: "awd", engineLiters: 2,
    engineToken: "d4", powerHp: 190, price, priceExVat: null, segment: "Privat", location: "Göteborg", orgName: null,
    url: `https://x/${id}`, image: null, publishedAt: Date.now() - 60_000, salesForm: 1,
  };
}

test("med tränad modell: säkert fynd ger notis, ett osäkert fynd syns men ger ingen notis", async () => {
  const db = await openDatabase(":memory:");
  let s = 7;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const docs: MappedListing[] = [];
  for (let i = 0; i < 600; i++) {
    const year = 2014 + (i % 10);
    const mil = Math.round((2026 - year) * 1400 * (0.6 + rnd() * 0.8));
    const price = Math.round(420_000 * 0.88 ** (2026 - year) * Math.exp(-0.18 * Math.log(1 + mil / 1000)) * Math.exp((rnd() - 0.5) * 0.06));
    docs.push(car(`m${i}`, price, mil, year));
  }
  const fair = Math.round(420_000 * 0.88 ** 8 * Math.exp(-0.18 * Math.log(1 + 11000 / 1000)));
  docs.push(car("fynd", Math.round(fair * 0.7), 11_000, 2018));
  docs.push(car("litet", Math.round(fair * 0.96), 11_000, 2018));
  await upsertListings(db, docs, { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  const { trainAndStore } = await import("../src/server/market-store.js");
  const summary = await trainAndStore(db);
  assert.ok(summary && summary.n >= 600);
  await valueMany(db, docs.map((doc) => doc.id));
  await kvSet(db, "notify_after", String(Date.now() - 3_600_000));
  const ready = await notifyReady(db);
  assert.ok(ready.some((row) => row.id === "fynd"), "det tydliga fyndet ska ge notis");
  assert.ok(!ready.some((row) => row.id === "litet"), "4 % under värdet ska inte ge notis");
  const detail = await compsFor(db, "fynd", 80);
  assert.ok(detail?.market && detail.market.value > 0 && detail.market.lo < detail.market.value);
  assert.ok(detail!.comps.length >= 5 && detail!.comps[0].heading);
});
