import assert from "node:assert/strict";
import test from "node:test";
import { parsePlateHtml, parseValuationHtml } from "../src/server/carinfo.js";
import { assessHealth } from "../src/server/health.js";
import { shouldChainCrawl } from "../src/server/chain.js";
import { bootPlan, decidePage } from "../src/server/incremental.js";
import { parseSpec } from "../src/server/parseSpec.js";
import { computeProfit, haircutPct } from "../src/server/profit.js";
import { leavesFromTree, sliceMismatch } from "../src/server/slices.js";
import { blendMarket, valueAgainst, type CompCar } from "../src/server/valuation.js";
import { DEFAULT_SETTINGS } from "../src/shared/types.js";

test("spec parser plockar volym, motor och drivning", () => {
  const parsed = parseSpec("2.0 D4 AWD Automat");
  assert.equal(parsed.liters, 2);
  assert.equal(parsed.token, "d4");
  assert.equal(parsed.drive, "awd");
});

test("vinst utan moms och utan kostnader är förväntat pris minus annons", () => {
  const result = computeProfit({
    asking: 100_000,
    market: 120_000,
    costs: DEFAULT_SETTINGS.costs,
    tax: "ingen",
    haircut: 0,
  });
  assert.equal(result.expectedSale, 120_000);
  assert.equal(result.netProfit, 20_000);
  assert.equal(result.moms, 0);
});

test("VMB tar 20 procent av positiv vinst", () => {
  const result = computeProfit({
    asking: 100_000,
    market: 120_000,
    costs: DEFAULT_SETTINGS.costs,
    tax: "vmb",
    haircut: 0,
  });
  assert.equal(result.moms, 4_000);
  assert.equal(result.netProfit, 16_000);
});

test("långliggare får extra avdrag efter 30 dagar", () => {
  const now = Date.parse("2026-06-01T00:00:00Z");
  const published = now - 75 * 86_400_000;
  const pct = haircutPct({ settings: DEFAULT_SETTINGS, publishedAt: published, now });
  assert.equal(pct, 2);
});

test("värdering justerar för mil, tar bort extremvärden och föredrar privat", () => {
  const target = car("t", 12_000, 180_000);
  const pool: CompCar[] = [];
  for (let i = 0; i < 10; i += 1) {
    const mileage = 11_000 + i * 150;
    pool.push(car(`p${i}`, mileage, 260_000 - (mileage - 12_000) * 5, "Privat"));
  }
  pool.push(car("low", 12_000, 20_000, "Privat"));
  pool.push(car("high", 12_000, 900_000, "Företag"));
  for (let i = 0; i < 4; i += 1) pool.push(car(`d${i}`, 12_000, 310_000, "Företag"));
  const valued = valueAgainst(target, pool);
  assert.equal(valued.reason, null);
  assert.ok(valued.compCount >= 8);
  assert.ok((valued.blocketValue ?? 0) > 200_000 && (valued.blocketValue ?? 0) < 320_000);
  assert.ok((valued.privateMedian ?? 0) < (valued.dealerMedian ?? 0));
  assert.equal(valued.blocketValue, valued.privateMedian);
  assert.ok((valued.p75 ?? 0) > (valued.p25 ?? 0));
});

test("för få jämförelser ger en orsak i stället för ett pris", () => {
  const valued = valueAgainst(car("t", 10_000, 150_000), [car("a", 10_000, 140_000)]);
  assert.match(valued.reason ?? "", /För få jämförelser/);
  assert.equal(valued.blocketValue, null);
});

test("Car.info blandas in och spridningen syns", () => {
  const blend = blendMarket({
    blocket: 200_000,
    carinfoPrivate: 190_000,
    carinfoCompany: 210_000,
    compCount: 12,
    blocketConfidence: 60,
    accuracy: "Mycket bra träffsäkerhet på värderingen",
  });
  assert.equal(blend.carinfo, 190_000);
  assert.ok(blend.blended != null && blend.blended < 200_000 && blend.blended > 190_000);
  assert.ok((blend.spreadPct ?? 0) > 0);
  assert.ok(blend.confidence > 60);
});

test("nästa avläsning startas när tiden är slut och kön är tom", () => {
  assert.equal(shouldChainCrawl({ ranLongEnough: true, queued: 0 }), true);
  assert.equal(shouldChainCrawl({ ranLongEnough: true, queued: 1 }), false);
  assert.equal(shouldChainCrawl({ ranLongEnough: false, queued: 0 }), false);
});

test("startplanen hämtar alltid ikapp och återupptar ett pågående svep", () => {
  assert.deepEqual(bootPlan(true), { catchUpPoll: true, resumeSweep: true });
  assert.equal(bootPlan(false).resumeSweep, false);
});

test("inkrementell läsning stannar först när hela sidan är känd", () => {
  const known = new Set(["a", "b"]);
  assert.equal(
    decidePage({ docs: [{ id: "a" }, { id: "c" }], known, page: 3, pagingCurrent: 3, pagingLast: 50, end: false }),
    "continue",
  );
  assert.equal(
    decidePage({ docs: [{ id: "a" }, { id: "b" }], known, page: 4, pagingCurrent: 4, pagingLast: 50, end: false }),
    "overlap",
  );
  assert.equal(
    decidePage({ docs: [{ id: "z" }], known, page: 50, pagingCurrent: 50, pagingLast: 50, end: true }),
    "cap",
  );
  assert.equal(
    decidePage({ docs: [{ id: "z" }], known, page: 2, pagingCurrent: 1, pagingLast: 50, end: false }),
    "wrapped",
  );
});

test("märkesträdet delas i hela skivor och en ofullständig gren behålls hel", () => {
  const planned = leavesFromTree([
    {
      value: "0.1",
      display: "Volvo",
      hits: 100,
      children: [
        { value: "1.1", display: "V60", hits: 40, children: [] },
        { value: "1.2", display: "XC60", hits: 60, children: [] },
      ],
    },
    {
      value: "0.2",
      display: "Audi",
      hits: 100,
      children: [{ value: "1.3", display: "A4", hits: 30, children: [] }],
    },
  ]);
  assert.deepEqual(planned.slices.map((slice) => slice.label), ["Volvo V60", "Volvo XC60", "Audi"]);
  assert.equal(planned.partitionedHits, 200);
  assert.equal(sliceMismatch(100, 90), true);
  assert.equal(sliceMismatch(100, 98), false);
});

test("Car.info-värdering läser båda priserna och ignorerar PRO", () => {
  const html = `
    <html><body>
      <div>414 400 SEK</div><div>Vid köp från företag</div>
      <div>405 200 SEK</div><div>Vid köp från privatperson</div>
      <p>Mycket bra träffsäkerhet på värderingen</p>
      <p>Uppskattad värdering om 60 dagar</p><p>XXXX SEK</p>
      <p>Visa ytterligare 16 privatannonser</p>
    </body></html>`;
  const parsed = parseValuationHtml(html);
  assert.equal(parsed.blocked, false);
  assert.equal(parsed.companyBuy, 414400);
  assert.equal(parsed.privateBuy, 405200);
  assert.match(parsed.accuracy ?? "", /Mycket bra/);
  assert.equal(parsed.similarCount, 16);
});

test("inloggningsvägg blir inte ett fingerat pris", () => {
  const parsed = parseValuationHtml("<html><title>Login / Signup</title><p>you need to log in</p></html>");
  assert.equal(parsed.blocked, true);
  assert.equal(parsed.privateBuy, null);
});

test("publik registersida ger fakta men inget avrundat värde", () => {
  const html = `
    <script type="application/ld+json">{"mainEntity":{"name":"Kia Sportage PHEV Automatisk, 252hk, 2025","manufacturer":"Kia","vehicleModelDate":"2025","color":"Vit","bodyType":"SUV","description":"252 hk laddhybrid och automatisk växellåda"}}</script>
    <div>Motor</div><div>Bensin</div><div>El, 1.6 I4 (252 hk)</div>
    <div>Växellåda</div><div>Automatisk, 6-växlad</div>
    <div>Drivlina</div><div>4WD</div>
    <div>Indikativ värdering</div><div>400 000 SEK</div>`;
  const facts = parsePlateHtml(html);
  assert.ok(facts);
  assert.equal(facts?.make, "Kia");
  assert.equal(facts?.model, "Sportage");
  assert.equal(facts?.hp, 252);
  assert.equal(facts?.gearbox, "Automatisk");
  assert.equal(facts?.drive, "awd");
  assert.equal(facts?.liters, 1.6);
  assert.equal("price" in (facts as object), false);
});

test("hälsolarm när avläsningen stannat eller täckningen faller", () => {
  const now = 1_000_000_000_000;
  const stalled = assessHealth({
    now,
    processUpSince: now - 20 * 60_000,
    lastPollOkAt: now - 10 * 60_000,
    storedActive: 1000,
    blocketTotal: 1000,
    bestRatio: 1,
    everCompletedSweep: false,
    incrementalCapSinceOverlap: false,
    openSliceGaps: 0,
  });
  assert.equal(stalled.alerts.some((alert) => alert.code === "poll_stalled"), true);
  const drop = assessHealth({
    now,
    processUpSince: now - 60_000,
    lastPollOkAt: now - 30_000,
    storedActive: 90_000,
    blocketTotal: 100_000,
    bestRatio: 0.99,
    everCompletedSweep: true,
    incrementalCapSinceOverlap: false,
    openSliceGaps: 0,
  });
  assert.equal(drop.alerts.some((alert) => alert.code === "coverage_drop"), true);
});

function car(id: string, mileage: number, price: number, segment = "Privat"): CompCar {
  return {
    id,
    regno: id,
    price,
    year: 2018,
    mileageMil: mileage,
    fuel: "Diesel",
    transmission: "Automatisk",
    drive: "awd",
    engineLiters: 2,
    engineToken: "d4",
    powerHp: 190,
    segment,
  };
}
