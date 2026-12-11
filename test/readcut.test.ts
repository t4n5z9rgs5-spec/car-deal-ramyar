import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { coverageSnapshot, delayStats, notifyReady, upsertListings, valueMany } from "../src/server/catalog.js";
import { openDatabase, kvSet } from "../src/server/db.js";
import { resetSweepPolicy, sweepIntervalMs } from "../src/server/jobs.js";

function car(id: string, price: number, mileage: number, model = "v60"): MappedListing {
  return {
    id, regno: null, heading: "Volvo V60", make: "Volvo", model: model.toUpperCase(), makeKey: "volvo", modelKey: model, spec: "2.0 D4",
    year: 2018, mileageMil: mileage, fuel: "Diesel", transmission: "Automatisk", drive: "awd", engineLiters: 2,
    engineToken: "d4", powerHp: 190, price, priceExVat: null, segment: "Privat", location: "Göteborg", orgName: null,
    url: `https://x/${id}`, image: null, publishedAt: Date.now() - 60_000, salesForm: 1,
  };
}

test("svepets intervall: pausat före återupptagningsdatum, kv-nyckel styr, nödsvep vid tappad kontakt", async () => {
  const db = await openDatabase(":memory:");
  const saved = process.env.SWEEP_RESUME_AT;
  try {
    const now = Date.parse("2026-12-12T08:00:00+01:00");
    process.env.SWEEP_RESUME_AT = "2027-01-01T00:00:00+01:00";
    resetSweepPolicy();
    assert.equal(await sweepIntervalMs(db, now), Infinity);
    assert.equal(await sweepIntervalMs(db, Date.parse("2027-01-02T00:00:00+01:00")), 24 * 3600_000);
    await kvSet(db, "sweep_interval_hours", "168");
    resetSweepPolicy();
    assert.equal(await sweepIntervalMs(db, now), 168 * 3600_000);
    await kvSet(db, "sweep_interval_hours", "0");
    resetSweepPolicy();
    assert.equal(await sweepIntervalMs(db, now), Infinity);
    await kvSet(db, "incremental_cap", "1");
    resetSweepPolicy();
    assert.equal(await sweepIntervalMs(db, now), 48 * 3600_000);
  } finally {
    if (saved === undefined) delete process.env.SWEEP_RESUME_AT;
    else process.env.SWEEP_RESUME_AT = saved;
    resetSweepPolicy();
  }
});

test("notiskontroll med id prövar bara de bilarna", async () => {
  const db = await openDatabase(":memory:");
  const docs = Array.from({ length: 12 }, (_, i) => car(`m${i}`, 200_000 - i * 1_500, 10_000 + i * 300));
  docs.push(car("fynd", 90_000, 10_000));
  await kvSet(db, "notify_after", String(Date.now() - 3600_000));
  await upsertListings(db, docs, { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  await valueMany(db, docs.map((d) => d.id));
  const all = await notifyReady(db);
  assert.ok(all.some((row) => row.id === "fynd"));
  assert.deepEqual((await notifyReady(db, Date.now(), ["m1"])).map((row) => row.id), []);
  assert.deepEqual((await notifyReady(db, Date.now(), ["fynd", "m1"])).map((row) => row.id), ["fynd"]);
  assert.deepEqual(await notifyReady(db, Date.now(), []), []);
});

test("täckningsräkningen ger samma tal som de gamla fyra frågorna", async () => {
  const db = await openDatabase(":memory:");
  const docs = Array.from({ length: 15 }, (_, i) => car(`s${i}`, 200_000 - i * 1_500, 10_000 + i * 300));
  docs.push(car("lonely", 50_000, 10_000, "unik"));
  await upsertListings(db, docs, { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  await valueMany(db, docs.slice(0, 14).map((d) => d.id));
  const snap = await coverageSnapshot(db, true);
  const active = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE status='active'"))!.n;
  const valued = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE status='active' AND needs_value=0 AND unvalued_reason IS NULL"))!.n;
  const waiting = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE status='active' AND needs_value=1"))!.n;
  const reasons = await db.all<{ reason: string; n: number }>(
    `SELECT COALESCE(unvalued_reason, 'Väntar på värdering') AS reason, COUNT(*) AS n FROM listings
     WHERE status='active' AND (needs_value=1 OR unvalued_reason IS NOT NULL) GROUP BY 1 ORDER BY n DESC`,
  );
  assert.equal(snap.active, active);
  assert.equal(snap.valued, valued);
  assert.equal(snap.waiting, waiting);
  assert.equal(snap.unvalued, active - valued);
  assert.deepEqual(
    [...snap.reasons].sort((a, b) => a.reason.localeCompare(b.reason)),
    reasons.map((r) => ({ reason: r.reason, n: Number(r.n) })).sort((a, b) => a.reason.localeCompare(b.reason)),
  );
  const delays = await delayStats(db);
  assert.equal(typeof delays.seenSamples, "number");
});
