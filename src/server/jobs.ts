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
  knownIds,
  markAlertPushed,
  markNotified,
  nextCarinfo,
  notifyReady,
  quotaUsed,
  saveCarinfoCache,
  syncAlerts,
  upsertListings,
  markStaleValuations,
  valueListings,
  valuePending,
} from "./catalog.js";
import { getSettings, kvGet, kvSet, type Db } from "./db.js";
import { assessHealth } from "./health.js";
import { decidePage } from "./incremental.js";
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
    markStaleValuations(db);
    valuePending(db, 20);
    await notifyDeals(db);
    await raiseHealth(db);
    return;
  }
  markStaleValuations(db);
  const valued = valuePending(db, 40);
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
  const known = knownIds(db);
  const before = known.size;
  let page = 1;
  let overlap = false;
  let cap = false;
  let pages = 0;
  while (page <= 50) {
    const result = await blocket.search({ page: String(page) });
    if (page === 1 && result.matchCount) kvSet(db, "blocket_total", String(result.matchCount));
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
    const touched = upsertListings(db, result.docs, {
      origin: "incremental",
      sweepId: null,
      sliceKey: null,
      now: Date.now(),
    });
    pages += 1;
    runtime.phase = `läser nya annonser, sida ${page}`;
    if (touched.length) valueListings(db, touched);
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
  if (!kvGet(db, "notify_after")) kvSet(db, "notify_after", String(Date.now()));
  runtime.lastPollOkAt = Date.now();
  runtime.lastPollPages = pages;
  runtime.lastPollNew = Math.max(0, knownIds(db).size - before);
  runtime.lastPollOverlap = overlap;
  runtime.lastError = null;
  kvSet(db, "last_poll_ok_at", String(runtime.lastPollOkAt));
  kvSet(db, "last_poll_pages", String(pages));
  kvSet(db, "last_poll_new", String(runtime.lastPollNew));
  if (overlap) kvSet(db, "seen_overlap", "1");
  const serious = cap && kvGet(db, "seen_overlap") === "1";
  kvSet(db, "incremental_cap", serious ? "1" : "0");
  console.log(
    `avläsning sida=${pages} nya=${runtime.lastPollNew} överlapp=${overlap ? "ja" : "nej"} tak=${cap ? "ja" : "nej"}`,
  );
}

async function offerCarinfo(db: Db, ids: string[]) {
  if (!ids.length) return;
  const settings = getSettings(db);
  const stmt = db.prepare("SELECT id, regno, net_profit, origin FROM listings WHERE id = ?");
  for (const id of ids) {
    const row = stmt.get(id) as
      | { id: string; regno: string | null; net_profit: number | null; origin: string }
      | undefined;
    if (!row?.regno) continue;
    if (row.origin === "incremental" && (row.net_profit ?? -1) >= settings.profitThreshold) {
      enqueueCarinfo(db, row.id, row.regno, "candidate");
    }
  }
}

async function drainCarinfo(db: Db, carinfo: CarinfoClient) {
  if (carinfo.paused()) {
    runtime.phase = "Car.info är pausad efter ett stopp";
    return;
  }
  const job = nextCarinfo(db);
  if (!job) return;
  const settings = getSettings(db);
  const cache = carinfoCache(db, job.regno);
  const now = Date.now();
  const factsFresh = Boolean(cache?.facts_at && now - Number(cache.facts_at) < 30 * 86_400_000);
  const valueFresh = Boolean(cache?.valued_at && now - Number(cache.valued_at) < 21 * 86_400_000);
  runtime.phase = "hämtar Car.info för ett fynd";
  try {
    if (!factsFresh && quotaUsed(db, "plate") < settings.carinfoPlateQuota) {
      addQuota(db, "plate");
      const facts = await carinfo.plate(job.regno);
      if (facts) {
        saveCarinfoCache(db, job.regno, { facts });
        applyFacts(db, job.listingId, facts);
      }
    }
    if (!valueFresh && carinfo.configured() && quotaUsed(db, "val") < settings.carinfoDailyQuota && !carinfo.paused()) {
      addQuota(db, "val");
      const valuation = await carinfo.valuation(job.regno);
      if (!valuation.blocked && (valuation.privateBuy != null || valuation.companyBuy != null)) {
        saveCarinfoCache(db, job.regno, {
          company: valuation.companyBuy,
          privateBuy: valuation.privateBuy,
          accuracy: valuation.accuracy,
          similar: valuation.similarCount,
          valued: true,
          error: null,
        });
        applyCarinfoValue(db, job.listingId, {
          company: valuation.companyBuy,
          privateBuy: valuation.privateBuy,
          accuracy: valuation.accuracy,
        });
      } else {
        saveCarinfoCache(db, job.regno, { error: valuation.message, valued: false });
      }
    } else if (valueFresh && cache) {
      applyCarinfoValue(db, job.listingId, {
        company: cache.company,
        privateBuy: cache.private,
        accuracy: cache.accuracy,
      });
    }
    valueListings(db, [job.listingId]);
    await notifyDeals(db);
  } catch (error) {
    console.error("car.info", error instanceof Error ? error.message : error);
  } finally {
    dropCarinfo(db, job.regno);
  }
}

export async function lookupCarinfo(db: Db, carinfo: CarinfoClient, listingId: string, regno: string) {
  enqueueCarinfo(db, listingId, regno, "ondemand");
  await drainCarinfo(db, carinfo);
}

async function notifyDeals(db: Db) {
  const subs = db.prepare("SELECT COUNT(*) AS n FROM push_subs").get() as { n: number };
  if (!subs.n) return;
  for (const row of notifyReady(db)) {
    const profit = Math.round(row.net_profit ?? 0).toLocaleString("sv-SE");
    const price = Math.round(row.price ?? 0).toLocaleString("sv-SE");
    await sendPush(db, {
      title: `Fynd: ${row.heading}`,
      body: `${profit} kr i vinst · annons ${price} kr${row.location ? ` · ${row.location}` : ""}`,
      url: `/?bil=${row.id}`,
    });
    markNotified(db, row.id);
  }
}

async function sweepDue(db: Db): Promise<boolean> {
  const running = db.prepare("SELECT id FROM sweeps WHERE status = 'running' LIMIT 1").get();
  if (running) return true;
  if (forceSweep) return true;
  const last = Number(kvGet(db, "last_sweep_done_at") ?? 0);
  if (!last) return runtime.lastPollOkAt != null;
  return Date.now() - last > 12 * 60 * 60 * 1000;
}

async function stepSweep(db: Db, blocket: BlocketClient) {
  let sweep = loadSweep(db);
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
      noteGap(db, sweep, slice, "sidan gick inte att läsa");
      cursor.index += 1;
      cursor.page = 1;
    }
    saveSweep(db, sweep);
    return;
  }
  sweep.pages += 1;
  if (pageNo === 1 && page.matchCount > SLICE_CAP && !slice.force) {
    const children = await splitOversized({ ...slice, reported: page.matchCount }, (params) => blocket.count(params));
    const stuck = children.length <= 1 && (children[0]?.reported ?? page.matchCount) > SLICE_CAP;
    if (stuck) {
      slice.force = true;
      slice.reported = page.matchCount;
      noteGap(db, sweep, slice, `skivan har ${page.matchCount} träffar och går inte att dela under taket`);
    } else {
      cursor.slices.splice(cursor.index, 1, ...children.map((child) => ({ ...child, force: false, retries: 0 })));
      cursor.page = 1;
      saveSweep(db, sweep);
      return;
    }
  }
  if (pageNo === 1) slice.reported = page.matchCount || slice.reported;
  if (page.pagingCurrent === pageNo) {
    upsertListings(db, page.docs, {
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
    saveSweep(db, sweep);
    return;
  }
  const fetched = (
    db
      .prepare("SELECT COUNT(*) AS n FROM listings WHERE last_sweep_id = ? AND slice_key = ?")
      .get(sweep.id, slice.key) as { n: number }
  ).n;
  if (sliceMismatch(slice.reported, fetched) && (slice.retries ?? 0) < 1 && !slice.force) {
    slice.retries = 1;
    cursor.page = 1;
    saveSweep(db, sweep);
    return;
  }
  if (sliceMismatch(slice.reported, fetched) || (slice.force && slice.reported > SLICE_CAP)) {
    noteGap(db, sweep, slice, `Blocket ${slice.reported}, lästa ${fetched}`);
    cursor.failed.push(slice);
  } else {
    db.prepare("UPDATE gaps SET resolved_at = ? WHERE slice_key = ? AND resolved_at IS NULL").run(Date.now(), slice.key);
  }
  cursor.index += 1;
  cursor.page = 1;
  saveSweep(db, sweep);
  if (sweep.pages % 25 === 0) {
    console.log(`svep sidor=${sweep.pages} skiva=${cursor.index}/${cursor.slices.length}`);
  }
}

async function beginSweep(db: Db, blocket: BlocketClient): Promise<SweepRow | null> {
  runtime.phase = "planerar fullt svep";
  const root = await blocket.search({ page: "1" });
  if (root.matchCount) kvSet(db, "blocket_total", String(root.matchCount));
  upsertListings(db, root.docs, { origin: "sweep", sweepId: null, sliceKey: null, now: Date.now() });
  const planned = leavesFromTree(root.makes);
  if (root.matchCount && Math.abs(planned.partitionedHits - root.matchCount) > Math.max(25, root.matchCount * 0.01)) {
    db.prepare("INSERT INTO gaps(detected_at, kind, detail, slice_key) VALUES(?, ?, ?, ?)").run(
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
  const result = db
    .prepare(
      "INSERT INTO sweeps(status, started_at, blocket_total, cursor_json, pages, gaps) VALUES('running', ?, ?, ?, 0, 0)",
    )
    .run(now, root.matchCount, JSON.stringify(cursor));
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
    saveSweep(db, sweep);
    console.log(`svep kör om ${sweep.cursor.slices.length} skivor som inte stämde`);
    return;
  }
  const clean = sweep.cursor.failed.length === 0 && sweep.gaps === 0;
  if (clean) {
    const removed = finishSweepRemovals(db, sweep.id, sweep.started_at);
    kvSet(db, "ever_completed_sweep", "1");
    const snap = coverageSnapshot(db);
    if (snap.blocketTotal) kvSet(db, "best_ratio", String(snap.active / snap.blocketTotal));
    console.log(`fullt svep klart, borttagna ${removed}`);
  } else {
    console.log(`fullt svep avslutat med ${sweep.gaps} glapp`);
  }
  db.prepare("UPDATE sweeps SET status='done', finished_at=?, cursor_json=? WHERE id=?").run(
    Date.now(),
    JSON.stringify(sweep.cursor),
    sweep.id,
  );
  kvSet(db, "last_sweep_done_at", String(Date.now()));
  forceSweep = false;
}

function noteGap(db: Db, sweep: SweepRow, slice: Slice, detail: string) {
  sweep.gaps += 1;
  db.prepare("INSERT INTO gaps(detected_at, kind, detail, slice_key) VALUES(?, 'slice', ?, ?)").run(
    Date.now(),
    `${slice.label}: ${detail}`,
    slice.key,
  );
}

function loadSweep(db: Db): SweepRow | null {
  const row = db
    .prepare("SELECT id, started_at, pages, gaps, cursor_json FROM sweeps WHERE status='running' ORDER BY id DESC LIMIT 1")
    .get() as
    | { id: number; started_at: number; pages: number; gaps: number; cursor_json: string }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    started_at: row.started_at,
    pages: row.pages,
    gaps: row.gaps,
    cursor: JSON.parse(row.cursor_json) as Cursor,
  };
}

function saveSweep(db: Db, sweep: SweepRow) {
  db.prepare("UPDATE sweeps SET pages=?, gaps=?, cursor_json=? WHERE id=?").run(
    sweep.pages,
    sweep.gaps,
    JSON.stringify(sweep.cursor),
    sweep.id,
  );
}

async function raiseHealth(db: Db) {
  const snap = coverageSnapshot(db);
  const openGaps = (
    db.prepare("SELECT COUNT(*) AS n FROM gaps WHERE resolved_at IS NULL").get() as { n: number }
  ).n;
  const report = assessHealth({
    now: Date.now(),
    processUpSince: runtime.startedAt,
    lastPollOkAt: runtime.lastPollOkAt,
    storedActive: snap.active,
    blocketTotal: snap.blocketTotal,
    bestRatio: kvGet(db, "best_ratio") == null ? null : Number(kvGet(db, "best_ratio")),
    everCompletedSweep: kvGet(db, "ever_completed_sweep") === "1",
    incrementalCapSinceOverlap: kvGet(db, "incremental_cap") === "1",
    openSliceGaps: openGaps,
  });
  const fresh = syncAlerts(db, report.alerts);
  const subs = (db.prepare("SELECT COUNT(*) AS n FROM push_subs").get() as { n: number }).n;
  if (!subs) return;
  for (const alert of fresh) {
    await sendPush(db, { title: "Car Deal", body: alert.text, url: "/?vy=tackning" });
    markAlertPushed(db, alert.id);
  }
}

export function statusPayload(db: Db) {
  const snap = coverageSnapshot(db);
  const running = loadSweep(db);
  const openGaps = db
    .prepare("SELECT id, kind, detail, detected_at FROM gaps WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 12")
    .all();
  return {
    runtime: { ...runtime, requests: runtime.requests },
    coverage: snap,
    ratio: snap.blocketTotal ? snap.active / snap.blocketTotal : null,
    delays: delayStats(db),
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
    lastSweepDoneAt: Number(kvGet(db, "last_sweep_done_at") ?? 0) || null,
    everCompletedSweep: kvGet(db, "ever_completed_sweep") === "1",
  };
}

export function parseLookup(raw: string): { id?: string; regno?: string; text: string } {
  const text = raw.trim();
  const item = text.match(/blocket\.se\/(?:mobility\/)?item\/(\d+)/i);
  if (item) return { id: item[1], text };
  if (/^\d{6,}$/.test(text)) return { id: text, text };
  const regno = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (/^[A-Z]{3}\d{2}[A-Z0-9]$/.test(regno) || /^[A-Z]{3}\d{3}$/.test(regno)) return { regno, text };
  return { text };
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
