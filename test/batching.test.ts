import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { planUpsert, queueCarinfoCandidates, upsertListings, valueMany, valueSlice } from "../src/server/catalog.js";
import { openDatabase } from "../src/server/db.js";

const MODELS = ["v60", "v70", "xc60"];

function car(id: string, model: string, price: number, mileage: number, regno: string | null = null): MappedListing {
  return {
    id,
    regno,
    heading: `Volvo ${model}`,
    make: "Volvo",
    model: model.toUpperCase(),
    makeKey: "volvo",
    modelKey: model,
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

function counted<T extends object>(db: T) {
  const calls = { n: 0 };
  for (const name of ["get", "all", "run", "batch"] as const) {
    const original = (db as any)[name].bind(db);
    (db as any)[name] = (...args: unknown[]) => {
      calls.n += 1;
      return original(...args);
    };
  }
  return calls;
}

function fleet(prefix: string) {
  const docs: MappedListing[] = [];
  for (const model of MODELS) {
    for (let i = 0; i < 20; i += 1) docs.push(car(`${prefix}-${model}-${i}`, model, 200_000 - i * 1_500, 10_000 + i * 300));
  }
  return docs;
}

test("värdering av 60 bilar i 3 modeller tar en handfull databasanrop, inte ett par hundra", async () => {
  const db = await openDatabase(":memory:");
  const docs = fleet("a");
  await upsertListings(db, docs, { origin: "sweep", sweepId: 1, sliceKey: "s", now: Date.now() });
  const calls = counted(db);
  await valueMany(db, docs.map((doc) => doc.id));
  // inställningar 1 + bilar 1 + två poolfrågor per modell (aktiva + nyss sålda, så att indexet används) 6 + en gemensam skrivning 1
  assert.ok(calls.n <= 11, `för många anrop: ${calls.n}`);
  const valued = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE needs_value = 0 AND valued_at IS NOT NULL");
  assert.equal(valued?.n, 60);
  const priced = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE comp_count >= 1");
  assert.ok((priced?.n ?? 0) >= 55);
});

test("en sidas skrivningar planeras utan att skriva och går att slå ihop med pekaren i ett anrop", async () => {
  const db = await openDatabase(":memory:");
  const docs = fleet("b").slice(0, 50);
  const plan = await planUpsert(db, docs, { origin: "sweep", sweepId: 1, sliceKey: "s", now: Date.now() });
  const before = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings");
  assert.equal(before?.n, 0);
  assert.equal(plan.touched.length, 50);
  const calls = counted(db);
  await db.batch([...plan.statements, { sql: "INSERT INTO kv(key, value) VALUES(?, ?)", args: ["pekare", "7"] }]);
  assert.equal(calls.n, 1);
  const after = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings");
  assert.equal(after?.n, 50);
  const again = await planUpsert(db, docs, { origin: "sweep", sweepId: 1, sliceKey: "s", now: Date.now() });
  assert.equal(again.statements.length, 0);
});

test("färdig skiva värderar sina modeller och tar om de som var för få förut", async () => {
  const db = await openDatabase(":memory:");
  const first = fleet("c").slice(0, 3);
  await upsertListings(db, first, { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  await valueMany(db, first.map((doc) => doc.id));
  const thin = await db.get<{ unvalued_reason: string | null }>("SELECT unvalued_reason FROM listings WHERE id = ?", first[0].id);
  assert.ok(thin?.unvalued_reason?.startsWith("För få"));
  const all = fleet("c").filter((doc) => doc.modelKey === "v60");
  await upsertListings(db, all, { origin: "sweep", sweepId: 5, sliceKey: "volvo-v60", now: Date.now() });
  const n = await valueSlice(db, 5, "volvo-v60");
  assert.ok(n >= 20);
  const row = await db.get<{ unvalued_reason: string | null; needs_value: number }>(
    "SELECT unvalued_reason, needs_value FROM listings WHERE id = ?",
    first[0].id,
  );
  assert.equal(row?.needs_value, 0);
  assert.equal(row?.unvalued_reason, null);
});

test("Car.info-kön fylls i ett anrop med nya bilar som har vinst, oavsett om de kom från svep eller avläsning", async () => {
  const db = await openDatabase(":memory:");
  const docs = fleet("d");
  docs.push(car("fynd-1", "v60", 120_000, 11_000, "FYN001"));
  docs.push(car("fynd-2", "v60", 125_000, 11_500, "FYN002"));
  await upsertListings(db, docs, { origin: "sweep", sweepId: 1, sliceKey: "volvo-v60", now: Date.now() });
  await valueMany(db, docs.map((doc) => doc.id));
  const queued = await queueCarinfoCandidates(db);
  assert.ok(queued >= 1);
  const rows = await db.all<{ regno: string }>("SELECT regno FROM carinfo_queue");
  assert.ok(rows.every((row) => row.regno.startsWith("FYN")));
  assert.equal(await queueCarinfoCandidates(db), 0);
});

test("jämförelsepoolen läses via modellindexet, inte genom att läsa alla aktiva bilar", async () => {
  const db = await openDatabase(":memory:");
  const plan = (await db.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN SELECT id FROM listings WHERE status = 'active' AND make_key = 'volvo' AND model_key = 'v40'
     AND price >= 2500 AND year BETWEEN 2010 AND 2018`,
  )).map((r) => r.detail).join(" ");
  assert.match(plan, /ix_pool/);
  const gone = (await db.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN SELECT id FROM listings WHERE status = 'gone' AND make_key = 'volvo' AND model_key = 'v40'
     AND price >= 2500 AND year BETWEEN 2010 AND 2018 AND gone_at > 1`,
  )).map((r) => r.detail).join(" ");
  assert.match(gone, /ix_pool/);
});
