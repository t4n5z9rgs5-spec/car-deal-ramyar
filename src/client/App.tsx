import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useScroll } from "framer-motion";
const Showroom = lazy(() => import("./Showroom").then((mod) => ({ default: mod.Showroom })));

type ShowMotion = { yaw: number; tilt: number; spin: boolean };
import { canShow3d } from "./device";

import type { Costs, DealCard, Settings, TaxModel } from "../shared/types";
import { DEFAULT_SETTINGS } from "../shared/types";
import { ago, api, AuthError, confidenceLabel, kr, num, setFavorite, type DealDetail, type MarketInfo } from "./api";
import { DealsList, FavoritesView, Heart, sureDeal } from "./Deals";
import { Negotiation, PriceHistory, WhyDeal } from "./Insights";
import { specLine } from "../shared/spec";

type Route =
  | { name: "hem" }
  | { name: "list" }
  | { name: "favorites" }
  | { name: "detail"; id: string; from?: "list" | "favorites" }
  | { name: "search" }
  | { name: "status" }
  | { name: "settings" };

type Status = {
  runtime: { phase: string; lastPollOkAt: number | null; lastPollNew: number; lastPollOverlap: boolean; lastError: string | null; requests: number };
  coverage: { active: number; valued: number; waiting: number; unvalued: number; blocketTotal: number | null; reasons: Array<{ reason: string; n: number }> };
  ratio: number | null;
  delays: { seenSamples: number; medianSeenMs: number | null; notifiedSamples: number; medianNotifiedMs: number | null };
  sweep: { running: boolean; index: number; total: number; pages: number; label: string };
  gaps: Array<{ id: number; detail: string }>;
  backtest: { n: number; medianAbsPct: number | null; medianSignedPct: number | null };
  alerts: Array<{ id: number; text: string }>;
  carinfo: { configured: boolean; paused: boolean; valuationUsed: number; valuationQuota: number; plateUsed: number; plateQuota: number };
  threshold: number;
  blocketBlocked: boolean;
  everCompletedSweep: boolean;
  model?: { mdape: number | null; coverage: number | null; n: number; trainedAt: number | null } | null;
};

/** Flikarna, med ikon. "Status" i stället för "Täckning": det är där avläsning och modell syns. */
const NAV: Array<[Route["name"], string, string]> = [
  ["hem", "Hem", "M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"],
  ["list", "Fynd", "M3 17l6-6 4 4 8-8M15 7h6v6"],
  ["favorites", "Favoriter", "M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"],
  ["search", "Sök", "M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm9 16-4.2-4.2"],
  ["status", "Status", "M4 20V10M10 20V4M16 20v-7M22 20H2"],
  ["settings", "Inställningar", "M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 1.7-1l2.4 1 2-3.4z"],
];

const emptyCosts: Costs = { rekond: 0, reparationer: 0, transport: 0, garanti: 0, forsaljning: 0, ovrigt: 0 };

export function App() {
  const [authed, setAuthed] = useState<"loading" | "no" | "yes">("loading");
  const [route, setRouteRaw] = useState<Route>({ name: "hem" });
  const [status, setStatus] = useState<Status | null>(null);
  const [listSeen, setListSeen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const scrollMemo = useRef<Record<string, number>>({});
  // Kom ihåg var du var i listan, så att du hamnar på samma plats när du kommer tillbaka från en bil.
  const setRoute = useCallback((next: Route) => {
    if (mainRef.current) scrollMemo.current[route.name] = mainRef.current.scrollTop;
    setRouteRaw(next);
  }, [route.name]);
  useEffect(() => {
    if (route.name === "list" || (route.name === "detail" && route.from === "list")) setListSeen(true);
    const top = route.name === "detail" ? 0 : scrollMemo.current[route.name] ?? 0;
    if (mainRef.current) mainRef.current.scrollTop = top;
    // Bilder och listan kan ändra höjd efter första målningen, så försök igen en gång.
    const frame = requestAnimationFrame(() => { if (mainRef.current && Math.abs(mainRef.current.scrollTop - top) > 4) mainRef.current.scrollTop = top; });
    return () => cancelAnimationFrame(frame);
  }, [route]);

  const boot = useCallback(async () => {
    try {
      await api("/api/me");
      setAuthed("yes");
    } catch {
      setAuthed("no");
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const bil = params.get("bil");
    if (bil) setRoute({ name: "detail", id: bil });
    if (params.get("vy") === "tackning") setRoute({ name: "status" });
    void boot();
  }, [boot]);

  useEffect(() => {
    if (authed !== "yes") return;
    let stop = false;
    // En gång i minuten räcker, och inte alls medan fliken är dold. Statusen är dyr att räkna fram.
    const load = () => { if (document.visibilityState === "hidden") return; api<Status>("/api/status").then((data) => { if (!stop) setStatus(data); }).catch(() => undefined); };
    void load();
    const timer = setInterval(load, 60000);
    document.addEventListener("visibilitychange", load);
    return () => { stop = true; clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [authed]);

  if (authed === "loading") return <main className="login"><p>Öppnar Car Deal…</p></main>;
  if (authed === "no") return <Login onOk={() => setAuthed("yes")} />;

  return (
    <div className="app">
      <header className="top">
        <button className="brand" onClick={() => setRoute({ name: "hem" })}>
          <b>Car Deal</b>
          <span>Begagnat på Blocket</span>
        </button>
        <button className={`pill ${status?.alerts.length ? "warn" : ""}`} onClick={() => setRoute({ name: "status" })}>
          {status?.coverage.blocketTotal
            ? `${num(status.coverage.active)} av ${num(status.coverage.blocketTotal)}`
            : status?.runtime.phase ?? "läser in"}
        </button>
      </header>
      <main className="main" ref={mainRef}>
        {status?.alerts[0] ? <div className="alert">{status.alerts[0].text}</div> : null}
        {route.name === "hem" ? <Home onList={() => setRoute({ name: "list" })} status={status} /> : null}
        {listSeen ? (
          // Listan hålls kvar i minnet när du öppnar en bil, så att filter, sidor och scrollplats finns kvar när du går tillbaka.
          <div hidden={route.name !== "list"}>
            <DealsList threshold={status?.threshold ?? 10000} onOpen={(id) => setRoute({ name: "detail", id, from: "list" })} />
          </div>
        ) : null}
        {route.name === "favorites" ? <FavoritesView onOpen={(id) => setRoute({ name: "detail", id, from: "favorites" })} /> : null}
        {route.name === "detail" ? <Detail key={route.id} id={route.id} threshold={status?.threshold ?? DEFAULT_SETTINGS.profitThreshold} onBack={() => setRoute({ name: route.from ?? "list" } as Route)} /> : null}
        {route.name === "search" ? <Search onOpen={(id) => setRoute({ name: "detail", id })} /> : null}
        {route.name === "status" && status ? <StatusView status={status} /> : null}
        {route.name === "settings" ? <SettingsView onChanged={() => api<Status>("/api/status").then(setStatus)} /> : null}
      </main>
      <nav className="nav">
        {NAV.map(([name, label, icon]) => (
          <button key={name} className={route.name === name || (name === "list" && route.name === "detail") ? "active" : ""} onClick={() => setRoute({ name } as Route)} aria-label={label}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d={icon} /></svg>
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

function Home({ onList, status }: { onList: () => void; status: Status | null }) {
  const stage = useRef<HTMLDivElement>(null);
  const motion = useRef<ShowMotion>({ yaw: 0, tilt: 0, spin: true });
  const { scrollYProgress } = useScroll({ container: stage });
  const [color, setColor] = useState("#d01212");
  const [show3d, setShow3d] = useState(false);
  const [ready3d, setReady3d] = useState(false);
  const onReady = useCallback(() => setReady3d(true), []);
  // Affischbilden syns direkt. 3D laddas först när webbläsaren är ledig, och bara på enheter som orkar.
  useEffect(() => {
    if (!canShow3d()) return;
    const idle = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
    if (idle) {
      const handle = idle(() => setShow3d(true), { timeout: 1500 });
      return () => (window as Window & { cancelIdleCallback?: (h: number) => void }).cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(() => setShow3d(true), 700);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => scrollYProgress.on("change", (value) => {
    motion.current.yaw = value * 1.35;
    motion.current.spin = value < 0.08;
  }), [scrollYProgress]);
  return (
    <div className="home-scroll" ref={stage}>
      <div className="hero">
        <div className="hero-stage" onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          motion.current.tilt = (event.clientX - box.left) / box.width - 0.5;
        }}>
          <img className={`poster-img${ready3d ? " hidden" : ""}`} src="/models/toycar-poster.webp" alt="" decoding="async" fetchPriority="high" />
          {show3d ? (
            <div className={`stage3d${ready3d ? " ready" : ""}`}>
              <Suspense fallback={null}>
                <Showroom color={color} motion={motion} onReady={onReady} />
              </Suspense>
            </div>
          ) : null}
        </div>
        <div className="hero-copy">
          <p className="eyebrow">Showroom</p>
          <h1>Nya<br />fynd</h1>
          <p className="lead">{status?.coverage.blocketTotal ? `${num(status.coverage.active)} bilar inne av ${num(status.coverage.blocketTotal)} på Blocket.` : "Läser begagnade bilar på Blocket."}</p>
          <div className="swatches" aria-label="Lack">
            {["#111111", "#d7d7d7", "#d01212", "#1d4ed8"].map((swatch) => (
              <button key={swatch} style={{ background: swatch }} aria-label={swatch} onClick={() => setColor(swatch)} />
            ))}
          </div>
          <button className="primary" style={{ width: "auto", padding: "0 22px" }} onClick={onList}>Se bilarna</button>
        </div>
      </div>
      <div className="home-pad" />
    </div>
  );
}

function Login({ onOk }: { onOk: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  return (
    <main className="login">
      <form
        className="login-card"
        onSubmit={async (event) => {
          event.preventDefault();
          setError("");
          try {
            await api("/api/login", { method: "POST", body: JSON.stringify({ password }) });
            onOk();
          } catch {
            setError("Fel lösenord.");
          }
        }}
      >
        <p className="eyebrow">Ramyar</p>
        <h1>Car Deal</h1>
        <p className="lead">Nya begagnade bilar på Blocket, värderade mot liknande annonser. Bara du kommer in.</p>
        <label>
          Lösenord
          <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </label>
        {error ? <p className="error">{error}</p> : null}
        <button className="primary" type="submit">Öppna</button>
      </form>
    </main>
  );
}

function Detail({ id, onBack, threshold }: { id: string; onBack: () => void; threshold: number }) {
  const [data, setData] = useState<DealDetail | null>(null);
  const [costs, setCosts] = useState<Costs>(emptyCosts);
  const [tax, setTax] = useState<TaxModel | "">("");
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api<DealDetail>(`/api/deals/${id}`).then((result) => {
      setData(result);
      setCosts(result.costs ?? emptyCosts);
      setTax(result.taxOverride ?? "");
    }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Kunde inte öppna bilen"));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p>Hämtar bilen…</p>;
  const deal = data.deal;
  const max = Math.max(...(data.comps?.comps.map((comp) => comp.adjusted) ?? [1]));
  return (
    <article className="detail">
      <div className="pad detail-bar">
        <button className="ghost back" onClick={onBack}>Tillbaka</button>
        <Heart
          on={Boolean(deal.isFavorite)}
          label={deal.heading}
          onToggle={() => {
            const next = !deal.isFavorite;
            const patch = (on: boolean) => setData((current) => (current ? { ...current, deal: { ...current.deal, isFavorite: on, favorite: on ? current.deal.favorite : null } } : current));
            patch(next);
            setFavorite(deal.id, next).then(() => { if (next) load(); }).catch(() => { patch(!next); setError("Kunde inte ändra favoriten. Försök igen."); });
          }}
        />
      </div>
      {deal.favorite ? (
        <div className="pad fav-note">
          {deal.favorite.gone ? <span className="badge dark">Annonsen är såld eller borttagen</span> : null}
          {deal.favorite.priceDelta != null && deal.favorite.priceDelta !== 0 ? (
            <span className={`badge ${deal.favorite.priceDelta < 0 ? "good" : "bad"}`}>Priset har gått {deal.favorite.priceDelta < 0 ? "ned" : "upp"} {kr(Math.abs(deal.favorite.priceDelta))} sedan du sparade bilen</span>
          ) : null}
          <span className="badge">Sparad {ago(deal.favorite.addedAt)}</span>
        </div>
      ) : null}
      {deal.image ? <img className="hero-img" alt="" src={deal.image} referrerPolicy="no-referrer" /> : null}
      <div className="pad">
        <p className="eyebrow">{ago(deal.publishedAt)} · {deal.segment ?? "Okänd säljare"}</p>
        <h1>{deal.heading}</h1>
        <p className="meta">{specLine(deal, { long: true, num })}</p>
        {deal.priceExVat != null ? <p className="note">Annonsen har ett pris exkl. moms ({kr(deal.priceExVat)}). Standard är ändå ingen moms, eftersom köp och försäljning sker privat. Byt modell nedan om den här bilen ska räknas med avdrag.</p> : null}
        <div className="money">
          <div>
            <span className="muted">Annonspris</span>
            <strong>{kr(deal.price)}</strong>
          </div>
          <div className={deal.netProfit != null && deal.netProfit < 0 ? "minus" : "plus"}>
            <span className="muted">Vinst</span>
            <span className="hero-num">{deal.netProfit == null ? "–" : kr(deal.netProfit)}</span>
          </div>
        </div>
        {deal.unvaluedReason ? <p className="reason">{deal.unvaluedReason}</p> : null}
        {data.comps?.market ? <Valuation deal={deal} market={data.comps.market} /> : null}
        {!deal.unvaluedReason ? <WhyDeal data={data} /> : null}
        <Negotiation deal={deal} threshold={threshold} value={deal.expectedSale ?? deal.marketValue} />
        <PriceHistory deal={deal} history={data.history ?? []} />
        <div className="sources">
          {deal.marketValue != null ? <div className="source"><span>Marknadsmodell, privat</span><b>{kr(deal.marketValue)}</b></div> : null}
          <div className="source"><span>{deal.marketValue != null ? "Gamla Blocket-jämförelsen" : "Blocket, justerat"}</span><b>{kr(deal.blocketValue)}</b></div>
          <div className="source"><span>Car.info, köp av privat</span><b>{kr(deal.carinfoValue)}</b></div>
          <div className="source"><span>Car.info, köp av företag</span><b>{kr(deal.carinfoCompany)}</b></div>
          <div className="source"><span>Blandat marknadsvärde</span><b>{kr(deal.expectedSale)}</b></div>
        </div>
        {deal.spreadPct != null ? <p className="note">Skillnad mellan Blocket och Car.info: {num(deal.spreadPct, 1)} procent.</p> : <p className="note">Car.info hämtas bara för nya fynd och när du slår upp en bil, inom dagsgränsen för gratiskontot.</p>}
        <div className="grid-2">
          <div className="stat"><span>Jämförelser</span><b>{deal.compCount ?? 0}</b></div>
          <div className="stat"><span>Träffsäkerhet</span><b>{confidenceLabel(deal.confidence)}</b></div>
          <div className="stat"><span>P25–P75</span><b>{deal.p25 != null ? `${num(Math.round(deal.p25 / 1000))}–${num(Math.round((deal.p75 ?? 0) / 1000))} tkr` : "–"}</b>
            {deal.p25 != null && deal.p75 != null && deal.price ? <div className="range-bar"><i style={{ left: `${Math.min(96, Math.max(0, ((deal.price - deal.p25) / Math.max(1, deal.p75 - deal.p25)) * 100))}%` }} /></div> : null}
          </div>
          <div className="stat"><span>Risk</span><b>{deal.risk ?? "–"}</b></div>
        </div>
        {data.comps ? (
          <p className="note">
            {data.comps.engineNote}. {data.comps.windowMil ? `Milfönster ±${num(data.comps.windowMil)} mil.` : "Miltal saknas, så hela årsintervallet används."}
            {data.comps.regressionUsed && data.comps.mileageSlope != null ? ` Miljustering ${num(data.comps.mileageSlope, 0)} kr per mil.` : " För få bilar för regressionsjustering, median används."}
            {data.comps.privateMedian ? ` Privatmedian ${kr(data.comps.privateMedian)}.` : ""}
            {data.comps.dealerMedian ? ` Företagsmedian ${kr(data.comps.dealerMedian)}.` : ""}
          </p>
        ) : null}
        <h3>Kalkyl</h3>
        <div className="waterfall">
          <div><span>Förväntat försäljningspris</span><span>{kr(deal.expectedSale)}</span></div>
          <div><span>Annonspris</span><span>− {kr(deal.price)}</span></div>
          <div><span>Moms ({deal.taxModel === "ingen" ? "ingen" : deal.taxModel === "vmb" ? "VMB" : "avdrag"})</span><span>ingår i vinsten</span></div>
          <div className="total"><span>Vinst</span><span>{kr(deal.netProfit)}</span></div>
        </div>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            await api(`/api/deals/${id}`, {
              method: "PATCH",
              body: JSON.stringify({ costs, taxModel: tax || null }),
            });
            load();
          }}
        >
          <h3>Kostnader för den här bilen</h3>
          <p className="note">{data.costsCustom ? "Egna belopp för den här bilen." : "Visar de gemensamma kostnaderna. Spara om bilen ska ha egna."}</p>
          <div className="costs">
            {(Object.keys(emptyCosts) as Array<keyof Costs>).map((key) => (
              <label key={key}>
                {costLabel(key)}
                <input inputMode="numeric" value={costs[key]} onChange={(event) => setCosts({ ...costs, [key]: Number(event.target.value || 0) })} />
              </label>
            ))}
          </div>
          <label>
            Moms på den här bilen
            <select value={tax} onChange={(event) => setTax(event.target.value as TaxModel | "")}>
              <option value="">Gemensam inställning</option>
              <option value="ingen">Ingen moms</option>
              <option value="vmb">VMB, 20 procent på vinsten</option>
              <option value="avdrag">Avdragsmoms</option>
            </select>
          </label>
          <button className="primary" type="submit">Spara kalkyl</button>
        </form>
        <h3>{data.comps?.market ? "Liknande bilar" : "Jämförbara annonser"}</h3>
        {data.comps?.market ? <p className="note">Priserna till höger är omräknade till den här bilens år, miltal, utrustning och privat försäljning. Bilarna överst liknar den mest.</p> : null}
        {data.comps?.comps.length ? (
          <>
            <div className="bars" aria-hidden="true">
              {data.comps.comps.slice(0, 18).map((comp) => (
                <i key={comp.id} className={comp.id === id ? "me" : ""} style={{ height: `${Math.max(8, (comp.adjusted / max) * 100)}%` }} />
              ))}
            </div>
            {data.comps.comps.map((comp) => (
              <div className="comp" key={comp.id}>
                <a href={comp.url ?? "#"} target="_blank" rel="noreferrer">{comp.heading} {comp.year}</a>
                <b>{kr(comp.price)}</b>
                <span className="muted">{[comp.mileageMil != null ? `${num(comp.mileageMil)} mil` : null, comp.segment, comp.location, comp.spec].filter(Boolean).join(" · ")}</span>
                <span className="muted">{comp.gone ? "såld/borta · " : ""}omräknat {kr(comp.adjusted)}</span>
              </div>
            ))}
          </>
        ) : <p className="note">Inga jämförelser att visa.</p>}
        {deal.url ? <p><a href={deal.url} target="_blank" rel="noreferrer">Öppna annonsen på Blocket</a></p> : null}
      </div>
    </article>
  );
}

/** Notisvillkoret: hög säkerhet och annonspriset under intervallets nedre gräns. */
function Valuation({ deal, market }: { deal: DealCard; market: MarketInfo }) {
  const lo = Math.min(market.lo, deal.price ?? market.lo) * 0.97;
  const hi = Math.max(market.hi, deal.price ?? market.hi) * 1.03;
  const pos = (v: number) => `${Math.min(100, Math.max(0, ((v - lo) / Math.max(1, hi - lo)) * 100))}%`;
  const conf = Math.max(0, Math.min(100, market.confidence));
  return (
    <section className="valuation">
      <div className="val-head">
        <div>
          <span className="eyebrow">Marknadsvärde, privat försäljning</span>
          <span className="val-num">{kr(market.value)}</span>
          <span className="muted">Troligt spann {kr(market.lo)}–{kr(market.hi)} (8 av 10 bilar hamnar här)</span>
        </div>
        <div className="ring" style={{ background: `conic-gradient(var(--neon) ${conf * 3.6}deg, var(--bg-2) 0)` }}>
          <div><b>{market.confidence}</b><span>säkerhet</span></div>
        </div>
      </div>
      <div className="interval" aria-hidden="true">
        <i className="band" style={{ left: pos(market.lo), width: `calc(${pos(market.hi)} - ${pos(market.lo)})` }} />
        <i className="mid" style={{ left: pos(market.value) }} />
        {deal.price != null ? <i className="ask" style={{ left: pos(deal.price) }} /> : null}
      </div>
      <div className="interval-legend muted"><span>▲ annonspris {kr(deal.price)}</span><span>| värde</span></div>
      {sureDeal(deal) ? <p className="sure-line">Säkert fynd: annonspriset ligger under hela det troliga spannet. Du får notis om sådana bilar.</p> : null}
      <p className="note">
        Bygger på {num(market.trainedOn)} Blocket-annonser: en värdekurva för modellen (ålder och miltal), motor, kaross, utrustning,
        säljartyp och region, plus {market.compCount} liknande bilar ({market.level}).
        {market.carinfoCalibrated ? ` Nivån är kalibrerad mot ${market.carinfoCalibrated} Car.info-värderingar.` : ""}
        {market.summary?.holdoutMdape != null ? ` Vid test på bilar modellen inte sett var mittfelet ${num(market.summary.holdoutMdape, 1)} procent.` : ""}
        {` Handlarpris för samma bil ungefär ${kr(market.dealerValue)}.`}
      </p>
      {market.flags.length ? <div className="flags">{market.flags.map((flag) => <span className="chip warnchip" key={flag}>{flag}</span>)}</div> : null}
    </section>
  );
}

function Search({ onOpen }: { onOpen: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <section className="panel pad">
      <p className="eyebrow">En bil</p>
      <h1>Slå upp</h1>
      <p className="lead">Klistra in en Blocket-länk eller ett svenskt registreringsnummer. Värderingen görs direkt, och Car.info används om dagsgränsen räcker.</p>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError("");
          try {
            const result = await api<{ deal: DealCard }>("/api/lookup", { method: "POST", body: JSON.stringify({ query }) });
            onOpen(result.deal.id);
          } catch (reason) {
            if (reason instanceof AuthError) return;
            setError(reason instanceof Error ? reason.message : "Uppslaget misslyckades");
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Länk eller regnr
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="ABC123 eller blocket.se/…" />
        </label>
        {error ? <p className="error">{error}</p> : null}
        <button className="primary" disabled={busy} type="submit">{busy ? "Värderar…" : "Värdera"}</button>
      </form>
    </section>
  );
}

function StatusView({ status }: { status: Status }) {
  const ratio = status.ratio == null ? null : Math.round(status.ratio * 1000) / 10;
  return (
    <section>
      <p className="eyebrow">Lager mot Blocket</p>
      <h1>{ratio == null ? "–" : `${num(ratio, 1)} %`}</h1>
      <p className="lead">
        {num(status.coverage.active)} lagrade begagnade av {status.coverage.blocketTotal ? num(status.coverage.blocketTotal) : "okänt antal"} på Blocket.
        Värderade {num(status.coverage.valued)}, ej värderade {num(status.coverage.unvalued)}.
      </p>
      <div className="meter" aria-hidden="true"><span style={{ width: `${Math.min(100, ratio ?? 0)}%` }} /></div>
      <div className="grid-2" style={{ marginTop: 14 }}>
        <div className="stat"><span>Senaste lyckade avläsning</span><b>{ago(status.runtime.lastPollOkAt)}</b></div>
        <div className="stat"><span>Nya den gången</span><b>{num(status.runtime.lastPollNew)}</b></div>
        <div className="stat"><span>Överlapp med förra</span><b>{status.runtime.lastPollOverlap ? "Ja" : "Inte ännu"}</b></div>
        <div className="stat"><span>Värderingsfel, median</span><b>{status.model?.mdape != null ? `${num(status.model.mdape, 1)} %` : "–"}</b></div>
      </div>
      <p className="note">Just nu: {status.runtime.phase}.{status.blocketBlocked ? " Blocket har sagt nej, och vi väntar." : ""}</p>
      {status.sweep.running ? (
        <p className="note">Fullt svep, skiva {status.sweep.index + 1} av {status.sweep.total}. {status.sweep.label}. {num(status.sweep.pages)} sidor lästa.</p>
      ) : (
        <p className="note">{status.everCompletedSweep ? "Senaste fulla svepet är klart." : "Ett fullt svep har inte avslutats ännu. Täckningen stiger medan det går."}</p>
      )}
      {status.model ? (
        <p className="note">
          Värderingsmodellen tränades {ago(status.model.trainedAt)} på {num(status.model.n)} annonser. Testad på bilar den inte sett:
          mittfelet {status.model.mdape != null ? `${num(status.model.mdape, 1)} %` : "–"}, och {status.model.coverage != null ? `${num(status.model.coverage, 0)} %` : "–"} av bilarna hamnade inom det troliga spannet (mål 80 %).
        </p>
      ) : null}
      <h3>Fördröjning</h3>
      <p className="note">
        Nya annonser läses ungefär varje minut, och läsningen fortsätter tills den når annonser som redan finns.
        För bilar som legat ute kortare än 20 minuter när de sågs: {status.delays.medianSeenMs == null ? "för få sådana ännu, den första körningen tar igen äldre annonser" : `median ${Math.round(status.delays.medianSeenMs / 1000)} sekunder (${status.delays.seenSamples} bilar)`}.
        Till notis: {status.delays.medianNotifiedMs == null ? "ingen notis skickad ännu, eftersom inget push-abonnemang är ikopplat" : `median ${Math.round(status.delays.medianNotifiedMs / 1000)} sekunder (${status.delays.notifiedSamples})`}.
        Blockets tidsstämpel är publicering eller förnyelse.
      </p>
      <h3>Ej värderade, orsaker</h3>
      {status.coverage.reasons.length === 0 ? <p className="note">Inga.</p> : status.coverage.reasons.map((reason) => (
        <div className="between" key={reason.reason}><span>{reason.reason}</span><b>{num(reason.n)}</b></div>
      ))}
      <h3>Glapp</h3>
      {status.gaps.length === 0 ? <p className="note">Inga öppna glapp.</p> : status.gaps.map((gap) => <p key={gap.id} className="note">{gap.detail}</p>)}
      <h3>Kalibrering mot försvunna annonser</h3>
      <p className="note">
        {status.backtest.n === 0
          ? "Inga annonser har hunnit försvinna efter tre fulla svep ännu. Medianfelet visas här när det finns underlag."
          : `${status.backtest.n} försvunna annonser. Median absolutfel ${num(status.backtest.medianAbsPct, 1)} procent. Median teckenfel ${num(status.backtest.medianSignedPct, 1)} procent (plus betyder att vi låg över sista priset).`}
      </p>
      <h3>Car.info</h3>
      <p className="note">
        {status.carinfo.configured ? "Gratiskontot är ikopplat." : "Inget konto ikopplat. Sätt CARINFO_USERNAME och CARINFO_PASSWORD på servern."}
        {" "}Värderingar idag {status.carinfo.valuationUsed} av {status.carinfo.valuationQuota}. Faktauppslag {status.carinfo.plateUsed} av {status.carinfo.plateQuota}.
        {status.carinfo.paused ? " Car.info är pausad efter ett stopp. Vi försöker inte gå runt det." : ""}
      </p>
      <div className="row">
        <button className="ghost" onClick={() => api("/api/jobs/poll", { method: "POST" })}>Läs nya nu</button>
        <button className="ghost" onClick={() => api("/api/jobs/sweep", { method: "POST" })}>Starta fullt svep</button>
      </div>
      <p className="note">Blocket tillåter inte systematisk inläsning utan skriftligt tillstånd. Appen är artig, identifierar sig och stannar om Blocket säger nej. Den kringgår inga spärrar.</p>
    </section>
  );
}

const THRESHOLD_STEPS = [5_000, 10_000, 15_000, 20_000, 30_000, 50_000];

function ThresholdCard({ onChanged }: { onChanged: () => void }) {
  const [value, setValue] = useState("10000");
  const [current, setCurrent] = useState<number | null>(null);
  const [note, setNote] = useState("");
  useEffect(() => {
    api<Settings>("/api/settings")
      .then((loaded) => {
        setCurrent(loaded.profitThreshold);
        setValue(String(loaded.profitThreshold));
      })
      .catch(() => undefined);
  }, []);
  const parsed = Number(value.replace(/\s/g, ""));
  const valid = value.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && parsed <= 1_000_000;
  const save = async () => {
    if (!valid) return;
    const next = await api<Settings>("/api/settings", { method: "PUT", body: JSON.stringify({ profitThreshold: Math.round(parsed) }) });
    setCurrent(next.profitThreshold);
    setValue(String(next.profitThreshold));
    setNote(`Sparat. Fynd och notiser kräver nu minst ${kr(next.profitThreshold)} i vinst. Bilsökningen läser in det inom 15 sekunder.`);
    onChanged();
  };
  return (
    <div className="threshold-card" id="minsta-vinst">
      <p className="eyebrow">Fyndgräns</p>
      <h2>Minsta vinst</h2>
      <p className="note">Bara bilar med minst så här mycket vinst hamnar under Fynd och ger notis. {current != null ? `Just nu: ${kr(current)}.` : ""}</p>
      <div className="threshold-input">
        <input aria-label="Minsta vinst i kronor" inputMode="numeric" value={value} onChange={(event) => { setValue(event.target.value); setNote(""); }} />
        <span>kr</span>
      </div>
      <div className="threshold-chips">
        {THRESHOLD_STEPS.map((step) => (
          <button type="button" key={step} className={parsed === step ? "chip on" : "chip"} onClick={() => { setValue(String(step)); setNote(""); }}>
            {kr(step)}
          </button>
        ))}
      </div>
      {!valid ? <p className="note">Skriv ett belopp mellan 0 och 1 000 000 kr.</p> : null}
      {note ? <p className="note ok">{note}</p> : null}
      <button type="button" className="primary" disabled={!valid} onClick={() => void save()}>Spara gränsen</button>
    </div>
  );
}

function SettingsView({ onChanged }: { onChanged: () => void }) {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [saved, setSaved] = useState("");
  const [pushOn, setPushOn] = useState(false);
  useEffect(() => { api<Settings>("/api/settings").then(setSettings).catch(() => undefined); }, []);
  const costs = settings.costs;
  const setCost = (key: keyof Costs, value: number) => setSettings({ ...settings, costs: { ...costs, [key]: value } });
  return (
    <section className="panel pad">
      <p className="eyebrow">Gemensamt</p>
      <h1>Inställningar</h1>
      <ThresholdCard onChanged={onChanged} />
      <p className="lead">Vinsten är förväntat försäljningspris minus annonspris, minus kostnader och moms. Standard är noll kostnader och ingen moms.</p>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          const next = await api<Settings>("/api/settings", { method: "PUT", body: JSON.stringify({ ...settings, profitThreshold: undefined }) });
          setSettings(next);
          setSaved("Sparat. Vinsten räknas om.");
          onChanged();
        }}
      >
        <label>Avdrag från utropspris till förväntat slutpris, procent<input inputMode="numeric" value={settings.haircutPct} onChange={(event) => setSettings({ ...settings, haircutPct: Number(event.target.value || 0) })} /></label>
        <label>Långliggare efter antal dagar<input inputMode="numeric" value={settings.staleAfterDays} onChange={(event) => setSettings({ ...settings, staleAfterDays: Number(event.target.value || 0) })} /></label>
        <label>Extra avdrag per 30 dagar därefter, procent<input inputMode="numeric" value={settings.staleStepPct} onChange={(event) => setSettings({ ...settings, staleStepPct: Number(event.target.value || 0) })} /></label>
        <label>Tak för långliggaravdrag, procent<input inputMode="numeric" value={settings.staleMaxExtra} onChange={(event) => setSettings({ ...settings, staleMaxExtra: Number(event.target.value || 0) })} /></label>
        <label>
          Moms
          <select value={settings.taxModel} onChange={(event) => setSettings({ ...settings, taxModel: event.target.value as Settings["taxModel"] })}>
            <option value="ingen">Ingen</option>
            <option value="vmb">VMB</option>
            <option value="avdrag">Avdragsmoms</option>
          </select>
        </label>
        <div className="costs">
          {(Object.keys(emptyCosts) as Array<keyof Costs>).map((key) => (
            <label key={key}>{costLabel(key)}<input inputMode="numeric" value={costs[key]} onChange={(event) => setCost(key, Number(event.target.value || 0))} /></label>
          ))}
        </div>
        <label>Car.info-värderingar per dygn<input inputMode="numeric" value={settings.carinfoDailyQuota} onChange={(event) => setSettings({ ...settings, carinfoDailyQuota: Number(event.target.value || 0) })} /></label>
        <label>Car.info-faktauppslag per dygn<input inputMode="numeric" value={settings.carinfoPlateQuota} onChange={(event) => setSettings({ ...settings, carinfoPlateQuota: Number(event.target.value || 0) })} /></label>
        <label className="row">
          <input type="checkbox" checked={settings.notifyEnabled} onChange={(event) => setSettings({ ...settings, notifyEnabled: event.target.checked })} />
          Skicka notis för varje nytt fynd
        </label>
        <label>
          Notis bara när värderingen är säker
          <select value={settings.minConfidence ?? 70} onChange={(event) => setSettings({ ...settings, minConfidence: Number(event.target.value) })}>
            <option value={60}>Säkerhet 60 eller mer (fler notiser, fler fel)</option>
            <option value={70}>Säkerhet 70 eller mer (rekommenderat)</option>
            <option value={75}>Säkerhet 75 eller mer (färre, säkrare)</option>
            <option value={80}>Säkerhet 80 eller mer (bara de säkraste)</option>
          </select>
        </label>
        <p className="note">Notisen kräver också att annonspriset ligger under hela det troliga värdespannet. Alla bilar över vinstgränsen syns ändå i Fynd-listan.</p>
        {saved ? <p>{saved}</p> : null}
        <button className="primary" type="submit">Spara</button>
      </form>
      <h3>Notiser på den här telefonen</h3>
      <p className="note">Kräver att sidan körs över https, eller på localhost. Notisen skickas från servern när en ny bil klarar vinstgränsen.</p>
      <button
        className="ghost"
        onClick={async () => {
          const permission = await Notification.requestPermission();
          if (permission !== "granted") return;
          const registration = await navigator.serviceWorker.ready;
          const key = await api<{ publicKey: string }>("/api/push/key");
          const subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(key.publicKey),
          });
          await api("/api/push/subscribe", { method: "POST", body: JSON.stringify(subscription) });
          setPushOn(true);
        }}
      >
        {pushOn ? "Notiser på" : "Slå på notiser"}
      </button>
    </section>
  );
}

function costLabel(key: keyof Costs): string {
  return { rekond: "Rekond", reparationer: "Reparationer", transport: "Transport", garanti: "Garanti", forsaljning: "Försäljning", ovrigt: "Övrigt" }[key];
}

function urlBase64ToUint8Array(base64String: string) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}
