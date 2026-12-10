import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import type { Costs, DealView, Settings, SortKey, TaxModel } from "../shared/types.js";
import { checkPassword, createSession, dropSession, ensurePassword, validSession } from "./auth.js";
import { BlocketClient } from "./blocket.js";
import { CarinfoClient } from "./carinfo.js";
import {
  compsFor,
  dealCosts,
  enqueueCarinfo,
  filterOptions,
  getDeal,
  listDeals,
  openAlerts,
  quotaUsed,
  recomputeStoredProfits,
  updateDeal,
  upsertListings,
  valueListings,
} from "./catalog.js";
import { getSettings, openDatabase, saveSettings } from "./db.js";
import { backtestSummary } from "./catalog.js";
import {
  fetchListing,
  lookupCarinfo,
  parseLookup,
  requestPollNow,
  requestSweepNow,
  startJobs,
  statusPayload,
} from "./jobs.js";
import { loadVapid } from "./push.js";

const port = Number(process.env.PORT ?? 8787);
const dataDir = resolve(process.env.CARDEAL_DATA_DIR ?? "./data");
const publicUrl = process.env.PUBLIC_URL ?? `http://127.0.0.1:${port}`;

ensurePassword(dataDir, process.env.CARDEAL_PASSWORD);
const db = openDatabase(resolve(dataDir, "cardeal.db"));
const blocket = new BlocketClient(Number(process.env.BLOCKET_GAP_MS ?? 380));
const carinfo = new CarinfoClient(dataDir, process.env.CARINFO_USERNAME ?? "", process.env.CARINFO_PASSWORD ?? "");
const vapid = loadVapid(dataDir, publicUrl);

const app = Fastify({ logger: false });
await app.register(cookie);

app.addHook("onRequest", async (request, reply) => {
  if (!request.url.startsWith("/api/") || request.url.startsWith("/api/login") || request.url === "/api/health") {
    return;
  }
  const token = (request.cookies as { cd_session?: string }).cd_session;
  if (!validSession(db, token)) {
    reply.code(401).send({ error: "Logga in" });
  }
});

app.get("/api/health", async () => ({ ok: true }));

app.post("/api/login", async (request, reply) => {
  const password = (request.body as { password?: string })?.password ?? "";
  if (!checkPassword(dataDir, password)) {
    reply.code(401).send({ error: "Fel lösenord" });
    return;
  }
  const token = createSession(db);
  reply.setCookie("cd_session", token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 30 * 86_400,
    secure: publicUrl.startsWith("https"),
  });
  return { ok: true };
});

app.post("/api/logout", async (request, reply) => {
  dropSession(db, (request.cookies as { cd_session?: string }).cd_session);
  reply.clearCookie("cd_session", { path: "/" });
  return { ok: true };
});

app.get("/api/me", async () => ({ ok: true }));

app.get("/api/deals", async (request) => {
  const q = request.query as Record<string, string | undefined>;
  const view: DealView = q.view === "unvalued" || q.view === "all" ? q.view : "fynd";
  const sort: SortKey =
    q.sort === "profit" || q.sort === "margin" || q.sort === "price" || q.sort === "risk" ? q.sort : "newest";
  return listDeals(db, {
    view,
    sort,
    page: Math.max(1, Number(q.page ?? 1)),
    pageSize: 20,
    q: q.q,
    make: q.make,
    fuel: q.fuel,
    segment: q.segment,
    yearMin: num(q.yearMin),
    yearMax: num(q.yearMax),
    priceMin: num(q.priceMin),
    priceMax: num(q.priceMax),
  });
});

app.get("/api/deals/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  const deal = getDeal(db, id);
  if (!deal) {
    reply.code(404).send({ error: "Bilen finns inte" });
    return;
  }
  const extra = dealCosts(db, id);
  return {
    deal,
    costs: extra?.costs,
    costsCustom: extra?.custom ?? false,
    haircutOverride: extra?.haircut ?? null,
    taxOverride: extra?.tax ?? null,
    comps: compsFor(db, id),
  };
});

app.patch("/api/deals/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  if (!getDeal(db, id)) {
    reply.code(404).send({ error: "Bilen finns inte" });
    return;
  }
  const body = request.body as { costs?: Costs; taxModel?: TaxModel | null; haircutPct?: number | null };
  updateDeal(db, id, body);
  return { deal: getDeal(db, id), comps: compsFor(db, id) };
});

app.post("/api/lookup", async (request, reply) => {
  const query = parseLookup(String((request.body as { query?: string })?.query ?? ""));
  if (!query.id && !query.regno && query.text.length < 2) {
    reply.code(400).send({ error: "Klistra in en Blocket-länk eller ett registreringsnummer" });
    return;
  }
  const existing = query.id
    ? getDeal(db, query.id)
    : query.regno
      ? getDealByRegno(query.regno)
      : null;
  let id = existing?.id;
  if (!id) {
    const doc = await fetchListing(blocket, query);
    if (!doc) {
      reply.code(404).send({ error: "Hittade ingen begagnad bil på Blocket" });
      return;
    }
    upsertListings(db, [doc], { origin: "lookup", sweepId: null, sliceKey: null, now: Date.now() });
    id = doc.id;
  }
  valueListings(db, [id]);
  const deal = getDeal(db, id);
  if (deal?.regno) {
    enqueueCarinfo(db, id, deal.regno, "ondemand");
    await lookupCarinfo(db, carinfo, id, deal.regno);
  }
  return { deal: getDeal(db, id), comps: compsFor(db, id) };
});

app.get("/api/status", async () => {
  const settings = getSettings(db);
  return {
    ...statusPayload(db),
    backtest: backtestSummary(db),
    alerts: openAlerts(db),
    carinfo: {
      configured: carinfo.configured(),
      paused: carinfo.paused(),
      valuationUsed: quotaUsed(db, "val"),
      valuationQuota: settings.carinfoDailyQuota,
      plateUsed: quotaUsed(db, "plate"),
      plateQuota: settings.carinfoPlateQuota,
    },
    threshold: settings.profitThreshold,
    blocketBlocked: blocket.blocked(),
  };
});

app.get("/api/settings", async () => getSettings(db));

app.put("/api/settings", async (request) => {
  const body = request.body as Partial<Settings>;
  const current = getSettings(db);
  const next: Settings = {
    ...current,
    ...body,
    costs: { ...current.costs, ...(body.costs ?? {}) },
    profitThreshold: clamp(body.profitThreshold ?? current.profitThreshold, 0, 1_000_000),
    haircutPct: clamp(body.haircutPct ?? current.haircutPct, 0, 40),
    staleAfterDays: clamp(body.staleAfterDays ?? current.staleAfterDays, 0, 365),
    staleStepPct: clamp(body.staleStepPct ?? current.staleStepPct, 0, 20),
    staleMaxExtra: clamp(body.staleMaxExtra ?? current.staleMaxExtra, 0, 30),
    carinfoDailyQuota: clamp(body.carinfoDailyQuota ?? current.carinfoDailyQuota, 0, 50),
    carinfoPlateQuota: clamp(body.carinfoPlateQuota ?? current.carinfoPlateQuota, 0, 80),
    taxModel: body.taxModel === "vmb" || body.taxModel === "avdrag" || body.taxModel === "ingen" ? body.taxModel : current.taxModel,
  };
  saveSettings(db, next);
  recomputeStoredProfits(db);
  return next;
});

app.get("/api/filters", async () => filterOptions(db));

app.get("/api/push/key", async () => ({ publicKey: vapid.publicKey }));

app.post("/api/push/subscribe", async (request, reply) => {
  const body = request.body as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (!body.endpoint || !body.keys?.p256dh || !body.keys.auth) {
    reply.code(400).send({ error: "Ofullständig prenumeration" });
    return;
  }
  db.prepare(
    `INSERT INTO push_subs(endpoint, p256dh, auth, created_at) VALUES(?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth`,
  ).run(body.endpoint, body.keys.p256dh, body.keys.auth, Date.now());
  return { ok: true };
});

app.delete("/api/push/subscribe", async (request) => {
  const endpoint = (request.body as { endpoint?: string })?.endpoint;
  if (endpoint) db.prepare("DELETE FROM push_subs WHERE endpoint = ?").run(endpoint);
  return { ok: true };
});

app.post("/api/jobs/poll", async () => {
  requestPollNow();
  return { ok: true };
});

app.post("/api/jobs/sweep", async () => {
  requestSweepNow();
  return { ok: true };
});

const clientDir = resolve("dist/client");
if (existsSync(clientDir)) {
  await app.register(fastifyStatic, { root: clientDir });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/")) {
      reply.code(404).send({ error: "Saknas" });
      return;
    }
    reply.sendFile("index.html");
  });
}

function getDealByRegno(regno: string) {
  const row = db.prepare("SELECT id FROM listings WHERE regno = ? AND status = 'active' ORDER BY published_at DESC LIMIT 1").get(regno) as
    | { id: string }
    | undefined;
  return row ? getDeal(db, row.id) : null;
}

function num(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}

startJobs(db, blocket, carinfo);
await app.listen({ port, host: "0.0.0.0" });
console.log(`Car Deal lyssnar på ${publicUrl}`);

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
