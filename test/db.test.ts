import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { listDeals, upsertListings, valueListings } from "../src/server/catalog.js";
import { openDatabase } from "../src/server/db.js";

test("en billig bil värderas och syns som fynd, en ensam modell syns som ej värderad", async () => {
  const db = await openDatabase(":memory:");
  const docs: MappedListing[] = [];
  for (let i = 0; i < 8; i += 1) {
    docs.push(listing(`v${i}`, 200_000 - i * 2_000, 10_000 + i * 400));
  }
  docs.push(listing("fynd", 150_000, 11_000));
  docs.push({ ...listing("ensam", 80_000, 9_000), make: "Saab", model: "900", makeKey: "saab", modelKey: "900" });
  await upsertListings(db, docs, { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  await valueListings(db, docs.map((doc) => doc.id));
  const fynd = await listDeals(db, { view: "fynd", sort: "newest", page: 1, pageSize: 20 });
  const unvalued = await listDeals(db, { view: "unvalued", sort: "newest", page: 1, pageSize: 20 });
  assert.ok(fynd.deals.some((deal) => deal.id === "fynd" && (deal.netProfit ?? 0) >= 10_000));
  assert.ok(unvalued.deals.some((deal) => deal.id === "ensam" && deal.unvaluedReason));
  assert.equal(fynd.deals.some((deal) => deal.id === "ensam"), false);
});

function listing(id: string, price: number, mileage: number): MappedListing {
  return {
    id,
    regno: `ABC12${id.slice(-1)}`,
    heading: "Volvo V60",
    make: "Volvo",
    model: "V60",
    makeKey: "volvo",
    modelKey: "v60",
    spec: "2.0 D4 AWD",
    year: 2018,
    mileageMil: mileage,
    fuel: "Diesel",
    transmission: "Automatisk",
    drive: "awd",
    engineLiters: 2,
    engineToken: "d4",
    powerHp: 190,
    price,
    priceExVat: null,
    segment: "Privat",
    location: "Göteborg",
    orgName: null,
    url: `https://www.blocket.se/mobility/item/${id}`,
    image: null,
    publishedAt: Date.now() - 60_000,
    salesForm: 1,
  };
}
