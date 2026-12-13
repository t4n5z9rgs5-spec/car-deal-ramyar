import assert from "node:assert/strict";
import test from "node:test";
import type { MappedListing } from "../src/server/blocket.js";
import { planUpsert, upsertListings } from "../src/server/catalog.js";
import { openDatabase } from "../src/server/db.js";
import { Sql, isTransient, retryPolicy } from "../src/server/sql-client.js";
import { decideWatchdog, runWatchdog } from "../src/worker/watchdog.js";

test("tillfälliga databasfel känns igen, riktiga fel inte", () => {
  for (const text of [
    "SQLITE_IOERR: SQLite error: disk I/O error",
    "fetch failed",
    "SocketError: other side closed",
    "SERVER_ERROR: Server returned HTTP status 502",
    "ETIMEDOUT",
  ]) assert.equal(isTransient(new Error(text)), true, text);
  assert.equal(isTransient(new Error("SQLITE_ERROR: no such table: foo")), false);
  assert.equal(isTransient(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed")), false);
});

test("sql-klienten försöker igen vid tillfälligt fel och lyckas, men kastar riktiga fel direkt", async () => {
  const saved = retryPolicy.delaysMs;
  retryPolicy.delaysMs = [1, 1, 1];
  let calls = 0;
  const runner = {
    async execute() {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("SQLITE_IOERR: SQLite error: disk I/O error"), { code: "SQLITE_IOERR" });
      return { rows: [{ n: 1 }], rowsAffected: 0 };
    },
  };
  const db = new Sql(runner as never);
  assert.deepEqual(await db.get("SELECT 1"), { n: 1 });
  assert.equal(calls, 3);
  let batchCalls = 0;
  const batcher = {
    async batch() {
      batchCalls += 1;
      if (batchCalls === 1) throw new Error("fetch failed");
      return [];
    },
  };
  await new Sql(batcher as never).batch([{ sql: "INSERT INTO kv VALUES(1,2)", args: [] }]);
  assert.equal(batchCalls, 2);
  const broken = new Sql({ execute: async () => { throw new Error("SQLITE_ERROR: syntax error"); } } as never);
  await assert.rejects(() => broken.get("SELEKT"), /syntax/);
  const dead = new Sql({ execute: async () => { throw new Error("fetch failed"); } } as never);
  await assert.rejects(() => dead.get("SELECT 1"), /fetch failed/);
  retryPolicy.delaysMs = saved;
});

const minutesAgo = (now: number, m: number) => new Date(now - m * 60_000).toISOString();

test("vakthunden gör inget medan körningen lever och avläsningen är färsk", () => {
  const now = Date.now();
  const action = decideWatchdog({ now, lastPollOkAt: now - 60_000, blockedUntil: null, runs: [{ id: 1, status: "in_progress", created_at: minutesAgo(now, 40) }] });
  assert.equal(action.kind, "ok");
});

test("vakthunden startar en körning när ingen pågår, och avbryter en som hängt sig", () => {
  const now = Date.now();
  const none = decideWatchdog({ now, lastPollOkAt: now - 60_000, blockedUntil: null, runs: [{ id: 1, status: "completed", created_at: minutesAgo(now, 90) }] });
  assert.equal(none.kind, "dispatch");
  const hung = decideWatchdog({ now, lastPollOkAt: now - 20 * 60_000, blockedUntil: null, runs: [{ id: 7, status: "in_progress", created_at: minutesAgo(now, 60) }] });
  assert.equal(hung.kind, "dispatch");
  assert.deepEqual((hung as { cancel?: number[] }).cancel, [7]);
  const young = decideWatchdog({ now, lastPollOkAt: now - 20 * 60_000, blockedUntil: null, runs: [{ id: 8, status: "in_progress", created_at: minutesAgo(now, 3) }] });
  assert.equal(young.kind, "ok");
  const blocked = decideWatchdog({ now, lastPollOkAt: now - 20 * 60_000, blockedUntil: now + 600_000, runs: [{ id: 9, status: "in_progress", created_at: minutesAgo(now, 60) }] });
  assert.equal(blocked.kind, "ok");
  // Pausen mot Blocket ger upp efter 45 min utan lyckad avläsning: då startas en ny körning (annan körare).
  const stuckBlocked = decideWatchdog({ now, lastPollOkAt: now - 4 * 3600_000, blockedUntil: now + 600_000, runs: [{ id: 11, status: "in_progress", created_at: minutesAgo(now, 240) }] });
  assert.equal(stuckBlocked.kind, "dispatch");
  assert.deepEqual((stuckBlocked as { cancel?: number[] }).cancel, [11]);
  const queued = decideWatchdog({ now, lastPollOkAt: now - 20 * 60_000, blockedUntil: null, runs: [{ id: 10, status: "queued", created_at: minutesAgo(now, 2) }] });
  assert.equal(queued.kind, "ok");
});

test("vakthunden anropar GitHub bara när det behövs", async () => {
  const now = Date.now();
  const seen: string[] = [];
  const mk = (runs: unknown[]) =>
    (async (url: string, init?: { method?: string }) => {
      seen.push(`${init?.method ?? "GET"} ${String(url).replace("https://api.github.com/repos/o/r", "")}`);
      return { ok: true, status: String(url).endsWith("dispatches") ? 204 : 200, json: async () => ({ workflow_runs: runs }) } as Response;
    }) as unknown as typeof fetch;
  const read = async (key: string) => (key === "last_poll_ok_at" ? String(now - 30_000) : null);
  const alive = await runWatchdog({ GH_TOKEN: "t", GITHUB_REPO: "o/r" }, read, mk([{ id: 1, status: "in_progress", created_at: minutesAgo(now, 30) }]), now);
  assert.match(alive, /inget att göra/);
  assert.equal(seen.length, 1);
  seen.length = 0;
  const dead = await runWatchdog({ GH_TOKEN: "t", GITHUB_REPO: "o/r" }, read, mk([{ id: 1, status: "completed", created_at: minutesAgo(now, 30) }]), now);
  assert.match(dead, /startade ny körning/);
  assert.ok(seen.some((line) => line.startsWith("POST") && line.endsWith("dispatches")));
  assert.match(await runWatchdog({}, read, mk([]), now), /GH_TOKEN saknas/);
});

function car(id: string, price: number): MappedListing {
  return {
    id, regno: "ABC123", heading: "Volvo V60", make: "Volvo", model: "V60", makeKey: "volvo", modelKey: "v60", spec: "D4", year: 2016,
    mileageMil: 10000, fuel: "Diesel", transmission: "Automat", drive: null, engineLiters: null, engineToken: null, powerHp: null,
    price, priceExVat: null, segment: "Privat", location: "Stockholm", orgName: null, url: "https://x", image: null, publishedAt: Date.now(),
  } as unknown as MappedListing;
}

test("avläsningen skriver ingenting för oförändrade annonser, svepet märker dem en gång", async () => {
  const db = await openDatabase(":memory:");
  const docs = [car("a", 100000), car("b", 110000)];
  await upsertListings(db, docs, { origin: "sweep", sweepId: 1, sliceKey: "s", now: Date.now() });
  const poll = await planUpsert(db, docs, { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  assert.equal(poll.statements.length, 0);
  const next = await planUpsert(db, docs, { origin: "sweep", sweepId: 2, sliceKey: "s", now: Date.now() });
  assert.equal(next.statements.length, 2);
  const cheaper = await planUpsert(db, [car("a", 90000), car("b", 110000)], { origin: "incremental", sweepId: null, sliceKey: null, now: Date.now() });
  assert.equal(cheaper.touched.length, 1);
});

test("ett databasanrop som aldrig svarar ger timeout och räknas som tillfälligt fel", async () => {
  const { withTimeout, dbTimeout } = await import("../src/server/sql-client.js");
  const saved = dbTimeout.ms;
  dbTimeout.ms = 20;
  try {
    await assert.rejects(withTimeout("test", new Promise(() => undefined)), (error: Error) => {
      assert.match(error.message, /timeout/);
      assert.equal(isTransient(error), true);
      return true;
    });
    assert.equal(await withTimeout("test", Promise.resolve(7)), 7);
  } finally {
    dbTimeout.ms = saved;
  }
});
