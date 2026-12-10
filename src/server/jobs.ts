import { BlocketBlocked, BlocketClient } from "./blocket.js";
import { CarinfoClient } from "./carinfo.js";
import {
  addQuota,
  applyCarinfoValue,
  applyFacts,
  carinfoCache,
  coverageSnapshot,
  delayStats,
  dropCarinfo,
  enqueueCarinfo,
  finishSweepRemovals,
  idsPresent,
  markAlertPushed,
  markNotified,
  nextCarinfo,
  notifyReady,
  quotaUsed,
  revalueThinModels,
  saveCarinfoCache,
  syncAlerts,
  upsertListings,
  valueListings,
  valuePending,
} from "./catalog.js";
import { getSettings, kvGet, kvSet, type Db } from "./db.js";
import { assessHealth } from "./health.js";
import { bootPlan, decidePage } from "./incremental.js";
import { parseLookup } from "./lookup.js";
export { parseLookup } from "./lookup.js";
import { sendPush } from "./push.js";
import { SLICE_CAP, leavesFromTree, sliceMismatch, splitOversized, type Slice } from "./slices.js";

type Cursor = {
  slices: Array<Slice & { force?: boolean; retries?: number }>;
  index: number;
  page: number;
  pass: number;
  failed: Array<Slice & { force?: boolean }>;
};

type SweepRow = {
  id: number;
  started_at: number;
  pages: number;
  gaps: number;
  cursor: Cursor;
};

export type Runtime = {
  phase: string;
  startedAt: number;
  lastPollOkAt: number | null;
  lastPollPages: number;
  lastPollNew: number;
  lastPollOverlap: boolean;
  lastError: string | null;
  requests: number;
};

const runtime: Runtime = {
  phase: "startar",
  startedAt: Date.now(),
  lastPollOkAt: null,
  lastPollPages: 0,
  lastPollNew: 0,
  lastPollOverlap: false,
  lastError: null,
  requests: 0,
};

let timer: NodeJS.Timeout | null = null;
let stopped = false;
let forcePoll = false;
let forceSweep = false;
let nextPollAt = 0;
let working = false;

export function getRuntime(): Runtime {
  return { ...runtime };
}

export function requestPollNow() {
  forcePoll = true;
}

export function requestSweepNow() {
  forceSweep = true;
}

export function startJobs(db: Db, blocket: BlocketClient, carinfo: CarinfoClient) {
  stopped = false;
  runtime.phase = bootPlan(true).catchUpPoll ? "hämtar ikapp nya annonser" : "startar";
  const loop = async () => {
    if (stopped) return;
    if (working) {
      timer = setTimeout(loop, 400);
      return;
    }
    working = true;
    try {
      await tick(db, blocket, carinfo);
    } catch (error) {
      runtime.lastError = error instanceof Error ? error.message : "okänt fel";
      runtime.phase = "fel, försöker igen";
      console.error("jobb", runtime.lastError);
    } finally {
      working = false;
      runtime.requests = blocket.requests;
      if (!stopped) timer = setTimeout(loop, 250);
    }
  };
  void loop();
}

export function stopJobs() {
  stopped = true;
  if (timer) clearTimeout(timer);
}

/** Kör samma jobb som servern, men bara tills tidsgränsen. Används av GitHub Actions. */
export async function crawlUntil(db: Db, blocket: BlocketClient, carinfo: CarinfoClient, deadlineMs: number) {
  stopped = false;
  runtime.phase = "hämtar ikapp nya annonser";
  while (!stopped && Date.now() < deadlineMs) {
    const before = Date.now();
    await tick(db, blocket, carinfo);
    if (Date.now() - before < 200) await sleep(400);
  }
}

async function tick(db: Db, blocket: BlocketClient, carinfo: CarinfoClient) {
  if (blocket.blocked()) {
    runtime.phase = "Blocket har pausat oss. Vi väntar, utan att byta identitet.";
    await sleep(5000);
    await raiseHealth(db);
    return;
  }
  if (forcePoll || Date.now() >= nextPollAt) {
    forcePoll = false;
    await runPoll(db, blocket);
    nextPollAt = Date.now() + 60_000;
    await notifyDeals(db);
    await raiseHealth(db);
    return;
  }
  if (await sweepDue(db)) {
    runtime.phase = "fullt svep";
    await stepSweep(db, blocket);
    await valuePending(db, 12);
    await notifyDeals(db);
    await raiseHealth(db);
    return;
  }
  const valued = await valuePending(db, 20);
  if (valued > 0) {
    runtime.phase = "värderar lagrade bilar";
    await notifyDeals(db);
  } else if (Date.now() + 20_000 < nextPollAt) {
    runtime.phase = "väntar på nya annonser";
    await drainCarinfo(db, carinfo);
  }
  await raiseHealth(db);
  if (valued === 0) await sleep(800);
}

async function runPoll(db: Db, blocket: BlocketClient) {
  runtime.phase = "läser nya annonser";
  let page = 1;
  let overlap = false;
  let cap = false;
  let pages = 0;
  let fresh = 0;
  while (page <= 50) {
    const result = await blocket.search({ page: String(page) });
    if (page === 1 && result.matchCount) await kvSet(db, "blocket_total", String(result.matchCount));
    const known = await idsPresent(db, result.docs.map((doc) => doc.id));
    const decision = decidePage({
      docs: result.docs,
      known,
      page,
      pagingCurrent: result.pagingCurrent,
      pagingLast: result.pagingLast,
      end: result.end,
    });
    if (decision === "wrapped") {
      cap = true;
      break;
    }
    fresh += result.docs.filter((doc) => !known.has(doc.id)).length;
    const touched = await upsertListings(db, result.docs, {
      origin: "incremental",
      sweepId: null,
      sliceKey: null,
      now: Date.now(),
    });
    pages += 1;
    runtime.phase = `läser nya annonser, sida ${page}`;
    if (touched.length) await valueListings(db, touched);
    await notifyDeals(db);
    await offerCarinfo(db, touched);
    if (decision === "overlap") {
      overlap = true;
      break;
    }
    if (decision === "cap") {
      cap = true;
      break;
    }
    if (decision === "empty") break;
    page += 1;
  }
  if (!(await kvGet(db, "notify_after"))) await kvSet(db, "notify_after", String(Date.now()));
  runtime.lastPollOkAt = Date.now();
  runtime.lastPollPages = pages;
  runtime.lastPollNew = fresh;
  runtime.lastPollOverlap = overlap;
  runtime.lastError = null;
  await kvSet(db, "last_poll_ok_at", String(runtime.lastPollOkAt));
  await kvSet(db, "last_poll_pages", String(pages));
  await kvSet(db, "last_poll_new", String(runtime.lastPollNew));
  if (overlap) await kvSet(db, "seen_overlap", "1");
  const serious = cap && (await kvGet(db, "seen_overlap")) === "1";
  await kvSet(db, "incremental_cap", serious ? "1" : "0");
  console.log(
    `avläsning sida=${pages} nya=${runtime.lastPollNew} överlapp=${overlap ? "ja" : "nej"} tak=${cap ? "ja" : "nej"}`,
  );
}

async function offerCarinfo(db: Db, ids: string[]) {
  if (!ids.length) return;
  const settings = await getSettings(db);
  for (const id of ids) {
    const row = await db.get<{ id: string; regno: string | null; net_profit: number | null; origin: string }>(
      "SELECT id, regno, net_profit, origin FROM listings WHERE id = ?",
      id,
    );
    if (!row?.regno) continue;
    if (row.origin === "incremental" && (row.net_profit ?? -1) >= settings.profitThreshold) {
      await enqueueCarinfo(db, row.id, row.regno, "candidate");
    }
  }
}

async function drainCarinfo(db: Db, carinfo: CarinfoClient) {
  if (carinfo.paused()) {
    runtime.phase = "Car.info är pausad efter ett stopp";
    return;
  }
  const job = await nextCarinfo(db);
  if (!job) return;
  const settings = await getSettings(db);
  const cache = await carinfoCache(db, job.regno);
  const now = Date.now();
  const factsFresh = Boolean(cache?.facts_at && now - Number(cache.facts_at) < 30 * 86_400_000);
  const valueFresh = Boolean(cache?.valued_at && now - Number(cache.valued_at) < 21 * 86_400_000);
  runtime.phase = "hämtar Car.info för ett fynd";
  try {
    if (!factsFresh && (await quotaUsed(db, "plate")) < settings.carinfoPlateQuota) {
      await addQuota(db, "plate");
      const facts = await carinfo.plate(job.regno);
      if (facts) {
        await saveCarinfoCache(db, job.regno, { facts });
        await applyFacts(db, job.listingId, facts);
      }
    }
    if (!valueFresh && carinfo.configured() && (await quotaUsed(db, "val")) < settings.carinfoDailyQuota && !carinfo.paused()) {
      await addQuota(db, "val");
      const valuation = await carinfo.valuation(job.regno);
      if (!valuation.blocked && (valuation.privateBuy != null || valuation.companyBuy != null)) {
        await saveCarinfoCache(db, job.regno, {
          company: valuation.companyBuy,
          privateBuy: valuation.privateBuy,
          accuracy: valuation.accuracy,
          similar: valuation.similarCount,
          valued: true,
          error: null,
        });
        await applyCarinfoValue(db, job.listingId, {
          company: valuation.companyBuy,
          privateBuy: valuation.privateBuy,
          accuracy: valuation.accuracy,
        });
      } else {
        await saveCarinfoCache(db, job.regno, { error: valuation.message, valued: false });
      }
    } else if (valueFresh && cache) {
      await applyCarinfoValue(db, job.listingId, {
        company: cache.company,
        privateBuy: cache.private,
        accuracy: cache.accuracy,
      });
    }
    await valueListings(db, [job.listingId]);
    await notifyDeals(db);
  } catch (error) {
    console.error("car.info", error instanceof Error ? error.message : error);
  } finally {
    await dropCarinfo(db, job.regno);
  }
}

export async function lookupCarinfo(db: Db, carinfo: CarinfoClient, listingId: string, regno: string) {
  await enqueueCarinfo(db, listingId, regno, "ondemand");
  await drainCarinfo(db, carinfo);
}

async function notifyDeals(db: Db) {
  const subs = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_subs");
  if (!subs?.n) return;
  for (const row of await notifyReady(db)) {
    const profit = Math.round(row.net_profit ?? 0).toLocaleString("sv-SE");
    const price = Math.round(row.price ?? 0).toLocaleString("sv-SE");
    await sendPush(db, {
      title: `Fynd: ${row.heading}`,
      body: `${profit} kr i vinst · annons ${price} kr${row.location ? ` · ${row.location}` : ""}`,
      url: `/?bil=${row.id}`,
    });
    await markNotified(db, row.id);
  }
}

async function sweepDue(db: Db): Promise<boolean> {
  const running = await db.get("SELECT id FROM sweeps WHERE status = 'running' LIMIT 1");
  if (running) return true;
  if (forceSweep) return true;
  const last = Number((await kvGet(db, "last_sweep_done_at")) ?? 0);
  if (!last) return runtime.lastPollOkAt != null;
  return Date.now() - last > 24 * 60 * 60 * 1000;
}

async function stepSweep(db: Db, blocket: BlocketClient) {
  let sweep = await loadSweep(db);
  if (!sweep) {
    forceSweep = false;
    sweep = await beginSweep(db, blocket);
    if (!sweep) return;
  }
  const cursor = sweep.cursor;
  if (cursor.index >= cursor.slices.length) {
    await finishSweep(db, sweep);
    return;
  }
  const slice = cursor.slices[cursor.index];
  const pageNo = cursor.page || 1;
  runtime.phase = `fullt svep ${cursor.index + 1}/${cursor.slices.length}: ${slice.label}`;
  let page;
  try {
    page = await blocket.search({ ...slice.params, page: String(pageNo) });
  } catch (error) {
    if (error instanceof BlocketBlocked) throw error;
    slice.retries = (slice.retries ?? 0) + 1;
    if ((slice.retries ?? 0) > 3) {
      await noteGap(db, sweep, slice, "sidan gick inte att läsa");
      cursor.index += 1;
      cursor.page = 1;
    }
    await saveSweep(db, sweep);
    return;
  }
  sweep.pages += 1;
  if (pageNo === 1 && page.matchCount > SLICE_CAP && !slice.force) {
    const children = await splitOversized({ ...slice, reported: page.matchCount }, (params) => blocket.count(params));
    const stuck = children.length <= 1 && (children[0]?.reported ?? page.matchCount) > SLICE_CAP;
    if (stuck) {
      slice.force = true;
      slice.reported = page.matchCount;
      await noteGap(db, sweep, slice, `skivan har ${page.matchCount} träffar och går inte att dela under taket`);
    } else {
      cursor.slices.splice(cursor.index, 1, ...children.map((child) => ({ ...child, force: false, retries: 0 })));
      cursor.page = 1;
      await saveSweep(db, sweep);
      return;
    }
  }
  if (pageNo === 1) slice.reported = page.matchCount || slice.reported;
  if (page.pagingCurrent === pageNo) {
    await upsertListings(db, page.docs, {
      origin: "sweep",
      sweepId: sweep.id,
      sliceKey: slice.key,
      now: Date.now(),
    });
  }
  const done =
    page.pagingCurrent !== pageNo ||
    page.end ||
    page.docs.length === 0 ||
    pageNo >= page.pagingLast ||
    pageNo >= 50;
  if (!done) {
    cursor.page = pageNo + 1;
    await saveSweep(db, sweep);
    return;
  }
  const fetched = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE last_sweep_id = ? AND slice_key = ?", sweep.id, slice.key))?.n ?? 0;
  if (sliceMismatch(slice.reported, fetched) && (slice.retries ?? 0) < 1 && !slice.force) {
    slice.retries = 1;
    cursor.page = 1;
    await saveSweep(db, sweep);
    return;
  }
  if (sliceMismatch(slice.reported, fetched) || (slice.force && slice.reported > SLICE_CAP)) {
    await noteGap(db, sweep, slice, `Blocket ${slice.reported}, lästa ${fetched}`);
    cursor.failed.push(slice);
  } else {
    await db.run("UPDATE gaps SET resolved_at = ? WHERE slice_key = ? AND resolved_at IS NULL", Date.now(), slice.key);
    await revalueThinModels(db, sweep.id, slice.key);
  }
  cursor.index += 1;
  cursor.page = 1;
  await saveSweep(db, sweep);
  if (sweep.pages % 25 === 0) {
    console.log(`svep sidor=${sweep.pages} skiva=${cursor.index}/${cursor.slices.length}`);
  }
}

async function beginSweep(db: Db, blocket: BlocketClient): Promise<SweepRow | null> {
  runtime.phase = "planerar fullt svep";
  const root = await blocket.search({ page: "1" });
  if (root.matchCount) await kvSet(db, "blocket_total", String(root.matchCount));
  await upsertListings(db, root.docs, { origin: "sweep", sweepId: null, sliceKey: null, now: Date.now() });
  const planned = leavesFromTree(root.makes);
  if (root.matchCount && Math.abs(planned.partitionedHits - root.matchCount) > Math.max(25, root.matchCount * 0.01)) {
    await db.run(
      "INSERT INTO gaps(detected_at, kind, detail, slice_key) VALUES(?, ?, ?, ?)",
      Date.now(),
      "tree",
      `Märkesträdet summerar ${planned.partitionedHits} mot Blockets ${root.matchCount}`,
      "tree",
    );
  }
  const cursor: Cursor = {
    slices: planned.slices.map((slice) => ({ ...slice, force: false, retries: 0 })),
    index: 0,
    page: 1,
    pass: 1,
    failed: [],
  };
  const now = Date.now();
  const result = await db.run(
    "INSERT INTO sweeps(status, started_at, blocket_total, cursor_json, pages, gaps) VALUES('running', ?, ?, ?, 0, 0)",
    now,
    root.matchCount,
    JSON.stringify(cursor),
  );
  console.log(`fullt svep startat, ${cursor.slices.length} skivor, Blocket ${root.matchCount}`);
  return { id: Number(result.lastInsertRowid), started_at: now, pages: 0, gaps: 0, cursor };
}

async function finishSweep(db: Db, sweep: SweepRow) {
  if (sweep.cursor.pass < 2 && sweep.cursor.failed.length) {
    sweep.cursor = {
      slices: sweep.cursor.failed.map((slice) => ({ ...slice, force: Boolean(slice.force), retries: 0 })),
      index: 0,
      page: 1,
      pass: 2,
      failed: [],
    };
    sweep.gaps = 0;
    await saveSweep(db, sweep);
    console.log(`svep kör om ${sweep.cursor.slices.length} skivor som inte stämde`);
    return;
  }
  const clean = sweep.cursor.failed.length === 0 && sweep.gaps === 0;
  if (clean) {
    const removed = await finishSweepRemovals(db, sweep.id, sweep.started_at);
    await kvSet(db, "ever_completed_sweep", "1");
    const snap = await coverageSnapshot(db, true);
    if (snap.blocketTotal) await kvSet(db, "best_ratio", String(snap.active / snap.blocketTotal));
    console.log(`fullt svep klart, borttagna ${removed}`);
  } else {
    console.log(`fullt svep avslutat med ${sweep.gaps} glapp`);
  }
  await db.run(
    "UPDATE sweeps SET status='done', finished_at=?, cursor_json=? WHERE id=?",
    Date.now(),
    JSON.stringify(sweep.cursor),
    sweep.id,
  );
  await kvSet(db, "last_sweep_done_at", String(Date.now()));
  forceSweep = false;
}

async function noteGap(db: Db, sweep: SweepRow, slice: Slice, detail: string) {
  sweep.gaps += 1;
  await db.run(
    "INSERT INTO gaps(detected_at, kind, detail, slice_key) VALUES(?, 'slice', ?, ?)",
    Date.now(),
    `${slice.label}: ${detail}`,
    slice.key,
  );
}

async function loadSweep(db: Db): Promise<SweepRow | null> {
  const row = await db.get<{ id: number; started_at: number; pages: number; gaps: number; cursor_json: string }>(
    "SELECT id, started_at, pages, gaps, cursor_json FROM sweeps WHERE status='running' ORDER BY id DESC LIMIT 1",
  );
  if (!row) return null;
  return {
    id: row.id,
    started_at: row.started_at,
    pages: row.pages,
    gaps: row.gaps,
    cursor: JSON.parse(row.cursor_json) as Cursor,
  };
}

async function saveSweep(db: Db, sweep: SweepRow) {
  await db.run(
    "UPDATE sweeps SET pages=?, gaps=?, cursor_json=? WHERE id=?",
    sweep.pages,
    sweep.gaps,
    JSON.stringify(sweep.cursor),
    sweep.id,
  );
}

async function raiseHealth(db: Db) {
  const snap = await coverageSnapshot(db);
  const openGaps = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM gaps WHERE resolved_at IS NULL"))?.n ?? 0;
  const best = await kvGet(db, "best_ratio");
  const report = assessHealth({
    now: Date.now(),
    processUpSince: runtime.startedAt,
    lastPollOkAt: runtime.lastPollOkAt,
    storedActive: snap.active,
    blocketTotal: snap.blocketTotal,
    bestRatio: best == null ? null : Number(best),
    everCompletedSweep: (await kvGet(db, "ever_completed_sweep")) === "1",
    incrementalCapSinceOverlap: (await kvGet(db, "incremental_cap")) === "1",
    openSliceGaps: openGaps,
  });
  const fresh = await syncAlerts(db, report.alerts);
  const subs = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_subs");
  if (!subs?.n) return;
  for (const alert of fresh) {
    await sendPush(db, { title: "Car Deal", body: alert.text, url: "/?vy=tackning" });
    await markAlertPushed(db, alert.id);
  }
}

export async function statusPayload(db: Db) {
  const snap = await coverageSnapshot(db);
  const running = await loadSweep(db);
  const openGaps = await db.all("SELECT id, kind, detail, detected_at FROM gaps WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 12");
  return {
    runtime: { ...runtime, requests: runtime.requests },
    coverage: snap,
    ratio: snap.blocketTotal ? snap.active / snap.blocketTotal : null,
    delays: await delayStats(db),
    sweep: running
      ? {
          running: true,
          index: running.cursor.index,
          total: running.cursor.slices.length,
          pages: running.pages,
          label: running.cursor.slices[running.cursor.index]?.label ?? "",
          pass: running.cursor.pass,
        }
      : { running: false, pages: 0, index: 0, total: 0, label: "", pass: 0 },
    gaps: openGaps,
    lastSweepDoneAt: Number((await kvGet(db, "last_sweep_done_at")) ?? 0) || null,
    everCompletedSweep: (await kvGet(db, "ever_completed_sweep")) === "1",
  };
}

export async function fetchListing(blocket: BlocketClient, query: { id?: string; regno?: string; text: string }) {
  const q = query.id ?? query.regno ?? query.text;
  const page = await blocket.search({ page: "1", q });
  const exact = page.docs.find((doc) => (query.id && doc.id === query.id) || (query.regno && doc.regno === query.regno));
  return exact ?? page.docs[0] ?? null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
