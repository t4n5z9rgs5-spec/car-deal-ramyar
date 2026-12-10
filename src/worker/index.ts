import { createClient } from "@libsql/client/web";
import { cleanThreshold, type Costs, type Settings, type TaxModel } from "../shared/types.js";
import { BlocketClient } from "../server/blocket.js";
import {
  compsFor,
  priceHistory,
  dealCosts,
  enqueueCarinfo,
  filterOptions,
  getDeal,
  openAlerts,
  quotaUsed,
  updateDeal,
  upsertListings,
} from "../server/catalog.js";
import { backtestSummary } from "../server/catalog.js";
import { parseFilter } from "../shared/filters.js";
import { getFacets, queryDeals } from "../server/deals-query.js";
import { addFavorite, deleteSavedFilter, ensureUiTables, favoriteFor, listFavorites, listSavedFilters, removeFavorite, saveFilter } from "../server/favorites.js";
import { getSettings, kvGet, saveSettings, type Db } from "../server/kv.js";
import { parseLookup } from "../server/lookup.js";
import { hostedStatus } from "../server/hosted-status.js";
import { cached } from "../server/ui-cache.js";
import { runWatchdog } from "./watchdog.js";
import { Sql, retryPolicy } from "../server/sql-client.js";

retryPolicy.delaysMs = [300, 900, 2000];

type AssetFetcher = { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };

export interface Env {
  ASSETS: AssetFetcher;
  TURSO_DATABASE_URL: string;
  TURSO_AUTH_TOKEN: string;
  CARDEAL_PASSWORD: string;
  PUBLIC_URL?: string;
  GH_TOKEN?: string;
  GITHUB_REPO?: string;
}

let database: Db | undefined;

function db(env: Env): Db {
  if (!database) {
    database = new Sql(createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN }));
  }
  return database;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true });
    if (url.pathname.startsWith("/api/")) return api(request, env, url);
    return env.ASSETS.fetch(request);
  },
  async scheduled(_event: unknown, env: Env): Promise<void> {
    try {
      const store = db(env);
      console.log(await runWatchdog(env, (key) => kvGet(store, key)));
    } catch (error) {
      console.log(`vakthund: fel ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    }
  },
};

async function api(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const store = db(env);
  if (path !== "/api/login" && path !== "/api/health") {
    const token = cookie(request, "cd_session");
    if (!(await sessionOk(store, token))) return json({ error: "Logga in" }, 401);
  }
  if (request.method === "POST" && path === "/api/login") {
    const body = (await request.json()) as { password?: string };
    if (!(await sameSecret(body.password ?? "", env.CARDEAL_PASSWORD ?? ""))) return json({ error: "Fel lösenord" }, 401);
    const token = crypto.randomUUID();
    await store.run("INSERT INTO sessions(token, expires_at) VALUES(?, ?)", token, Date.now() + 30 * 86_400_000);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie(token, url.protocol === "https:") });
  }
  if (request.method === "POST" && path === "/api/logout") {
    const token = cookie(request, "cd_session");
    if (token) await store.run("DELETE FROM sessions WHERE token = ?", token);
    return json({ ok: true }, 200, { "set-cookie": "cd_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" });
  }
  if (path === "/api/me") return json({ ok: true });
  await ensureUiTables(store);
  if (path === "/api/deals" && request.method === "GET") {
    const filter = parseFilter(url.searchParams);
    const page = Math.max(1, Math.floor(Number(url.searchParams.get("page") ?? 1)) || 1);
    return json(await queryDeals(store, filter, page));
  }
  if (path === "/api/facets" && request.method === "GET") {
    return json(await getFacets(store, Date.now(), url.searchParams.get("refresh") === "1"));
  }
  if (path === "/api/favorites" && request.method === "GET") {
    return json({ deals: await listFavorites(store) });
  }
  const favMatch = path.match(/^\/api\/favorites\/([^/]+)$/);
  if (favMatch && request.method === "PUT") {
    try {
      if (!(await addFavorite(store, favMatch[1]))) return json({ error: "Bilen finns inte" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Kunde inte spara" }, 400);
    }
    return json({ ok: true, isFavorite: true });
  }
  if (favMatch && request.method === "DELETE") {
    await removeFavorite(store, favMatch[1]);
    return json({ ok: true, isFavorite: false });
  }
  if (path === "/api/saved-filters" && request.method === "GET") return json({ filters: await listSavedFilters(store) });
  if (path === "/api/saved-filters" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { name?: string; query?: string };
    try {
      return json({ filter: await saveFilter(store, String(body.name ?? ""), String(body.query ?? "")) });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Kunde inte spara filtret" }, 400);
    }
  }
  const savedMatch = path.match(/^\/api\/saved-filters\/(\d+)$/);
  if (savedMatch && request.method === "DELETE") {
    await deleteSavedFilter(store, Number(savedMatch[1]));
    return json({ ok: true });
  }
  const dealMatch = path.match(/^\/api\/deals\/([^/]+)$/);
  if (dealMatch && request.method === "GET") {
    const deal = await getDeal(store, dealMatch[1]);
    if (!deal) return json({ error: "Bilen finns inte" }, 404);
    const [extra, favorite, comps, history] = await Promise.all([
      dealCosts(store, dealMatch[1]),
      favoriteFor(store, dealMatch[1]),
      compsFor(store, dealMatch[1], 80),
      priceHistory(store, dealMatch[1]),
    ]);
    return json({ deal: { ...deal, isFavorite: Boolean(favorite), favorite }, costs: extra?.costs, costsCustom: extra?.custom ?? false, haircutOverride: extra?.haircut ?? null, taxOverride: extra?.tax ?? null, comps, history });
  }
  if (dealMatch && request.method === "PATCH") {
    if (!(await getDeal(store, dealMatch[1]))) return json({ error: "Bilen finns inte" }, 404);
    const body = (await request.json()) as { costs?: Costs; taxModel?: TaxModel | null; haircutPct?: number | null };
    await updateDeal(store, dealMatch[1], body);
    return json({ deal: await getDeal(store, dealMatch[1]), comps: await compsFor(store, dealMatch[1], 80) });
  }
  if (path === "/api/lookup" && request.method === "POST") {
    const body = (await request.json()) as { query?: string };
    const query = parseLookup(String(body.query ?? ""));
    if (!query.id && !query.regno && query.text.length < 2) return json({ error: "Klistra in en Blocket-länk eller ett registreringsnummer" }, 400);
    let id = query.id && (await getDeal(store, query.id))?.id;
    if (!id && query.regno) {
      const row = await store.get<{ id: string }>("SELECT id FROM listings WHERE regno = ? AND status = 'active' ORDER BY published_at DESC LIMIT 1", query.regno);
      id = row?.id;
    }
    if (!id) {
      try {
        const page = await new BlocketClient(800).search({ page: "1", q: query.id ?? query.regno ?? query.text });
        const doc = page.docs.find((item) => (query.id && item.id === query.id) || (query.regno && item.regno === query.regno)) ?? page.docs[0];
        if (!doc) return json({ error: "Hittade ingen begagnad bil på Blocket" }, 404);
        await upsertListings(store, [doc], { origin: "lookup", sweepId: null, sliceKey: null, now: Date.now() });
        id = doc.id;
      } catch {
        return json({ error: "Blocket svarade inte från webbkanten. Bilen värderas i nästa avläsning om den redan finns." }, 502);
      }
    }
    const deal = await getDeal(store, id);
    if (deal?.regno) await enqueueCarinfo(store, id, deal.regno, "ondemand");
    return json({ deal, comps: await compsFor(store, id, 80) });
  }
  if (path === "/api/status") {
    const [settings, hosted, backtest, alerts, valUsed, plateUsed] = await Promise.all([
      getSettings(store),
      hostedStatus(store),
      cached(store, "backtest", 10 * 60_000, () => backtestSummary(store)),
      openAlerts(store),
      quotaUsed(store, "val"),
      quotaUsed(store, "plate"),
    ]);
    return json({
      ...hosted,
      backtest,
      alerts,
      carinfo: {
        configured: false,
        paused: false,
        valuationUsed: valUsed,
        valuationQuota: settings.carinfoDailyQuota,
        plateUsed,
        plateQuota: settings.carinfoPlateQuota,
      },
      threshold: settings.profitThreshold,
      blocketBlocked: false,
    });
  }
  if (path === "/api/settings" && request.method === "GET") return json(await getSettings(store));
  if (path === "/api/settings" && request.method === "PUT") {
    const body = (await request.json()) as Partial<Settings>;
    const current = await getSettings(store);
    const next: Settings = {
      ...current,
      ...body,
      profitThreshold: cleanThreshold(body.profitThreshold, current.profitThreshold),
      minConfidence: Math.max(0, Math.min(95, Math.round(Number(body.minConfidence ?? current.minConfidence) || 0))),
      costs: { ...current.costs, ...(body.costs ?? {}) },
      taxModel: body.taxModel === "vmb" || body.taxModel === "avdrag" || body.taxModel === "ingen" ? body.taxModel : current.taxModel,
    };
    await saveSettings(store, next);
    return json(next);
  }
  if (path === "/api/filters") return json(await filterOptions(store));
  if (path === "/api/push/key") {
    const raw = await kvGet(store, "vapid");
    if (!raw) return json({ error: "Push-nyckeln skapas av första avläsningen." }, 503);
    return json({ publicKey: (JSON.parse(raw) as { publicKey: string }).publicKey });
  }
  if (path === "/api/push/subscribe" && request.method === "POST") {
    const body = (await request.json()) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
    if (!body.endpoint || !body.keys?.p256dh || !body.keys.auth) return json({ error: "Ofullständig prenumeration" }, 400);
    await store.run(
      `INSERT INTO push_subs(endpoint, p256dh, auth, created_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth`,
      body.endpoint, body.keys.p256dh, body.keys.auth, Date.now(),
    );
    return json({ ok: true });
  }
  if (path === "/api/push/subscribe" && request.method === "DELETE") {
    const body = (await request.json()) as { endpoint?: string };
    if (body.endpoint) await store.run("DELETE FROM push_subs WHERE endpoint = ?", body.endpoint);
    return json({ ok: true });
  }
  if (path === "/api/jobs/poll" || path === "/api/jobs/sweep") {
    return json({ ok: true, note: "Avläsningen körs på GitHub Actions, inte i webbläsaren." });
  }
  return json({ error: "Saknas" }, 404);
}

async function sessionOk(store: Db, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const row = await store.get<{ expires_at: number }>("SELECT expires_at FROM sessions WHERE token = ?", token);
  return Boolean(row && row.expires_at > Date.now());
}

async function sameSecret(input: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const enc = new TextEncoder();
  const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value)));
  const a = await digest(input);
  const b = await digest(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function cookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie") ?? "";
  const part = header.split(";").map((item) => item.trim()).find((item) => item.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : undefined;
}

function sessionCookie(token: string, secure: boolean): string {
  return `cd_session=${token}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });
}

function num(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
