import { BlocketBlocked, BlocketClient, type SearchPage } from "./blocket.js";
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
  queueCarinfoCandidates,
  planUpsert,
  revalueModel,
  saveCarinfoCache,
  syncAlerts,
  upsertListings,
  valueListings,
  valuePending,
  valueSlice,
  type Statement,
} from "./catalog.js";
import { getSettings, kvGet, kvSet, type Db } from "./db.js";
import { assessHealth } from "./health.js";
import { dbStats } from "./sql-client.js";
import { trainAndStore } from "./market-store.js";
import { MARKET_CODE } from "./market.js";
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
  let failures = 0;
  startTickWatchdog();
  while (!stopped && Date.now() < deadlineMs) {
    const before = Date.now();
    try {
      tickStartedAt = Date.now();
      await tick(db, blocket, carinfo);
      tickStartedAt = 0;
      failures = 0;
    } catch (error) {
      // Inget enskilt fel får avsluta processen. Logga, vänta en stund och fortsätt.
      failures += 1;
      const wait = Math.min(60_000, 3000 * 2 ** Math.min(failures - 1, 5));
      tickStartedAt = 0;
      runtime.lastError = error instanceof Error ? error.message : String(error);
      runtime.phase = "fel, försöker igen";
      console.log(`tick: fel nr ${failures}, väntar ${Math.round(wait / 1000)} s: ${String(runtime.lastError).slice(0, 200)}`);
      await sleep(Math.min(wait, Math.max(0, deadlineMs - Date.now())));
      continue;
    }
    if (Date.now() - before < 200) await sleep(400);
  }
  try {
    await flushSweep(db);
  } catch (error) {
    console.log(`flushSweep: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
  }
}

/**
 * Sista skyddet: om ett enda steg i loopen står stilla längre än TICK_HANG_MS (till exempel ett anrop
 * utan tidsgräns) avslutas processen med fel. Steget "Starta en ny run if this one failed" i crawl.yml
 * startar då en ny körning direkt, i stället för att vänta på vakthunden i upp till 12–15 minuter.
 */
const TICK_HANG_MS = Number(process.env.TICK_HANG_MS ?? 6 * 60_000);
/** Så länge utan lyckad avläsning (ms) innan processen avslutar sig själv. 0 = av. */
const POLL_STALL_EXIT_MS = Number(process.env.POLL_STALL_EXIT_MS ?? 30 * 60_000);
let tickStartedAt = 0;
let watchdogTimer: NodeJS.Timeout | null = null;
function startTickWatchdog() {
  if (watchdogTimer || !(TICK_HANG_MS > 0)) return;
  watchdogTimer = setInterval(() => {
    if (tickStartedAt && Date.now() - tickStartedAt > TICK_HANG_MS) {
      console.log(`vakthund i processen: steget "${runtime.phase}" har stått stilla i ${Math.round((Date.now() - tickStartedAt) / 1000)} s. Avslutar så att en ny körning tar över.`);
      process.exit(3);
    }
    // Ingen lyckad avläsning på lång tid (Blocket svarar 403 mot just den här körningens IP-adress, eller något annat har fastnat):
    // avsluta med fel så att steget "Start a new run if this one failed" startar en ny körning. Pausen på 15 min mot Blocket gäller
    // fortfarande, och en ny körning väntar lika länge innan den ger upp, så det blir inga snabba omstarter mot Blocket.
    const lastOk = runtime.lastPollOkAt ?? runtime.startedAt;
    if (POLL_STALL_EXIT_MS > 0 && Date.now() - lastOk > POLL_STALL_EXIT_MS) {
      console.log(`vakthund i processen: ingen lyckad avläsning på ${Math.round((Date.now() - lastOk) / 60_000)} min. Avslutar så att en ny körning tar över.`);
      process.exit(4);
    }
  }, 15_000);
  watchdogTimer.unref();
}

/** Sidoarbete (notiser, larm, Car.info-kö) får misslyckas utan att störa avläsningen. */
async function sideTask(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (error) {
    console.log(`${label}: fel, fortsätter: ${String((error as Error)?.message ?? error).slice(0, 160)}`);
  }
}

let blockedNoteAt = 0;
let lastHousekeepAt = 0;
const HOUSEKEEP_MS = 60_000;

/**
 * Larm, push, Car.info-kön. Det här är billiga anrop var för sig men ett tiotal nätverksrundor,
 * så under ett svep körs de högst en gång i minuten i stället för efter varje sida.
 */
async function housekeeping(db: Db, carinfo: CarinfoClient, force = false) {
  if (!force && Date.now() - lastHousekeepAt < HOUSEKEEP_MS) return;
  lastHousekeepAt = Date.now();
  await notifyDeals(db);
  await queueCandidatesThrottled(db);
  await drainCarinfo(db, carinfo);
  await raiseHealth(db);
}

async function tick(db: Db, blocket: BlocketClient, carinfo: CarinfoClient) {
  if (blocket.blocked()) {
    runtime.phase = "Blocket har pausat oss. Vi väntar, utan att byta identitet.";
    if (Date.now() - blockedNoteAt > 10 * 60_000) {
      blockedNoteAt = Date.now();
      await kvSet(db, "blocket_blocked_until", String(Date.now() + 15 * 60_000)).catch(() => undefined);
    }
    await sleep(5000);
    await raiseHealth(db);
    return;
  }
  // Nya annonser först, var minut, även mitt i ett svep.
  if (forcePoll || Date.now() >= nextPollAt) {
    forcePoll = false;
    await runPoll(db, blocket);
    nextPollAt = Date.now() + 60_000;
    await sideTask("notiser", () => notifyDeals(db));
    await sideTask("hälsa", () => raiseHealth(db));
    const late = Date.now() - (nextPollAt - 60_000);
    if (late > 90_000) console.log(`avläsning: tog ${Math.round(late / 1000)} s`);
    return;
  }
  // Marknadsmodellen: tränas om dagligen (oftare medan databasen växer), sedan värderas allt om i små steg.
  if (nextPollAt - Date.now() > 15_000 && Date.now() > marketBackoffUntil && Date.now() - marketChunkEndedAt > 4000) {
    // Fel i marknadsmodellen får aldrig stoppa avläsningen eller svepet.
    try {
      const did = await marketMaintenance(db);
      marketChunkEndedAt = Date.now();
      if (did) return;
    } catch (error) {
      marketBackoffUntil = Date.now() + 20 * 60 * 1000;
      marketQueue = null;
      console.log(`marknadsmodell: fel, försöker igen om 20 min: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    }
  }
  if (await sweepDue(db)) {
    runtime.phase = "fullt svep";
    await stepSweep(db, blocket);
    // Värdering sker per färdig skiva i stepSweep. Här bara det som är billigt och sällan.
    await housekeeping(db, carinfo);
    return;
  }
  const valued = await valuePendingSteps(db);
  if (valued > 0) {
    runtime.phase = "värderar lagrade bilar";
    await notifyDeals(db, true);
  } else if (Date.now() + 20_000 < nextPollAt) {
    runtime.phase = "väntar på nya annonser";
    await queueCandidatesThrottled(db);
    await drainCarinfo(db, carinfo);
  }
  await housekeeping(db, carinfo);
  // Inget att göra: vänta till nästa avläsning (högst 5 s i taget) i stället för att fråga databasen varje sekund.
  if (valued === 0) await sleep(Math.max(300, Math.min(IDLE_SLEEP_MS, nextPollAt - Date.now() - 200)));
}

const IDLE_SLEEP_MS = Number(process.env.IDLE_SLEEP_MS ?? 5000);

let marketQueue: Array<{ make_key: string; model_key: string }> | null = null;
let marketQueueVersion: string | null = null;
let marketCheckAt = 0;
const MARKET_RETRAIN_MS = 24 * 60 * 60 * 1000;
const MARKET_GROWTH_MS = 2 * 60 * 60 * 1000;
let marketBackoffUntil = 0;
/** REVALUE_OLD=1 slår på omvärdering av alla gamla annonser efter varje omträning (dyrt i Turso-läsningar). */
const REVALUE_OLD = process.env.REVALUE_OLD === "1";
/** Efter varje omvärderingssteg får svepet gå minst fyra sekunder, annars svälter omvärderingen svepet. */
let marketChunkEndedAt = 0;

/** Returnerar true om den gjorde något (så att tick avslutas och nästa avläsning hinns med). */
async function marketMaintenance(db: Db): Promise<boolean> {
  if (marketQueue && marketQueue.length) {
    runtime.phase = `värderar om med ny marknadsmodell (${marketQueue.length} modeller kvar)`;
    // Sluta i god tid före nästa avläsning, så att omvärderingen aldrig försenar nya annonser.
    const until = Math.min(Date.now() + 5000, nextPollAt - 5000);
    let written = 0;
    let done = 0;
    while (marketQueue.length && Date.now() < until) {
      const next = marketQueue.shift()!;
      written += await revalueModel(db, next.make_key, next.model_key);
      done += 1;
    }
    if (done && marketQueue.length && marketQueueVersion) {
      // Spara var kön står, så att en omstart fortsätter i stället för att börja om från början.
      await kvSet(db, "market_revalue_progress", JSON.stringify({ version: marketQueueVersion, left: marketQueue }));
    }
    if (written) await notifyDeals(db);
    if (!marketQueue.length) {
      await kvSet(db, "market_revalued", marketQueueVersion ?? "");
      console.log(`marknadsmodell: omvärdering klar (${marketQueueVersion})`);
      marketQueue = null;
    }
    return true;
  }
  if (Date.now() < marketCheckAt) return false;
  marketCheckAt = Date.now() + 5 * 60_000;
  const metaRaw = await kvGet(db, "market_meta");
  const meta = metaRaw ? (JSON.parse(metaRaw) as { version: string; trainedAt: number; n: number; code?: number }) : null;
  const stats = await kvGet(db, "stats_json");
  const active = stats ? Number((JSON.parse(stats) as { active?: number }).active ?? 0) : 0;
  const age = meta ? Date.now() - meta.trainedAt : Infinity;
  // Ny modellform i koden (MARKET_CODE) tränas om direkt, så att gammal modell inte används med nya särdrag.
  const due = !meta || (meta.code ?? 1) !== MARKET_CODE || age > MARKET_RETRAIN_MS || (active > meta.n * 1.3 && age > MARKET_GROWTH_MS);
  let version = meta?.version ?? null;
  if (due) {
    runtime.phase = "tränar marknadsmodellen";
    const summary = await trainAndStore(db);
    if (!summary) return false;
    console.log(
      `marknadsmodell: ${summary.n} bilar, ${summary.groups} grupper, kontroll MdAPE ${summary.holdoutMdape?.toFixed(1)} % ` +
        `täckning ${summary.holdoutCoverage?.toFixed(0)} %, Car.info-faktor ${summary.saleFactor.toFixed(3)} (n=${summary.carinfoN}), ${summary.ms} ms`,
    );
    version = summary.version;
  } else if (!version || (await kvGet(db, "market_revalued")) === version) {
    return false;
  }
  if (!REVALUE_OLD) {
    // Gamla annonser värderas inte om med varje ny modell (miljontals radläsningar). Nya annonser får alltid den senaste modellen.
    await kvSet(db, "market_revalued", version);
    console.log(`marknadsmodell: omvärdering av gamla annonser hoppas över (${version})`);
    return false;
  }
  const savedRaw = await kvGet(db, "market_revalue_progress");
  let saved: { version: string; left: Array<{ make_key: string; model_key: string }> } | null = null;
  try {
    saved = savedRaw ? JSON.parse(savedRaw) : null;
  } catch {
    saved = null;
  }
  if (saved && saved.version === version && Array.isArray(saved.left) && saved.left.length) {
    marketQueue = saved.left;
    console.log(`marknadsmodell: fortsätter omvärderingen (${marketQueue.length} modeller kvar)`);
  } else {
    marketQueue = await db.all<{ make_key: string; model_key: string }>(
      `SELECT make_key, model_key FROM listings WHERE status = 'active' AND make_key IS NOT NULL AND model_key IS NOT NULL
       GROUP BY make_key, model_key ORDER BY MAX(COALESCE(net_profit, 0)) DESC`,
    );
  }
  marketQueueVersion = version;
  return true;
}

const BULK_NEW_PAGE = 30;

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
    // Vid kallstart är hela sidan ny. Då väntar värderingen tills skivan är färdigläst, annars blir den fel och långsam.
    if (touched.length && touched.length <= BULK_NEW_PAGE) {
      // Annonserna är redan sparade. Går värderingen fel står de kvar som väntande och tas av valuePending.
      try {
        await valueListings(db, touched);
        await notifyDeals(db, true, touched);
        await offerCarinfo(db, touched);
      } catch (error) {
        console.log(`avläsning: värdering av ${touched.length} bilar gick fel, de står kvar som väntande: ${String((error as Error)?.message ?? error).slice(0, 160)}`);
      }
    }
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
  const rows = await db.all<{ id: string; regno: string | null; net_profit: number | null; origin: string }>(
    `SELECT id, regno, net_profit, origin FROM listings WHERE id IN (${ids.map(() => "?").join(",")})`,
    ...ids,
  );
  for (const row of rows) {
    if (!row.regno) continue;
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
  const settings = await getSettings(db);
  const valLeft = carinfo.configured() && (await quotaUsed(db, "val")) < settings.carinfoDailyQuota;
  const plateLeft = (await quotaUsed(db, "plate")) < settings.carinfoPlateQuota;
  if (!valLeft && !plateLeft) return;
  const job = await nextCarinfo(db);
  if (!job) return;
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
    await notifyDeals(db, true, [job.listingId]);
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

/** Värderar väntande bilar i små steg, och slutar i god tid före nästa avläsning. */
async function valuePendingSteps(db: Db): Promise<number> {
  const stop = Math.min(Date.now() + 15_000, nextPollAt - 5000);
  let total = 0;
  for (;;) {
    const n = await valuePending(db, 40);
    total += n;
    if (n < 40 || Date.now() >= stop) break;
  }
  return total;
}

let lastNotifyAt = 0;
/**
 * Den fullständiga notiskontrollen läser alla annonser från de senaste timmarna (flera tusen rader). Nya annonser kontrolleras
 * direkt och billigt med sina egna id (se notifyDeals), så den här körs bara som skyddsnät för sådant som värderats på annat sätt.
 */
const NOTIFY_MIN_GAP_MS = Number(process.env.NOTIFY_FULL_GAP_MS ?? 15 * 60_000);
let lastCandidatesAt = 0;
const CANDIDATES_MIN_GAP_MS = Number(process.env.CANDIDATES_GAP_MS ?? 20 * 60_000);
const CANDIDATES_LOOKBACK_MS = 12 * 3600_000;

/** Samma sökning som queueCarinfoCandidates men högst var 20:e minut och bara 12 timmar bakåt. Nya annonser köas direkt vid inläsningen (offerCarinfo). */
async function queueCandidatesThrottled(db: Db) {
  if (Date.now() - lastCandidatesAt < CANDIDATES_MIN_GAP_MS) return;
  lastCandidatesAt = Date.now();
  await queueCarinfoCandidates(db, 40, Date.now(), CANDIDATES_LOOKBACK_MS);
}

/**
 * ids: kontrollerar bara de bilarna (nyss inlästa eller nyss uppdaterade), alltid direkt.
 * force utan ids: full kontroll nu. Annars full kontroll högst var 15:e minut.
 */
async function notifyDeals(db: Db, force = false, ids?: string[]) {
  if (ids && !ids.length) return;
  if (!ids && !force && Date.now() - lastNotifyAt < NOTIFY_MIN_GAP_MS) return;
  if (!ids) lastNotifyAt = Date.now();
  const subs = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM push_subs");
  if (!subs?.n) return;
  for (const row of await notifyReady(db, Date.now(), ids)) {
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

/**
 * Hur ofta hela Blocket går igenom. Det är den dyraste enskilda delen av databasläsningarna (tiotals miljoner rader per svep),
 * och nya annonser hämtas ändå varje minut av avläsningen. Därför:
 *  - kv-nyckeln sweep_interval_hours styr: ett tal i timmar (t.ex. 24 eller 168), 0 = aldrig (bara nödsvep).
 *  - utan nyckel är svepet pausat till SWEEP_RESUME_AT (standard 2027-01-01, då gratiskvoten nollställs) och går sedan dagligen.
 *  - ett nödsvep körs oavsett (högst ett per 48 h) när avläsningen tappat kontakten med kända annonser (incremental_cap = 1).
 */
const SWEEP_POLICY_TTL_MS = 5 * 60_000;
let sweepPolicy: { at: number; hours: number | null; emergency: boolean } | null = null;

export function resetSweepPolicy() {
  sweepPolicy = null;
}

async function loadSweepPolicy(db: Db) {
  if (sweepPolicy && Date.now() - sweepPolicy.at < SWEEP_POLICY_TTL_MS) return sweepPolicy;
  const raw = await kvGet(db, "sweep_interval_hours");
  const hours = raw == null || raw.trim() === "" || !Number.isFinite(Number(raw)) ? null : Number(raw);
  const emergency = (await kvGet(db, "incremental_cap")) === "1";
  sweepPolicy = { at: Date.now(), hours, emergency };
  return sweepPolicy;
}

export async function sweepIntervalMs(db: Db, now = Date.now()): Promise<number> {
  const policy = await loadSweepPolicy(db);
  let interval: number;
  if (policy.hours != null) interval = policy.hours > 0 ? policy.hours * 3600_000 : Infinity;
  else {
    const resume = Date.parse(process.env.SWEEP_RESUME_AT ?? "2027-01-01T00:00:00+01:00");
    interval = now >= resume ? 24 * 3600_000 : Infinity;
  }
  if (policy.emergency) interval = Math.min(interval, 48 * 3600_000);
  return interval;
}

let sweepCheckedAt = 0;
const SWEEP_CHECK_GAP_MS = 30_000;

async function sweepDue(db: Db): Promise<boolean> {
  if (live) return true;
  if (forceSweep) return true;
  // Frågan om ett svep ska starta ställs högst varje halv minut. Det är bara den här processen som startar svep.
  if (Date.now() - sweepCheckedAt < SWEEP_CHECK_GAP_MS) return false;
  const due = await sweepDueNow(db);
  if (!due) sweepCheckedAt = Date.now();
  return due;
}

async function sweepDueNow(db: Db): Promise<boolean> {
  const running = await db.get("SELECT id FROM sweeps WHERE status = 'running' LIMIT 1");
  if (running) return true;
  if (forceSweep) return true;
  const last = Number((await kvGet(db, "last_sweep_done_at")) ?? 0);
  if (!last) return runtime.lastPollOkAt != null;
  return Date.now() - last > (await sweepIntervalMs(db));
}

/** Svepet hålls i minnet. Pekaren (flera hundra kB) skrivs till databasen sällan, inte efter varje sida. */
let live: SweepRow | null = null;
let unsavedSteps = 0;
const SAVE_EVERY_STEPS = 8;
let prefetched: { key: string; promise: Promise<SearchPage> } | null = null;
/** Vad den pågående skivan hittills läst, så att slutkontrollen inte behöver en fråga till databasen. */
let sliceSeen: { key: string; ids: Set<string>; models: Map<string, { make_key: string; model_key: string }>; complete: boolean; touched: number } | null = null;
const timing: { blocketMs: number; startedAt: number; pages: number; mark?: { at: number; pages: number; calls: number; dbMs: number } } = { blocketMs: 0, startedAt: Date.now(), pages: 0 };

function markStep(sweep: SweepRow): Statement[] {
  unsavedSteps += 1;
  if (unsavedSteps < SAVE_EVERY_STEPS) return [];
  unsavedSteps = 0;
  return [saveStatement(sweep)];
}

/** Hämtar nästa sida medan databasen skriver den förra. Fortfarande ett anrop i taget mot Blocket. */
function prefetchPage(blocket: BlocketClient, sweepId: number, slice: Slice, pageNo: number) {
  const promise = blocket.search({ ...slice.params, page: String(pageNo) });
  promise.catch(() => undefined);
  prefetched = { key: `${sweepId}|${slice.key}|${pageNo}`, promise };
}

/** Glömmer det som hålls i minnet, som vid en ny process. Används av tester. */
export function resetSweepMemory() {
  live = null;
  prefetched = null;
  sliceSeen = null;
  unsavedSteps = 0;
  nextPollAt = 0;
  sweepCheckedAt = 0;
  lastHousekeepAt = 0;
  marketQueue = null;
  marketCheckAt = 0;
}

export async function flushSweep(db: Db) {
  if (live && unsavedSteps > 0) {
    unsavedSteps = 0;
    await saveSweep(db, live);
  }
}

async function stepSweep(db: Db, blocket: BlocketClient) {
  let sweep = live ?? (await loadSweep(db));
  if (!sweep) {
    forceSweep = false;
    sweep = await beginSweep(db, blocket);
    if (!sweep) return;
  }
  live = sweep;
  const cursor = sweep.cursor;
  if (cursor.index >= cursor.slices.length) {
    await finishSweep(db, sweep);
    return;
  }
  const slice = cursor.slices[cursor.index];
  const pageNo = cursor.page || 1;
  runtime.phase = `fullt svep ${cursor.index + 1}/${cursor.slices.length}: ${slice.label}`;
  let page: SearchPage;
  try {
    const wanted = `${sweep.id}|${slice.key}|${pageNo}`;
    const early = prefetched;
    prefetched = null;
    const askedAt = Date.now();
    page =
      early && early.key === wanted
        ? await early.promise
        : await blocket.search({ ...slice.params, page: String(pageNo) });
    timing.blocketMs += Date.now() - askedAt;
    timing.pages += 1;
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
  const done =
    page.pagingCurrent !== pageNo ||
    page.end ||
    page.docs.length === 0 ||
    pageNo >= page.pagingLast ||
    pageNo >= 50;
  if (!done) prefetchPage(blocket, sweep.id, slice, pageNo + 1);
  else if (cursor.index + 1 < cursor.slices.length) prefetchPage(blocket, sweep.id, cursor.slices[cursor.index + 1], 1);
  if (pageNo === 1 || !sliceSeen || sliceSeen.key !== slice.key) {
    sliceSeen = { key: slice.key, ids: new Set(), models: new Map(), complete: pageNo === 1, touched: 0 };
  }
  if (page.pagingCurrent === pageNo) {
    for (const doc of page.docs) {
      sliceSeen.ids.add(doc.id);
      if (doc.makeKey && doc.modelKey) sliceSeen.models.set(`${doc.makeKey}|${doc.modelKey}`, { make_key: doc.makeKey, model_key: doc.modelKey });
    }
  }
  const plan =
    page.pagingCurrent === pageNo
      ? await planUpsert(db, page.docs, {
          origin: "sweep",
          sweepId: sweep.id,
          sliceKey: slice.key,
          now: Date.now(),
        })
      : { touched: [] as string[], statements: [] as Statement[] };
  const planned = plan.statements;
  if (sliceSeen && sliceSeen.key === slice.key) sliceSeen.touched += plan.touched.length;
  if (!done) {
    cursor.page = pageNo + 1;
    // Sidans skrivningar och (ibland) pekaren går i ett enda anrop till databasen.
    await db.batch([...planned, ...markStep(sweep)]);
    if (sweep.pages % 25 === 0) {
      console.log(`svep sidor=${sweep.pages} skiva=${cursor.index + 1}/${cursor.slices.length} ${slice.label} ${progressNote()}`);
    }
    return;
  }
  let fetched: number;
  let gapsResolved = false;
  if (sliceSeen && sliceSeen.key === slice.key && sliceSeen.complete) {
    fetched = sliceSeen.ids.size;
    if (!sliceMismatch(slice.reported, fetched) && !(slice.force && slice.reported > SLICE_CAP)) {
      // Sidans skrivningar och markeringen att glappet är löst går i samma anrop.
      await db.batch([
        ...planned,
        { sql: "UPDATE gaps SET resolved_at = ? WHERE slice_key = ? AND resolved_at IS NULL", args: [Date.now(), slice.key] },
      ]);
      gapsResolved = true;
    } else {
      await db.batch(planned);
    }
  } else {
    await db.batch(planned);
    fetched = (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM listings WHERE last_sweep_id = ? AND slice_key = ?", sweep.id, slice.key))?.n ?? 0;
  }
  const models = sliceSeen && sliceSeen.key === slice.key && sliceSeen.complete ? [...sliceSeen.models.values()] : undefined;
  if (sliceMismatch(slice.reported, fetched) && (slice.retries ?? 0) < 1 && !slice.force) {
    slice.retries = 1;
    cursor.page = 1;
    await saveSweep(db, sweep);
    return;
  }
  if (sliceMismatch(slice.reported, fetched) || (slice.force && slice.reported > SLICE_CAP)) {
    await noteGap(db, sweep, slice, `Blocket ${slice.reported}, lästa ${fetched}`);
    cursor.failed.push(slice);
    cursor.index += 1;
    cursor.page = 1;
    await saveSweep(db, sweep);
  } else {
    if (!gapsResolved) await db.run("UPDATE gaps SET resolved_at = ? WHERE slice_key = ? AND resolved_at IS NULL", Date.now(), slice.key);
    // Skivan är komplett i databasen, så nu går det att värdera dess modeller på riktigt.
    // Bara skivor där något är nytt eller ändrat behöver värderas. Resten tas av valuePending.
    if (!sliceSeen || sliceSeen.key !== slice.key || !sliceSeen.complete || sliceSeen.touched > 0) {
      await valueSlice(db, sweep.id, slice.key, models);
    } else if (sweep.pages % 20 === 0) {
      await valuePending(db, 150);
    }
    cursor.index += 1;
    cursor.page = 1;
    await db.batch(markStep(sweep));
  }
  if (sweep.pages % 25 === 0) {
    console.log(`svep sidor=${sweep.pages} skiva=${cursor.index}/${cursor.slices.length} ${progressNote()}`);
  }
}

function progressNote(): string {
  const now = Date.now();
  const recent = timing.mark ?? { at: timing.startedAt, pages: 0, calls: 0, dbMs: 0 };
  const dPages = Math.max(1, timing.pages - recent.pages);
  const perMinute = (dPages / Math.max(1, now - recent.at)) * 60_000;
  const wait = timing.pages ? Math.round(timing.blocketMs / timing.pages) : 0;
  const note = `(${perMinute.toFixed(1)} sidor/min senaste, ${((timing.pages / Math.max(1, now - timing.startedAt)) * 60_000).toFixed(1)} totalt, ` +
    `Blocket väntan ${wait} ms/sida, databas ${Math.round((dbStats.ms - recent.dbMs) / dPages)} ms och ${((dbStats.calls - recent.calls) / dPages).toFixed(1)} anrop/sida, ${dbStats.retries} omförsök)`;
  timing.mark = { at: now, pages: timing.pages, calls: dbStats.calls, dbMs: dbStats.ms };
  return note;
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
  prefetched = null;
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
  live = null;
  unsavedSteps = 0;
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

function saveStatement(sweep: SweepRow): Statement {
  return {
    sql: "UPDATE sweeps SET pages=?, gaps=?, cursor_json=? WHERE id=?",
    args: [sweep.pages, sweep.gaps, JSON.stringify(sweep.cursor), sweep.id],
  };
}

async function saveSweep(db: Db, sweep: SweepRow) {
  unsavedSteps = 0;
  const statement = saveStatement(sweep);
  await db.run(statement.sql, ...statement.args);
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
