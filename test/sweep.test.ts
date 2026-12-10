import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing, SearchPage } from "../src/server/blocket.js";
import { openDatabase } from "../src/server/db.js";
import { crawlUntil, resetSweepMemory } from "../src/server/jobs.js";

const VARIANTS = ["v60", "v70", "xc60"];
const PER_VARIANT = 120;

function make(id: string, model: string, i: number): MappedListing {
  return {
    id,
    regno: null,
    heading: `Volvo ${model}`,
    make: "Volvo",
    model,
    makeKey: "volvo",
    modelKey: model,
    spec: "2.0 D4",
    year: 2018,
    mileageMil: 10_000 + i * 100,
    fuel: "Diesel",
    transmission: "Automatisk",
    drive: "awd",
    engineLiters: 2,
    engineToken: "d4",
    powerHp: 190,
    price: 200_000 - i * 800,
    priceExVat: null,
    segment: "Privat",
    location: "Göteborg",
    orgName: null,
    url: `https://x/${id}`,
    image: null,
    publishedAt: Date.now() - i * 1000,
    salesForm: 1,
  };
}

const ALL = VARIANTS.flatMap((variant) => Array.from({ length: PER_VARIANT }, (_, i) => make(`${variant}-${i}`, variant, i)));

class FakeBlocket {
  requests = 0;
  maxParallel = 0;
  private active = 0;
  constructor(private readonly delayMs: number) {}
  blocked() {
    return false;
  }
  async search(params: Record<string, string>): Promise<SearchPage> {
    this.requests += 1;
    this.active += 1;
    this.maxParallel = Math.max(this.maxParallel, this.active);
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.active -= 1;
    const docs = params.variant ? ALL.filter((doc) => doc.modelKey === params.variant) : ALL;
    const page = Number(params.page ?? 1);
    const last = Math.ceil(docs.length / 50);
    return {
      docs: docs.slice((page - 1) * 50, page * 50),
      matchCount: docs.length,
      page,
      pagingCurrent: page,
      pagingLast: last,
      end: page >= last,
      makes: [
        {
          value: "volvo",
          display: "Volvo",
          hits: ALL.length,
          children: VARIANTS.map((value) => ({ value, display: value, hits: PER_VARIANT, children: [] })),
        },
      ],
      yearMin: 2018,
      yearMax: 2018,
      fuels: [],
      dealers: [],
    };
  }
  async count(params: Record<string, string>) {
    const page = await this.search({ ...params, page: "1" });
    return { hits: page.matchCount, yearMin: 2018, yearMax: 2018, fuels: [], dealers: [] };
  }
}

const noCarinfo = { paused: () => true, configured: () => false } as any;

test("ett helt svep läser alla bilar, värderar dem per skiva och hämtar en sida i taget", async () => {
  resetSweepMemory();
  const db = await openDatabase(":memory:");
  const fake = new FakeBlocket(5);
  await crawlUntil(db, fake as any, noCarinfo, Date.now() + 6_000);
  const stored = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings");
  assert.equal(stored?.n, ALL.length);
  const done = await db.get<{ status: string }>("SELECT status FROM sweeps ORDER BY id DESC LIMIT 1");
  assert.equal(done?.status, "done");
  const waiting = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE needs_value = 1");
  assert.equal(waiting?.n, 0);
  assert.equal(fake.maxParallel, 1);
});

test("avbrutet svep fortsätter från sparad pekare och tappar inga bilar", async () => {
  resetSweepMemory();
  const db = await openDatabase(":memory:");
  await crawlUntil(db, new FakeBlocket(100) as any, noCarinfo, Date.now() + 1_400);
  const mid = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings");
  const running = await db.get<{ status: string; cursor_json: string }>("SELECT status, cursor_json FROM sweeps ORDER BY id DESC LIMIT 1");
  assert.equal(running?.status, "running");
  assert.ok((mid?.n ?? 0) > 0);
  const midCursor = JSON.parse(running?.cursor_json ?? "{}");
  const readBySweep = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE last_sweep_id IS NOT NULL");
  assert.ok((readBySweep?.n ?? 0) < ALL.length, "svepet ska vara avbrutet mitt i");
  assert.ok(Array.isArray(midCursor.slices));
  resetSweepMemory();
  const second = new FakeBlocket(5);
  await crawlUntil(db, second as any, noCarinfo, Date.now() + 6_000);
  const stored = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings");
  assert.equal(stored?.n, ALL.length);
  const done = await db.get<{ status: string }>("SELECT status FROM sweeps ORDER BY id DESC LIMIT 1");
  assert.equal(done?.status, "done");
  const viaSweep = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE last_sweep_id = (SELECT id FROM sweeps)");
  assert.equal(viaSweep?.n, ALL.length);
  const sweeps = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM sweeps");
  assert.equal(sweeps?.n, 1);
});
