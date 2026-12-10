import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { upsertListings } from "../src/server/catalog.js";
import { openDatabase } from "../src/server/db.js";
import { bootPlan, decidePage } from "../src/server/incremental.js";

test("omstart läser sparad svep-pekare och en ikapp-läsning stannar på redan sedda id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cardeal-"));
  const file = join(dir, "cardeal.db");
  const first = await openDatabase(file);
  const cursor = { slices: [{ key: "volvo", label: "Volvo", params: { sales_form: "1" }, reported: 10 }], index: 4, page: 2, pass: 1, failed: [] };
  await first.run(
    "INSERT INTO sweeps(status, started_at, blocket_total, cursor_json, pages, gaps) VALUES('running', ?, ?, ?, 12, 0)",
    Date.now(),
    1000,
    JSON.stringify(cursor),
  );
  await upsertListings(first, [car("old-1"), car("old-2")], {
    origin: "incremental",
    sweepId: null,
    sliceKey: null,
    now: Date.now() - 60_000,
  });

  const restarted = await openDatabase(file);
  const row = await restarted.get<{ cursor_json: string; status: string }>(
    "SELECT status, cursor_json FROM sweeps WHERE status = 'running' ORDER BY id DESC LIMIT 1",
  );
  assert.ok(row);
  const restored = JSON.parse(row.cursor_json) as typeof cursor;
  const plan = bootPlan(true);
  assert.equal(plan.catchUpPoll, true);
  assert.equal(plan.resumeSweep, true);
  assert.equal(restored.index, 4);
  assert.equal(restored.page, 2);

  const known = new Set(["old-1", "old-2"]);
  assert.equal(
    decidePage({ docs: [{ id: "old-2" }, { id: "new-9" }], known, page: 1, pagingCurrent: 1, pagingLast: 50, end: false }),
    "continue",
  );
  assert.equal(
    decidePage({ docs: [{ id: "old-1" }, { id: "old-2" }], known, page: 2, pagingCurrent: 2, pagingLast: 50, end: false }),
    "overlap",
  );
  const again = await upsertListings(restarted, [car("old-1"), car("old-2")], {
    origin: "incremental",
    sweepId: null,
    sliceKey: null,
    now: Date.now(),
  });
  assert.deepEqual(again, []);
});

function car(id: string): MappedListing {
  return {
    id,
    regno: null,
    heading: "Volvo V60",
    make: "Volvo",
    model: "V60",
    makeKey: "volvo",
    modelKey: "v60",
    spec: "2.0 D4",
    year: 2018,
    mileageMil: 12000,
    fuel: "Diesel",
    transmission: "Automatisk",
    drive: "awd",
    engineLiters: 2,
    engineToken: "d4",
    powerHp: 190,
    price: 200000,
    priceExVat: null,
    segment: "Privat",
    location: "Göteborg",
    orgName: null,
    url: `https://www.blocket.se/mobility/item/${id}`,
    image: null,
    publishedAt: Date.now(),
    salesForm: 1,
  };
}
