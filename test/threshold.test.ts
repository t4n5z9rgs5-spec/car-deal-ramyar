import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { listDeals, notifyReady, upsertListings, valueMany } from "../src/server/catalog.js";
import { openDatabase, getSettings, kvSet, saveSettings } from "../src/server/db.js";
import { cleanThreshold } from "../src/shared/types.js";

function car(id: string, price: number, mileage: number): MappedListing {
  return {
    id, regno: null, heading: "Volvo V60", make: "Volvo", model: "V60", makeKey: "volvo", modelKey: "v60", spec: "2.0 D4",
    year: 2018, mileageMil: mileage, fuel: "Diesel", transmission: "Automatisk", drive: "awd", engineLiters: 2,
    engineToken: "d4", powerHp: 190, price, priceExVat: null, segment: "Privat", location: "Göteborg", orgName: null,
    url: `https://x/${id}`, image: null, publishedAt: Date.now() - 60_000, salesForm: 1,
  };
}

test("minsta vinst valideras: heltal 0–1 000 000, skräp behåller gamla värdet", () => {
  assert.equal(cleanThreshold("25 000", 10_000), 25_000);
  assert.equal(cleanThreshold(7500.4, 10_000), 7_500);
  assert.equal(cleanThreshold(-5, 10_000), 0);
  assert.equal(cleanThreshold(9_999_999, 10_000), 1_000_000);
  assert.equal(cleanThreshold("abc", 10_000), 10_000);
  assert.equal(cleanThreshold(undefined, 12_000), 12_000);
  assert.equal(cleanThreshold("", 12_000), 12_000);
});

test("en ny gräns i databasen styr både fyndlistan och notisurvalet vid nästa varv", async () => {
  const db = await openDatabase(":memory:");
  const docs = Array.from({ length: 12 }, (_, i) => car(`m${i}`, 200_000 - i * 1_500, 10_000 + i * 300));
  docs.push(car("fynd", 150_000, 11_000));
  await upsertListings(db, docs, { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  await valueMany(db, docs.map((doc) => doc.id));
  await kvSet(db, "notify_after", String(Date.now() - 3_600_000));

  const low = await getSettings(db);
  assert.equal(low.profitThreshold, 10_000);
  const before = await listDeals(db, { view: "fynd", sort: "newest", page: 1, pageSize: 50 });
  const notifyBefore = await notifyReady(db);
  assert.ok(before.deals.some((deal) => deal.id === "fynd"));
  assert.ok(notifyBefore.some((row) => row.id === "fynd"));

  await saveSettings(db, { ...low, profitThreshold: 900_000 });
  const after = await listDeals(db, { view: "fynd", sort: "newest", page: 1, pageSize: 50 });
  assert.equal(after.deals.length, 0);
  assert.equal((await notifyReady(db)).length, 0);

  await saveSettings(db, { ...low, profitThreshold: 0 });
  const zero = await listDeals(db, { view: "fynd", sort: "newest", page: 1, pageSize: 50 });
  assert.ok(zero.deals.length >= before.deals.length);
});
